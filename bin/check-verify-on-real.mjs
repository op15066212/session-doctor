#!/usr/bin/env node
// 在真实文件的内存副本和合成反例上核对结构及正文，不写入用户会话。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
const lib = await import("./lib/session-fix.mjs");
const { readSession, findAnomalies, applyClean, applyFold, applyRelink, applyChosen, measure, verify, KIND, DEFAULTS } = lib;

const ROOT = process.env.SESSION_DOCTOR_DIR || path.join(process.env.PI_AGENT_HOME || path.join(os.homedir(), ".pi", "agent"), "sessions");
let fail = 0;
const ok = (name, cond, detail = "") => { console.log((cond ? "OK   " : "FAIL ") + name + (detail ? "  [" + detail + "]" : "")); if (!cond) fail += 1; };

const files = [];
const walk = (dir) => { let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; } for (const d of ents) { const p = path.join(dir, d.name); if (d.isDirectory()) { if (!d.name.startsWith(".") && !["subagent-artifacts", "subagents", "pi-async"].includes(d.name)) walk(p); continue; } if (d.name.endsWith(".jsonl")) files.push(p); } };
walk(ROOT);
if (!files.length) {
  console.log("跳过（rc=2 环境缺失）：没找到会话文件 " + ROOT);
  process.exit(2);
}

let ran = 0, red = 0;
for (const file of files) {
  const { lines, entries } = await readSession(file);
  const raw = findAnomalies(entries, { keepTurns: 0 });
  if (!raw.length) continue;
  const before = measure(lines);
  const chosen = raw;
  const cleanIds = raw.filter((a) => a.kind === KIND.THINKING_SIGNATURE).map((a) => entries[a.entry]?.id).filter((x) => typeof x === "string");
  const rl = applyRelink(lines, entries, chosen);
  const cl = applyClean(rl.lines, entries, chosen);
  // 和实际服务保持一致：折叠只能读取清签名后的新内容。
  const cleanedEntries = lib.parseEntries(cl.lines);
  const fold = applyFold(cl.lines, cleanedEntries, chosen, { ...DEFAULTS, keepTurns: 0 });
  const fe = lib.parseEntries(fold.lines);
  const rm = applyChosen(fold.lines, fe, chosen);
  lib.assertMessageBodiesPreserved(lines, rm.lines);
  const after = measure(rm.lines);
  const v = verify(before, after, { relinked: rl.relinked, compactionRelinkIds: rl.compactionRelinkIds, cleaned: cl.cleaned, cleanIds, usersMerged: rm.usersMerged, asstRemoved: rm.asstRemoved, editsRevoked: rm.editsRevoked, thinkRemoved: rm.thinkRemoved, orphansDropped: rm.orphansDropped });
  const bad = (v.checks || []).filter((c) => !c[1]);
  ran += 1;
  if (bad.length) { red += 1; console.log("     " + path.basename(file).slice(0, 24) + " " + JSON.stringify(bad)); }
}
ok("有异常的会话全选执行后结构判据全过", red === 0, ran + " 个会话，判红 " + red);

// 孤立思考保留；手工破坏样本必须被检出。
const T2 = "2026-11-26T01:00:00.000Z";
const fixture = [
  { type: "message", id: "f0", parentId: null, timestamp: T2, message: { role: "user", content: [{ type: "text", text: "开场" }] } },
  { type: "message", id: "f1", parentId: "f0", timestamp: T2, message: { role: "assistant", content: [{ type: "thinking", thinking: "只有思考，没有正文。" }] } },
];
for (let i = 0; i < 40; i += 1) {
  const u = "fu" + i; const a = "fa" + i;
  const prev = i === 0 ? "f1" : "fa" + (i - 1);
  fixture.push({ type: "message", id: u, parentId: prev, timestamp: T2, message: { role: "user", content: [{ type: "text", text: "问 " + i }] } });
  fixture.push({ type: "message", id: a, parentId: u, timestamp: T2, message: { role: "assistant", content: [{ type: "text", text: "答 " + i }] } });
}
const fLines = fixture.map((x) => JSON.stringify(x));
const fRaw = findAnomalies(fixture, { keepTurns: 0 });
ok('孤立思考不可删', !fRaw.some(a => a.entry === 1 && lib.REMOVABLE.includes(a.kind)));
const fBefore = measure(fLines);
const fChosen = fRaw.map((x) => ({ entry: x.entry, block: x.block, kind: x.kind }));
const fRl = applyRelink(fLines, fixture, fChosen);
const fCl = applyClean(fRl.lines, fixture, fChosen);
const fFold = applyFold(fCl.lines, lib.parseEntries(fCl.lines), fChosen, DEFAULTS);
const fFe = lib.parseEntries(fFold.lines);
const fRm = applyChosen(fFold.lines, fFe, fChosen);
const fAfter = measure(fRm.lines);
ok('孤立思考保留', fAfter.thinkBlocks === 1 && fRm.lines[1] === fLines[1]);
const damaged = measure(fLines.filter((_,i)=>i!==1));
ok('漏掉思考块时判据会红', verify(fBefore, damaged).checks.some(c=>!c[1] && /thinking 块数/.test(c[0])));

