#!/usr/bin/env node
// 判据：在真实会话的副本上，把「全选并执行」走一遍，结构判据必须全过。
// 服务的真实事故（2026-11-26）：一个会话被拒写盘，理由是「thinking 块数不变 1103 → 1102」。
// 差 1 的原因是「孤立思考」—— 删这类整条消息必然少一个块，那是设计好的删除。
// 判据写成 === 不变，就把合法删除判红，于是那个文件永远清不掉。
// 正确口径：块数下降量 == 被删条目里带的块数。这条判据验的就是这个口径。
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
  const after = measure(rm.lines);
  const v = verify(before, after, { relinked: rl.relinked, compactionRelinkIds: rl.compactionRelinkIds, cleaned: cl.cleaned, cleanIds, usersMerged: rm.usersMerged, asstRemoved: rm.asstRemoved, editsRevoked: rm.editsRevoked, thinkRemoved: rm.thinkRemoved, orphansDropped: rm.orphansDropped });
  const bad = (v.checks || []).filter((c) => !c[1]);
  ran += 1;
  if (bad.length) { red += 1; console.log("     " + path.basename(file).slice(0, 24) + " " + JSON.stringify(bad)); }
}
ok("有异常的会话全选执行后结构判据全过", red === 0, ran + " 个会话，判红 " + red);

// 事故样本：把 thinkRemoved 故意漏传，判据必须红。
// 不传就等于回到旧口径（=== 块数不变），而它正是拒绝写盘的那条。
//
// 样本**自己造**，不扫盘（2026-11-26 改）：原先靠「盘上恰好有个带孤立思考的会话」，
// 而人一旦把那些会话清完，坏样本就找不到对象、判据变红 —— 红的是判据自己的依赖。
// 造一条最小会话：一条只有 thought 的 assistant（孤立思考）+ 一轮正常问答把它推出 keepTurns。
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
ok("自造样本里有孤立思考", fRaw.some((x) => x.kind === KIND.THINKING_ONLY), fRaw.filter((x) => x.kind === KIND.THINKING_ONLY).length + " 条");
const fBefore = measure(fLines);
const fChosen = fRaw.map((x) => ({ entry: x.entry, block: x.block, kind: x.kind }));
const fRl = applyRelink(fLines, fixture, fChosen);
const fCl = applyClean(fRl.lines, fixture, fChosen);
const fFold = applyFold(fCl.lines, lib.parseEntries(fCl.lines), fChosen, DEFAULTS);
const fFe = lib.parseEntries(fFold.lines);
const fRm = applyChosen(fFold.lines, fFe, fChosen);
const fAfter = measure(fRm.lines);
// 漏传 thinkRemoved：回到旧口径，这条必须红。
const fV = verify(fBefore, fAfter, { relinked: fRl.relinked, cleaned: fCl.cleaned, usersMerged: fRm.usersMerged, asstRemoved: fRm.asstRemoved, editsRevoked: fRm.editsRevoked });
const caught = (fV.checks || []).filter((c) => !c[1] && /thinking 块数/.test(c[0])).length;
ok("事故样本：漏传 thinkRemoved 时判据会红", caught === 1, "红 " + caught + " 条，块数 " + fBefore.thinkBlocks + " → " + fAfter.thinkBlocks);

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
  ok('折叠正文不合并旧提问，跳过段与压缩仍能找到起点', folded.folded > 0 && result.usersMerged === 0
    && after.idSet.has('b') && after.compactionOrphan === 0 && after.unreachable === 0);
  const empty = { type: 'message', id: 'x', parentId: 'a', message: { role: 'assistant', content: [] } };
  const chain = [user('a', null), empty, user('b', 'x')];
  const selected = [{ kind: KIND.ZERO_TOKEN, entry: 1, block: null }];
  const merged = applyChosen(chain.map(e => JSON.stringify(e)), chain, selected);
  ok('移除空回复产生的新相邻提问仍合并', merged.usersMerged === 1 && merged.lines.length === 1
    && JSON.parse(merged.lines[0]).message.content.length === 2);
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
  const selected = [{ entry: 0, kind: KIND.BIG_TEXT, block: -1 }];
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