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
const apply = async () => {
  const picks = (await scan()).anomalies.filter(x => x.kind === 'broken-link');
  assert.equal(picks.length, 1);
  return (await fetch(base + 'apply', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: file, keepTurns: 0, entries: picks }) })).json();
};

try {
  for (const unsafe of [null, jsonl([{ ...header, id: 'other' }, first, missing, next, last]),
    jsonl([header, first, { ...missing, parentId: 'next' }, next, last]),
    jsonl([header, first, { ...missing, message: { ...missing.message, content: [{ type: 'text', text: 'unrelated' }] } }, next, last])]) {
    if (unsafe !== null) writeFileSync(saved, unsafe);
    const result = await apply();
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(readFileSync(file, 'utf8'), broken);
  }
  writeFileSync(saved, full);
  const fixed = await apply();
  assert.equal(fixed.ok, true, JSON.stringify(fixed));
  assert.equal(fixed.relinked, 1);
  assert.equal(fixed.restoredParents, 1);
  assert.equal(readFileSync(file, 'utf8'), full);
  assert.equal(readFileSync(join(backups, fixed.backup), 'utf8'), broken);
  assert.equal((await scan()).anomalies.some(x => x.kind === 'broken-link'), false);
  console.log('PASS original interrupted parent restored; missing, foreign, cyclic and nonempty backups rejected');
} finally {
  await server.close();
  rmSync(root, { recursive: true, force: true });
}