{
  const snapshots = Array.from({ length: 5 }, (_, i) => ({
    type: 'custom', customType: 'goal-state', id: 's' + i,
    parentId: i ? 's' + (i - 1) : null, data: { count: i },
  }));
  const entries = [...snapshots, { type: 'compaction', id: 'c', parentId: 's4', firstKeptEntryId: 's0', summary: 'test' }];
  const lines = entries.map(e => JSON.stringify(e));
  const stale = findAnomalies(entries, { keepTurns: 0 }).filter(a => a.kind === KIND.STALE_CUSTOM);
  ok('扫描保留压缩起点和最近三条，只列出中间旧快照', stale.length === 1 && stale[0].entry === 1);
  const chosen = [0, 1].map(entry => ({ entry, block: null, kind: KIND.STALE_CUSTOM }));
  const result = lib.applyRemoval(lines, entries, chosen);
  const kept = result.lines.map(line => JSON.parse(line));
  ok('强制选中起点也不能删，普通快照仍可接链', result.removed === 1 && kept[0].id === 's0'
    && kept[1].parentId === 's0' && measure(result.lines).compactionOrphan === 0);
}
{
  const user = (id, parentId) => ({ type: 'message', id, parentId, message: { role: 'user', content: [{ type: 'text', text: id.repeat(2500) }] } });
  const prefix = [user('a', null), user('b', 'a')];
  const tail = [user('d', 'b'), { type: 'compaction', id: 'z', parentId: 'd', firstKeptEntryId: 'b' }];
  const lines = prefix.map(e => JSON.stringify(e));
  const all = [...prefix, ...tail];
  const chosen = findAnomalies(all, { keepTurns: 1, minBytes: 2048 });
  const folded = applyFold(lines, prefix, chosen, { ...DEFAULTS, keepTurns: 1, minBytes: 2048 });
  const result = applyChosen(folded.lines, lib.parseEntries(folded.lines), chosen, tail);
  const after = measure([...result.lines, ...tail.map(e => JSON.stringify(e))]);
  ok('长正文和提问分别保留，压缩仍能找到起点', folded.folded === 0 && result.usersMerged === 0 && result.lines.every((line,i)=>line===lines[i])
    && after.idSet.has('b') && after.compactionOrphan === 0 && after.unreachable === 0);
  const empty = { type: 'message', id: 'x', parentId: 'a', message: { role: 'assistant', content: [] } };
  const chain = [user('a', null), empty, user('b', 'x')];
  const selected = [{ kind: KIND.ZERO_TOKEN, entry: 1, block: null }];
  const merged = applyChosen(chain.map(e => JSON.stringify(e)), chain, selected);
  ok('保留两次提问之间的空回复，不合并用户消息', merged.usersMerged === 0 && merged.lines.length === 3
    && merged.lines.every((line,i) => line === JSON.stringify(chain[i])));
}
{
  const users = ['a', 'b'].map((id, i) => ({ type: 'message', id, parentId: i ? 's0' : null,
    message: { role: 'user', content: [{ type: 'text', text: id }] } }));
  const snapshots = Array.from({length: 4}, (_, i) => ({ type: 'custom', customType: 'goal-state',
    id: 's' + i, parentId: i === 0 ? 'a' : i === 1 ? 'c' : 's' + (i - 1) }));
  const entries = [users[0], snapshots[0], users[1], {type: 'compaction', id: 'c', parentId: 'b', firstKeptEntryId: 'b'}, ...snapshots.slice(1)];
  const chosen = [{entry: 1, block: null, kind: KIND.STALE_CUSTOM}];
  const rm = applyChosen(entries.map(e => JSON.stringify(e)), entries, chosen);
  ok('压缩起点之前的连接点在扫描和强制执行中均保留', rm.removed === 0 && rm.usersMerged === 0
    && !findAnomalies(entries, {keepTurns: 0}).some(a => a.entry === 1 && a.kind === KIND.STALE_CUSTOM));
}
{
  const summary = (id, parentId) => ({ type: 'compaction', id, parentId, firstKeptEntryId: id, summary: '正文'.repeat(8000) });
  const old = summary('old', null), newer = summary('new', 'old');
  const side = { type: 'message', id: 'b', parentId: 'old', message: { role: 'user', content: 'side' } };
  const selected = [{ entry: 0, kind: KIND.SUMMARY, block: -1 }];
  for (const entries of [[old], [old, newer], [old, newer, side], [old, newer, side, summary('b2', 'b')]]) {
    const expected = Number(entries.length % 2 === 0);
    const hits = findAnomalies(entries, {keepTurns: 0}).filter(a => a.block === -1);
    const lines = entries.map(e => JSON.stringify(e));
    const result = applyFold(lines, entries, selected);
    ok('各分支最新摘要保留，扫描和强选一致 ' + entries.length, hits.length === expected && result.folded === expected
      && result.bytes === Buffer.byteLength(lines[0]) - Buffer.byteLength(result.lines[0]));
  }
  ok('保护段内另有分支时保留起点', !findAnomalies([old,newer,side], {keepTurns:1}).some(a=>a.block===-1));
}
console.log(fail === 0 ? 'RESULT=PASS' : 'RESULT=FAIL ' + fail);
process.exit(fail === 0 ? 0 : 1);