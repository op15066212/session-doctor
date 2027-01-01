/** 扫描、勾选与批处理共用规则。所有会话替换必须经过 writeWithBackup。 */
import { isDeepStrictEqual } from 'node:util';
import { DEFAULT_KEEP_TURNS } from "../session-doctor/turns.js";
import { constants, createReadStream, openSync, readSync, writeSync, closeSync, fsyncSync, copyFileSync, statSync, lstatSync, rmSync, mkdirSync, mkdtempSync, renameSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, basename, join } from "node:path";
import readline from "node:readline";
import { canCleanSignature, hasThinkingSignature, stripThinkingSignatures } from "./signature-policy.mjs";

export const KIND = {
  BAD_LINE: "bad-line",
  ZERO_TOKEN: "zero-token",
  DUP_SYSTEM: "dup-system",
  DANGLING_EDIT: "dangling-edit",
  DUP_IMAGE: "dup-image",
  SUMMARY: 'old-summary',
  BIG_TOOLCALL: "big-toolcall",
  // 语义类（2026-11-25 移植：LobeHub / Claude Code 会话恢复的三条过滤器，按 pi 的结构改写）
  UNRESOLVED_TOOLCALL: "unresolved-toolcall",  // toolCall 无对应 toolResult（摘块，不删条目）
  DEAD_CALL: 'dead-call-only',
  WS_ONLY: "whitespace-only",                  // 只有空白文本
  // 悬空父指针：parentId 指向一个本文件里不存在的 id。
  // 2026-11-26 实测：一条 assistant 的 parentId 指向从没落盘的 id，leaf 往回走一步就停住，
  // 前端只渲染断点之后的 9 轮 —— 前面 4000 多条 entry 还在文件里，却看不见。
  // 修法是接链（改 parentId），一个字节也不删。
  BROKEN_LINK: "broken-link",
  // Compaction 的 firstKeptEntryId 是投影器恢复旧上下文的保留起点；它不是 parentId。
  // 独立诊断，避免普通断链修复按时间邻近项误接。
  BROKEN_COMPACTION: "broken-compaction",
  REPAIRABLE_COMPACTION: "repairable-compaction",
  // 思考块上的 API 签名（Anthropic 协议要求回传，OpenAI 兼容协议完全忽略）。
  // 2026-11-26 实测：单条几十到几百字节，累积到几 MB，对 openai-completions 无任何作用。
  // 反例：anthropic provider 的会话清掉签名，下一轮请求会被上游 400 拒 —— 所以只清字段，不删块。
  // 图片上限（2026-11-26 实测）：上游对单次请求里的图片数有硬上限（magpie 的 group/never-stuck 是 20 张）。
  // 超过就 400「Total number of images exceeds the maximum allowed of 20.」——
  // 而 pi 每次请求都带整条链的历史，所以一旦链上累计超过上限，这个会话**永久卡死**：
  // 每一轮都 400，连「删掉最后一条图」都发不出去（请求先失败，模型根本没有机会回话）。
  // 判定口径：只数**当前链**（leaf 往 root 走的那条），因为请求只发链上的内容。
  IMAGE_OVERFLOW: "image-overflow",
  // 老轮次的图片：上游按「张数」限流（超过 20 张就省略历史图，magpie-image-cap 那条提示），
  // 折成占位不减少张数，只有真的把块摘掉才能腾出配额。
  STALE_IMAGE: "stale-image",
  // 状态型 custom 条目的旧快照：goal-state / codemode-store / codemode-usage。
  // 2026-12-11 分析真实会话：goal-state 一条会话 27993 条、30.98MB，占该文件 34%。
  // 它是「当前状态」的快照，只有最后几条有意义，历史快照是纯粹的累积。
  STALE_CUSTOM: "stale-custom",
  THINKING_SIGNATURE: "thinking-signature",
  // 只有空覆盖记录可清理，有内容的历史改写全部保留。
  CONTEXT_EDIT_STALE: "context-edit-stale",
};

/** 删除类：整条 entry 从文件里去掉。 */
export const REMOVABLE = [KIND.STALE_CUSTOM, KIND.ZERO_TOKEN, KIND.DUP_SYSTEM, KIND.DANGLING_EDIT, KIND.DEAD_CALL, KIND.CONTEXT_EDIT_STALE];
/** 摘块类：只去掉命中的块，条目本身留下（pi 的 assistant 一条里同时有 thinking/text/toolCall）。 */
export const STRIPPABLE = [KIND.UNRESOLVED_TOOLCALL, KIND.STALE_IMAGE];
/** 只折旧摘要、图片和工具参数。 */
export const FOLDABLE = [KIND.SUMMARY, KIND.DUP_IMAGE, KIND.IMAGE_OVERFLOW, KIND.BIG_TOOLCALL];
/** 接链类：不删字节，只改 parentId，把悬空的条目接回它在时间上的前一条。 */
export const RELINKABLE = [KIND.BROKEN_LINK, KIND.REPAIRABLE_COMPACTION, KIND.BROKEN_COMPACTION];
/** 清字段类：块留下，只删其中的一个字段（thinking 正文一字不动）。 */
export const CLEANABLE = [KIND.THINKING_SIGNATURE];

export const DEFAULTS = {
  keepTurns: DEFAULT_KEEP_TURNS,
  minBytes: 10240,   // 折叠门槛
  head: 3000, tail: 800,
  headThink: 1500, tailThink: 400,
  foldImages: "dup", // dup | all | none
  // 单次请求允许的图片张数。上游报错原文写 20，所以默认 20；
  // 换供应商时改这里（或 opts.maxImages），判定与执行都用这一个数。
  maxImages: 20,
};

/** 1×1 透明 PNG（95 字节）。占位图，pi 照常渲染。 */
export const DOT_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** 保持条目下标不变，坏行留空；每次变换都从最新内容读取。 */
export function parseEntries(lines, parseLine = JSON.parse) {
  return lines.map(line => { try { return parseLine(line); } catch { return null; } });
}

// Keep entry indices identical for read-only inspection and write-back.
export async function* sessionLines(file, byteLength) {
  if (byteLength === 0) return;
  const options = { encoding: "utf8" };
  if (byteLength !== undefined) options.end = byteLength - 1;
  const input = createReadStream(file, options);
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of rl) if (line.trim()) yield line;
  } finally {
    rl.close();
    input.destroy();
  }
}

/** For write-back, retain unchanged lines verbatim. */
export async function readSession(file) {
  const lines = [];
  for await (const line of sessionLines(file)) lines.push(line);
  return { lines, entries: parseEntries(lines) };
}

const fp = (value) => createHash("md5").update(JSON.stringify(value)).digest("hex");
const isEmptyContent = (c) =>
  c === null || c === undefined || (Array.isArray(c) && c.length === 0) || (typeof c === "string" && !c.trim());
const bytesOf = (s) => Buffer.byteLength(s, "utf8");
const clip = (s, n = 90) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
};

/** 当前链：从最后一条（leaf）沿 parentId 回溯到 root，返回下标数组（按时间顺序）。
 *  为什么按 leaf 回溯而不按文件顺序：文件是 append-only 的，被废弃的分支也在里面。
 *  请求只发当前链 —— 数图片与判脱链必须用同一条链，否则判的与发的是两件事。
 *  断链时就停在那儿：后面接不上，能数多少算多少（不许因此抛错）。
 */
export function chainOf(entries) {
  const byId = new Map();
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (e && typeof e.id === "string") byId.set(e.id, i);
  }
  const chain = [];
  const seen = new Set();
  let cur = entries.length - 1;
  while (cur >= 0 && cur < entries.length) {
    const e = entries[cur];
    if (!e || typeof e.id !== "string" || seen.has(e.id)) break;
    seen.add(e.id);
    chain.push(cur);
    const p = e.parentId;
    if (typeof p !== "string" || !p) break;
    const next = byId.get(p);
    if (next === undefined) break;
    cur = next;
  }
  return chain.reverse();
}
function inheritedCompactionCandidate(entry, entryById) {
  const path = [];
  const seen = new Set();
  let cur = typeof entry.parentId === "string" ? entry.parentId : null;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const node = entryById.get(cur);
    if (!node) break;
    path.push(node);
    cur = typeof node.parentId === "string" ? node.parentId : null;
  }
  const previousIndex = path.findIndex((node) => node.type === "compaction");
  if (previousIndex < 0) return null;
  const previous = path[previousIndex];
  if (previous.firstKeptEntryId !== previous.id) {
    const keptIndex = path.findIndex((node) => node.id === previous.firstKeptEntryId);
    if (keptIndex > previousIndex) return previous.firstKeptEntryId;
  }
  return previousIndex > 0 ? path[previousIndex - 1].id : null;
}
/** 从尾部数 keepTurns 个 user 消息，它之前的一律算「老轮次」（可折叠）。 */
export function cutoffIndex(entries, keepTurns) {
  // keepTurns <= 0 表示「不保护任何轮次」：返回文件尾，全部条目都可处理。
  // 坏样本靠它把「结构上等同老轮次」的样本放行（2026-12-11）。
  if (!(keepTurns > 0)) return entries.length;
  let seen = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]?.message?.role === "user") {
      seen += 1;
      if (seen >= keepTurns) return i;
    }
  }
  return 0;
}

