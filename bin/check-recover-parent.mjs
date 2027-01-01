import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'doctor-recover-parent-'));
const backups = join(root, 'backups');
const sessions = join(root, 'sessions');
mkdirSync(sessions);
process.env.SESSION_DOCTOR_DIR = sessions;
process.env.SESSION_DOCTOR_BACKUP = backups;
const { startServer } = await import('./session-doctor.mjs');
const server = await startServer({ port: 0 });
const base = 'http://127.0.0.1:' + server.port + '/api/';
const stamp = second => '2026-12-28T00:00:0' + second + '.000Z';
const header = { type: 'session', version: 3, id: 'own-session', timestamp: stamp(0), cwd: sessions };
const msg = (id, parentId, time, role, content, extra = {}) =>
  ({ type: 'message', id, parentId, timestamp: stamp(time), message: { role, content, ...extra } });
const first = msg('first', null, 1, 'user', [{ type: 'text', text: 'first' }]);
const missing = msg('missing', 'first', 2, 'assistant', [], { stopReason: 'aborted' });
const next = msg('next', 'missing', 3, 'user', [{ type: 'text', text: 'next' }]);
const last = msg('last', 'next', 4, 'assistant', [{ type: 'text', text: 'reply' }]);
const jsonl = entries => entries.map(o => JSON.stringify(o)).join('\n') + '\n';
const broken = jsonl([header, first, next, last]);
const full = jsonl([header, first, missing, next, last]);
const file = join(sessions, 'sample.jsonl');
const dir = join(backups, '2026-12-28T01-00-00-000Z');
const saved = join(dir, 'sample.jsonl');
writeFileSync(file, broken);
mkdirSync(dir, { recursive: true });
const scan = async () => (await (await fetch(base + 'scan?keepTurns=0')).json()).find(x => x.path === file);
const apply = async (mixed = false) => {
  const anomalies = (await scan()).anomalies;
  const broken = anomalies.filter(x => x.kind === 'broken-link');
  const picks = mixed ? [...broken, ...anomalies.filter(x => x.kind === 'stale-custom')] : broken;
  assert.equal(broken.length, 1);
  assert.equal(picks.length, mixed ? 2 : 1);
  return (await fetch(base + 'apply', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: file, keepTurns: 0, entries: picks }) })).json();
};

