#!/usr/bin/env node
/**
 * 会话医生：本地网页界面，扫描并清理会话异常。
 *
 * 为什么是「本地 http + 浏览器」而不是 Electron：这一件事只有一张表和一个勾选框，
 * 起一个 Electron 进程要 100MB+ 与独立打包，而 pi 自带 Node；用零依赖的 http 起一个
 * 只监听 127.0.0.1 的服务，按一次就走。界面要「虚拟化」是因为异常清单可能上万条
 * （13 万条 context_edit 那种会话），DOM 全量渲染会卡死。
 *
 * 判定规则不在这里：全部来自 bin/lib/session-fix.mjs（与 prune-session / fold-session 同一处）。
 * 这个文件只做三件事：起服务、把扫描结果转成 JSON、把勾选交给 lib 执行。
 *
 * 安全：
 *   - 只监听 127.0.0.1，令牌在 URL 里（其它本机进程不知道这个 URL）
 *   - 只接受 /api/apply 里**扫描结果中出现过的**文件路径（path 必须属于扫描根目录）
 *   - 每次执行前整份备份；结构判据不过就拒绝写盘
 * 用法：node bin/session-doctor.mjs [--dir 会话根] [--port 7788] [--backup 备份目录] [--no-open] [--new]
 *
 * **通用性**：不写死任何绝对路径。默认从当前用户推导
 *   ~/.pi/agent/sessions      （pi 的会话根，下面每个项目一个子目录）
 *   ~/.pi/agent/.session-backups
 * 换机器、换盘、换用户名都跟着走；要指别处用 --dir / 环境变量 PI_AGENT_HOME、SESSION_DOCTOR_DIR。
 *
 * 反复打开是常态（2026-11-25 用户原话：「我可能会反复打开」），所以：
 *   1. 已在跑就直接复用：先探 /api/ping，活着就只把浏览器指过去然后退出，不起第二个服务。
 *      旧版撞上 EADDRINUSE 直接抛整段栈，窗口停在「Press any key」，人以为工具坏了。
 *   2. 默认端口固定 7788，不随机；命令行可显式选 1–65535 中的端口。
 * 桌面版（tools/session-doctor-desktop）复用同一个 startServer，另加一层 Electron 单实例锁。
 */
import { createServer } from "node:http";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { isAbsolute, join, resolve, sep, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { answerSet } from './lib/three-layer.mjs';
import { originalParent } from "./lib/recover-parent.mjs";
import { supersededSummaries, readSession, sessionLines, parseEntries, cutoffIndex, findAnomalies, applyChosen, applyStripBlocks, assertMessageBodiesPreserved, strictFileLines, applyFold, FOLDABLE, STRIPPABLE, measure, verify, writeWithBackup, CLEANABLE, DEFAULTS, applyRelink, applyClean, sessionFileRevision, assertSessionRevision } from "./lib/session-fix.mjs";

// Packaged Electron has no application-script argument; Node and electron <app> do.
const args = process.argv.slice(process.type === "browser" && !process.defaultApp ? 1 : 2);
const pickArg = (name, dflt) => {
	const i = args.indexOf("--" + name);
	return i >= 0 ? args[i + 1] : dflt;
};

/**
 * 路径全部从**当前用户与当前盘**推导，不写死任何绝对路径。
 * 换机器、换盘、换用户名，只要 pi 装在标准的 ~/.pi/agent，这里就跟着走。
 * 三种覆盖，优先级从高到低：命令行参数 > 环境变量 > 推导默认值。
 *
 * 为什么要推导而不是配置：写死的 C:/Users/<用户名>/... 换一台机器就是死路径，
 * 而「会话在哪」这件事 pi 自己已经定了（~/.pi/agent/sessions），再抄一份就是第二个像。
 */
const PI_HOME = process.env.PI_AGENT_HOME || join(homedir(), ".pi", "agent");
/** 同类异常超过这么多条就聚合成一行（见 scanAll 的注释）。 */
/** 折叠口径必须与「扫描时判它是不是异常」的口径一致（2026-12-10 实测）。
 * 大体积页按 minBytes=2048 判出异常，折叠却用 DEFAULTS 的 10240 —— 8~10KB 的超长工具参数
 * 被判为可折、点执行却一个都没折，界面显示「执行完成」而体积不变。
 * 折叠只是把值截成头尾，门槛放低是安全的；不放低就会出现「说得能做、做了没效果」。 */
const FOLD_OPTS = { ...DEFAULTS, minBytes: 2048 };

const SAME_KIND_CAP = 200;
// 默认跳过最后几条：会话文件一直在写，尾巴随时变。把尾巴排除在扫描面之外，
// 「扫描后有变化」就不会把整批执行打回去。
const parseKeepTurns = (value) => {
	if (value === undefined || value === null) return DEFAULTS.keepTurns;
	if (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value))) throw new Error("跳过大轮数必须为整数");
	const count = Number(value);
	if (!Number.isSafeInteger(count) || count < 0 || count > 1000) throw new Error("跳过大轮数必须为 0 到 1000 的整数");
	return count;
};
// 快照只比前这么多条：会话是 append-only，只追加不该判过期。
const SNAPSHOT_MAX = 200;
// Keep full JSONL strings and objects out of Electron's main thread.
const SCAN_CACHE_BYTES = 12 * 1024 * 1024;
const SCAN_CACHE_LIMIT = 128;