// 直接引用与父链分开索引。共享祖先只遍历一次，遇到环也会停止。
function compactionProtection(entries, byId) {
  const anchors = new Set();
  const chain = new Set();
  for (const e of entries) {
    if (e?.type !== 'compaction' || typeof e.firstKeptEntryId !== 'string' || e.firstKeptEntryId === e.id) continue;
    anchors.add(e.firstKeptEntryId);
    for (let id of [e.parentId, e.firstKeptEntryId]) {
      while (typeof id === 'string' && byId.has(id) && !chain.has(id)) {
        chain.add(id);
        id = byId.get(id).parentId;
      }
    }
  }
  return { anchors, chain };
}
/**
 * 建索引：一次扫完，产出判定段只读的全部预计算。
 *
 * 为什么抽成函数（2026-11-27）：组 2 的判据「两段共享可变结构就不是两段」。
 * 抽出来之后「建」与「用」在代码上是两个函数，check-index-readonly.mjs 才站得住——
 * 它让「判定段写索引」变成可静态检查的，而不是只能靠人盯着循环体。
 *
 * 返回的 Map/Set 调用方只读。它们本身不可变吗？不——freeze 对 Map 无效
 * （见 check-index-readonly.mjs 顶部的最小复现），保护来自那条静态判据，不来自运行时。
 *
 * 除索引外还返回派生值（如 deadCalls）：它由 callIds 与 resultIds 算出一次，
 * 判定段只读。留在判定段算会变成「每类异常各算一遍」，那是两段共享计算的形状。
 */
export function buildIndexes(entries, o, tail = []) {
  // 先建 id 索引：悬空判定要用完整集合；entryById 给「上下文改写账本」比对目标内容用。
  const ids = new Set();
  const entryById = new Map();
  for (const e of entries) if (e && typeof e.id === "string") { ids.add(e.id); entryById.set(e.id, e); }


  // 每个 target 的**最后一条** context_edit 下标。context_edit 是 append-only 覆盖：
  // 读的时候取最后一条，前面的每条都被后来者顶掉，永远不进上下文。
  const lastEditIdx = new Map();
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (e?.type === "context_edit" && typeof e.targetId === "string") lastEditIdx.set(e.targetId, i);
  }
  const { anchors: compactionAnchors, chain: compactionProtectedIds } = compactionProtection(entries, entryById);
  // 每种 system 内容的最后一次出现（保留最后一份）。
  const lastSystem = new Map();
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (e?.type === "message" && e?.message?.role === "system") lastSystem.set(fp(e.message.sections ?? e.message.content ?? null), i);
  }


  // ── 工具闭环（移植自 Claude Code / LobeHub 会话恢复的 filterUnresolvedToolUses）──
  // 扫所有 toolCall.id 与 toolResult 的 toolCallId，差集就是死调用。
  // **pi 与 Claude Code 的结构差异决定了动作不同**：Claude Code 里 tool_use 独占一条消息，
  // 所以它整条删；pi 的 assistant 一条里同时有 thinking + text + toolCall（实测 22 条样本
  // 全是 thinking+text+toolCall），整条删会丢真实正文。所以这里只**摘块**，保留其它块。
  const callIds = new Set();
  const resultIds = new Set();
  for (const e of entries) {
    const m = e?.message;
    if (!m) continue;
    if (Array.isArray(m.content)) {
      for (const b of m.content) if (b?.type === "toolCall" && typeof b.id === "string") callIds.add(b.id);
    }
    if (m.role === "toolResult" && typeof m.toolCallId === "string") resultIds.add(m.toolCallId);
  }
  // 跳过最近轮次的正文，但跨界工具结果仍能证明旧调用已闭环。
  for (const e of tail) {
    const m = e?.message;
    if (m?.role === 'toolResult' && typeof m.toolCallId === 'string') resultIds.add(m.toolCallId);
  }
  const deadCalls = new Set();
  for (const id of callIds) if (!resultIds.has(id)) deadCalls.add(id);

  // 每张图首次出现的 (entry, block)。预先算好，判定时只读。
  //
  // 为什么是「预先算」而不是「边扫边记」（2026-11-27）：边扫边记让判定与记账混在
  // 同一个循环里，于是这一类的判决依赖扫描顺序——那正是「拆不开」的形状：
  // 两段共享一个可变结构，就不是两段（组 2 的判据）。
  //
  // 键必须是 (entry, block) 组合，不能只按 entry 下标：同一条 message 里两张相同的图，
  // entry 下标相同，只按 entry 判会把第 2 张当成首次出现而漏报。
  // 边界样本挡着这条：check-anomaly-samples.mjs 的「dup-image 边界」两条。
  const firstImageAt = new Map();
  const imageFirstAt = new Map();
  for (let i = 0; i < entries.length; i += 1) {
    const c = entries[i]?.message?.content;
    if (!Array.isArray(c)) continue;
    for (let k = 0; k < c.length; k += 1) {
      const b = c[k];
      if (!b || b.type !== "image" || typeof b.data !== "string" || b.foldedFrom !== undefined) continue;
      const h = createHash("md5").update(b.data).digest("hex");
      const key = i + ":" + k;
      const first = firstImageAt.get(h) ?? key; // 首份位置，查不到就认定自己
      imageFirstAt.set(key, first);
      if (!firstImageAt.has(h)) firstImageAt.set(h, key);
    }
  }
  return { cut: cutoffIndex(entries, o.keepTurns), ids, entryById, lastEditIdx, lastSystem, deadCalls, firstImageAt, imageFirstAt, compactionProtectedIds, compactionAnchors };
}

/** 块内容指纹：只跟「这一块本身」有关，与 entry.id、行号、顺序都无关。
 *
 * 为什么要它（2026-12-10 实测复现）：执行前的校验原本用 candidateId，而 candidateId 的
 * 主体是 entries[entry].id。会话开着 pi agent 时文件会被重写（id 重生成、条目重排），
 * 于是「扫描时选中的项」在执行时对不上号，整批被拒 —— 用户反复看到
 * 「选择项已过期或不再对应当前异常」。按内容定位就没有这个耦合：
 * 目标块的内容没变，就说明折它仍然是同一件事。 */
export function blockSig(kind, b) {
	const h = createHash("sha256");
	h.update(String(kind)).update("|");
	if (b && b.type === "text") h.update(String(b.text));
	else if (b && b.type === "thinking") h.update(String(b.thinking));
	else if (b && b.type === "image") h.update(String(b.data || ""));
	else if (b && b.type === "toolCall") h.update(JSON.stringify(b.arguments || {}));
	else h.update(JSON.stringify(b ?? null));
	return h.digest("hex").slice(0, 20);
}

/** 折叠产物里的标记文本。判据认它，而不只认 foldedFrom —— pi 重写会话会丢后者，
 * 但内容里的标记还在。只认字段的话，每一轮都会把同一批重新报一遍（用户看到的「永远清不完」）。 */
const FOLD_MARK = "…［已折叠";
function isFoldedBlock(b) {
	if (!b) return false;
	if (b.foldedFrom !== undefined) return true;
	if (b.arguments && typeof b.arguments === "object") {
		for (const v of Object.values(b.arguments)) if (typeof v === "string" && v.indexOf(FOLD_MARK) >= 0) return true;
	}
	return false;
}

/** 折叠一段文本。返回 { next, saved }，saved 是**真实**省下的字节数（<=0 表示不值得折）。
 * 2026-12-11：判定与执行必须用同一个算法。原来判定按固定 3000/800 字符切片估算，
 * 原文不足时切出全文，差值算出 -612 这种负数 —— 界面上「可省 -612」就是这么来的。
 */
function foldText(s, o, label) {
	if (typeof s !== "string") return null;
	const buf = Buffer.from(s, "utf8");
	const cap = Math.max(400, Math.floor(o.minBytes / 3));
	if (buf.length <= cap) return null;
	const hB = Math.min(3000, Math.max(120, Math.floor(buf.length / 4)));
	const tB = Math.min(800, Math.max(80, Math.floor(buf.length / 16)));
	const head = buf.subarray(0, hB).toString("utf8").replace(/\uFFFD+$/, "");
	const tail = buf.subarray(buf.length - tB).toString("utf8").replace(/^\uFFFD+/, "");
	const omitted = buf.length - Buffer.byteLength(head) - Buffer.byteLength(tail);
	const next = head + "…［已折叠" + label + " " + omitted + " 字节，原 " + buf.length + " 字节］…" + tail;
	const saved = buf.length - Buffer.byteLength(next, "utf8");
	if (saved <= 0) return null;
	return { next, saved };
}
function referencedIds(tail) {
  const ids = new Set();
  for (const e of tail) {
    for (const id of [e?.parentId, e?.firstKeptEntryId, e?.targetId]) {
      if (typeof id === 'string') ids.add(id);
    }
  }
  return ids;
}

