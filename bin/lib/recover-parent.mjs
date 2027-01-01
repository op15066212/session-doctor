import { lstatSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { sessionLines } from './session-fix.mjs';

const MAX_BYTES = 512 * 1024 * 1024;

// Only recover a verbatim empty interrupted assistant from this session's own
// snapshots. It can separate two user turns without inventing a reply.
export async function recoverInterruptedParent(file, backupRoot, lines, entries, index) {
  const child = entries[index];
  const header = entries[0];
  const supported = (child?.type === 'message' && child.message?.role === 'user') ||
    (child?.type === 'custom' && child.customType === 'goal-state');
  if (header?.type !== 'session' || !header.id || !supported ||
      typeof child.id !== 'string' || !child.id ||
      typeof child.parentId !== 'string' || !child.parentId) return null;
  const missing = child.parentId;
  const ids = new Map();
  for (const [position, entry] of entries.entries()) {
    if (typeof entry?.id !== 'string') continue;
    ids.set(entry.id, ids.has(entry.id) ? -1 : position);
  }
  if (ids.has(missing) || ids.get(child.id) !== index) return null;
  // Do not also repair a branch the user did not select.
  if (entries.filter(entry => entry?.parentId === missing).length !== 1) return null;
  const pivot = Date.parse(child.timestamp);
  if (!Number.isFinite(pivot)) return null;

  let dirs;
  try {
    if (lstatSync(backupRoot).isSymbolicLink()) return null;
    dirs = readdirSync(backupRoot, { withFileTypes: true })
      .filter(d => d.isDirectory() && /^\d{4}-\d{2}-\d{2}T[\d-]+Z$/.test(d.name))
      .map(d => d.name)
      .sort((a, b) => {
        // The closest snapshot to the interrupted turn is useful even when many
        // more recent repairs have backed up only the already broken history.
        const timeOf = name => Date.parse(name.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d+)Z$/, 'T$1:$2:$3.$4Z'));
        return Math.abs(timeOf(a) - pivot) - Math.abs(timeOf(b) - pivot) || a.localeCompare(b);
      });
  } catch { return null; }

  let recovered, used = 0;
  for (const dir of dirs.slice(0, 30)) {
    const candidate = join(backupRoot, dir, basename(file));
    let s;
    try { s = lstatSync(candidate); } catch { continue; }
    if (!s.isFile() || s.isSymbolicLink()) continue;
    used += s.size;
    if (used > MAX_BYTES) break;
    let first = true, hit, prev, found = false;
    try {
      for await (const line of sessionLines(candidate, s.size)) {
        if (first) {
          first = false;
          if (!isDeepStrictEqual(JSON.parse(line), header)) break;
        }
        if (!line.includes(missing)) continue;
        const entry = JSON.parse(line);
        if (entry?.id !== missing) continue;
        if (hit) return null;
        hit = entry;
        prev = line;
        found = true;
      }
    } catch { continue; }
    if (!found) continue;
    const m = hit.message;
    const ancestor = ids.get(hit.parentId);
    if (hit.type !== 'message' || m?.role !== 'assistant' ||
        !['aborted', 'error'].includes(m.stopReason) ||
        !Array.isArray(m.content) || m.content.length !== 0 ||
        ['content', 'text', 'role'].some(k => k in hit) || 'text' in m ||
        !(ancestor > 0 && ancestor < index) ||
        !(Date.parse(entries[ancestor].timestamp) <= Date.parse(hit.timestamp)
          && Date.parse(hit.timestamp) <= Date.parse(child.timestamp))) return null;
    // The predecessor must be in the current prefix, not on a future/cyclic chain.
    const walked = new Set([missing, child.id]);
    for (let id = hit.parentId; id != null; ) {
      if (walked.has(id) || !(ids.get(id) > 0 && ids.get(id) < index)) return null;
      walked.add(id);
      id = entries[ids.get(id)].parentId;
    }
    if (recovered && recovered.line !== prev) return null;
    recovered = { line: prev, index };
  }
  if (!recovered) return null;
  return [...lines.slice(0, index), recovered.line, ...lines.slice(index)];
}