/** 不是 pi 会话、但躺在 sessions 目录里的子目录：子代理运行记录、异步任务中间件。
 *  判据：bin/check-scan-scope.mjs 放一个这样的目录，断言它不出现在扫描结果里。 */
const NOT_SESSIONS = new Set(["subagent-artifacts", "subagents", "pi-async"]);
const SESSIONS_ROOT = resolve(pickArg("dir", process.env.SESSION_DOCTOR_DIR || join(PI_HOME, "sessions")));
export function parsePort(args = process.argv.slice(process.type === "browser" && !process.defaultApp ? 1 : 2), env = process.env) {
	const i = args.indexOf("--port");
	const raw = i >= 0 ? args[i + 1] : env.SESSION_DOCTOR_PORT || "7788";
	if (typeof raw !== "string" || !/^\d+$/.test(raw)) throw new Error("--port must be an integer from 1 to 65535");
	const port = Number(raw);
	if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("--port must be an integer from 1 to 65535");
	return port;
}
const PORT = parsePort(args);
const NO_OPEN = args.includes("--no-open");
const BACKUP_ROOT = resolve(pickArg("backup", process.env.SESSION_DOCTOR_BACKUP || join(PI_HOME, ".session-backups")));
/** 前端目录：结构与样式与逻辑全在这里，后端只服务文件 + 三个 API（前后端分离）。 */
const UI_DIR = fileURLToPath(new URL("./session-doctor/", import.meta.url));
const APP_VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const MIME = {
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
};

/** 口径上限：递归深度 2（sessions/<项目>/<文件>），文件数上限 500。超过就报数并截断，不静默。 */
const MAX_DEPTH = 2;
const MAX_SESSION_FILES = 500;

/**
 * 扫会话文件。pi 的布局是 sessions/<项目编码>/<会话>.jsonl，但直接指向某一个项目目录
 * （--dir <项目>）也认——那时该目录自己的名字就是项目名。
 */
function listFiles() {
	if (!existsSync(SESSIONS_ROOT)) return [];
	const out = [];
	const walk = (dir, depth) => {
		let entries;
		try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
		for (const d of entries) {
			const p = join(dir, d.name);
			if (d.isDirectory()) {
				// 点开头的目录是归档/回收（.pideck-archive、.trash），不参与。
				// NOT_SESSIONS 里的目录放的是子代理运行记录与异步中间件，格式与 pi 会话不同
				// （没有 id / parentId / type）。2026-11-26 实测：它们被当成会话扫进来，
				// 报出「思考签名」，执行时按 id 找不到目标，删除那一步却按下标把它们删了。
				if (NOT_SESSIONS.has(d.name)) continue;
				if (depth < MAX_DEPTH && !d.name.startsWith(".")) walk(p, depth + 1);
				continue;
			}
			if (!d.name.endsWith(".jsonl")) continue;
			let size = 0;
			try { size = statSync(p).size; } catch { continue; }
			out.push({ path: p, name: d.name, size, project: projectOf(p) });
		}
	};
	walk(SESSIONS_ROOT, 0);
	return out.sort((a, b) => b.size - a.size);
}

/** 项目标签：会话文件所在的上一级目录名（原样，不猜路径）。 */
function projectOf(file) {
	const parts = file.split(/[\\/]/);
	const dir = parts[parts.length - 2] || "";
	if (!dir) return "(根)";
	// **不试着还原成路径**：pi 把路径编码成 --c--users-x-appdata-roaming-pideck-chat-workspace--，
	// 分隔符和名字里的连字符是同一个字符（chat-workspace），split("-") 会把它拆成 chat\workspace。
	// 猜出来的路径是错的，比不显示更坏。显示原名，UI 里截断、title 给全文。
	return dir;
}

/** 候选 ID 由当前扫描内容派生，执行前重新核对。 */
function candidateId(anomaly, entries) {
	const e = entries[anomaly.entry];
	const subject = typeof e?.id === "string" ? e.id : "line:" + anomaly.entry;
	return createHash("sha256").update(subject + "|" + String(anomaly.block ?? "e") + "|" + anomaly.kind).digest("hex").slice(0, 24);
}
// 聚合操作只允许处理用户看到的那一批。其他类发生变化不影响这份依据。
function groupId(list, entries) {
	const hash = createHash('sha256');
	for (const a of list) hash.update(JSON.stringify([candidateId(a, entries), a.sig, a.repairCandidateId]));
	return hash.digest('hex');
}
function withCandidateId(anomaly, entries) {
	return { ...anomaly, anomalyId: candidateId(anomaly, entries) };
}

/** 四类分组只影响界面怎么摆，不影响判定：kind 已经决定行为。 */
function groupOf(kind) {
	if (kind === "big-toolcall") return "tools";
	if (kind === "old-summary") return "text";
	if (kind === "dup-image" || kind === "image-overflow") return "images";
	return "other";
}

async function inspectSessionFile(path, revision) {
	assertSessionRevision(path, revision);
	const entries = [], hash = createHash("sha256");
	for await (const line of sessionLines(path, Number(revision.size))) {
		if (entries.length < SNAPSHOT_MAX) hash.update(line).update("\n");
		try {
			const entry = JSON.parse(line);
			// Custom payloads are opaque to anomaly inspection.
			if (entry?.type === "custom") delete entry.data;
			entries.push(entry);
		} catch { entries.push(null); }
	}
	assertSessionRevision(path, revision);
	return { entries, snapshot: hash.digest("hex") };
}