// 不能通过合并提问修补清理后的邻接关系。
function removalPolicy(entries, tail, byId, chain) {
  const frozen = referencedIds(tail);
  // 保留两次用户提问之间的连接点，以及任何携带正文的覆盖记录所依赖的目标。
  for (const e of entries) {
    if (e?.type === 'context_edit' && e.replacement !== null) frozen.add(e.targetId);
    if (e?.message?.role === 'user') {
      // 整段空壳、状态或编辑都可能同时被选中；保留一个连接点，不能事后合并提问。
      let parent = byId.get(e.parentId);
      const seen = new Set();
      while (parent && !seen.has(parent.id) && (parent.type !== 'message' || emptyShell(parent) ||
             deadCallShell(parent) || parent.message?.role === 'system')) {
        seen.add(parent.id);
        parent = byId.get(parent.parentId);
      }
      if (seen.size && parent?.message?.role === 'user') frozen.add(e.parentId);
    }
  }
  // 删除范围末尾的间隔条目，也可能让保护段的首条提问直接紧挨它的父提问。
  const first = tail[0];
  if (first?.message?.role === 'user' && typeof first.parentId === 'string') {
    const parent = entries.findLastIndex(e => e?.id === first.parentId);
    if (parent >= 0 && entries[parent].message?.role === 'user' && parent + 1 < entries.length) {
      const separator = entries.at(-1)?.id;
      if (typeof separator === 'string') frozen.add(separator);
    }
  }
  for (const e of entries) if (e?.type === 'compaction') frozen.add(e.firstKeptEntryId);
  // 编辑的生命周期依赖于目标。保护从不可改的引用反向传播到目标，
  // 删除从被选目标正向传播到编辑。迭代 Set 也访问新增成员，重复 ID 不会再入队。
  for (const id of frozen) {
    const e = byId.get(id);
    if (e?.type === 'context_edit' && typeof e.targetId === 'string') frozen.add(e.targetId);
  }
  const tailIds = new Set(tail.map(e => e?.id));
  return a => {
    const e = entries[a.entry];
    if (!e || frozen.has(e.id)) return false;
    if (e.type === 'message') {
      if (chain.has(e.id)) return false;
      if (a.kind === KIND.ZERO_TOKEN) return emptyShell(e) && Number(e.message.usage?.totalTokens ?? 0) === 0;
      if (a.kind === KIND.DEAD_CALL) return deadCallShell(e);
      return a.kind === KIND.DUP_SYSTEM && e.message?.role === 'system';
    }
    if (e.type === 'context_edit' && e.replacement !== null) return false;
    // 压缩链经过一个失效编辑不等于以它为恢复起点。
    if (a.kind === KIND.DANGLING_EDIT) {
      return e.type === 'context_edit' && typeof e.targetId === 'string'
        && !byId.has(e.targetId) && !tailIds.has(e.targetId);
    }
    return (a.kind === KIND.STALE_CUSTOM && e.type === 'custom') ||
      (a.kind === KIND.CONTEXT_EDIT_STALE && e.type === 'context_edit' && !chain.has(e.id));
  };
}

// 每条子路径都遇到新摘要才可折叠。跳过段不作为替代依据，损坏的顺序从严处理。
export function supersededSummaries(entries) {
  const known = new Set();
  const covered = new Map();
  const safe = new Set();
  for (const e of entries) {
    if (!e || typeof e.id !== 'string' || known.has(e.id)) return safe;
    if (e.parentId != null && !known.has(e.parentId)) return safe;
    known.add(e.id);
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    const summary = e.type === 'compaction' && typeof e.summary === 'string' && !!e.summary.trim()
      && !e.summary.includes(FOLD_MARK) && typeof e.firstKeptEntryId === 'string' && known.has(e.firstKeptEntryId);
    const below = covered.get(e.id) === true;
    if (summary && below) safe.add(e.id);
    if (e.parentId != null) covered.set(e.parentId, covered.get(e.parentId) !== false && (summary || below));
    known.delete(e.id);
  }
  return safe;
}
export function inspectAnomalies(entries, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const end = cutoffIndex(entries, o.keepTurns);
  const scoped = entries.slice(0, end);
  const tail = entries.slice(end);
  const index = buildIndexes(scoped, { ...o, keepTurns: 0 }, tail);
  const canRemove = removalPolicy(scoped, tail, index.entryById, index.compactionProtectedIds);
  const candidates = judgeEntries(scoped, o, index);
  const allBranches = end < entries.length && candidates.some(a => a.block === -1) ? supersededSummaries(entries) : null;
  let deferredRemovals = 0;
  const anomalies = candidates.filter(a => {
    if (a.block === -1 && allBranches && !allBranches.has(scoped[a.entry]?.id)) return false;
    if (!REMOVABLE.includes(a.kind) || canRemove(a)) return true;
    deferredRemovals++;
    return false;
  });
  return { anomalies, deferredRemovals };
}

export function findAnomalies(entries, opts = {}) {
  return inspectAnomalies(entries, opts).anomalies;
}

/**
 * 判定：只读索引与 entries，产出异常清单。不建索引、不写任何共享结构。
 *
 * 为什么单独一个函数（2026-11-27）：这是「拆得开」的第二个证据。
 * 第一个是 buildIndexes，把预计算从判定段拿出去。
 * 现在 findAnomalies 只剩组合：buildIndexes（算一次）到 judgeEntries（只读判定）。
 *
 * 判据是那 34 条坏样本全绿：结构变了、行为没变。
 * 若某个样本从绿变红，说明这两段之间还有没搬干净的共享状态。
 */