try {
  for (const unsafe of [null, jsonl([{ ...header, id: 'other' }, first, missing, next, last]),
    jsonl([header, first, { ...missing, parentId: 'next' }, next, last]),
    jsonl([header, first, { ...missing, message: { ...missing.message, content: [{ type: 'text', text: 'unrelated' }] } }, next, last])]) {
    if (unsafe !== null) writeFileSync(saved, unsafe);
    assert.equal((await scan()).anomalies.some(a => a.kind === "broken-link"), false);
    assert.equal(readFileSync(file, 'utf8'), broken);
  }
  writeFileSync(saved, full);
  const fixed = await apply();
  assert.equal(fixed.ok, true, JSON.stringify(fixed));
  assert.equal(fixed.relinked, 1);
  assert.equal(fixed.restoredParents, 1);
  assert.equal(readFileSync(file, 'utf8'), full);
  assert.equal(readFileSync(join(backups, ...fixed.backup.split('/').slice(-2)), 'utf8'), broken);
  assert.equal((await scan()).anomalies.some(x => x.kind === 'broken-link'), false);
  const states = Array.from({ length: 4 }, (_, i) => ({
    type: 'custom', customType: 'goal-state', id: 'state' + i, parentId: i ? 'state' + (i-1) : 'last',
    timestamp: '2026-12-28T00:00:05.000Z', data: { i }
  }));
  writeFileSync(file, jsonl([header, first, next, last, ...states]));
  const combined = await apply(true);
  assert.equal(combined.ok, true, JSON.stringify(combined));
  assert.equal(combined.restoredParents, 1);
  assert.equal(combined.removed, 1);
  const after = readFileSync(file,'utf8');
  assert.equal(after, jsonl([header, first, missing, next, last, ...states.slice(1).map((s,i)=>i ? s : {...s,parentId:'last'})]));
  assert.equal((await scan()).anomalies.some(a => ['broken-link','stale-custom'].includes(a.kind)), false);
  const state = { type: 'custom', customType: 'goal-state', id: 'goal', parentId: missing.id,
    timestamp: stamp(3), data: { done: false } };
  const suffix = [state, { ...next, parentId: state.id }, last];
  const interrupted = jsonl([header, first, missing]);
  writeFileSync(saved, interrupted); // snapshot predates the first goal checkpoint
  writeFileSync(file, interrupted);
  assert.equal((await scan()).anomalies.some(a => a.entry === 2), false, 'keep interrupted tip');
  const damaged = jsonl([header, first, ...suffix]);
  writeFileSync(file, damaged);
  const result = await apply();
  assert.equal(result.restoredParents, 1, JSON.stringify(result));
  assert.equal(readFileSync(file, 'utf8'), jsonl([header, first, missing, ...suffix]));
  assert.equal((await scan()).anomalies.some(a => a.entry === 2 || a.kind === 'broken-link'), false);
  for (const changed of [{ ...state, customType: 'other' }, { ...state, timestamp: stamp(1) }]) {
    const unsafe = jsonl([header, first, changed, ...suffix.slice(1)]);
    writeFileSync(file, unsafe);
    assert.equal((await scan()).anomalies.some(a => a.kind === "broken-link"), false);
    assert.equal(readFileSync(file, 'utf8'), unsafe);
  }
  // A pending invocation can be followed by a state checkpoint before its result.
  const call = msg('invoke','first',2,'assistant',[{type:'toolCall',id:'unique',name:'codemode',arguments:{}}],{stopReason:'toolUse'});
  const checkpoint = {...state,customType:'codemode-store',parentId:call.id};
  const reply = msg('reply',checkpoint.id,4,'toolResult',[],{toolName:'codemode',toolCallId:'unique'});
  const live = [header,first,call];
  for (const rows of [live,[...live,checkpoint]]) {
    writeFileSync(file,jsonl(rows));
    assert.deepEqual((await scan()).anomalies,[]);
  }
  writeFileSync(saved,jsonl(live));
  for (const rows of [[checkpoint], [checkpoint,{...reply,parentId:'first'}],
    [checkpoint,reply,{...reply,id:'again'}], [checkpoint,{...reply,message:{...reply.message,toolCallId:'other'}}]]) {
    writeFileSync(file,jsonl([header,first,...rows]));
    assert.deepEqual((await scan()).anomalies,[]);
  }
  const lost = jsonl([header,first,checkpoint,reply]);
  writeFileSync(file,lost);
  const picks = (await scan()).anomalies;
  assert.equal(picks.length,1);
  assert.equal(picks[0].kind,'broken-link');
  writeFileSync(saved,jsonl([header,first]));
  assert.deepEqual((await scan()).anomalies,[]);
  const stale = await (await fetch(base+'apply',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({path:file,entries:picks,keepTurns:0})})).json();
  assert.equal(stale.stale,true);
  assert.equal(readFileSync(file,'utf8'),lost);
  writeFileSync(saved,jsonl(live));
  const restored = await apply();
  assert.equal(restored.restoredParents,1,JSON.stringify(restored));
  assert.equal(readFileSync(file,'utf8'),jsonl([...live,checkpoint,reply]));
  assert.deepEqual((await scan()).anomalies,[]);
  // A previous bulk cleanup may already have removed the checkpoint.
  const direct = {...reply,parentId:call.id};
  writeFileSync(file,jsonl([header,first,direct]));
  assert.equal((await apply()).restoredParents,1);
  assert.equal(readFileSync(file,'utf8'),jsonl([...live,direct]));
  for (const changed of [{...direct,message:{...direct.message,toolName:'wrong'}},
    {...direct,message:{...direct.message,toolCallId:'wrong'}}]) {
    writeFileSync(file,jsonl([header,first,changed]));
    assert.deepEqual((await scan()).anomalies,[]);
  }
  const tail = states.map((s,i)=>({...s,customType:'codemode-store',parentId:i?s.parentId:reply.id}));
  const mixed = [header,first,checkpoint,reply,...tail];
  writeFileSync(file,jsonl(mixed));
  const all = (await scan()).anomalies;
  assert.ok(all.some(a=>a.kind==='broken-link'));
  assert.ok(!all.some(a=>a.entry===2 && a.kind==='stale-custom'));
  const batch = await (await fetch(base+'apply',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({path:file,keepTurns:0,entries:all})})).json();
  assert.equal(batch.restoredParents,1,JSON.stringify(batch));
  assert.equal(batch.removed,1);
  assert.equal(batch.partial,false);
  assert.ok(readFileSync(file,'utf8').includes(JSON.stringify(call)));
  assert.ok(!(await scan()).anomalies.some(a=>a.kind==='broken-link'));
  console.log('PASS original interrupted parent restored; missing, foreign, cyclic and nonempty backups rejected');
} finally {
  await server.close();
  rmSync(root, { recursive: true, force: true });
}
