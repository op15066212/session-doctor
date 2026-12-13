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
} finally {
  await server.close();
  rmSync(root, { recursive: true });
}