export function judgeEntries(entries, o, idx) {
  const superseded = supersededSummaries(entries);
  const { ids, entryById, lastEditIdx, lastSystem, deadCalls, imageFirstAt, compactionProtectedIds, compactionAnchors, cut } = idx;
  const out = [];
  const stateTypes = new Set(['goal-state', 'codemode-store', 'codemode-usage', 'pi-deck-goal-mode']);
  // An interrupted tip may still be the in-memory parent of the next checkpoint.
  // Preserve that edge after recovery too, including single-selection rescans.
  const goalParents = new Set(entries.filter(e => e?.type === 'custom' &&
    e.customType === 'goal-state').map(e => e.parentId));
  const snapshotCounts = new Map();
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i];
    if (e?.type !== 'custom' || !stateTypes.has(e.customType)) continue;
    const count = (snapshotCounts.get(e.customType) ?? 0) + 1;
    snapshotCounts.set(e.customType, count);
    if (count <= 3 || compactionAnchors.has(e.id)) continue;
    out.push({ entry: i, block: null, kind: KIND.STALE_CUSTOM, bytes: bytesOf(JSON.stringify(e)),
      why: '旧状态快照（' + e.customType + ' 保留最近 3 条和压缩恢复起点）', preview: e.customType });
  }
  for (let i = 0; i < entries.length; i += 1) {
    const ce = entries[i];
    if (ce?.type === 'compaction' && superseded.has(ce.id) && bytesOf(ce.summary) > o.minBytes && !ce.summary.includes(FOLD_MARK)) {
      const summary = foldText(ce.summary, o, '旧摘要');
      if (summary) out.push({entry: i, block: -1, kind: KIND.SUMMARY, bytes: summary.saved,
        why: '所有后续分支都有更新的压缩摘要，只折叠这份旧摘要', preview: 'compaction'});
    }
    const e = entries[i];
    if (!e) {
      out.push({ entry: i, block: null, kind: KIND.BAD_LINE, bytes: bytesOf(""), why: "这一行不是合法 JSON，读不出条目" });
      continue;
    }
    const m = e.message ?? {};

    if (emptyShell(e) && ['aborted', 'error'].includes(m.stopReason) &&
        (i === entries.length - 1 || goalParents.has(e.id))) continue;
    if (emptyShell(e) && Number(m?.usage?.totalTokens ?? 0) === 0 && !compactionProtectedIds.has(e.id)) {
      out.push({ entry: i, block: null, kind: KIND.ZERO_TOKEN, bytes: 0, why: "空 content 且 0 token：失败的模型调用留下的空壳" });
      continue;
    }
    if (e.type === "message" && m.role === "system" && lastSystem.get(fp(m.sections ?? m.content ?? null)) !== i && !compactionProtectedIds.has(e.id)) {
      out.push({ entry: i, block: null, kind: KIND.DUP_SYSTEM, bytes: 0, why: "与后面某条 system 快照内容完全相同，且不在 compaction 保留链上（只保留最后一份）" });
      continue;
    }

    // 带正文的覆盖层即便已失效也必须原样保留。
    if (e.type === "context_edit" && typeof e.targetId === "string") {
      if (e.replacement !== null) continue;
      const bytes = bytesOf(JSON.stringify(e));
      if (!ids.has(e.targetId)) {
        out.push({
          entry: i, block: null, kind: KIND.DANGLING_EDIT, bytes,
          why: '没有目标的空覆盖标记',
        });
        continue;
      }

      // ② 中间账本：同一 target 有多条，只有最后一条生效，前面全被顶掉。
      // 这条是无损清理里收益最大的一条：实测某会话 478 个 target、平均每个被写 275 次。
      // 判据在 verify 里（每个存活 target 的最后一条必须原样保留），删错了那边会红。
      if (lastEditIdx.get(e.targetId) !== i) {
        out.push({
          entry: i, block: null, kind: KIND.CONTEXT_EDIT_STALE, bytes,
          why: "同一目标的旧改写账本：只有最后一条生效，这条已被后来者顶掉",
        });
        continue;
      }

    }

    // 空白文本只提示，绝不删除。
    if (m.role === "assistant" && Array.isArray(m.content) && m.content.length && i < cut) {
      const types = m.content.map((b) => b?.type);
      const onlyWsText = types.every((t) => t === "text") && m.content.every((b) => !String(b.text || "").trim());
      const onlyDeadCalls = deadCallShell(e) && m.content.every((b) => deadCalls.has(b.id));
      if (onlyWsText && !compactionProtectedIds.has(e.id)) {
        out.push({ entry: i, block: null, kind: KIND.WS_ONLY, bytes: 0, why: "全部文本块都是空白：模型返回了空正文" });
        continue;
      }
      if (onlyDeadCalls && !compactionProtectedIds.has(e.id)) {
        // 整条只有死调用、没有正文：删条目（与 Claude Code 一致）
        out.push({ entry: i, block: null, kind: KIND.DEAD_CALL, bytes: 0, why: '只有未闭环的工具调用，无正文' });
        continue;
      }
    }
    const content = m.content;
    if (!Array.isArray(content)) continue;
    const inScope = i < cut && e.type !== "compaction";
    for (let k = 0; k < content.length; k += 1) {
      const b = content[k];
      if (!disposableBlock(b)) continue;

      // 死调用：这条 assistant 还有正文/思考，只摘掉那个没有 toolResult 的块。
      // 反例（照抄 Claude Code 会踩）：整条删 —— 实测 22 条样本都是 thinking+text+toolCall，
      // 删整条等于删掉模型已经写出来的正文。
      if (b.type === "toolCall" && typeof b.id === "string" && deadCalls.has(b.id)) {
        out.push({ entry: i, block: k, kind: KIND.UNRESOLVED_TOOLCALL, bytes: 0, why: "工具调用没有对应的结果（中断留下的死引用）", preview: String(b.name || "") });
        continue;
      }

      // 已折叠过的占位图不再参与判定（2026-11-25 实测踩到）：折叠把多张图都换成同一个
      // 1×1 PNG，于是它们互相成了「重复」，下一次扫描又会报一遍——处理动作自己制造了
      // 下一轮的处理对象，与 pi-think-sentry 那个越清越多的 bug 同形。用 foldedFrom 认出来。
      if (b.type === "image" && typeof b.data === "string" && o.foldImages !== "none" && b.foldedFrom === undefined) {
        // 只读：查预先算好的表，不对图片内容重复求哈希（大图会话里这一句是热点）。
        const isDup = imageFirstAt.get(i + ":" + k) !== i + ":" + k;
        // 2026-12-11 用户要求：老轮次的图要能真正腾出配额。
        // 上游按「张数」限流（超过 20 张就省略历史图，即 magpie-image-cap 那条提示），
        // 折成占位不减少张数 —— 所以老轮次优先「摘掉」，只有不重复的最近图才折成占位。
        if (inScope) {
          out.push({ entry: i, block: k, kind: KIND.STALE_IMAGE, bytes: b.data.length, why: "本次检查范围内的原图，即使未重复也可移除", preview: b.mimeType + " " + Math.round(b.data.length / 1024) + "KB" });
          continue;
        }
        if (o.foldImages === "all" || isDup) {
          out.push({
            entry: i, block: k, kind: KIND.DUP_IMAGE, bytes: b.data.length,
            why: isDup ? "同一张图在这一会话里出现过（第 2 份起无新信息）" : "老轮次的图片（模型早已看过）",
            preview: b.mimeType + " " + Math.round(b.data.length / 1024) + "KB",
          });
        }
        continue;
      }
      if (!inScope) continue;
      if (b.type === "toolCall" && b.arguments && typeof b.arguments === "object" && !isFoldedBlock(b)) {
        const raw = JSON.stringify(b.arguments);
        if (bytesOf(raw) <= o.minBytes) continue;
        const big = Object.entries(b.arguments).filter(([, v]) => typeof v === "string" && bytesOf(v) > o.minBytes);
        if (!big.length) continue;
        out.push({ entry: i, block: k, kind: KIND.BIG_TOOLCALL, bytes: big.reduce((n, [, v]) => n + bytesOf(v), 0), why: "老轮次的超长工具参数（" + big.map(([key]) => key).join(", ") + "）", preview: clip(String(big[0][1])) });
      }
    }
  }
  // 悬空父指针：单独一趟，与块级判定无关。判的是「父指针指向的 id 在不在本文件里」。
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (!e || typeof e.id !== "string") continue;
    const p = e.parentId;
    if (typeof p !== "string" || !p) continue;
    if (ids.has(p)) continue;
    out.push({
      entry: i, block: null, kind: KIND.BROKEN_LINK, bytes: 0,
      why: "父指针指向的条目不在本文件里（链在这里断，断点之后的全看不见）",
      preview: "parentId " + p.slice(0, 8) + " 不存在 · " + (e.message?.role ?? e.type),
    });
  }

  // Pi allows a retain-none compaction to reference itself; otherwise the ID must be on its parent chain.
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (e?.type !== "compaction") continue;
    let cur = typeof e.parentId === "string" ? e.parentId : null;
    let valid = e.firstKeptEntryId === e.id;
    const seen = new Set();
    while (!valid && cur && !seen.has(cur)) {
      if (cur === e.firstKeptEntryId) { valid = true; break; }
      seen.add(cur);
      cur = entryById.get(cur)?.parentId ?? null;
    }
    if (valid) continue;
    const legacyIndex = e.firstKeptEntryIndex;
    const legacy = Number.isInteger(legacyIndex) && legacyIndex >= 0 && legacyIndex < entries.length ? entries[legacyIndex] : null;
    let candidateId = legacy && legacy.type !== "session" && typeof legacy.id === "string" ? legacy.id : null;
    let candidateOnParentChain = false;
    cur = typeof e.parentId === "string" ? e.parentId : null;
    const candidatePath = new Set();
    while (cur && !candidatePath.has(cur)) {
      if (cur === candidateId) { candidateOnParentChain = true; break; }
      candidatePath.add(cur);
      cur = entryById.get(cur)?.parentId ?? null;
    }
    if (!candidateOnParentChain) {
      candidateId = inheritedCompactionCandidate(e, entryById);
      cur = typeof e.parentId === "string" ? e.parentId : null;
      const inheritedPath = new Set();
      while (candidateId && cur && !inheritedPath.has(cur)) {
        if (cur === candidateId) { candidateOnParentChain = true; break; }
        inheritedPath.add(cur);
        cur = entryById.get(cur)?.parentId ?? null;
      }
    }
    out.push({ entry: i, block: null, kind: candidateOnParentChain ? KIND.REPAIRABLE_COMPACTION : KIND.BROKEN_COMPACTION, bytes: 0,
      repairCandidateId: candidateOnParentChain ? candidateId : null,
      why: "compaction.firstKeptEntryId 不在该压缩点的父链上；Pi 投影会漏掉保留上下文",
      preview: "firstKeptEntryId " + String(e.firstKeptEntryId ?? "<missing>").slice(0, 8) + (candidateOnParentChain ? "；祖先 compaction 保留点可验证" : "；无可验证修复来源") });
  }

  // Offer only known-compatible signatures. Also inspect the latest replacement layer.
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!canCleanSignature(e?.message)) continue;
    const edit = entries[lastEditIdx.get(e.id)];
    const arrays = [e.message.content, edit?.replacement?.content].filter(Array.isArray);
    const sigs = arrays.flat().filter(b => b?.type === "thinking" && typeof b.thinkingSignature === "string");
    if (!sigs.length) continue;
    out.push({ entry: i, block: 0, kind: KIND.THINKING_SIGNATURE,
      bytes: sigs.reduce((n, b) => n + bytesOf(b.thinkingSignature), 0),
      why: "兼容协议的思考签名：清原消息与替换层，正文及隐藏状态不变",
      preview: sigs.length + " 个签名字段" });
  }
  // 链上图片超上限：只数当前链（请求只发链上的内容）。
  // 为什么这条不能归进「省空间」那一组：它不是体量问题，是「这个会话根本发不出去」。
  // 上游对单次请求的图片张数有硬上限（实测 20 张），超了每轮都 400；
  // 而界面上看不出任何异常 —— 会话还在、消息还在，只是发不出去。
  const imgCap = Number.isFinite(o.maxImages) ? o.maxImages : DEFAULTS.maxImages;
  if (imgCap > 0) {
    const imgs = [];
    for (const idx of chainOf(entries)) {
      const c = entries[idx]?.message?.content;
      if (!Array.isArray(c)) continue;
      for (let k = 0; k < c.length; k += 1) {
        const b = c[k];
        if (!b || b.type !== "image" || typeof b.data !== "string") continue;
        // 已折过的占位图不算：它已经是一张极小图，再折一次没有意义。
        if (b.foldedFrom !== undefined) continue;
        imgs.push({ entry: idx, block: k, bytes: b.data.length });
      }
    }
    if (imgs.length > imgCap) {
      // 留最新 imgCap 张（最近这几轮最可能是人正在看的），多出来的从最老的开始折。
      const over = imgs.slice(0, imgs.length - imgCap);
      for (let n = 0; n < over.length; n += 1) {
        const x = over[n];
        out.push({
          entry: x.entry, block: x.block, kind: KIND.IMAGE_OVERFLOW, bytes: x.bytes,
          why: "链上图片 " + imgs.length + " 张，超过单次请求上限 " + imgCap + " 张：每轮请求都 400，会话永久卡死",
          preview: "第 " + (n + 1) + "/" + imgs.length + " 张（最老的一批）",
        });
      }
    }
  }
  // 统一补内容指纹（2026-12-10）：所有「折某一块」的项都能在执行时按内容定位，
  // 免疫 id 重生成与条目重排 —— 会话开着 pi agent 时正是这样变的。
  const candidate = out;
  for (const a of candidate) {
    const e = entries[a.entry];
    const blk = e && e.message && Array.isArray(e.message.content) ? e.message.content[a.block] : null;
    if (blk) a.sig = blockSig(a.kind, blk);
  }
  return candidate;
}


