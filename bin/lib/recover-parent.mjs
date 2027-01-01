import { lstatSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { deadCallShell, sessionLines } from './session-fix.mjs';

const MAX_BYTES = 1024 * 1024 * 1024;

const directResult = e => e?.type === 'message' && e.message?.role === 'toolResult';
const checkpoint = e => e?.type === 'custom' && e.customType === 'codemode-store';

// A checkpoint alone proves no call. Require one matching result on this branch.
function confirmedCall(entries, index, hit) {
  const child = entries[index];
  const direct = directResult(child);
  if ((!direct && !checkpoint(child)) ||
      hit.message?.stopReason !== 'toolUse' || !deadCallShell(hit) ||
      hit.message.content.length !== 1 || entries[index-1]?.id !== hit.parentId) return false;
  const call = hit.message.content[0];
  if (!call.id || call.name !== 'codemode') return false;
  let result;
  for (const e of entries) {
    const m = e?.message;
    if (Array.isArray(m?.content) && m.content.some(b=>b?.type === 'toolCall' && b.id === call.id)) return false;
    if (m?.role !== 'toolResult' || m.toolCallId !== call.id) continue;
    if (result || e.type !== 'message' || m.toolName !== call.name || e.parentId !== (direct ? hit.id : child.id) ||
        !(Date.parse(e.timestamp) >= Date.parse(child.timestamp))) return false;
    result = e;
  }
  return !!result && entries[direct ? index : index+1] === result;
}

export async function originalParent(file, backupRoot, entries, index) {
  const child = entries[index];
  const header = entries[0];
  const supported = directResult(child) || checkpoint(child) || (child?.type === 'message' && child.message?.role === 'user') ||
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

  let recovered, used = 0, files = 0;
  for (const dir of dirs) {
    const candidate = join(backupRoot, dir, basename(file));
    let s;
    try { s = lstatSync(candidate); } catch { continue; }
    if (!s.isFile() || s.isSymbolicLink()) continue;
    used += s.size;
    if (++files > 30 || used > MAX_BYTES) throw new Error('备份核验超出预算，未完成扫描');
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
    } catch { return null; }
    if (!found) continue;
    const m = hit.message;
    const ancestor = ids.get(hit.parentId);
    const tool = confirmedCall(entries, index, hit);
    const empty = !directResult(child) && !checkpoint(child) && ['aborted','error'].includes(m?.stopReason) && Array.isArray(m.content) && !m.content.length;
    if (hit.type !== 'message' || m?.role !== 'assistant' ||
        (!empty && !tool) ||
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
    recovered = { line: prev, tool, id: createHash('sha256').update(prev).digest('hex') };
  }
  return recovered ?? null;
}