async function verifiedRepairs(file, backupRoot, entries, candidates) {
	const verified = [];
	// An orphan checkpoint may be the only witness for restoring its parent.
	const anchors = new Set(candidates.filter(a => a.kind === "broken-link").map(a => a.entry));
	for (const a of candidates) {
		if (anchors.has(a.entry) && a.kind === "stale-custom") continue;
		if (a.kind !== "broken-link") { verified.push(a); continue; }
		const proof = await originalParent(file, backupRoot, entries, a.entry);
		if (proof) verified.push({ ...a, repairCandidateId: proof.id, why: "从同一会话备份原样恢复已核验的父条目" });
	}
	return verified;
}

async function scanOne(f, keepTurns, revision, backupRoot) {
		const { entries, snapshot } = await inspectSessionFile(f.path, revision);
		// A malformed file cannot pass the pre-write integrity check.
		const scannable = !entries.includes(null);
		const candidates = scannable ? findAnomalies(entries, { keepTurns }) : [];
		const repairs = await verifiedRepairs(f.path, backupRoot, entries, candidates);
		const raw = repairs.map(a => withCandidateId(a, entries));
		/**
		 * 同类超过 SAME_KIND_CAP 条就折叠成**一条聚合项**。
		 *
		 * 为什么（2026-11-26 实测）：某插件给每条 assistant 追加了一条上下文改写账本，
		 * 单个文件 12.4 万条。逐条返回 = /api/scan 一次吐 15MB JSON，界面列 12 万行，
		 * 而人真正要做的只有一件事：全清掉。聚合项的 entry = -1（不是合法下标），
		 * 执行时带成员摘要，服务端重新核对该类全部成员。
		 */
		const grouped = new Map();
		for (const a of raw) {
			if (!grouped.has(a.kind)) grouped.set(a.kind, []);
			grouped.get(a.kind).push(a);
		}
		const anomalies = [];
		for (const [kind, list] of grouped) {
			if (kind === "broken-link" || list.length <= SAME_KIND_CAP) { anomalies.push(...list); continue; }
			anomalies.push({
				entry: -1, block: null, kind, count: list.length,
				bytes: list.reduce((n, a) => n + a.bytes, 0),
				aggregate: true,
				why: list[0].why + "（共 " + list.length + " 条，逐条列出没有意义）",
				anomalyId: groupId(list, entries),
			});
		}
		const result = {
			snapshot,
			path: f.path, name: f.name, project: f.project,
			sizeMB: +(f.size / 1048576).toFixed(1),
			entries: entries.length,
			anomalies,
		// 大体积口径照 pi-context-shake 的公开阈值（工具结果/文本 > 2048 字节，同样跳过最近大轮）。
		// 复用同一个 findAnomalies，只换 opts —— 不另写一套判定。
		slim: (scannable ? findAnomalies(entries, { minBytes: 2048, keepTurns }) : [])
			// 老轮次图片走「摘块」（STRIPPABLE），所以两者都要收，否则它根本到不了界面。
		.filter((a) => FOLDABLE.includes(a.kind) || STRIPPABLE.includes(a.kind))
			.sort((x, y) => y.bytes - x.bytes)
			
			.map((a) => ({ ...withCandidateId(a, entries), group: groupOf(a.kind) })),
			saveBytes: anomalies.reduce((n, a) => n + a.bytes, 0),
		};
		return { body: JSON.stringify(result), dependsOnBackups: candidates.some(a => a.kind === "broken-link") };
}

