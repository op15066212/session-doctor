#!/usr/bin/env node
// 判据：执行结果的**每一个动作都要有数**，一个都不许沉默。
// 事故（2026-11-26）：折了 20 张超限图片、链上 40 → 20，返回里没有 folded 字段，
// 界面上那行写「完成 … 无变化」—— 那是关于一次真实改动的假话。
// 判的是「返回对象的键」而不是某次具体输出：漏字段与「这次没折」在输出上长得一样。
import { applyFold, applyClean, applyRelink, applyRemoval, applyChosen, findAnomalies, measure, verify, KIND, DEFAULTS } from "./lib/session-fix.mjs";

import { canExecute } from "./session-doctor/kinds.js";

let fail = 0;
const ok = (name, cond, detail = "") => { console.log((cond ? "OK   " : "FAIL ") + name + (detail ? "  [" + detail + "]" : "")); if (!cond) fail += 1; };
import { afterApplyScan, PHASE } from './session-doctor/store.js';
const scanError = { phase: PHASE.ERROR, error: '扫描失败', warn: '' };
const kept = { ...scanError, ...afterApplyScan(scanError, 1) };
ok('执行有缺口也不得覆盖复扫失败', kept.phase === PHASE.ERROR && kept.error === scanError.error);
const limited = { phase: PHASE.IDLE, warn: '还有 2 份未扫描' };
const merged = afterApplyScan(limited, 1, ["部分操作未完成"]).warn;
ok('同时提示范围限制与部分失败', merged.includes(limited.warn) && merged.includes('1 项') && merged.includes('部分操作未完成') && !merged.includes('拒绝写盘') && !merged.includes('其余已完成'));
ok('没有失败不改复扫结果', !Object.keys(afterApplyScan(limited, 0)).length);

const noCandidateCompaction = { kind: "broken-compaction", repairCandidateId: null };
const ordinaryBrokenLink = { kind: "broken-link" };
const candidateCompaction = { kind: "broken-compaction", repairCandidateId: "parent" };
ok("无候选压缩断链不可执行", !canExecute(noCandidateCompaction));
ok("普通断链需要原备份凭证", !canExecute(ordinaryBrokenLink) && canExecute({...ordinaryBrokenLink,repairCandidateId:"proof"}));
ok("有候选压缩断链可执行", canExecute(candidateCompaction));

const T = "2026-11-26T01:00:00.000Z";
const lines = [JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: T, message: { role: "assistant", api: "openai-completions", provider: "test", model: "qwen", content: [{ type: "text", text: "x".repeat(40000) }] } })];
const entries = lines.map((l) => JSON.parse(l));

// 正文折叠禁止：调用不再改动原文。
const fold = applyFold(lines, entries, [{ entry: 0, block: 0, kind: KIND.BIG_TEXT }], DEFAULTS);
ok("applyFold 拒绝折叠正文", fold.folded === 0 && fold.lines[0] === lines[0], "folded=" + fold.folded);

// ② 清签名报 cleaned / seen / missing
const sigLines = [JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: T, message: { role: "assistant", api: "openai-completions", provider: "test", model: "qwen", content: [{ type: "thinking", thinking: "思考", thinkingSignature: "s" }] } })];
const cl = applyClean(sigLines, sigLines.map((l) => JSON.parse(l)), [{ entry: 0, block: 0, kind: KIND.THINKING_SIGNATURE }]);
ok("applyClean 报 cleaned/seen/missing", cl.cleaned === 1 && cl.seen === 1 && cl.missing === 0, JSON.stringify({ cleaned: cl.cleaned, seen: cl.seen, missing: cl.missing }));

// ③ 接链报 relinked / skipped
const broken = [JSON.stringify({ type: "message", id: "m1", parentId: "gone", timestamp: T, message: { role: "user", content: [{ type: "text", text: "x" }] } })];
const rl = applyRelink(broken, broken.map((l) => JSON.parse(l)), [{ entry: 0, block: null, kind: KIND.BROKEN_LINK }]);
ok("applyRelink 报 relinked/skipped 和原因", typeof rl.relinked === "number" && typeof rl.skipped === "number" && rl.skipReasons?.length === 1 && rl.skipReasons[0].reason.includes("未猜测"), JSON.stringify({ relinked: rl.relinked, skipped: rl.skipped, reasons: rl.skipReasons }));

