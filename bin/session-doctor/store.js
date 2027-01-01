/**
 * 前端状态机 + 订阅。界面只读这里的状态，只通过 action 改状态。
 *
 * 为什么要有它（用户原话：「我要知道他到底在没在运行，要有状态机」）：
 * 之前把 phase 存在一个 let 里、各处自己改按钮文案，结果出现「转圈转着但按钮能点」
 * 「报错了转圈还在转」——因为没有一个地方负责把四个指示器一起复位。
 * 现在 **setState 是唯一的写入口**，视图是 state 的纯函数。
 *
 *   idle ──scan→ scanning ──ok→ idle
 *                     └─err→ error ──retry→ scanning
 *   idle ──apply→ applying ──ok→ scanning（改完自动重扫）
 *                     └─err→ error
 */

import { DEFAULT_KEEP_TURNS } from "./turns.js";
import { actionOf, metaOf, canExecute, ACTIONS } from "./kinds.js";

export const PHASE = {
	IDLE: "idle",
	SCAN: "scanning",
	APPLY: "applying",
	ERROR: "error",
};

// 执行和复扫是独立结果。不能用执行摘要覆盖复扫失败或范围限制。
export function afterApplyScan(state, failed, issues = ["执行结果待核对"]) {
	if (!failed || state.phase !== PHASE.IDLE) return {};
	const issue = failed + " 项存在问题：" + [...issues].join("、") + "。具体原因见日志。";
	return { warn: [state.warn, issue].filter(Boolean).join(" ") };
}

/** 「全部会话」伪文件的索引。真实文件从 0 开始，-1 不会撞。 */
export const ALL = -1;

const listeners = new Set();

let state = {
	phase: PHASE.IDLE,
	keepTurns: DEFAULT_KEEP_TURNS,
	files: [],
	/** 当前选中：ALL 或文件下标 */
	cur: ALL,
	/** 已勾选：Set<"<fileIdx>|<entry>:<block|e>"> */
	picks: new Set(),
	/** 最近一次成功扫描的时刻与耗时 */
	stamp: "",
	durationMs: 0,
	/** 出错时的可读原因 */
	error: "",
	/** 部分成功的可读原因（例如「3 个文件被拒绝写盘」）。与 error 分开：
	 *  error 是「这次没连上/没跑成」，warn 是「跑完了但有几份没写」。两者混用会让界面把
	 *  「服务正常、只是有拒绝」显示成「连不上本地服务」（2026-11-25 用户截图指出）。 */
	warn: "",
	/** 执行进度（applying 时用）：{ done, total, note } */
	progress: null,
};

export function getState() {
	return state;
}