// A failed file must not take down the app or hide the other results.
const SCAN_CACHE = new Map();
let scanCacheBytes = 0;
function rememberScan(path, row) {
	scanCacheBytes -= SCAN_CACHE.get(path)?.bytes ?? 0;
	SCAN_CACHE.delete(path);
	SCAN_CACHE.set(path, row);
	scanCacheBytes += row.bytes;
	while (SCAN_CACHE.size > SCAN_CACHE_LIMIT || scanCacheBytes > SCAN_CACHE_BYTES) {
		const oldest = SCAN_CACHE.keys().next().value;
		scanCacheBytes -= SCAN_CACHE.get(oldest).bytes;
		SCAN_CACHE.delete(oldest);
	}
}
let activeScan;
let latestScan;
let activeApply = false;
function runDoctorWorker(data) {
	return new Promise(resolve => {
		const worker = new Worker(new URL(import.meta.url), {
			workerData: data,
			execArgv: [],
			resourceLimits: { maxOldGenerationSizeMb: data.kind === "apply" ? 8192 : 4096 },
		});
		let result;
		worker.once("message", reply => { result ??= reply; });
		worker.once("error", error => {
			result ??= { reason: error.code === "ERR_WORKER_OUT_OF_MEMORY" ? "memory" : "worker" };
		});
		worker.once("exit", () => resolve(result ?? { reason: "worker" }));
	});
}
function scanResponse(files, keepTurns) {
	if (activeApply) return null;
	const inputs = files.map(file => {
		try { return { file, revision: sessionFileRevision(file.path) }; }
		catch { return { file }; }
	});
	const stamp = JSON.stringify([keepTurns, inputs.map(({file, revision}) => [file.path, revision?.key])]);
	if (activeScan?.stamp === stamp) return activeScan.body;
	if (latestScan?.stamp === stamp) return latestScan.body;
	if (activeScan) return null;
	const request = { stamp };
	activeScan = request;
	request.body = scanAll(inputs, keepTurns).then(result => {
		if (!result.dependsOnBackups && !Object.keys(result.deferred).length && result.bytes <= SCAN_CACHE_BYTES) latestScan = request;
		return result;
	}).finally(() => { activeScan = undefined; });
	return request.body;
}
async function scanAll(inputs, keepTurns) {
	const rows = [], deferred = {};
	const note = reason => { deferred[reason] = (deferred[reason] ?? 0) + 1; };
	let bytes = 2, dependsOnBackups = false;
	for (const {file, revision} of inputs) {
		if (!revision) { note("changed"); continue; }
		const key = revision.key + ":" + keepTurns;
		let row = SCAN_CACHE.get(file.path);
		if (row?.key !== key) {
			const result = await runDoctorWorker({ kind: "scan", file, keepTurns, revision, backupRoot: BACKUP_ROOT })
				.catch(() => ({ reason: "worker" }));
			if (!result.body) { note(result.reason); continue; }
			row = { key, body: result.body, bytes: Buffer.byteLength(result.body) };
			if (result.dependsOnBackups) dependsOnBackups = true;
			else if (row.bytes <= SCAN_CACHE_BYTES) rememberScan(file.path, row);
		}
		bytes += row.bytes + 1;
		rows.push(row.body);
	}
	return { rows, bytes, deferred, dependsOnBackups };
}
if (!isMainThread && workerData?.kind === "scan") {
	const {file, keepTurns, revision} = workerData;
	try {
		parentPort.postMessage(await scanOne(file, keepTurns, revision, workerData.backupRoot));
	} catch (error) {
		parentPort.postMessage({ reason: ["SESSION_CHANGED", "ENOENT"].includes(error.code) ? "changed" : "worker" });
	}
}
if (!isMainThread && workerData?.kind === "apply") {
	const {body, sessionsRoot, backupRoot} = workerData;
	const reply = (status, obj) => parentPort.postMessage({ status, obj });
	try {
		await repairOne(body, sessionsRoot, backupRoot, reply);
	} catch (error) {
		if (error.code === "SESSION_CHANGED") reply(200, { ok: false, stale: true, reason: error.message });
		else reply(500, { ok: false, reason: String(error?.message || error) });
	}
}

function readBody(req) {
	return new Promise((resolveBody, reject) => {
		let raw = "";
		req.on("data", (c) => { raw += c; if (raw.length > 8 * 1024 * 1024) reject(new Error("请求体过大")); });
		req.on("end", () => resolveBody(raw));
		req.on("error", reject);
	});
}

// Large block-only repairs preserve every other line and verify the staged file before commit.
async function repairLargeImages(target, revision, keepTurns, body, backupRoot, json) {
	const { entries, snapshot } = await inspectSessionFile(target, revision);
	const stale = () => json(200, { ok: false, stale: true, reason: "选择项已变化，请重新扫描；没有写盘" });
	if (body.snapshot !== snapshot) return stale();
	const candidates = new Map(findAnomalies(entries, { keepTurns })
		.filter(a => a.kind === "stale-image").map(a => [candidateId(a, entries), a]));
	const wanted = new Map();
	for (const pick of body.entries) {
		const a = candidates.get(pick.anomalyId);
		if (!a || (pick.sig && pick.sig !== a.sig)) return stale();
		if (!wanted.has(a.entry)) wanted.set(a.entry, []);
		const list = wanted.get(a.entry);
		if (!list.some(p => p.block === a.block)) list.push({ ...a, entry: 0 });
	}
	let stripped = 0;
	function* replaceSelected() {
		let i = 0;
		for (const line of strictFileLines(target)) {
			if (!line.trim()) { yield line; continue; }
			const picks = wanted.get(i++);
			if (!picks) { yield line; continue; }
			const result = applyStripBlocks([line], [JSON.parse(line)], picks);
			if (result.stripped !== picks.length) throw new Error("图片位置已变化，拒绝写盘");
			stripped += result.stripped;
			assertMessageBodiesPreserved([line], result.lines);
			yield result.lines[0];
		}
		if (i !== entries.length || stripped !== [...wanted.values()].reduce((sum,list)=>sum+list.length,0)) {
			throw new Error("待写记录数不匹配，拒绝写盘");
		}
	}
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	// Unselected records must match exactly; only selected records need semantic parsing.
	function verifyStaged(before, after) {
		const next = after[Symbol.iterator]();
		let i = 0;
		try {
			for (const original of before) {
				const staged = next.next();
				if (staged.done) throw new Error("暂存文件缺少记录");
				if (original.trim() && wanted.has(i++)) assertMessageBodiesPreserved([original], [staged.value]);
				else if (original !== staged.value) throw new Error("未选记录变化，拒绝写盘");
			}
			if (!next.next().done) throw new Error("暂存文件多出记录");
		} finally { next.return?.(); }
	}
	const { backup } = writeWithBackup(target, replaceSelected(), join(backupRoot, stamp), revision, undefined, verifyStaged);
	return json(200, {
		ok: true, partial: false, stripped, removed: 0, folded: 0, rewired: 0, cleaned: 0, relinked: 0,
		backup: backup.replace(backupRoot + sep, "…/").split(sep).slice(-2).join("/"),
		sizeMB: +(statSync(target).size / 1048576).toFixed(1),
	});
}

