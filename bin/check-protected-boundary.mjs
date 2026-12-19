import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measure } from './lib/session-fix.mjs';

const root = mkdtempSync(join(tmpdir(), 'doctor-boundary-'));
process.env.SESSION_DOCTOR_DIR = root;
const backup = process.env.SESSION_DOCTOR_BACKUP = join(root, '.backups');
const { startServer } = await import('./session-doctor.mjs');
const server = await startServer({ port: 0 });
const url = 'http://127.0.0.1:' + server.port + '/api/';
try {
  for (const keepTurns of [1, 3]) {
    for (const scenario of ['referenced', 'adjacent', 'safe']) {
      const referenced = scenario === 'referenced';
      const entries = [{ type: 'session', version: 3, id: 'session', cwd: root }];
      const add = (id, parentId, role, text) => entries.push({ type: 'message', id, parentId,
        timestamp: new Date(entries.length * 1000).toISOString(), message: { role, content: [{ type: 'text', text }] } });
      add('start', null, 'user', 'start');
      if (scenario !== 'adjacent') add('a', 'start', 'assistant', 'answer');
      const previous = scenario === 'adjacent' ? 'start' : 'a';
      add('b', previous, 'assistant', ' ');
      let parent = referenced ? 'b' : previous;
      for (let i = 0; i < keepTurns; i++) {
        add('u' + i, parent, 'user', 'keep');
        add('r' + i, 'u' + i, 'assistant', 'answer');
        parent = 'r' + i;
      }
      const file = join(root, 'test-' + keepTurns + '-' + scenario + '.jsonl');
      const lines = entries.map(e => JSON.stringify(e));
      const original = lines.join('\n') + '\n';
      writeFileSync(file, original, { flag: 'wx' });
      const scan = await fetch(url + 'scan?keepTurns=' + keepTurns);
      const info = (await scan.json()).find(f => f.path === file);
      const picks = info.anomalies.filter(a => a.kind === 'whitespace-only');
      assert.equal(picks.length, scenario === 'safe' ? 1 : 0);
      // 先按全范围扫描，模拟用户改动保护轮数前保存的旧选择。
      const full = await (await fetch(url + 'scan?keepTurns=0')).json();
      const old = full.find(f => f.path === file).anomalies.filter(a => a.kind === 'whitespace-only');
      assert.equal(old.length, 1);
      const res = await fetch(url + 'apply', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: file, keepTurns, entries: scenario === 'safe' ? picks : old }) });
      const result = await res.json();
      const after = readFileSync(file, 'utf8');
      if (scenario !== 'safe') {
        assert.equal(result.ok, false, JSON.stringify(result));
        assert.equal(result.stale, true);
        assert.match(result.reason, /重新扫描/);
        assert.equal(after, original);
      } else {
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.removed, 1);
        assert.equal(after, lines.filter((_, i) => entries[i].id !== 'b').join('\n') + '\n');
        assert.ok(readdirSync(backup).some(dir => {
          try { return readFileSync(join(backup, dir, info.name), 'utf8') === original; } catch { return false; }
        }));
      }
      assert.equal(measure(after.trimEnd().split('\n')).orphan, 0);
    }
  }
  console.log('PASS 跨轮引用拒绝写入；无引用的选择仍可清理、备份及保留受保护记录');
  // 被压缩链穿过，但不是 firstKeptEntryId 的两条无效编辑，应能一次删除并重接。
  const rows = [
    { type: 'message', id: 'u', parentId: null, message: {role:'user', content:'before'} },
    { type: 'context_edit', id: 'd1', parentId: 'u', targetId: 'gone', replacement: null },
    { type: 'context_edit', id: 'd2', parentId: 'd1', targetId: 'gone2', replacement: {role:'assistant',content:'old'} },
    { type: 'message', id: 'a', parentId: 'd2', message: {role:'assistant', content:'answer'} },
    { type: 'compaction', id: 'c', parentId: 'a', firstKeptEntryId: 'u', summary: 'summary' },
  ];
  for (let i = 0; i < 3; i++) rows.push({type:'message',id:'t'+i,parentId:rows.at(-1).id,message:{role:'user',content:'keep'}});
  const file = join(root, 'edits.jsonl');
  const render = list => list.map(e => JSON.stringify(e)).join('\n')+'\n';
  const original = render(rows);
  writeFileSync(file, original, {flag:'wx'});
  const scanEdits = async () => (await (await fetch(url+'scan?keepTurns=3')).json()).find(f => f.path === file)
    .anomalies.filter(a => a.kind === 'dangling-edit');
  const picks = await scanEdits();
  assert.equal(picks.length, 2);
  const post = async () => (await fetch(url+'apply', {method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({path:file,entries:picks,keepTurns:3})})).json();
  const result = await post();
  assert.equal(result.removed, 2, JSON.stringify(result));
  assert.equal(result.rewired, 1);
  const expected = render([rows[0],{...rows[3],parentId:'u'},...rows.slice(4)]);
  assert.equal(readFileSync(file,'utf8'),expected);
  assert.equal((await scanEdits()).length,0);
  assert.equal((await post()).stale,true);
  assert.equal(readFileSync(file,'utf8'),expected);
  assert.ok(readdirSync(backup).some(dir => {
    try { return readFileSync(join(backup,dir,'edits.jsonl'),'utf8') === original; } catch { return false; }
  }));
  const { findAnomalies, applyRemoval } = await import('./lib/session-fix.mjs');
  for (const list of [
    rows.map(e => e.id === 'c' ? {...e,firstKeptEntryId:'d1'} : e),
    rows.map(e => e.id === 't0' ? {...e,parentId:'d1'} : e),
    rows.map(e => e.id === 'd1' ? {...e,targetId:'t1'} : e),
    rows.map(e => e.id === 'd1' ? {...e,targetId:'a'} : e),
  ]) {
    assert.ok(!findAnomalies(list,{keepTurns:3}).some(a => a.entry === 1 && a.kind === 'dangling-edit'));
    const scope = list.slice(0,5);
    assert.equal(applyRemoval(scope.map(e => JSON.stringify(e)), scope, [picks[0]], list.slice(5)).removed,0);
  }
  console.log('PASS 压缩链悬空编辑删除、复扫与重放；保护锚点、跨轮引用和仍存在的目标');
  // 受保护的消息指向编辑，编辑又以旧助手为目标。不能仅检查直接引用。
  const protectedChain = [
    {type:'message',id:'lead',parentId:null,message:{role:'assistant',content:[{type:'text',text:'ok'}]}},
    {type:'message',id:'call',parentId:'lead',message:{role:'assistant',content:[{type:'toolCall',id:'lost'}]}},
    {type:'context_edit',id:'hide',parentId:'call',targetId:'call',replacement:null},
    ...Array.from({length:3}, (_,i)=>[
      {type:'message',id:'user'+i,parentId:i?'answer'+(i-1):'hide',message:{role:'user',content:'keep'}},
      {type:'message',id:'answer'+i,parentId:'user'+i,message:{role:'assistant',content:[{type:'text',text:'answer'}]}},
    ]).flat(),
  ];
  const boundaryFile = join(root,'boundary.jsonl');
  const boundaryText = render(protectedChain);
  writeFileSync(boundaryFile,boundaryText);
  const boundaryScan = async turns => (await (await fetch(url+'scan?keepTurns='+turns)).json()).find(f=>f.path===boundaryFile);
  const boundaryApply = async (pick,keepTurns) => (await fetch(url+'apply',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({path:boundaryFile,entries:[pick],keepTurns})})).json();
  const unprotected = await boundaryScan(2);
  const call = unprotected.anomalies.find(a=>a.entry===1 && a.kind==='thinking-only');
  assert.ok(call);
  const locked = await boundaryScan(3);
  assert.equal(locked.anomalies.some(a=>a.entry===1),false);
  assert.equal(locked.deferredRemovals,1);
  assert.equal((await boundaryApply(call,3)).stale,true);
  assert.equal(readFileSync(boundaryFile,'utf8'),boundaryText);
  const moved = await boundaryApply(call,2);
  assert.equal(moved.ok,true,JSON.stringify(moved));
  assert.equal(moved.removed,2);
  assert.equal(readFileSync(boundaryFile,'utf8'),render([protectedChain[0],{...protectedChain[3],parentId:'lead'}, ...protectedChain.slice(4)]));
  assert.equal((await boundaryScan(2)).anomalies.length,0);

  // 乱序、多级、分支、环；不应依赖编辑恰好比目标更晚落盘。
  const nested = [protectedChain[0],protectedChain[1],
    {type:'context_edit',id:'deep',parentId:'lead',targetId:'hide',replacement:null},protectedChain[2],
    {type:'context_edit',id:'fork',parentId:'lead',targetId:'call',replacement:null}];
  const input = nested.map(e=>JSON.stringify(e));
  for (const key of ['parentId','targetId','firstKeptEntryId']) {
    const tail = [{type:'message',id:'other',[key]:'deep',message:{role:'user'}}];
    assert.equal(applyRemoval(input,nested,[call],tail).removed,0);
    assert.ok(!findAnomalies([...nested,...tail],{keepTurns:1}).some(a=>a.entry===1));
  }
  assert.deepEqual(applyRemoval(input,nested,[call]).lines,[input[0]]);
  const cycle = [{type:'context_edit',id:'x',targetId:'y'},{type:'context_edit',id:'y',targetId:'x'}];
  assert.equal(applyRemoval(cycle.map(e=>JSON.stringify(e)),cycle,[{...call,entry:0}],[{parentId:'y'}]).removed,0);
  const anchor = {type:'compaction',id:'c2',parentId:'lead',firstKeptEntryId:'deep'};
  assert.equal(applyRemoval([...input,JSON.stringify(anchor)],[...nested,anchor],[call]).removed,0);
  // 保护区里有结果的调用不是死调用（包括混合正文里的工具块）。不读取受保护正文。
  const reply = {id:'reply',type:'message',parentId:'user2',message:{role:'toolResult',toolCallId:'lost',
    get content(){throw Error('不应读取保护段正文');}}};
  for(const content of [[{type:'toolCall',id:'lost'}],[{type:'text',text:'hello'},{type:'toolCall',id:'lost'}]]){
    const existing = {...protectedChain[1],message:{role:'assistant',content}};
    const tail = [{...protectedChain[3],parentId:'lead'},reply];
    assert.ok(!findAnomalies([protectedChain[0],existing,...tail],{keepTurns:1}).some(a=>a.entry===1));
  }
  console.log('PASS 跨轮级联、过期重放、缩小保护范围、乱序分支和跨轮工具结果');
} finally {
  await server.close();
  rmSync(root, { recursive: true });
}