export function subscribe(fn) {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

export function setState(patch) {
	state = { ...state, ...patch };
	for (const fn of listeners) fn(state);
}

/** 勾选键：必须含文件下标。全局视图里同一个 entry 号在不同文件里是不同东西。 */
export function pickKey(fileIdx, a) {
	return fileIdx + "|" + a.kind + "|" + a.entry + ":" + (a.block === null || a.block === undefined ? "e" : a.block);
}

/** 普通异常和大块候选共用一张清单。 */
export function listOf(f) {
	if (!f) return [];
	// 两份列表保护相同轮次。大块按较低阈值入选，按位置和类型去重。
	const FOLD_KINDS = new Set(["old-summary", "big-toolcall", "dup-image", "image-overflow", "stale-image"]);
	const seen = new Set();
	const out = [];
	for (const a of [...(f.slim || []), ...(f.anomalies || []).filter((x) => !FOLD_KINDS.has(x.kind))]) {
		const k = a.kind + "|" + a.entry + "|" + a.block;
		if (seen.has(k)) continue;
		seen.add(k);
		out.push(a);
	}
	return out;
}

function scopeOf(s = state) {
	return s.cur === ALL
		? s.files.map((f, fi) => [f, fi])
		: (s.files[s.cur] ? [[s.files[s.cur], s.cur]] : []);
}

/** 当前视图要显示的异常（每条带 fileIdx / fileName）。 */
export function visibleAnomalies(s = state) {
	if (s.cur === ALL) {
		const out = [];
		s.files.forEach((f, fi) => {
			for (const a of listOf(f)) out.push({ ...a, fileIdx: fi, fileName: f.name });
		});
		// 聚合行（一行代表成百上千条）排最前：虚拟化只渲视口内的十几行，
		// 排在十万条明细后面就等于看不见。2026-11-26 实测：新加的「思考签名」一类
		// 把「改写账本」聚合行挤出视口，人以为那类问题不存在。
		out.sort((x, y) => (y.aggregate ? 1 : 0) - (x.aggregate ? 1 : 0));
		return out;
	}
	const f = s.files[s.cur];
	if (!f) return [];
	return listOf(f).map((a) => ({ ...a, fileIdx: s.cur, fileName: f.name }));
}

/**
 * 单个文件的统计。**唯一算法**——顶栏、汇总卡、每张文件卡片都从这里取。
 * 2026-11-25 截图实测：卡片自己又写了一遍 remove/fold 过滤（还绕过了 metaOf），
 * 于是同一个文件在卡片上写「可折 2」、在清单里有 3 条 —— 两处各算一遍必然分叉。
 */
export function fileTotals(f) {
	let anomalies = 0, removable = 0, foldable = 0, stripped = 0, relink = 0, clean = 0, report = 0, bytes = 0;
	for (const a of listOf(f) || []) {
		// 聚合行代表的是一批（悬空编辑 250 条就是一行）。计数按**真实条数**，
		// 否则卡片写「可删 1」而执行真删 250 条 —— 关于不可逆动作的假话。2026-12-11 统一口径。
		const n = a.aggregate ? (a.count || 1) : 1;
		anomalies += n;
		if (canExecute(a)) bytes += a.bytes || 0;
		const act = actionOf(a.kind);
		if (act === "remove") removable += n;
		else if (act === "fold") foldable += n;
		else if (act === "strip" || act === "image") stripped += n;
		else if (act === "relink" && canExecute(a)) relink += n;
		else if (act === "clean") clean += n;
		else report += n;
	}
	return { anomalies, removable, foldable, stripped, relink, clean, report, bytes };
}

/** 统计：顶栏与汇总卡共用同一份算法。 */
export function totals(s = state) {
	let anomalies = 0, removable = 0, foldable = 0, stripped = 0, relink = 0, clean = 0, report = 0, bytes = 0;
	for (const f of s.files) {
		const t = fileTotals(f);
		anomalies += t.anomalies; removable += t.removable; foldable += t.foldable; stripped += t.stripped; bytes += t.bytes; relink += t.relink; clean += t.clean; report += t.report;
	}
	return { files: s.files.length, anomalies, removable, foldable, stripped, relink, clean, report, bytes };
}

/** 已勾选条目的统计。 */
export function picked(s = state) {
	let n = 0, bytes = 0;
	const scope = visibleAnomalies(s);
	for (const a of scope) {
		if (canExecute(a) && s.picks.has(pickKey(a.fileIdx, a))) {
			n += a.aggregate ? a.count : 1;
			bytes += a.bytes || 0;
		}
	}
	return { n, bytes };
}

/** 勾选/取消一条。 */
export function togglePick(fileIdx, anomaly, on) {
	const next = new Set(state.picks);
	const k = pickKey(fileIdx, anomaly);
	if (on && canExecute(anomaly)) next.add(k); else next.delete(k);
	setState({ picks: next });
}

/**
 * 按类别批量勾选（replace 语义：先清空）。
 *
 * 作用域 = **当前视图**。「勾选全部可删」在单文件视图里若把别的文件也勾上，
 * 人看到自己只盯着 A，点一下执行却改了 B —— 屏幕上没有任何东西指出这一点。
 * 2026-11-25 修：单文件视图只勾那一个文件；「全部会话」视图才遍及所有文件。
 */
export function pickKinds(actions) {
	const next = new Set();
	const scope = state.cur === ALL
		? state.files.map((f, fi) => [f, fi])
		: (state.files[state.cur] ? [[state.files[state.cur], state.cur]] : []);
	for (const [f, fi] of scope) {
		for (const a of listOf(f)) if (canExecute(a) && actions.includes(actionOf(a.kind))) next.add(pickKey(fi, a));
	}
	setState({ picks: next });
}

/** 当前视图里的异常按 kind 分组：给「每类一个复选框」用。
 *  count 用真实条数（聚合项算 count 条），picked 同理 —— 否则复选框写「1」实际 12 万条。
 *  full = 这一类在当前视图里全被勾上（复选框只在三态都一致时才叫「全选」）。
 */
export function kindGroups(s = state) {
	const scope = scopeOf(s);
	const map = new Map();
	for (const [f, fi] of scope) {
		for (const a of listOf(f) || []) {
			const n = a.aggregate ? a.count : 1;
			if (!canExecute(a)) continue;
			let g = map.get(a.kind);
			if (!g) { g = { kind: a.kind, count: 0, picked: 0 }; map.set(a.kind, g); }
			g.count += n;
			if (s.picks.has(pickKey(fi, a))) g.picked += n;
		}
	}
	const out = [];
	for (const g of map.values()) {
		if (!g.count) continue;
		out.push({ ...g, ...metaOf(g.kind), full: g.picked >= g.count });
	}
	out.sort((a, b) => b.count - a.count);
	return out;
}

/** 按动作分组统计（给「全部可删/可折/可接/可清」四个复选框）。
 *  count 用真实条数（聚合项算 count 条），否则复选框写 1、实际两万条。
 */
export function actionGroups(s = state) {
	const map = new Map();
	for (const [f, fi] of scopeOf(s)) {
		for (const a of listOf(f) || []) {
			const act = actionOf(a.kind);
			if (!ACTIONS[act] || !canExecute(a)) continue;
			const n = a.aggregate ? a.count : 1;
			let g = map.get(act);
			if (!g) { g = { act, ...ACTIONS[act], count: 0, picked: 0 }; map.set(act, g); }
			g.count += n;
			if (s.picks.has(pickKey(fi, a))) g.picked += n;
		}
	}
	const out = [];
	for (const g of map.values()) out.push({ ...g, full: g.picked >= g.count });
	return out;
}

/** 三态勾选一组动作：这一类已全选就整个取消，否则整个勾上。
 *  用 toggle 而不是 replace 的原因：replace 会在人勾了第 5 类之后把前 4 类清掉。
 */
export function toggleActions(acts) {
	const want = [];
	for (const [f, fi] of scopeOf()) for (const a of listOf(f) || []) {
		if (acts.includes(actionOf(a.kind)) && canExecute(a)) want.push([fi, a]);
	}
	if (!want.length) return;
	const all = want.every(([fi, a]) => state.picks.has(pickKey(fi, a)));
	const next = new Set(state.picks);
	for (const [fi, a] of want) {
		const key = pickKey(fi, a);
		if (all) next.delete(key); else next.add(key);
	}
	setState({ picks: next });
}

/** 全选 / 全不选（当前视图，仅包含可执行项）。 */
export function toggleAll() {
	// 用 visibleAnomalies 而不是 listOf：界面渲染的是 visibleAnomalies（含跨档聚合行），
	// 两边不同源就会出现「全选点了却没勾上」（2026-12-11 用户实测：已勾选 0、可折 2159）。
	const want = visibleAnomalies(state).filter(canExecute);
	if (!want.length) return;
	const all = want.every((a) => state.picks.has(pickKey(a.fileIdx, a)));
	const next = new Set(state.picks);
	for (const a of want) {
		const key = pickKey(a.fileIdx, a);
		if (all) next.delete(key); else next.add(key);
	}
	setState({ picks: next });
}

/** 勾选/取消某一类（当前视图作用域）。已经是全选就整类取消，否则整类勾上。 */
export function toggleKind(kind) {
	const hit = visibleAnomalies(state).filter((a) => a.kind === kind && canExecute(a));
	if (!hit.length) return;
	const all = hit.every((a) => state.picks.has(pickKey(a.fileIdx, a)));
	const next = new Set(state.picks);
	for (const a of hit) {
		const k = pickKey(a.fileIdx, a);
		if (all) next.delete(k); else next.add(k);
	}
	setState({ picks: next });
}

/** 把勾选整理成「按文件分组」的请求体。没勾的文件不出现。 */
/** 当前视图中已勾选但缺少安全修复来源的异常。全选照常勾选，执行前显式说明这些项被跳过。 */
export function unavailablePicks(s = state) {
	const out = [];
	for (const a of visibleAnomalies(s)) {
		if (s.picks.has(pickKey(a.fileIdx, a)) && !canExecute(a)) out.push({ file: a.fileName, anomaly: a });
	}
	return out;
}

export function groupPicks(s = state) {
	const byFile = new Map();
	const push = (fi, a) => {
		const f = s.files[fi];
		if (!f) return;
		if (!byFile.has(fi)) {
			byFile.set(fi, {
				index: fi, path: f.path, name: f.name, sizeMB: f.sizeMB, snapshot: f.snapshot,
				entries: [], counts: {}, bytes: 0,
			});
		}
		const g = byFile.get(fi);
		const entry = a.aggregate
			? { entry: -1, block: null, kind: a.kind, aggregate: true, anomalyId: a.anomalyId }
			: { entry: a.entry, block: a.block, kind: a.kind, ...(typeof a.anomalyId === "string" ? { anomalyId: a.anomalyId } : {}), ...(typeof a.sig === "string" ? { sig: a.sig } : {}), ...(typeof a.repairCandidateId === "string" ? { repairCandidateId: a.repairCandidateId } : {}) };
		g.entries.push(entry);
		const n = a.aggregate ? a.count : 1;
		const action = actionOf(a.kind);
		g.counts[action] = (g.counts[action] || 0) + n;
		g.bytes += a.bytes || 0;
	};
	// 与界面同源：visibleAnomalies（含跨档聚合行）。
	// 跨档行（fileIdx=-1）展开成「每个文件一项同类聚合」——界面一行，服务端逐档执行。
	for (const a of visibleAnomalies(s)) {
		if (!s.picks.has(pickKey(a.fileIdx, a)) || !canExecute(a)) continue;
		if (a.fileIdx < 0 || a.acrossFiles) {
			// 只对「真的有这一类」的文件展开：全部展开会让 15 个文件都提交一遍，
			// 大部分文件的该项是空的，服务端逐个回「无变化」。2026-12-11 循环实测到。
			const list = Array.isArray(a.fileIdxes) && a.fileIdxes.length ? a.fileIdxes : s.files.map((_, i) => i);
			for (const fi of list) push(fi, a);
			continue;
		}
		push(a.fileIdx, a);
	}
	return [...byFile.values()];
}