async function repairOne(body, sessionsRoot, backupRoot, json) {
	const keepTurns = parseKeepTurns(body.keepTurns);
	const foldOpts = { ...FOLD_OPTS, keepTurns };
	const target = resolve(String(body.path || ""));
	// 只允许扫描根目录下的 .jsonl：挡住「随便传个路径让我覆盖」。
	// 只接受扫描根目录之下的 .jsonl。多项目布局下根是 sessions/，项目层是它的子目录，
	// 所以这里比的是**根**而不是某个具体项目目录 —— 否则第二个项目就写不了。
	if (!target.startsWith(resolve(sessionsRoot) + sep) || !target.endsWith(".jsonl")) {
		json(400, { ok: false, reason: "路径不在会话目录内" });
		return;
	}
	const revision = sessionFileRevision(target);
	if (revision.size >= 384n * 1024n * 1024n && Array.isArray(body.entries) && body.entries.length &&
		body.entries.every(a => a?.kind === "stale-image" && !a.aggregate)) {
		return repairLargeImages(target, revision, keepTurns, body, backupRoot, json);
	}
	const { lines, entries } = await readSession(target);
	assertSessionRevision(target, revision);
	// The unchanged lines and parsed records are reused across planning and verification.
	const byLine = new Map(lines.flatMap((line, i) => entries[i] === null ? [] : [[line, entries[i]]]));
	const parseLine = line => {
		if (!byLine.has(line)) byLine.set(line, JSON.parse(line));
		return byLine.get(line);
	};
	const measureLines = value => measure(value, parseLine);
	const scanEnd = cutoffIndex(entries, keepTurns);
	const sourceLines = lines.slice(0, scanEnd);
	const sourceEntries = entries.slice(0, scanEnd);
	const skippedLines = lines.slice(scanEnd);
	const before = measureLines(sourceLines);
	// 聚合项（entry=-1、aggregate=true）：服务端自己重新判定该类**全部**条目。
	// 为什么不做成「界面传 12 万个下标」：那既超过请求体上限，又把判定复制到界面上 ——
	// 判定只能有一处。这里复用的是同一个 findAnomalies。
	const entriesIn = Array.isArray(body.entries) ? body.entries : [];
	const aggKinds = new Set(entriesIn.filter((a) => a.aggregate).map((a) => a.kind));
	const strict = await verifiedRepairs(target, backupRoot, entries, findAnomalies(entries, { keepTurns }));
	const loose = findAnomalies(entries, { minBytes: 2048, keepTurns })
		.filter(a => FOLDABLE.includes(a.kind) || STRIPPABLE.includes(a.kind));
	const expanded = strict.filter(a => aggKinds.has(a.kind));
	const seen = new Set();
	const currentAnomalies = [];
	for (const a of [...strict, ...loose]) {
		const id = candidateId(a, entries);
		if (seen.has(id)) continue;
		seen.add(id);
		currentAnomalies.push({ ...a, anomalyId: id });
	}
	const currentById = new Map(currentAnomalies.map((a) => [a.anomalyId, a]));
	// 只认当前范围中的候选。内容相同但位置不唯一时要求重新扫描。
	const bySig = new Map();
	for (const a of currentAnomalies) {
		if (a.sig) bySig.set(a.sig, bySig.has(a.sig) ? null : a);
	}
	const resolved = [];
	for (const item of entriesIn) {
		if (item.aggregate && item.kind !== "broken-link") {
			const group = expanded.filter(a => a.kind === item.kind);
			if (group.length <= SAME_KIND_CAP || item.anomalyId !== groupId(group, entries)) {
				json(200, { ok: false, stale: true, reason: '整组成员已变化，未写盘，请重新扫描后再选择' });
				return;
			}
			resolved.push(item);
			continue;
		}
		let hit = currentById.get(item.anomalyId);
		if (item.sig && hit?.sig !== item.sig) hit = bySig.get(item.sig);
		if (!hit || hit.kind !== item.kind || (hit.kind === "broken-link" && (!item.repairCandidateId || item.aggregate)) || (item.repairCandidateId && item.repairCandidateId !== hit.repairCandidateId)) {
			json(200, { ok: false, stale: true, reason: "选择项已变化或超出当前扫描范围，未写盘，请重新扫描" });
			return;
		}
		resolved.push(hit);
	}
	if (resolved.length === 0) {
		// 这一类已经干净了：不是失败，是没事可做。空手回去比报错更符合「点了就该有结果」。
json(200, { ok: true, folded: 0, removed: 0, partial: false, note: "这一类已经清理干净，本次没有可处理的内容", sizeMB: Math.round(statSync(target).size / 104857.6) / 10 });
		return;
	}
	const chosen = [...expanded, ...resolved.filter((a) => !a.aggregate)]
		.map((a) => ({ entry: a.entry, block: a.block, kind: a.kind, ...(typeof a.repairCandidateId === "string" ? { repairCandidateId: a.repairCandidateId } : {}) }));
	// Ordinary missing parents require a snapshot witness. Reconnecting by timestamp
	// can join a different branch or put two user turns next to each other.
	const broken = chosen.filter(a => a.kind === "broken-link");
	const rl = applyRelink(sourceLines, sourceEntries, chosen.filter(a => a.kind !== "broken-link"));
	const cleanIds = chosen.filter((a) => CLEANABLE.includes(a.kind)).map((a) => entries[a.entry]?.id).filter((id) => typeof id === 'string');
	const cl = applyClean(rl.lines, sourceEntries, chosen);
	if (cl.cleaned) {
		const cleanCheck = verify(measureLines(rl.lines), measureLines(cl.lines), { usersMerged: 0, asstRemoved: 0, editsRevoked: 0, thinkRemoved: 0, signatureOnly: true, cleanIds, cleaned: cl.cleaned });
		if (!cleanCheck.ok) { json(200, { ok: false, reason: "清签名改变了其他内容，已拒绝写盘", checks: cleanCheck.checks }); return; }
	}
	const fold = applyFold(cl.lines, parseEntries(cl.lines, parseLine), chosen, foldOpts);
	// 折叠改过内容，重新解析一遍给删除那一步用（行数与顺序都没变，下标仍然对齐）。
	const foldedEntries = parseEntries(fold.lines, parseLine);
	// 按勾选执行，**不重新判断异常**：界面里人勾了 3 条却删了 50 条是不可接受的。
	// 保护段可以引用旧条目。与扫描共用边界，只合并由删除产生的新相邻提问。
	const rm = applyChosen(fold.lines, foldedEntries, chosen, entries.slice(scanEnd), parseLine);
	// Recover after index-based folding/removal; chosen indices describe the original
	// selection, while the child in the output is found by its original ID.
	let afterFold = [...rm.lines, ...skippedLines];
	let restoredParents = 0, restoredCalls = 0;
	const handled = new Set();
	for (const pick of broken) {
		const childId = entries[pick.entry]?.id;
		if (handled.has(childId)) continue;
		handled.add(childId);
		const parsed = parseEntries(afterFold, parseLine);
		const position = parsed.findIndex(e => e?.id === childId);
		const restored = position >= 0 && position < afterFold.length - skippedLines.length
			? await originalParent(target, backupRoot, parsed, position) : null;
		if (restored && restored.id === pick.repairCandidateId) {
			afterFold.splice(position, 0, restored.line);
			if (restored.tool) restoredCalls++;
			restoredParents += 1;
		} else {
			json(200, { ok: false, stale: true, reason: "原父条目或相关分支已变化，本文件未写入，请重新扫描" });
			return;
		}
	}
	rl.relinked += restoredParents;
	const after = measureLines(afterFold.slice(0, afterFold.length - skippedLines.length));
	const expected = {
		relinked: rl.relinked, restoredCalls, compactionRelinkIds: rl.compactionRelinkIds,
		cleaned: cl.cleaned, cleanIds, usersMerged: rm.usersMerged,
		asstRemoved: rm.asstRemoved, editsRevoked: rm.editsRevoked, thinkRemoved: rm.thinkRemoved,
		foldsImages: chosen.some(a => a.kind === "image-overflow"), maxImages: DEFAULTS.maxImages,
	};
	const v = verify(before, after, expected);
	if (!v.ok) {
		json(200, { ok: false, reason: "结构判据不通过，已拒绝写盘", checks: v.checks, relinkSkipped: rl.skipped, relinkSkipReasons: rl.skipReasons });
		return;
	}
	const changed = afterFold.length !== lines.length || afterFold.some((line, i) => line !== lines[i]);
	const writeVerdict = answerSet(
		{ changed, relinkSkipped: rl.skipped },
		[
			{ id: "no-change", when: (x) => !x.changed && !x.relinkSkipped, why: "选中的异常没有可执行修复，未写盘" },
			{ id: "relink-skipped", when: (x) => !x.changed && x.relinkSkipped > 0, why: "选中的断链没有可验证修复来源，未写盘" },
		],
	);
	if (writeVerdict.verdict !== "allowed") {
		if (writeVerdict.verdict !== "blocked") {
			json(200, { ok: false, reason: "写入条件未验证，未写盘：" + writeVerdict.why });
			return;
		}
		json(200, { ok: true, folded: 0, removed: 0, partial: rl.skipped > 0, note: writeVerdict.why, relinkSkipped: rl.skipped, relinkSkipReasons: rl.skipReasons, backup: null, sizeMB: Math.round(statSync(target).size / 104857.6) / 10 });
		return;
	}
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	// 只接受纯追加。等长改写和截断都会使刚验证的修复失效。
	const expectRev = sessionFileRevision(target);
	if (restoredParents && expectRev.key !== revision.key) {
		json(200, { ok: false, stale: true, reason: "恢复原父条目期间会话已变化，未写盘，请重新扫描" });
		return;
	}
	let curLines = lines;
	if (expectRev.key !== revision.key) {
		curLines = [];
		for await (const line of sessionLines(target, Number(expectRev.size))) curLines.push(line);
	}
	assertSessionRevision(target, expectRev);
	if (curLines !== lines && (curLines.length < lines.length || lines.some((line, i) => line !== curLines[i]))) {
		json(200, { ok: false, stale: true, reason: "修复期间历史已变化，未写盘，请重新扫描" });
		return;
	}
	if (curLines.length > lines.length && chosen.some(a => a.block === -1)) {
		const safe = supersededSummaries(parseEntries(curLines, parseLine));
		if (chosen.some(a => a.block === -1 && !safe.has(entries[a.entry]?.id))) {
			json(200, { ok: false, stale: true, reason: '会话新增分支仍需原摘要，未写入，请重新扫描' });
			return;
		}
	}
	const outLines = curLines.length === lines.length ? afterFold : afterFold.concat(curLines.slice(lines.length));
	// 保护段及并发追加段不参与变换，但仍可能引用本次删除的条目。
	if (curLines.length > scanEnd) {
		const final = verify(measureLines(curLines), measureLines(outLines), { ...expected, foldsImages: false });
		if (!final.ok) {
			json(200, { ok: false, reason: "整份会话校验失败，未写入。请检查受保护或新追加的消息是否仍引用所选条目。", checks: final.checks });
			return;
		}
	}
	const { backup } = writeWithBackup(target, outLines, join(backupRoot, stamp), expectRev);
	// 最近 10 份始终保留，其余只清理满 7 天的备份。
	// The backup root can be shared with Pi and other writers; a repair never purges history.
	json(200, {
		ok: true, partial: rl.skipped > 0, removed: rm.removed, stripped: rm.stripped, rewired: rm.rewired, relinked: rl.relinked, restoredParents, relinkSkipped: rl.skipped, relinkSkipReasons: rl.skipReasons, cleaned: cl.cleaned,
		cleanSeen: cl.seen, cleanMissing: cl.missing,
		// folded 必报：折了 20 张图而返回里没有这个数，日志就会写「无变化」——
		// 那是关于一次真实改动的假话（2026-11-26 实测：折完 40→20 张，日志显示无变化）。
		folded: fold.folded,
		// 收了几个旧备份也报出来：不报的话「备份目录为什么变小了」没人说得清。
		backupsPruned: 0,
		sizeMB: +(statSync(target).size / 1048576).toFixed(1),
		backup: backup.replace(backupRoot + sep, "…/").split(sep).slice(-2).join("/"),
		checks: v.checks,
	});
}

