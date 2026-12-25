// Opt-in stress tests. Real sessions are opened only to copy them; never apply to the originals.
import assert from 'node:assert/strict';
import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.argv[2] === '--worker') {
  const { startServer } = await import('./session-doctor.mjs');
  const server = await startServer({ port: 0 });
  let peak = process.memoryUsage.rss();
  const sample = setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()); }, 15);
  const base = 'http://127.0.0.1:' + server.port;
  try {
    const start = performance.now();
    const response = await fetch(base + '/api/scan?keepTurns=0', { signal: AbortSignal.timeout(180_000) });
    assert.equal(response.status, 200);
    const deferred = JSON.parse(response.headers.get('X-Session-Deferred'));
    assert.ok(!Object.keys(deferred).length, 'scan deferred: '+JSON.stringify(deferred));
    const rows = await response.json();
    const ms = performance.now()-start;
    const repairs = [];
    if (process.env.SESSION_DOCTOR_PERF_REPAIR === '1') {
      const { createReadStream } = await import('node:fs');
      const { createHash } = await import('node:crypto');
      const digest = async file => {
        const h = createHash('sha256');
        for await (const chunk of createReadStream(file)) h.update(chunk);
        return h.digest('hex');
      };
      for (const row of rows) {
        const candidate = row.slim?.find(x=>x.kind==='stale-image'&&!x.aggregate)
          ?? row.slim?.find(x=>x.kind==='big-toolcall'&&!x.aggregate);
        if (!candidate && rows.length > 1) {
          repairs.push({name:row.name,status:'not-run',reason:'no eligible image or large tool input'});
          continue;
        }
        assert.ok(candidate, 'no eligible repair in '+row.name);
        const original = await digest(row.path);
        const startApply = performance.now();
        const applied = await fetch(base+'/api/apply',{method:'POST',headers:{'content-type':'application/json'},
          body:JSON.stringify({path:row.path,snapshot:row.snapshot,entries:[candidate],keepTurns:0}),signal:AbortSignal.timeout(360_000)});
        const result=await applied.json();
        assert.equal(applied.status,200,result.reason);
        const applyMs=Math.round(performance.now()-startApply);
        assert.equal(result.ok,true,result.reason);
        assert.ok(result.backup);
        const backupRelative = result.backup.replaceAll(String.fromCharCode(92),'/').split('/').filter(part=>part && part!=='…').slice(-2);
        assert.equal(backupRelative.length,2);
        assert.equal(await digest(join(process.env.SESSION_DOCTOR_BACKUP,...backupRelative)),original);
        assert.notEqual(await digest(row.path),original);
        repairs.push({name:row.name,status:'passed',kind:candidate.kind,applyMs,backupExact:true});
      }
    }
    peak = Math.max(peak, process.memoryUsage.rss());
    console.log(JSON.stringify({ ms, rssMiB: peak/2**20, repairs,
      rows: rows.map(row=>({name:row.name, entries:row.entries, error:!!row.error, candidate:row.slim?.find(x=>x.kind==='stale-image')??null, snapshot:row.snapshot})) }));
  } finally {
    clearInterval(sample);
    await server.close();
  }
} else {
  const [scenario, input] = process.argv.slice(2);
  assert.ok(['turns','tools','bytes','real'].includes(scenario), 'use turns N, tools N, bytes N (decimal GB), or real SESSION_ROOT');
  const size = Number(input);
  if (scenario !== 'real') assert.ok(Number.isSafeInteger(size) && size > 0);
  const temp = await mkdtemp(join(process.env.SESSION_DOCTOR_PERF_TEMP || tmpdir(), 'session-doctor-perf-'));
  const dir = join(temp,'sessions'); const backup = join(temp,'backups');
  await mkdir(dir);
  try {
    const expected = new Map();
    let logicalBytes = 0;
    if (scenario==='real') {
      const sources = [];
      const visit = async (root, depth) => {
        for (const e of await readdir(root,{withFileTypes:true})) {
          if (e.name.startsWith('.') || ['subagents','pi-async','subagent-artifacts'].includes(e.name)) continue;
          const f=join(root,e.name);
          if (e.isDirectory() && depth<2) await visit(f,depth+1);
          else if(e.isFile() && e.name.endsWith('.jsonl')) sources.push({f,size:(await stat(f)).size});
        }
      };
      await visit(resolve(input),0);
      assert.ok(sources.length >= 4);
      const selected=sources.sort((a,b)=>b.size-a.size).slice(0,4);
      for (let i=0;i<selected.length;i++) {
        const {f,size}=selected[i]; const pre=await stat(f,{bigint:true}); const n='real-'+(i+1)+'.jsonl';
        await copyFile(f,join(dir,n));
        const post=await stat(f,{bigint:true});
        assert.equal(pre.mtimeNs,post.mtimeNs,'source changed during copy');
        assert.equal(pre.size,post.size);
        logicalBytes+=size;
        expected.set(n,null);
      }
    } else {
      const file=join(dir,'fixture.jsonl');
      const out=createWriteStream(file,{highWaterMark:2**20});
      const add=async (row)=>{if(!out.write(JSON.stringify(row)+'\n')) await once(out,'drain');};
      let prev=null, sequence=0;
      const append=async entry=>{const id='e'+sequence++; await add({id,parentId:prev,...entry});prev=id;};
      const message=async (role, content, extra={})=>append({type:'message',message:{role,content,...extra}});
      try {
        if (scenario==='bytes') {
          const pad='x'.repeat(2**20);
          for(let i=0;i<Math.ceil(size*1e9/pad.length);i++) await append({type:'custom',customType:'perf-padding',data:pad});
        }
        if(scenario==='turns'){
          for(let i=0;i<size;i++){await message('user','a question');await message('assistant',[{type:'text',text:'an answer'}]);}
        } else if(scenario==='tools'){
          await message('user','start one turn');
          for(let i=0;i<size;i++){
            const id='t'+i;
            await message('assistant',[{type:'toolCall',id,name:'read',arguments:{path:'fixture'}}]);
            await message('toolResult',[{type:'text',text:'ok'}],{toolCallId:id,toolName:'read'});
          }
        } else {
          await message('user','keep this user text');
          const image={type:'image',data:'YWJj',mimeType:'image/png'};
          await message('assistant',[{type:'text',text:'keep assistant text'}, image, image]);
        }
        out.end();
        await once(out,'finish');
      } finally { out.destroy(); }
      logicalBytes=(await stat(file)).size;
      expected.set('fixture.jsonl',sequence);
    }
    const child=spawn(process.execPath,['--max-old-space-size='+String(process.env.SESSION_DOCTOR_PERF_HEAP_MIB||1536),fileURLToPath(import.meta.url),'--worker'],{
      env:{...process.env,SESSION_DOCTOR_DIR:dir,SESSION_DOCTOR_BACKUP:backup},stdio:['ignore','pipe','pipe'],windowsHide:true
    });
    let stdout='', stderr='';
    child.stdout.setEncoding('utf8').on('data',s=>stdout=(stdout+s).slice(-80_000));
    child.stderr.setEncoding('utf8').on('data',s=>stderr=(stderr+s).slice(-4000));
    const timer=setTimeout(()=>child.kill(),480_000);
    try{
      const [code,signal]=await once(child,'close');
      if(code!==0) {
        console.log(JSON.stringify({scenario,input,logicalBytes,status:'failed',code,signal,heapOom:stderr.includes('heap out of memory'),error:stderr.split('\n').find(l=>l.includes('Error')||l.includes('Assertion'))??null}));
        process.exitCode=1;
      } else {
        const measured=JSON.parse(stdout.trim().split('\n').at(-1));
        assert.equal(measured.rows.length,expected.size);
        for(const row of measured.rows){
          assert.ok(expected.has(row.name)&&!row.error&&row.entries>0&&row.snapshot);
          if(expected.get(row.name)!==null) assert.equal(row.entries,expected.get(row.name));
        }
        if(scenario==='bytes') assert.ok(measured.rows[0].candidate,'large fixture lost stale-image candidate');
        console.log(JSON.stringify({scenario,input:scenario==='real'?4:input,logicalBytes,status:'passed',ms:Math.round(measured.ms),rssMiB:Math.round(measured.rssMiB),MBps:+(logicalBytes/1000/measured.ms).toFixed(2),entries:measured.rows.map(r=>r.entries),repairs:measured.repairs}));
      }
    } finally { clearTimeout(timer); }
  } finally { await rm(temp,{recursive:true,force:true}); }
}