const ui = (await import("node:fs")).readFileSync(new URL("./session-doctor/app.js", import.meta.url), "utf8");
const components = (await import("node:fs")).readFileSync(new URL("./session-doctor/components.js", import.meta.url), "utf8");
ok("执行日志区分接链成功、跳过和逐项原因", ui.includes("接链成功 ") && ui.includes("接链跳过 ") && ui.includes("relinkSkipReasons") && ui.includes("x.reason"));
ok("全选计数包含全部异常", components.includes("const allCount = anomalies.reduce") && components.includes("const allPicked = anomalies.reduce"));
ok("全选只计可执行项", components.includes("const anomalies = visibleAnomalies(state).filter(canExecute)") && components.includes("onToggleAll()"));

ok("候选 ID 从勾选请求透传到服务端", (await import("node:fs")).readFileSync(new URL("./session-doctor/store.js", import.meta.url), "utf8").includes("repairCandidateId") && (await import("node:fs")).readFileSync(new URL("./session-doctor.mjs", import.meta.url), "utf8").includes("repairCandidateId"));
const repairLines = [
  JSON.stringify({ type: "message", id: "parent", parentId: null, timestamp: "2026-11-26T00:00:00.000Z", message: { role: "user", content: [] } }),
  JSON.stringify({ type: "compaction", id: "compact", parentId: "parent", firstKeptEntryIndex: 0, timestamp: T, summary: "summary" }),
];
const repairEntries = repairLines.map((line) => JSON.parse(line));
const repairOk = applyRelink(repairLines, repairEntries, [{ entry: 1, block: null, kind: KIND.REPAIRABLE_COMPACTION, repairCandidateId: "parent" }]);
ok("可信候选可修复 compaction 指针", repairOk.relinked === 1 && JSON.parse(repairOk.lines[1]).firstKeptEntryId === "parent");
const repairBad = applyRelink(repairLines, repairEntries, [{ entry: 1, block: null, kind: KIND.REPAIRABLE_COMPACTION, repairCandidateId: "missing" }]);
ok("不在父链的候选拒绝修改并计数", repairBad.skipped === 1 && repairBad.relinked === 0 && repairBad.lines[1] === repairLines[1]);
const verifyBefore = measure(repairLines);
const verifyAfter = measure(repairOk.lines);
const verifyArgs = { relinked: repairOk.relinked, compactionRelinkIds: repairOk.compactionRelinkIds };
ok("compaction 修复通过结构 verifier", verify(verifyBefore, verifyAfter, verifyArgs).ok);
const unchangedCompaction = verify(verifyBefore, verifyBefore, { relinked: 1, compactionRelinkIds: ["compact"] });
ok("compaction 指针未改变时 verifier 拒绝", !unchangedCompaction.ok);
const repeatedRows = [
  { type: "message", id: "keep", parentId: null, message: { role: "user", content: "保留" } },
  { type: "compaction", id: "c1", parentId: "keep", firstKeptEntryId: "keep" },
  { type: "message", id: "after-c1", parentId: "c1", message: { role: "user", content: "后续" } },
  { type: "compaction", id: "c2", parentId: "after-c1", firstKeptEntryId: "lost", firstKeptEntryIndex: -1 },
];
const repeatedLines = repeatedRows.map((e) => JSON.stringify(e));
const repeatedAnomaly = findAnomalies(repeatedRows, { keepTurns: 0 }).find((a) => a.entry === 3);
const repeatedRepair = applyRelink(repeatedLines, repeatedRows, repeatedAnomaly ? [{ ...repeatedAnomaly }] : []);
ok("扫描候选实际驱动重复 compaction 接链", repeatedAnomaly?.repairCandidateId === "keep" && repeatedRepair.relinked === 1 && JSON.parse(repeatedRepair.lines[3]).firstKeptEntryId === "keep", JSON.stringify({ anomaly: repeatedAnomaly, relinked: repeatedRepair.relinked }));