/**
 * 建服务实例，**不监听**。CLI 与桌面版共用这一份 handler —— 两份 handler 就是两份判据口径，
 * 迟早一个改了另一个没改（这一族错今天已经犯过一次：界面与两个 CLI 的判定分叉）。
 */
export function createDoctorServer() {
	return createServer(async (req, res) => {
	const url = new URL(req.url, "http://127.0.0.1");
	const json = (code, obj) => {
		res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
		res.end(JSON.stringify(obj));
	};
	try {
		// 令牌已去掉（2026-11-25 用户原话：「不要随机，我本地使用，很安全」）。
		// 反复打开时「刷新后 URL 丢令牌变 403」是自己给自己找的麻烦；只监听 127.0.0.1，
		// 且路径校验仍在（只接受会话目录下的 .jsonl），防的是手误不是外人。
		// 静态文件：前端是独立目录（index.html / app.css / *.js / vendor/），
		// 后端只按请求路径读盘，不再内联 HTML。前后端分离在这一行体现。
		if (!url.pathname.startsWith("/api/")) {
			const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\//, "");
			// normalize 之后必须仍在 UI_DIR 内：挡掉 ../ 穿越（防手误，不是防外人）。
			const full = normalize(join(UI_DIR, rel));
			if (!full.startsWith(normalize(UI_DIR)) || !existsSync(full) || statSync(full).isDirectory()) {
				json(404, { ok: false, reason: "no such file: " + rel });
				return;
			}
			const ext = full.slice(full.lastIndexOf("."));
			res.writeHead(200, {
				"content-type": MIME[ext] || "application/octet-stream",
				// 本地工具，改了文件刷新就要看到；不缓存省掉「改了没生效」的排查。
				"cache-control": "no-store",
			});
			res.end(rel === "index.html" ? readFileSync(full, "utf8").replaceAll("__APP_VERSION__", APP_VERSION) : readFileSync(full));
			return;
		}
		// 探活：第二次双击靠它判断「已经在跑的那一个」。故意不读盘、不扫描，毫秒级。
		if (url.pathname === "/api/ping") {
			json(200, { ok: true, app: "session-doctor", dir: SESSIONS_ROOT, backup: BACKUP_ROOT, pid: process.pid });
			return;
		}
		if (url.pathname === "/api/scan") {
			const keepTurns = parseKeepTurns(url.searchParams.get("keepTurns"));
			const candidates = listFiles();
			const files = candidates.slice(0, MAX_SESSION_FILES);
			res.setHeader("X-Session-Omitted", String(candidates.length - files.length));
		const scan = scanResponse(files, keepTurns);
		if (!scan) return json(409, { ok: false, reason: "另一个扫描尚未结束，请稍后重试。" });
		const { rows, deferred } = await scan;
		res.setHeader("X-Session-Deferred", JSON.stringify(deferred));
		res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
		// Write each file's row separately; do not join another full response string.
		res.write("[");
		for (let i = 0; i < rows.length; i++) {
			if (i) res.write(",");
			if (!res.write(rows[i])) {
				if (res.destroyed) return;
				await new Promise(resolve => {
					const done = () => {
						res.off("drain", done);
						res.off("close", done);
						resolve();
					};
					res.once("drain", done);
					res.once("close", done);
				});
				if (res.destroyed) return;
			}
		}
		res.end("]");
			return;
		}
		if (url.pathname === "/api/apply" && req.method === "POST") {
			const body = JSON.parse(await readBody(req));
			if (activeApply || activeScan) return json(409, { ok: false, reason: "另一个扫描或修复尚未结束，请稍后重试。" });
			activeApply = true;
			try {
				const reply = await runDoctorWorker({ kind: "apply", body, sessionsRoot: SESSIONS_ROOT, backupRoot: BACKUP_ROOT });
				if (reply.reason === "memory") return json(500, { ok: false, reason: "修复线程内存不足，请重新扫描并核对备份；写入状态未确认。" });
				if (reply.reason) return json(500, { ok: false, reason: "修复进程未返回结果，请重新扫描并检查备份；写入状态未确认。" });
				return json(reply.status, reply.obj);
			} finally { activeApply = false; }
		}
		json(404, { ok: false, reason: "not found" });
	} catch (error) {
		if (error?.code === "SESSION_CHANGED") {
			json(200, { ok: false, stale: true, reason: error.message });
			return;
		}
		json(500, { ok: false, reason: String(error && error.message ? error.message : error) });
	}
	});
}