/** 结构判据：不满足就说明这一步改动坏了文件，调用方必须拒绝写盘。 */
export function measure(lines, parseLine = JSON.parse) {
  let bad = 0; let users = 0; let asst = 0; let last = null; let sig = 0;
  // 图片带 id：链上算要求「这张图在哪条链上」，光有总数分不出分支。
  const liveImages = [];
  const sigIds = new Set();
  // thinking 块总数：清签名只许动字段，不许动块。2026-11-26 事故就是块被整块摘掉，
  // 而当时没有任何判据看这个数。
  let thinkBlocks = 0;
  // 链上「还会进请求」的图片张数（已折成占位的折叠图不算）。
  // 相邻 user（链上直接相邻）：API 要求 user/assistant 交替，连续两条 user 会让请求 400。
  let adjacentUsers = 0;
  let prevUser = null;
  const childIds = new Map();
  const roots = [];
  const ids = new Set(); const parents = []; const targets = [];
  const compactionFirstKept = new Map();
  // 每个 target 最后一条 context_edit 的指纹（后写覆盖 = 天然「最后一条」）。
  // 用途：verify 判「清理之后，每个存活 target 的生效内容一字未变」——
  // 这是 context_edit 清理的**唯一**正确性判据，比条数对比强。
  const editFp = new Map();
  const editBodyFp = new Map();
  // 正文指纹按需求值（2026-12-06）：原来对**每一条** message 都 JSON.stringify 全条再 MD5，
  // 含 base64 图片时等于哈希整份会话；而它唯一的读者是 verify 的「纯清签名不改消息正文」，
  // 只问被清签名的那批 id。改为记住条目、被 get 时才算（缓存，重复问同一个 id 只算一次）。
  const messageBodies = new Map();
  const bodyFpCache = new Map();
  // 首遍解析结果留用：下面算链上图片时不再把整份会话 parse 第二遍。
  const parsed = [];
  for (const line of lines) {
    let e;
    try { e = parseLine(line); } catch { bad += 1; parsed.push(null); continue; }
    parsed.push(e);
    if (typeof e.id === "string") { ids.add(e.id); last = e.id; }
    if (typeof e.parentId === "string") parents.push(e.parentId);
    if (e.type === "context_edit" && typeof e.targetId === "string") { targets.push(e.targetId); editFp.set(e.targetId, fp(e.replacement ?? null)); editBodyFp.set(e.targetId, fp(e.replacement ? { ...e.replacement, content: stripThinkingSignatures(e.replacement.content) } : null)); if (hasThinkingSignature(e.replacement?.content)) sigIds.add(e.targetId); }
    const m = e.message ?? {};
    if (e.type === "message" && typeof e.id === "string") messageBodies.set(e.id, m);
    const c = m.content;
    // 折叠图（带 foldedFrom）不算：它已经变成一行文字，不会再进请求。
    const empty = isEmptyContent(c);
    if (Array.isArray(c)) for (const b of c) if (b && b.type === "image" && typeof b.data === "string" && b.foldedFrom === undefined) liveImages.push(e.id);
    if (Array.isArray(c)) for (const b of c) if (b && b.type === "thinking") thinkBlocks += 1;
    if (Array.isArray(c) && c.some((b) => b && b.type === "thinking" && typeof b.thinkingSignature === "string" && b.thinkingSignature)) { sig += 1; if (typeof e.id === "string") sigIds.add(e.id); }
    if (m.role === "user") {
      users += 1;
      // 链上直接相邻：这一条的 parentId 正好是上一条 user 的 id
      if (prevUser && typeof e.parentId === "string" && e.parentId === prevUser) adjacentUsers += 1;
      prevUser = typeof e.id === "string" ? e.id : null;
    } else if (m.role === "assistant") {
      if (!empty) asst += 1;
      prevUser = null;
    } else {
      prevUser = null;
    }
    if (typeof e.id === "string") {
      if (e.type === "compaction") compactionFirstKept.set(e.id, e.firstKeptEntryId);
      const p = typeof e.parentId === "string" ? e.parentId : null;
      if (p === null) roots.push(e.id);
      else {
        if (!childIds.has(p)) childIds.set(p, []);
        childIds.get(p).push(e.id);
      }
    }
  }
  return {
    n: lines.length, bad, users, asst, last, ids: ids.size, idSet: ids, adjacentUsers, sig, sigIds, thinkBlocks,
    messageBodyFp: {
      get(id) {
        if (!bodyFpCache.has(id)) {
          const body = messageBodies.get(id);
          if (body === undefined) return undefined;
          bodyFpCache.set(id, fp({ ...body, content: stripThinkingSignatures(body.content) }));
        }
        return bodyFpCache.get(id);
      },
    },
    // 链上未折叠的图片张数：判「这次请求会不会被上游 400 挡掉」用的就是它。
    chainImages: (() => {
      const onChain = new Set();
      // 复用首遍的解析结果：原来这里把整份会话再 parse 一遍（含 base64 图片时是两倍字节量）。
      for (const idx of chainOf(parsed)) { const e = parsed[idx]; if (e && typeof e.id === "string") onChain.add(e.id); }
      return liveImages.filter((id) => onChain.has(id)).length;
    })(),
    orphan: parents.filter((p) => !ids.has(p)).length,
    compactionFirstKept,
    compactionOrphan: [...compactionFirstKept.values()].filter(id => typeof id === "string" && !ids.has(id)).length,
    // 悬空的只算**target 存在性**：指向不存在条目的 edit 不生效，删它不改语义。
    dangling: targets.filter((t) => !ids.has(t)).length,
    // 只保留「target 仍存在」的那些 —— 它们的最后一条 edit 是真正生效的内容。
    lastEditBodyFp: editBodyFp,
    lastEditFp: (() => {
      const m = new Map();
      for (const [t, h] of editFp) if (ids.has(t)) m.set(t, h);
      return m;
    })(),
    unreachable: (() => {
      if (!roots.length) return 0;
      const seen = new Set();
      const stack = [...roots];
      while (stack.length) {
        const id = stack.pop();
        if (seen.has(id)) continue;
        seen.add(id);
        for (const c of childIds.get(id) || []) stack.push(c);
      }
      return ids.size - seen.size;
    })(),
  };
}

/** 结构判据独立于写盘前的逐条正文核对。用户条数和思考块数不接受减少量豁免。 */
export function verify(before, after, expect = {}) {
  const checks = [
    ["坏行", after.bad === 0, after.bad],
    ['thinking 块数不变', before.thinkBlocks === after.thinkBlocks, before.thinkBlocks + ' → ' + after.thinkBlocks],
    // 链上图片必须降到上限内（2026-11-26 事故补）。
    // 这条判的是「这次动作有没有真的把会话救回来」：折了 N 张但仍有 25 张，
    // 请求照样 400 —— 只数「折了几张」的判据会一路绿灯而会话依旧发不出去。
    // 反例：applyFold 的 byKey 用 a.entry + ":" + a.block 定位，若下标错位就折错了图，
    // 折的条数对得上、链上图片数却没降 —— 只有这条抓得到。
    // 口径按「本次动作做过折图吗」分（2026-11-26 实测两处都要用同一条判据）：
    //   折过（expect.foldsImages）→ 必须降到上限内，否则会话仍旧发不出去；
    //   没折（命令行 pruner 只删不折）→ 只判不新增，否则任何一个超限会话都永远 FAIL，
    //     而它根本没被要求做这件事。这与「悬空 parentId 不新增」是同一种形状。
    ["链上图片" + ((expect.foldsImages ?? (expect.maxImages !== undefined)) ? " <= 上限" : "不新增"),
      (expect.foldsImages ?? (expect.maxImages !== undefined))
        ? after.chainImages <= (expect.maxImages ?? DEFAULTS.maxImages)
        : after.chainImages <= before.chainImages,
      before.chainImages + " → " + after.chainImages + "，上限 " + (expect.maxImages ?? DEFAULTS.maxImages)],
    ["悬空 parentId 不新增", after.orphan <= before.orphan, before.orphan + " → " + after.orphan],
	// 清签名（2026-11-26 第三次改）。为什么不能只判「签名总数下降量 == 选中数」：
	// 同一个条目可能同时被判为「孤立思考」（删除类）—— 它被删时签名也一起消失，
	// 于是总数下降量大于清掉的条数，判据把「删对了」判成红。三个文件就这样被挡住写不进去。
	// 两条判据，都带「没传 cleanIds 就退回数量口径」的退路 —— 不传不是错，是另一种调用方。
	//   ① 清掉的数不超过选中数（传了 cleanIds 才有意义）；
	//   ② 逐条核对：选中且在结果里仍存活的，不得再带签名。
	// 反例：applyClean 顺手把整个 thinking 块也删了 —— 条数对得上，正文却丢了，由「正文不变」那条兜。
    ["纯清签名不改消息正文及元数据", !expect.signatureOnly || (expect.cleanIds ?? []).every(id => !after.idSet.has(id) || before.messageBodyFp?.get(id) === after.messageBodyFp?.get(id)), "只允许移除 thinkingSignature"],
	["清签名不超过选中数",
		expect.cleanIds === undefined ? (expect.cleaned ?? 0) >= 0 : (expect.cleaned ?? 0) <= expect.cleanIds.length,
		"清 " + (expect.cleaned ?? 0) + (expect.cleanIds === undefined ? "（未传选中集）" : " / 选中 " + expect.cleanIds.length)],
	["选中的条目清完不再带签名",
		expect.cleanIds === undefined ? before.sig - after.sig === (expect.cleaned ?? 0) : expect.cleanIds.every((id) => !after.idSet.has(id) || !(after.sigIds ?? new Set()).has(id)),
		expect.cleanIds === undefined ? before.sig + " → " + after.sig : String(expect.cleanIds.filter((id) => after.idSet.has(id) && (after.sigIds ?? new Set()).has(id)).length) + " 条还带着"],
    // 接链判据（2026-11-26）：选了 N 条接链，悬空数必须正好降 N。
    // 反例：接错父（把节点接到自己的后代上）会成环 —— 环由 measure().unreachable 兜：
    // 那条统计量从根做可达性遍历，成环的节点走不到，数会涨；本行只管悬空归零。
    // 曾写「由 unreachable 判据兜」：KIND.UNREACHABLE 那个异常类从未实现，2026-11-27 已删。
    // 注释指向一个不存在的东西，比没有注释更坏——读的人会以为已有保护。
    ["悬空减少量 == 接链数 + 删掉的悬空条目数",
      before.orphan - after.orphan === (expect.relinked ?? 0) - (expect.compactionRelinkIds ?? []).length + (expect.orphansDropped ?? 0),
      before.orphan + " → " + after.orphan + "，parent 接链 " + ((expect.relinked ?? 0) - (expect.compactionRelinkIds ?? []).length) + " + compaction " + (expect.compactionRelinkIds ?? []).length + " + 删悬空 " + (expect.orphansDropped ?? 0)],
    ["接链后 compaction 指针有效", (expect.compactionRelinkIds ?? []).every(id => before.compactionFirstKept.has(id) && after.compactionFirstKept.has(id) && before.compactionFirstKept.get(id) !== after.compactionFirstKept.get(id) && after.idSet.has(after.compactionFirstKept.get(id))), (expect.compactionRelinkIds ?? []).length + " 个 compaction"],
    ["悬空 context_edit 不新增", after.dangling <= before.dangling, before.dangling + " → " + after.dangling],
    ["悬空压缩起点不新增", after.compactionOrphan <= before.compactionOrphan, before.compactionOrphan + " → " + after.compactionOrphan],
    // 链尾判据只挡「原链尾还在、却不再是最后一条」——那说明行序被打乱，或东西被插到它后面。
    // 原链尾被删掉时链尾必然前移（删的就是最后一条），那不是损坏：user / assistant 条数已另判。
    ["链尾顺序不变", after.last === before.last || !after.idSet.has(before.last), before.last + " → " + after.last],
    ['user 条数不变', after.users === before.users, before.users + ' → ' + after.users],
    ["assistant 减少量 == 语义删除数", before.asst - after.asst === (expect.asstRemoved ?? 0), (before.asst - after.asst) + " vs " + (expect.asstRemoved ?? 0)],
    ["assistant 条数只减不增", after.asst <= before.asst, before.asst + " → " + after.asst],
    // 新增两条（2026-11-25 移植时补的）：清理不能把会话改成另一个坏形状。
    // 连续两条 user 会让 API 400；不可达条目等于从主链上掉出去，界面上再也看不到。
    // 「无相邻 user」同样按「不新增」判（2026-11-26 第三次同型）。
    // 反例：文件本来就有相邻 user（历史执行留下的），删 context_edit 不会改变它，
    // 但 === 0 的口径让这些文件**永远**红，于是清理跑不动。
    // 该红的是「本次动作造出了新的相邻 user」（删了中间一条导致两条 user 挨上）。
    ["无相邻 user（不新增）", after.adjacentUsers <= before.adjacentUsers, before.adjacentUsers + " → " + after.adjacentUsers],
    // 「可达」同样按「不新增」判。
    // 反例（2026-11-26 实测）：会话 2026-11-20T00-42-25-558Z（340MB / 131750 行）本来就有 7361 条
    // 不可达 —— 那是历史 compaction 把老轮次从主链上切下去留下的，与清理无关。
    // 旧口径写 === 0，于是这个文件**永远**被拒：「这几个一直成功不了」。
    // 真正该红的是「本次动作让更多人掉出主链」（删了中间一条却不重连它的孩子）。
    ["全部条目可达（不新增）", after.unreachable <= before.unreachable, before.unreachable + " → " + after.unreachable],
    // context_edit 清理的**唯一**正确性判据：每个存活 target 的生效内容一字未变。
    // 为什么必须是这一条（而不是「条数减少」）：append-only 覆盖的语义是「取最后一条」，
    // 所以只允许删被顶掉的与被悬空的。删错了最后一条，模型看到的历史就变了，
    // 而条数看起来完全正常 —— 那种坏法条数判据永远抓不到。
    // 反例（本条会红的情形）：把 stale 的判据写成「保留第一条，删后面的」。
    (() => {
      const b = before.lastEditFp || new Map();
      const a = after.lastEditFp || new Map();
      const lost = [];
      for (const [t, h] of b) {
        const got = a.get(t);
        const signatureOnly = expect.cleanIds?.includes(t) && a.has(t) && before.lastEditBodyFp?.get(t) === after.lastEditBodyFp?.get(t);
        if (got !== h && !signatureOnly) lost.push(t.slice(0, 8) + (got ? "(改了)" : "(没了)"));
      }
      const want = expect.editsRevoked ?? 0;
      const ok = lost.length === want;
      return ["存活 target 的最后一条改写不变", ok,
        lost.length ? lost.slice(0, 3).join(",") + "（有意撤销 " + want + " 条）" : b.size + " 个全等"];
    })(),
  ];
  return { ok: checks.every(([, pass]) => pass), checks };
}

