#!/usr/bin/env node
// 判据：会话医生只扫 pi 会话，不扫子代理运行记录。
// 服务的真实事故（2026-11-26）：subagent-artifacts/*_transcript.jsonl 被当成会话扫进来，
// 报出「思考签名」，执行时 applyClean 按 id 找不到目标（cleaned=0），删除那一步却按下标删了它 ——
// 结构判据因此变红、拒绝写盘；界面显示「清签名条数 32 → 0，清 0」，人看不懂为什么。
import { renameSync, utimesSync, mkdirSync, writeFileSync, rmSync, readFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { strictEqual } from 'node:assert';
import { spawn } from "node:child_process";
import { DEFAULT_KEEP_TURNS, savedKeepTurns } from './session-doctor/turns.js';
for (const raw of [null, '', ' ', '0x0', '0e0', '-1', '1.5', '1001', 'NaN']) {
  strictEqual(savedKeepTurns(raw), DEFAULT_KEEP_TURNS, '非法设置必须回退：' + raw);
}
strictEqual(DEFAULT_KEEP_TURNS, 3);
for (const n of [0, 1, 30, 1000]) strictEqual(savedKeepTurns(String(n)), n);

const DIR = mkdtempSync(join(tmpdir(), "session-doctor-scope-"));
mkdirSync(join(DIR, 'proj-a', 'subagent-artifacts'), { recursive: true });

// 一份真会话（有 id / parentId / type）
writeFileSync(join(DIR, 'proj-a', 's1.jsonl'), JSON.stringify({ type: 'message', id: 'a1', parentId: null, timestamp: '2026-11-26T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: '真的会话' }] } }) + '\n');
// 一份子代理记录（无 id、无 type、字段是 recordType/role/text）
writeFileSync(join(DIR, 'proj-a', 'subagent-artifacts', 'x_transcript.jsonl'), JSON.stringify({ version: 1, recordType: 'message', role: 'assistant', text: '子代理输出', timestamp: '2026-11-26T00:00:01.000Z' }) + '\n');

process.env.SESSION_DOCTOR_DIR = DIR;
process.env.SESSION_DOCTOR_BACKUP = join(DIR, 'backups');
const { startServer } = await import('./session-doctor.mjs');
const server = await startServer({ port: 7795 });

let fail = 0;
const ok = (name, cond, detail) => { console.log((cond ? 'OK   ' : 'FAIL ') + name + (detail ? '  [' + detail + ']' : '')); if (!cond) fail += 1; };

const childCode = `import { startServer } from "./bin/session-doctor.mjs"; try { const child = await startServer({ port: ${server.port} }); console.log(JSON.stringify({ reused: child.reused, dir: child.info?.dir })); if (!child.reused) await child.close(); } catch (error) { console.error(error.message); process.exitCode = 2; }`;
const childRun = (envDir, backupDir = join(envDir, "backups")) => new Promise(resolveRun => {
  const child = spawn(process.execPath, ["--input-type=module", "-e", childCode], {
    cwd: process.cwd(), encoding: "utf8",
    env: { ...process.env, SESSION_DOCTOR_DIR: envDir, SESSION_DOCTOR_BACKUP: backupDir },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "", stderr = "", timer;
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  child.once("error", error => { clearTimeout(timer); resolveRun({ status: null, stdout, stderr: stderr + error.message }); });
  child.once("close", status => { clearTimeout(timer); resolveRun({ status, stdout, stderr }); });
  timer = setTimeout(() => child.kill(), 2500);
});
const same = await childRun(DIR);
const different = await childRun(join(DIR, "other-session-root"));
const backupDifferent = await childRun(DIR, join(DIR, "other-backup-root"));
ok("仅备份目录不同也拒绝复用", backupDifferent.status === 2 && backupDifferent.stderr.includes("不同或无法确认的会话/备份目录"));
ok("相同目录可以复用运行实例", same.status === 0 && JSON.parse(same.stdout || "{}").reused === true, JSON.stringify({ status: same.status, error: same.stderr }));
ok("不同目录拒绝复用并提示配置冲突", different.status === 2 && different.stderr.includes("不同或无法确认的会话/备份目录"), JSON.stringify({ status: different.status, error: different.stderr }));
ok("拒绝不影响原服务和原扫描范围", (await (await fetch("http://127.0.0.1:" + server.port + "/api/scan")).json()).some(f => f.name === "s1.jsonl"));
try {
  const res = await fetch('http://127.0.0.1:' + server.port + '/api/scan');
  const data = await res.json();
  const names = data.map((f) => f.name);
  ok('扫到真会话', names.some((n) => n === 's1.jsonl'), names.join(',') || '空');
  ok('不扫子代理记录', !names.some((n) => n.includes('transcript')), names.join(',') || '空');
  ok('文件数 = 1', data.length === 1, String(data.length));
  if (server.reused) throw Error('需要独立测试服务');
  const path = join(DIR, 'proj-a', 'turns.jsonl');
  const rows = [];
  for (let i = 0; i < 5; i++) {
    for (const role of ['user', 'assistant']) {
      const id = 'e' + rows.length;
      const parentId = rows.length ? 'e' + (rows.length - 1) : null;
      const text = role === 'user' ? '问' + i : '答' + i + 'a'.repeat(50000);
      const content = [{type:'text',text}];
      if (role === 'assistant') content.push({ type:'image', data:'YWJj', mimeType:'image/png' });
      rows.push(JSON.stringify({type:'message',id,parentId,message:{role,content}}));
    }
  }
  const original = rows.join('\n') + '\n';
  writeFileSync(path, original);
  const base = 'http://127.0.0.1:' + server.port + '/api/';
  async function scan(query) {
    const files = await (await fetch(base + 'scan' + query)).json();
    return files.find(f => f.name === 'turns.jsonl');
  }
  const fixed = new Date(1700000000000);
  utimesSync(path, fixed, fixed);
  const [file, parallel] = await Promise.all([scan(''),scan('')]);
  strictEqual(file.snapshot, parallel.snapshot);
  const swap = text => {
    writeFileSync(path+'.tmp', text);
    utimesSync(path+'.tmp', fixed, fixed);
    renameSync(path+'.tmp', path);
  };
  swap(original.replace('答0','新0'));
  ok('同长度同时间替换仍会重扫',JSON.stringify((await scan('')).snapshot)!==JSON.stringify(file.snapshot));
  swap(original);
  const all = await scan('?keepTurns=0');
  const one = await scan('?keepTurns=1');
  ok('默认、全量、跳一轮分别扫描 2、5、4 项', [file,all,one].map(f => f.slim.length).join() === '2,5,4');
  const apply = async entries => (await fetch(base+'apply', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path,snapshot:file.snapshot,entries})})).json();
  const fake = await apply([{aggregate:true, kind:file.slim[0].kind, anomalyId:'old-group'}]);
  ok('失效的整组选择不能扩展到新成员',fake.stale && readFileSync(path,'utf8')===original);
  const stale = await apply([all.slim.at(-1)]);
  ok('跳过区选择已失效', stale.stale && readFileSync(path,'utf8') === original);
  const result = await apply(file.slim);
  const after = readFileSync(path,'utf8').trimEnd().split('\n');
  ok('只摘前两轮图片，所有正文和后三轮记录原样保留', result.ok && result.stripped === 2 && after.length === rows.length &&
    rows.every((line,i) => i >= 4 ? line === after[i] : JSON.parse(line).message.content[0].text === JSON.parse(after[i]).message.content[0].text), result.reason);
} finally {
  if (!server.reused) await server.close();
  rmSync(DIR, { recursive: true, force: true });
}
  const { findAnomalies } = await import('./lib/session-fix.mjs');
  const recent = { role: 'assistant', get content() { throw Error('检查了跳过区'); } };
  const turn = [{ message: { role: 'user' } }, { message: recent }, { message: recent }];
  ok('索引前跳过 3 个大轮', findAnomalies(Array.from({ length: 3 }, () => turn).flat()).length === 0);
console.log(fail === 0 ? 'RESULT=PASS' : 'RESULT=FAIL ' + fail);
process.exit(fail === 0 ? 0 : 1);