/**
 * 起服务（可复用）：默认端口固定 7788，不随机。
 *
 * 「我可能会反复打开」用**单实例复用**解决，而不是换端口：
 *   1. 通过 /api/ping 确认在运行的会话医生使用同一会话目录和备份目录，才复用。
 *   2. 7788 被别的程序占着，抛 ALREADY_TAKEN，调用方如实报，不偷偷换端口。
 * 反例（2026-11-25 真机截图）：旧版直接抛 EADDRINUSE 整段栈，窗口停在
 * 「Press any key」，人只会以为工具坏了。
 */
export async function startServer({ port = PORT } = {}) {
	const running = await pingDoctor(port);
	if (running) {
		const sameRoot = (advertised, requested) =>
			typeof advertised === "string" && isAbsolute(advertised) && resolve(advertised) === requested;
		if (!sameRoot(running.dir, SESSIONS_ROOT) || !sameRoot(running.backup, BACKUP_ROOT)) {
			const error = new Error("端口 " + port + " 上的会话医生使用不同或无法确认的会话/备份目录，请换端口或关闭旧实例。");
			error.code = "EADDRINUSE";
			throw error;
		}
		return { reused: true, port, info: running, close: async () => undefined };
	}
	const server = createDoctorServer();
	await new Promise((resolvePort, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => {
			server.removeListener("error", reject);
			resolvePort(undefined);
		});
	}).catch((error) => {
		const wrapped = new Error(error?.code === "EADDRINUSE"
			? "端口 " + port + " 被别的程序占着（不是本工具）"
			: String(error?.message || error));
		wrapped.code = error?.code;
		throw wrapped;
	});
	return {
		reused: false,
		port: server.address().port,
		info: null,
		close: () => new Promise((r) => server.close(() => r(undefined))),
	};
}