/** 删除类：去掉命中的条目，并把指向它们的 parentId 接回最近未删祖先。 */
/**
 * 摘块：把命中的块从 content 里去掉，条目本身留下。
 *
 * 为什么不能并进 applyRemoval：那条路径动的是**行**，这条动的是**块**。
 * 两件事混在一个函数里，「删了 3 条」这句话就同时指两种东西，报数会骗人。
 *
 * 摘空的处理：content 变成空数组时，这条消息对上下文零贡献，但**不在这里删**——
 * 那会让「块级操作」变成「条目级操作」，又混回去了。留给下一轮 pruneAll 的
 * zero-token 判据去认（它看的是空 content，能认出来）。
 */
export function applyStripBlocks(lines, entries, chosen) {
  const byKey = new Map();
  for (const a of chosen) {
    // 必须按 kind 过滤，不能只看「有没有块下标」。
    // 2026-11-26 事故：清签名（thinking-signature）的每条异常都带 block 下标，
    // 于是它们全进了 byKey，这个函数把 17 个会话、共 22024 个 thinking 块整块摘掉 ——
    // 而 verify 那时只数「签名总数」，签名确实归零，写盘一路绿灯。
    // 判据补在 verify 的「thinking 块数不变」与 check-clean-signature 的坏样本里。
    if (a.block === null || !STRIPPABLE.includes(a.kind)) continue;
    byKey.set(a.entry + ":" + a.block, a);
  }
  if (!byKey.size) return { lines, stripped: 0, emptied: 0 };
  const out = [];
  let stripped = 0;
  // 摘空的 assistant：它从「有内容 assistant」计数里消失，but 不是被删条目。
  // 不单独数它，「assistant 减少量 == 语义删除数」就恒不平（2026-11-25 实测 3 vs 2）。
  let emptied = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    const content = e?.message?.content;
    if (!e || !Array.isArray(content)) { out.push(lines[i]); continue; }
    let changed = false;
    const kept = [];
    for (let k = 0; k < content.length; k += 1) {
      const kind = byKey.get(i + ':' + k)?.kind;
      const block = content[k];
      if (disposableBlock(block) && ((kind === KIND.STALE_IMAGE && block.type === 'image') ||
          (kind === KIND.UNRESOLVED_TOOLCALL && block.type === 'toolCall'))) {
        stripped += 1; changed = true; continue;
      }
      kept.push(content[k]);
    }
    if (!changed) { out.push(lines[i]); continue; }
    e.message.content = kept;
    if (!kept.length && e.message.role === "assistant") emptied += 1;
    out.push(JSON.stringify(e));
  }
  return { lines: out, stripped, emptied };
}

/** Offline signature cleanup: raw messages and every replacement layer, without changing bodies. */
export function applyClean(lines, entries, chosen) {
  const picked = chosen.filter(a => CLEANABLE.includes(a.kind));
  const want = new Set(picked.map(a => entries[a.entry]?.id).filter(id => typeof id === "string"));
  const parsed = parseEntries(lines);
  const targets = new Map(parsed.filter(e => e?.type === "message" && e.message?.role === "assistant").map(e => [e.id, e]));
  const allowed = new Set([...want].filter(id => canCleanSignature(targets.get(id)?.message)));
  const changedIds = new Set();
  let replacementsCleaned = 0;
  const out = parsed.map((e, i) => {
    const isEdit = e?.type === "context_edit";
    const id = isEdit ? e.targetId : e?.id;
    if (!allowed.has(id)) return lines[i];
    const holder = isEdit ? e.replacement : e?.message;
    if (!holder || !hasThinkingSignature(holder.content)) return lines[i];
    holder.content = stripThinkingSignatures(holder.content);
    changedIds.add(id);
    if (isEdit) replacementsCleaned++;
    return JSON.stringify(e);
  });
  const seen = [...want].filter(id => targets.has(id)).length;
  return { lines: out, cleaned: changedIds.size, seen, missing: want.size - seen,
    protected: want.size - allowed.size, replacementsCleaned };
}

/** 接链：不删任何字节，只把悬空条目的 parentId 指回「时间上紧邻的前一条」。
 *  选父规则：按 timestamp 排序，从它前一条往回找第一条既不是它自己、也不是它后代的条目（防成环）。
 *  找不到就跳过 —— 宁可不修，也不凭空造一个父。
 *  2026-11-26 的真实案例：b328427f 从未落盘，c8124b80 悬空；接回 22c856c8 后分支长 523 → 5703。 */
