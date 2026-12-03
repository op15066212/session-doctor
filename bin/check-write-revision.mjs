import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sessionFileRevision, writeWithBackup } from './lib/session-fix.mjs';

const root = mkdtempSync(join(tmpdir(), 'doctor-revision-'));
const file = join(root, 'session.jsonl');
try {
  writeFileSync(file, 'old\n');
  assert.throws(() => writeWithBackup(file, ['new'], join(root, 'race'), sessionFileRevision(file), () => {
    appendFileSync(file, 'appended\n');
  }), { code: 'SESSION_CHANGED' });
  assert.equal(readFileSync(file, 'utf8'), 'old\nappended\n');
  const { backup } = writeWithBackup(file, ['new'], join(root, 'verified'), sessionFileRevision(file));
  assert.equal(readFileSync(backup, 'utf8'), 'old\nappended\n');
  assert.equal(readFileSync(file, 'utf8'), 'new\n');
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log('RESULT=PASS');