/** 该端口上跑的是不是自己。超时 800ms，避免对着空端口等系统默认的几十秒。 */
export async function pingDoctor(port = PORT) {
	try {
		const r = await fetch("http://127.0.0.1:" + port + "/api/ping", { signal: AbortSignal.timeout(800) });
		if (!r.ok) return null;
		const info = await r.json();
		return info?.app === "session-doctor" ? info : null;
	} catch {
		return null;
	}
}

function openBrowser(link) {
	if (NO_OPEN) return;
	// 不拼 shell 字符串（Semgrep 审出的命令注入面）：参数走数组，不经过 cmd.exe。
	// link 是内部拼的 http://127.0.0.1:<port>/，即便如此也不该留一个「谁调用谁负责转义」的口子。
	try {
		const opener = process.platform === "win32" ? "rundll32" : process.platform === "darwin" ? "open" : "xdg-open";
		const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", link] : [link];
		spawn(opener, args, { detached: true, stdio: "ignore" }).unref();
	} catch { /* 打不开浏览器不影响本地服务 */ }
}

// ── CLI：只有直接跑这个文件时才执行；被桌面版 import 时不执行任何副作用 ──
// 路径换算必须用 fileURLToPath，不能用 new URL(...).pathname：
// 后者返回的是 URL 编码后的串，中文目录会被编成 %E4%BC%9A%E8%AF%9D…，
// 与 process.argv[1] 解出的真实路径永远不相等 —— 于是 invokedDirectly 恒假、
// 这个文件静默退出 rc=0、什么都不做，而且一个字节的报错都没有。
// 2026-11-26 实测：装到 C:/tmp/inst5/会话医生/... 后跑 node bin/session-doctor.mjs --no-open，
// rc=0，stdout/stderr 全空；同一份代码在纯 ASCII 路径下正常。产品名就是中文，所以这条必踩。
const invokedDirectly = (() => {
	try {
		if (!process.argv[1]) return false;
		return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
})();

if (isMainThread && invokedDirectly) {
	(async () => {
		const link = "http://127.0.0.1:" + PORT + "/";
		const started = await startServer({ port: PORT });
		if (started.reused && !args.includes("--new")) {
			console.log("已经在跑了（pid " + started.info.pid + "），直接打开界面。");
			console.log("界面 " + link);
			openBrowser(link);
			// 给浏览器一点时间接住这条命令再退出，否则 start 可能被一起收掉。
			await new Promise((r) => setTimeout(r, 400));
			process.exit(0);
		}
		console.log("界面 " + link);
		openBrowser(link);
		console.log("按 Ctrl+C 结束。");
		process.on("SIGINT", () => { void started.close(); process.exit(0); });
	})().catch((error) => {
		console.error("起服务失败：" + (error?.message || error));
		process.exit(error?.code === "EADDRINUSE" ? 1 : 1);
	});
}