export function applyRelink(lines, entries, chosen) {
  const picked = chosen.filter((a) => RELINKABLE.includes(a.kind));
  const compactionCandidates = new Map(picked.filter((a) => (a.kind === KIND.REPAIRABLE_COMPACTION || a.kind === KIND.BROKEN_COMPACTION) && typeof a.repairCandidateId === "string").map((a) => [entries[a.entry]?.id, a.repairCandidateId]));
  if (!picked.length) return { lines, relinked: 0, skipped: 0 };
  const byIndex = new Map(entries.map((e, i) => [i, e]));
  const ids = new Set();
  for (const e of entries) if (e && typeof e.id === "string") ids.add(e.id);
  const parentOf = new Map();
  for (const e of entries) if (e?.id) parentOf.set(e.id, typeof e.parentId === "string" ? e.parentId : null);
  const order = [];
  const hasBrokenLinks = picked.some((a) => a.kind === KIND.BROKEN_LINK);
  if (hasBrokenLinks) {
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i];
      if (e && typeof e.id === "string" && typeof e.timestamp === "string") order.push({ e, i });
    }
    order.sort((a, b) => (a.e.timestamp < b.e.timestamp ? -1 : a.e.timestamp > b.e.timestamp ? 1 : a.i - b.i));
  }
  const posOf = new Map(order.map((x, k) => [x.e.id, k]));

  const isSelfOrAncestor = (candId, nodeId) => {
    let cur = candId; let guard = 0;
    while (cur && guard < 1000000) {
      if (cur === nodeId) return true;
      cur = parentOf.get(cur) ?? null; guard += 1;
    }
    return false;
  };

  const want = new Set();
  for (const a of picked) {
    const e = byIndex.get(a.entry);
    if (e && typeof e.id === "string") want.add(e.id);
  }
  let relinked = 0; let skipped = 0;
  const compactionRelinkIds = [];
  const skipReasons = [];
  const out = [];
  for (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch { out.push(line); continue; }
    if (!e || typeof e.id !== "string" || !want.has(e.id)) { out.push(line); continue; }
    if (e.type === "compaction") {
      const candidate = compactionCandidates.get(e.id);
      let cur = typeof e.parentId === "string" ? e.parentId : null;
      const seen = new Set();
      let onParentChain = false;
      let chainSteps = 0;
      while (cur && !seen.has(cur) && chainSteps < entries.length) {
        if (cur === candidate) { onParentChain = true; break; }
        seen.add(cur);
        cur = parentOf.get(cur) ?? null;
        chainSteps += 1;
      }
      if (!candidate || !onParentChain || !ids.has(candidate)) {
        skipped += 1;
        skipReasons.push({ entry: entries.findIndex((x) => x?.id === e.id), kind: e.type === "compaction" ? KIND.BROKEN_COMPACTION : KIND.BROKEN_LINK, reason: "没有可验证的 firstKeptEntryId 来源，未猜测接链" });
        out.push(line);
        continue;
      }
      e.firstKeptEntryId = candidate;
      compactionRelinkIds.push(e.id);
      relinked += 1;
      out.push(JSON.stringify(e));
      continue;
    }
    const p = e.parentId;
    if (typeof p !== "string" || !p || ids.has(p)) { out.push(line); continue; }
    const k = posOf.get(e.id);
    let next = null;
    if (k !== undefined) {
      for (let j = k - 1; j >= 0; j -= 1) {
        const cand = order[j].e.id;
        if (cand === e.id) continue;
        if (isSelfOrAncestor(cand, e.id)) continue;
        next = cand; break;
      }
    }
    if (!next) {
      skipped += 1;
      skipReasons.push({ entry: entries.findIndex((x) => x?.id === e.id), kind: KIND.BROKEN_LINK, reason: "没有安全的时间前序父条目，未猜测接链" });
      out.push(line);
      continue;
    }
    e.parentId = next;
    relinked += 1;
    out.push(JSON.stringify(e));
  }
  return { lines: out, relinked, skipped, compactionRelinkIds, skipReasons };
}

export function applyRemoval(lines, entries, chosen, protectedTail = []) {
  const byId = new Map(entries.filter(e => typeof e?.id === 'string').map(e => [e.id, e]));
  const { chain } = compactionProtection(entries, byId);
  const canRemove = removalPolicy(entries, protectedTail, byId, chain);
  const drop = new Set(chosen.filter(a => a.block === null && REMOVABLE.includes(a.kind) && canRemove(a)).map(a => a.entry));
  if (!drop.size) return { lines, removed: 0, rewired: 0, asstRemoved: 0, usersRemoved: 0, cascadedEdits: 0, thinkRemoved: 0, orphansDropped: 0 };

  // 先求全部依赖编辑，再重接父链。禁止按文件顺序边扫边删：前向引用会漏掉。
  const editsByTarget = new Map();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e?.type !== 'context_edit' || typeof e.targetId !== 'string') continue;
    if (!editsByTarget.has(e.targetId)) editsByTarget.set(e.targetId, []);
    editsByTarget.get(e.targetId).push(i);
  }
  const selected = drop.size;
  for (const i of drop) {
    const id = entries[i]?.id;
    for (const edit of editsByTarget.get(id) ?? []) drop.add(edit);
  }
  const cascadedEdits = drop.size - selected;
  let orphansDropped = 0;
  let editsRevoked = 0;

  const parentOfDropped = new Map();
  let asstRemoved = 0;
  let usersRemoved = 0;
  const thinkRemoved = 0; // 兼容旧 CLI 的计数字段，不授予删除权限。
  for (const i of drop) {
    const e = entries[i];
    if (typeof e?.parentId === 'string' && e.parentId && !byId.has(e.parentId)) orphansDropped++;
    if (e?.type === 'context_edit' && byId.has(e.targetId) && editsByTarget.get(e.targetId)?.at(-1) === i) editsRevoked++;
    if (typeof e?.id === "string") parentOfDropped.set(e.id, typeof e.parentId === "string" ? e.parentId : null);
    // 只数**有内容**的 assistant：空壳本来就没进 asst 计数，数它会让「减少量 == 语义删除数」恒不平。
    if (e?.message?.role === "assistant" && !isEmptyContent(e.message.content)) asstRemoved += 1;
    if (e?.message?.role === "user") usersRemoved += 1;
  }
  const resolve = (id) => {
    let cur = id; const guard = new Set();
    while (typeof cur === "string" && parentOfDropped.has(cur)) {
      if (guard.has(cur)) return null;
      guard.add(cur); cur = parentOfDropped.get(cur);
    }
    return typeof cur === "string" ? cur : null;
  };
  const out = [];
  let rewired = 0;
  for (let i = 0; i < entries.length; i += 1) {
    if (drop.has(i)) continue;
    const e = entries[i];
    if (!e) { out.push(lines[i]); continue; }
    if (typeof e.parentId === "string" && parentOfDropped.has(e.parentId)) {
      e.parentId = resolve(e.parentId);
      rewired += 1;
      out.push(JSON.stringify(e));
    } else out.push(lines[i]);
  }
  return { lines: out, removed: drop.size, rewired, asstRemoved, usersRemoved, cascadedEdits, editsRevoked, thinkRemoved, orphansDropped };
}

/** 批量清理与手动勾选共享同一条路径，绝不合并用户消息。 */
export function pruneAll(lines, entries, opts = {}, maxRounds = 5) {
  const totals = { removed: 0, rewired: 0, stripped: 0, usersMerged: 0, asstRemoved: 0, cascaded: 0,
    rounds: 0, editsRevoked: 0, thinkRemoved: 0, orphansDropped: 0 };
  for (; totals.rounds < maxRounds; totals.rounds++) {
    const hits = findAnomalies(entries, opts).filter(a => REMOVABLE.includes(a.kind) || a.kind === KIND.UNRESOLVED_TOOLCALL);
    if (!hits.length) break;
    const cut = cutoffIndex(entries, opts.keepTurns ?? DEFAULTS.keepTurns);
    const step = applyChosen(lines.slice(0, cut), entries.slice(0, cut), hits, entries.slice(cut));
    if (!step.removed && !step.stripped) break;
    if (totals.rounds) totals.cascaded += hits.length;
    for (const key of Object.keys(totals)) if (key in step) totals[key] += step[key];
    lines = step.lines.concat(lines.slice(cut));
    entries = parseEntries(lines);
  }
  return { lines, ...totals };
}

export function applyChosen(lines, entries, chosen, protectedTail = [], parseLine = JSON.parse) {
  let cur = lines;
  let ce = entries;
  let stripped = 0;
  let removed = 0;
  let rewired = 0;
  let cascadedEdits = 0;
  let editsRevoked = 0;
  const usersMerged = 0;
  let asstRemoved = 0;
  let thinkRemoved = 0;
  let orphansDropped = 0;

  const strippable = chosen.filter((a) => a.block !== null);
  if (strippable.length) {
    const s = applyStripBlocks(cur, ce, strippable);
    cur = s.lines;
    stripped += s.stripped;
    asstRemoved += s.emptied;
    ce = parseEntries(cur, parseLine);
  }
  const removable = chosen.filter((a) => a.block === null);
  if (removable.length) {
    const r = applyRemoval(cur, ce, removable, protectedTail);
    cur = r.lines;
    removed += r.removed;
    rewired += r.rewired;
    asstRemoved += r.asstRemoved;
    cascadedEdits += r.cascadedEdits;
    thinkRemoved += r.thinkRemoved || 0;
      orphansDropped += r.orphansDropped || 0;
    editsRevoked += r.editsRevoked || 0;
  }
  return { lines: cur, stripped, removed, rewired, cascadedEdits, usersMerged, asstRemoved, editsRevoked, thinkRemoved, orphansDropped };
}