const protectedRows = [
  { type: "message", id: "keep-parent", parentId: null, message: { role: "user", content: [{ type: "text", text: "kept" }] } },
  { type: "message", id: "zero-bridge", parentId: "keep-parent", message: { role: "assistant", content: [], usage: { totalTokens: 0 } } },
  { type: "message", id: "compact-parent", parentId: null, message: { role: "user", content: [{ type: "text", text: "compact" }] } },
  { type: "compaction", id: "compact", parentId: "compact-parent", firstKeptEntryId: "zero-bridge" },
];
const protectedLines = protectedRows.map((e) => JSON.stringify(e));
const reported = findAnomalies(protectedRows, { keepTurns: 0 });
ok("compaction 保留链零 token 不再报可删", !reported.some((a) => a.kind === KIND.ZERO_TOKEN && a.entry === 1));
const forced = applyRemoval(protectedLines, protectedRows, [{ entry: 1, block: null, kind: KIND.ZERO_TOKEN }]);
const forcedRows = forced.lines.map((line) => JSON.parse(line));
ok("旧界面删除选择也不能删 compaction 保留链", forcedRows.some((e) => e.id === "zero-bridge"));
const whitespaceProtectedRows = [
  { type: "message", id: "ws-kept", parentId: null, message: { role: "assistant", content: [{ type: "text", text: " " }] } },
  { type: "compaction", id: "ws-compact", parentId: "ws-kept", firstKeptEntryId: "ws-kept" },
];
const whitespaceAnomalies = findAnomalies(whitespaceProtectedRows, { keepTurns: 0 });
ok("compaction 保留链空白正文不再报告为可删", !whitespaceAnomalies.some((a) => a.kind === "whitespace-only" && a.entry === 0));
const whitespaceForced = applyRemoval(whitespaceProtectedRows.map((e) => JSON.stringify(e)), whitespaceProtectedRows, [{ entry: 0, block: null, kind: "whitespace-only" }]);
ok("旧客户端空白正文删除请求保留 compaction 起点", whitespaceForced.lines.some((line) => JSON.parse(line).id === "ws-kept"));


const protectedSystem = [
  { type: "message", id: "system-kept", parentId: null, message: { role: "system", content: [{ type: "text", text: "same prompt" }] } },
  { type: "message", id: "system-later", parentId: null, message: { role: "system", content: [{ type: "text", text: "same prompt" }] } },
  { type: "compaction", id: "compact-system", parentId: null, firstKeptEntryId: "system-kept" },
];
const protectedSystemLines = protectedSystem.map((e) => JSON.stringify(e));
const systemAnomalies = findAnomalies(protectedSystem, { keepTurns: 0 });
ok("firstKept 保留的重复 system 不报告为可删", !systemAnomalies.some((a) => a.kind === KIND.DUP_SYSTEM && protectedSystem[a.entry]?.id === "system-kept"));
const staleSystemRemoval = applyRemoval(protectedSystemLines, protectedSystem, [{ entry: 0, block: null, kind: KIND.DUP_SYSTEM }]);
ok("旧客户端重复 system 删除请求保留 compaction 起点", staleSystemRemoval.lines.some((line) => JSON.parse(line).id === "system-kept"));

// ④ 删除报 removed / thinkRemoved（thinkRemoved 进了判据，漏传会让合法删除被判红）
const rm = applyChosen([], [], []);
ok("applyChosen 空跑也报全套字段", ["removed", "stripped", "rewired", "asstRemoved", "usersMerged", "cascadedEdits", "editsRevoked", "thinkRemoved"].every((k) => typeof rm[k] === "number"), Object.keys(rm).join(","));

// ⑤ 服务端返回必须带上这些数：读源码，断言五个字段都被返回
const src = (await import("node:fs")).readFileSync(new URL("./session-doctor.mjs", import.meta.url), "utf8");
const need = ["removed", "stripped", "folded", "cleaned", "relinked", "thinkRemoved"];
const missing = need.filter((k) => !src.includes(k + ":"));
ok("/api/apply 返回带全部计数", missing.length === 0, missing.length ? "漏：" + missing.join(",") : need.length + " 个都在");

console.log(fail === 0 ? "RESULT=PASS" : "RESULT=FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);