export function applyFold(lines, entries, chosen, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const byKey = new Map();
  for (const a of chosen) {
    if (!FOLDABLE.includes(a.kind) || (a.kind === KIND.SUMMARY ? a.block !== -1 : !(a.block >= 0 && Number.isInteger(a.block)))) continue;
    const k = a.entry + ":" + a.block;
    if (!byKey.has(k)) byKey.set(k, a);
  }
  if (!byKey.size) return { lines, folded: 0, bytes: 0 };
  const superseded = supersededSummaries(entries);
  const out = [];
  let folded = 0;
  let bytes = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (byKey.has(i + ':-1') && superseded.has(e?.id)) {
      const next = foldText(e.summary, o, '旧摘要')?.next;
      if (next) {
        const line = JSON.stringify({ ...e, summary: next });
        bytes += bytesOf(lines[i]) - bytesOf(line);
        folded += 1;
        out.push(line);
        continue;
      }
    }
    const content = e?.message?.content;
    if (!e || !Array.isArray(content)) { out.push(lines[i]); continue; }
    let changed = false;
    for (let k = 0; k < content.length; k += 1) {
      const a = byKey.get(i + ":" + k);
      if (!a) continue;
      const b = content[k];
      if (!disposableBlock(b) || (a.kind === KIND.BIG_TOOLCALL ? b.type !== 'toolCall' || !b.arguments : b.type !== 'image')) continue;
      // 超上限的图片与重复图走同一条路：把 data 换成 1x1 占位并记 foldedFrom。
      // 块类型仍是 image，所以结构不变；模型下一轮看到的是「一张极小图」，不再是几百 KB。
      if (a.kind === KIND.DUP_IMAGE || a.kind === KIND.IMAGE_OVERFLOW) {
        content[k] = { ...b, data: DOT_PNG, mimeType: "image/png", foldedFrom: b.data.length };
        changed = true; folded += 1; continue;
      }
      if (a.kind === KIND.BIG_TOOLCALL) {
        const args = {};
        let touched = false;
        for (const [key, value] of Object.entries(b.arguments)) {
          if (typeof value === "string" && bytesOf(value) > o.minBytes) {
            const next = foldText(value, o, "参数")?.next;
            if (next) { args[key] = next; touched = true; } else args[key] = value;
          } else args[key] = value;
        }
        if (touched) { content[k] = { ...b, arguments: args, foldedFrom: 1 }; changed = true; folded += 1; }
      }
    }
    const line = changed ? JSON.stringify(e) : lines[i];
    if (changed) bytes += bytesOf(lines[i]) - bytesOf(line);
    out.push(line);
  }
  return { lines: out, folded, bytes };
}

// A revision describes the file read by the planner, not just its size.
export function sessionFileRevision(file) {
  const info = lstatSync(file, { bigint: true });
  if (!info.isFile()) throw new Error("只允许修复普通会话文件");
  return { key: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":"), size: info.size, mode: Number(info.mode & 0o777n) };
}

export function assertSessionRevision(file, expected) {
  if (sessionFileRevision(file).key !== expected.key) {
    throw Object.assign(new Error("会话已被修改，未写盘；请关闭正在使用该会话的进程，再重新扫描"), { code: "SESSION_CHANGED" });
  }
}

// 只认明确的协议块；混入 text 或扩展字段的块不能按工具或图片清除。
function disposableBlock(b) {
  if (!b || typeof b !== 'object') return false;
  const fields = b.type === 'image' && typeof b.data === 'string' ? imageFields
    : b.type === 'toolCall' && typeof b.id === 'string' ? callFields : null;
  return fields !== null && Object.keys(b).every(key => fields.has(key));
}
const imageFields = new Set(['type', 'data', 'mimeType', 'foldedFrom']);
const callFields = new Set(['type', 'id', 'name', 'arguments', 'thoughtSignature', 'partialJson', 'foldedFrom']);

// 保留每条记录，不按 id 去重。覆盖层不能替原文作证，原文也不能替覆盖层作证。
const emptyShell = e => e?.type === 'message' && e.message?.role === 'assistant' &&
  Array.isArray(e.message.content) && !e.message.content.length && !('text' in e.message) && !('text' in e) && !('content' in e);
const deadCallShell = e => e?.type === 'message' && e.message?.role === 'assistant' &&
  !('text' in e.message) && !('text' in e) && !('content' in e) && Array.isArray(e.message.content) && e.message.content.length > 0 &&
  e.message.content.every(b => b?.type === 'toolCall' && disposableBlock(b));

// 在已通过解析的 JSON 中，只有字符串后接冒号才是对象键。跳过字符串内部的转义字符。
function objectKeyCount(line) {
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== '"') continue;
    while (++i < line.length && line[i] !== '"') if (line[i] === '\\') i++;
    while (line[i+1] === ' ' || line[i+1] === '\t') i++;
    if (line[i+1] === ':') count++;
  }
  return count;
}

function* protectedRecords(lines) {
  const hidden = new Set();
  const targets = new Set();
  for (const line of lines) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { yield ['opaque', line]; continue; }
    if (!e || typeof e !== 'object' || Array.isArray(e)) { yield ['opaque', line]; continue; }
    // JSON.parse 对同名键只留最后一个。若字段计数不符，不能重序列化而丢掉前一份正文。
    if (objectKeyCount(line) !== objectKeyCount(JSON.stringify(e))) { yield ['opaque', line]; continue; }
    if (e.type === 'context_edit') {
      if (e.message || 'content' in e || 'text' in e) yield ['unknown', e.id, e.message, e.content, e.text];
      if (e.replacement === null) { hidden.add(e.targetId); continue; }
      hidden.delete(e.targetId);
      const value = e.replacement;
      yield ['edit', e.id, e.targetId, value && typeof value === 'object' && Array.isArray(value.content)
        ? { ...value, content: stripThinkingSignatures(value.content) } : value];
    } else if (e.type === 'message' || 'message' in e || 'content' in e || 'text' in e || 'role' in e) {
      const m = e.message;
      if (m?.role === 'system' && e.type === 'message' && !('role' in e) && !('content' in e) && !('text' in e)) continue;
      if (!m || !['user','assistant','toolResult'].includes(m.role) || e.type !== 'message') {
        yield ['unknown', e.id, m, e.content, e.role, e.text];
        continue;
      }
      const content = Array.isArray(m.content) ? stripThinkingSignatures(m.content.filter(b => !disposableBlock(b))) : m.content;
      if (m.role === 'assistant' && Array.isArray(content) && !content.length && !('text' in m) && !('text' in e) && !('content' in e)) continue;
      targets.add(e.id);
      yield ['message', e.id, { ...m, content }, e.content, e.text];
    }
  }
  // 允许清除缺失目标的空编辑和重复的隐藏标记，但不能新增隐藏或取消原有隐藏。
  for (const id of targets) if (hidden.has(id)) yield ['hidden', id];
}

export function assertMessageBodiesPreserved(beforeLines, afterLines) {
  const next = protectedRecords(afterLines);
  const reject = () => { throw Object.assign(new Error('正文保护：内容、顺序或覆盖状态变化，拒绝写盘'), {code:'MESSAGE_BODY_CHANGE'}); };
  try {
    for (const previous of protectedRecords(beforeLines)) {
      const candidate = next.next();
      if (candidate.done) reject();
      const current = candidate.value;
      // restore-thinking 可为原先完全没有思考块的消息补回明确的思考块。
      if (previous[0] === 'message' && current[0] === 'message' && Array.isArray(previous[2].content) &&
          Array.isArray(current[2].content) && !previous[2].content.some(b => b?.type === 'thinking')) {
        current[2].content = current[2].content.filter(b => !(b?.type === 'thinking' && typeof b.thinking === 'string' && !('text' in b)));
      }
      if (!isDeepStrictEqual(previous, current)) reject();
    }
    if (!next.next().done) reject();
  } finally { next.return(); }
}


// Decode/verify both files one record at a time. The previous whole-file
// decode and lines.join() could exceed V8's string limit on large sessions.
export function* strictFileLines(file) {
  const fd = openSync(file, "r");
  const buffer = Buffer.allocUnsafe(128 * 1024);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let fragments = [];
  try {
    for (;;) {
      const bytes = readSync(fd, buffer, 0, buffer.length, null);
      const text = decoder.decode(buffer.subarray(0, bytes), { stream: bytes > 0 });
      let start = 0;
      for (let end; (end = text.indexOf("\n", start)) !== -1; start = end + 1) {
        fragments.push(text.slice(start, end));
        const line = fragments.join("");
        fragments = [];
        yield line.endsWith("\r") ? line.slice(0, -1) : line;
      }
      if (start < text.length) fragments.push(text.slice(start));
      if (!bytes) break;
    }
    if (fragments.length) yield fragments.join("");
  } finally { closeSync(fd); }
}

function writeReplacement(file, lines, mode) {
  const fd = openSync(file, "wx", mode);
  const write = text => {
    const data = Buffer.from(text);
    let offset = 0;
    while (offset < data.length) {
      const bytes = writeSync(fd, data, offset, data.length - offset, null);
      if (!bytes) throw new Error("暂存文件写入未完成");
      offset += bytes;
    }
  };
  let batch = "", seen = false;
  try {
    for (const line of lines) {
      seen = true;
      if (batch.length + line.length >= 128 * 1024) {
        if (batch) write(batch);
        batch = "";
        write(line);
        write("\n");
      } else batch += line + "\n";
    }
    if (batch) write(batch);
    if (!seen) write("\n");
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

export function writeWithBackup(file, lines, backupDir, expected = sessionFileRevision(file), beforeReplace = () => {}, verifyStaged = assertMessageBodiesPreserved) {
  assertSessionRevision(file, expected);
  mkdirSync(backupDir, { recursive: true });
  const bk = join(backupDir, basename(file));
  const temp = mkdtempSync(join(dirname(file), ".session-doctor-"));
  try {
    const next = join(temp, "replacement");
    writeReplacement(next, lines, expected.mode);
    verifyStaged(strictFileLines(file), strictFileLines(next));
    assertSessionRevision(file, expected);
    copyFileSync(file, bk, constants.COPYFILE_EXCL);
    if (statSync(bk, { bigint: true }).size !== expected.size) throw new Error("备份大小与原件不符：" + bk);
    beforeReplace();
    assertSessionRevision(file, expected);
    renameSync(next, file);
    return { backup: bk, dir: dirname(file) };
  } finally {
    try { rmSync(temp, { recursive: true, force: true }); } catch { /* A leftover temp cannot replace the session. */ }
  }
}
