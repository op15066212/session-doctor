/**
 * 接线层：api（请求）· store（状态）· components（视图）三者在这里汇合。
 *
 * 一个动作 = 改一次 state，视图由 subscribe → render 自动重画。
 * 动作里**绝不直接碰 DOM** —— 那是「点了状态变了但没重画」的来源。
 */
import { h, render } from "./vendor/preact.mjs";
import htm from "./vendor/htm.mjs";
import { savedKeepTurns } from "./turns.js";
import { api } from "./api.js";
import { afterApplyScan, PHASE, ALL, getState, totals, setState, subscribe, togglePick, toggleAll, toggleActions, toggleKind, groupPicks, unavailablePicks } from "./store.js";
import { fmtClock } from "./format.js";
import { TopBar, ErrorBar, WarnBar, StatusBar, Sidebar, Toolbar, RowList, LogPanel, Splitter, ConfirmDialog } from "./components.js";

// 记住上次拖出来的分割位置：侧栏宽度、日志高度。读不到就用 CSS 默认值。
// 读到之后必须夹一次（2026-12-10 实测）：日志面板被拖到占满整屏时，h 会被原样存下来，
// 重启后主面板只剩几十像素，三个页签的列表全看不见——用户以为是页面坏了。
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
try {
	setState({ keepTurns: savedKeepTurns(localStorage.getItem("sd.keepTurns")) });
	const vw = window.innerWidth || 1200;
	const vh = window.innerHeight || 800;
	const w = Number(localStorage.getItem("sd.sideW"));
	if (Number.isFinite(w) && w > 0) {
		document.documentElement.style.setProperty("--side-w", clamp(w, 160, Math.max(200, vw * 0.5)) + "px");
	}
	const h = Number(localStorage.getItem("sd.logH"));
	if (Number.isFinite(h) && h > 0) {
		document.documentElement.style.setProperty("--log-h", clamp(h, 40, Math.max(80, vh * 0.45)) + "px");
	}
} catch { /* 隐私模式：忽略 */ }

// 窗口变小（或在更小的屏上重开）时，旧的 --log-h 会再次把主面板压扁：跟着视口重夹。
window.addEventListener("resize", () => {
	try {
		const vw = window.innerWidth || 1200;
		const vh = window.innerHeight || 800;
		const cw = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--side-w")) || 0;
		const ch = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--log-h")) || 0;
		if (cw > vw * 0.5) document.documentElement.style.setProperty("--side-w", Math.round(vw * 0.5) + "px");
		if (ch > vh * 0.45) document.documentElement.style.setProperty("--log-h", Math.round(vh * 0.45) + "px");
	} catch { /* 忽略 */ }
});

const html = htm.bind(h);

/** 只为确认框与日志留的局部状态（不进 store：它们是瞬时 UI，不是数据）。 */
let ui = { asking: false, log: ["本地检查 · 仅在确认执行后修改会话文件。"] };
function setUi(patch) {
	ui = { ...ui, ...patch };
	repaint();
}

/** 日志上限：只截头不截尾 —— 最近发生的必须在最下面看得见。 */
const LOG_MAX = 400;

/** 追加日志（唯一写入口）。任何地方都不许再用 setUi({ log: ... }) 覆盖。 */
function pushLog(lines) {
	const add = (Array.isArray(lines) ? lines : [lines]).filter(Boolean);
	if (!add.length) return;
	setUi({ log: [...ui.log, ...add].slice(-LOG_MAX) });
}

function repaint() {
	const state = getState();
	render(html`<${App} state=${state} ui=${ui} />`, document.getElementById("root"));
}

function App({ state, ui }) {
	const body = html`<${RowList} key=${state.cur} state=${state} onToggle=${(a, on) => togglePick(a.fileIdx, a, on)} />`;
	return html`
		<${TopBar} state=${state} onScan=${scan} onKeepTurns=${changeKeepTurns} />
		<${ErrorBar} state=${state} onRetry=${scan} />
		<${WarnBar} state=${state} />
		<${StatusBar} state=${state} />
		<main class="body">
			<${Sidebar} state=${state} onSelect=${selectFile} />
			<${Splitter} dir="v" />
			<section class="panel">
				${html`<${Toolbar} state=${state} onToggleAll=${toggleAll} onToggleActions=${toggleActions}
					onToggleKind=${toggleKind} onApply=${askApply} />${body}`}
			</section>
		</main>
		<${Splitter} dir="h" />
		<${LogPanel} lines=${ui.log} />
			<${ConfirmDialog}
				open=${ui.asking}
			title="确认执行？"
			body=${ui.askBody || ""}
			onCancel=${() => setUi({ asking: false, plan: null })}
			onConfirm=${doApply} />
`;
}

/* ── 动作 ─────────────────────────────────────── */

async function changeKeepTurns(event) {
	const value = event.currentTarget.valueAsNumber;
	if (!Number.isSafeInteger(value) || value < 0 || value > 1000) { event.currentTarget.value = String(getState().keepTurns); return; }
	if (value === getState().keepTurns) return;
	try { localStorage.setItem("sd.keepTurns", String(value)); } catch {}
	setState({ keepTurns: value, picks: new Set(), files: [] });
	await scan();
}
function selectFile(i) {
	setState({ cur: i });
}

/**
 * 两个互斥标记：扫描与执行各自只有一个在飞。
 *
 * 为什么要它（2026-11-25 实测）：点「重新扫描」时人会连点两下（第一次没有立刻反应），
 * 两个请求并发飞回来，后到的覆盖先到的 —— phase、stamp、files 各来自不同的一次扫描，
 * 界面上就是「转圈停了但时间戳是新的」「文件数变了异常数没变」这类对不上的症状。
 * 按钮 disabled 只挡住鼠标，挡不住键盘回车与两次点击之间那一帧；这里是第二道防线。
 */
let scanning = false;
let applying = false;
/** 扫描序号：每次扫描 +1。老响应回来时序号已过期就丢弃，不回写界面。 */
let scanSeq = 0;

/**
 * 用户点的「重新扫描」。
 * 执行中、扫描中点击一律丢弃：并发两个扫描时后到的响应覆盖先到的，
 * 界面就出现「转圈停了但时间戳是新的」「文件数变了异常数没变」（2026-11-25 实测）。
 * 按钮 disabled 只挡住鼠标，挡不住回车键与两次点击之间那一帧；这里是第二道。
 */
async function scan(opts = {}) {	if (scanning || applying) return;
	await runScan(opts);
}

/**
 * 真扫一次。不查互斥 —— 执行完的重扫要走这里（那时 scanning/applying 由调用方持有）。
 *
 * opts.append: 把「扫描完成」这一行**接在**现有日志后面，不覆盖。
 * 执行完必须用它：否则执行结果（哪几份写了、哪几份被拒）会被扫描那一行直接盖掉，
 * 人看到的是「扫描完成」，而真正想问的是「我刚才那一下到底成没成」。
 */
async function runScan(opts = {}) {	scanning = true;
	const my = ++scanSeq;
	const t0 = performance.now();
	setState({ phase: PHASE.SCAN, error: "", progress: { done: 0, total: 0, note: "正在读会话文件…" } });
	// 扫描开始只追加一行分隔：覆盖式会把人刚要看的执行结果擦掉。
	if (!opts.append) pushLog(["—— 扫描开始 " + fmtClock() + " ——"]);

	try {
		const res = await api.scan(getState().keepTurns);
		// 序号变了 = 已经有更新的一次扫描在跑，这份结果作废。
		// 不回写是唯一能让「谁的结果算数」有答案的办法：按到达顺序写，就是让慢的那次赢。
		if (my !== scanSeq) return;

		if (!res.ok) {
			setState({ phase: PHASE.ERROR, error: res.error, warn: "", progress: null });
			pushLog(['<span class="no">扫描失败</span>  ' + res.error]);
			return;
		}
		const ms = Math.round(performance.now() - t0);
		const n = totals({ files: res.data }).anomalies;
		const previous = getState().files[getState().cur]?.path;
		const index = res.data.findIndex(f => f.path === previous);
		const cur = index < 0 ? ALL : index;
		setState({
			phase: PHASE.IDLE, files: res.data, cur, picks: new Set(),
			stamp: fmtClock(), durationMs: ms, progress: null, error: "", warn: [
				res.omitted && "受 500 份上限限制，未扫描较小的 " + res.omitted + " 份文件。",
				res.deferred?.changed && res.deferred.changed + " 份正在写入、已移走或无法读取；可稍后重扫。",
				res.deferred?.memory && res.deferred.memory + " 份超出单文件内存预算，未扫描。",
				res.deferred?.worker && res.deferred.worker + " 份未能完成独立扫描（资源不足或读取异常）。",
			].filter(Boolean).join(" "),
		});
		const line = "扫描完成：" + res.data.length + " 个文件，" + n + " 条异常（用时 " + ms + " ms）。";
		const deferred = res.data.reduce((n, file) => n + (file.deferredRemovals || 0), 0);
		pushLog(deferred ? [line, "另有 " + deferred + " 项涉及受保护的引用，暂缓删除。保留原保护范围，等后续轮次推进再扫描。"] : [line]);
	} finally {
		// 只有最新那一次扫描才有权把锁放掉：老的那次放锁，会让第二次扫描的标志被清掉。
		if (my === scanSeq) scanning = false;
	}
}

function askApply() {
	const groups = groupPicks();
	const skipped = unavailablePicks();
	if (!groups.length && !skipped.length) return;
	const counts = {};
	for (const group of groups) {
		for (const [action, count] of Object.entries(group.counts)) counts[action] = (counts[action] || 0) + count;
	}
	const labels = { remove: "删除条目", fold: "折叠内容", image: "移除原图", strip: "移除无结果调用", relink: "修复链接", clean: "清理思考签名" };
	const details = Object.entries(counts).map(([key, n]) => labels[key] + " " + n).join("、");
	const askBody = [
		groups.length ? "涉及 " + groups.length + " 个文件，已选：" + details + "。" : "没有可安全执行的选中项。",
		counts.image && "即使图片没有重复也会移除，恢复原图需要备份。",
		counts.remove && "删除可能连带清理失效引用、重接父链或合并相邻用户消息。",
		skipped.length && "另有 " + skipped.length + " 项缺少修复依据，将跳过。",
		"逐文件校验，通过后先整份备份再写入。未通过的文件不写入。",
	].filter(Boolean).join("\n");
	setUi({ asking: true, askBody, plan: { groups, skipped, keepTurns: getState().keepTurns } });
}

async function doApply() {
	if (applying || !ui.asking || !ui.plan) return;
	const { groups, skipped, keepTurns } = ui.plan;
	setUi({ asking: false, plan: null });
	if (!groups.length) {
		if (skipped.length) {
			const lines = skipped.map(({ file, anomaly }) => '<span class="no">✕ 跳过，无法安全修复</span>  ' + file.slice(0, 30) + '  ' + (anomaly.why || "没有可验证的修复来源"));
			pushLog(lines);
			setState({ phase: PHASE.IDLE, warn: skipped.length + " 个已选异常没有安全修复来源，未写入任何文件。原因见下方日志。", progress: null });
		}
		return;
	}

	applying = true;
	try {
		setState({ phase: PHASE.APPLY, error: "", progress: { done: 0, total: groups.length, note: "准备执行…" } });
		const lines = [];
		let failed = 0;
		const issues = new Set();

		if (skipped.length) {
			failed += skipped.length;
			issues.add("缺少可靠修复来源，已跳过");
			for (const { file, anomaly } of skipped) lines.push('<span class="no">✕ 跳过，无法安全修复</span>  ' + file.slice(0, 30) + '  ' + (anomaly.why || "没有可验证的修复来源"));
		}
		for (const [i, g] of groups.entries()) {
			setState({
				phase: PHASE.APPLY,
				progress: { done: i, total: groups.length, note: "执行中 " + (i + 1) + "/" + groups.length + "：" + g.name.slice(0, 18) + "…" },
			});
			const res = await api.apply(g.path, g.snapshot, g.entries, keepTurns);
			if (!res.ok) {
				failed += 1;
				issues.add("执行结果待核对");
			const why = res.error || "服务没给原因（这条本身是缺陷：失败必须说出为什么）";
			lines.push('<span class="no">✕ 失败</span>  ' + g.name.slice(0, 30) + "  " + why);
				continue;
			}
			const r = res.data;
			if (r.ok && !r.partial && !r.backup && r.note) {
				lines.push('<span class="ok">✓ 已检查</span>  ' + g.name.slice(0, 30) + '  ' + r.note);
			} else if (r.ok) {
				const bits = [];
				if (r.removed) bits.push("删 " + r.removed);
				if (r.stripped) bits.push("移除图片或调用块 " + r.stripped);
				if (r.usersMerged) bits.push("并 user " + r.usersMerged);
				if (r.folded) bits.push("折 " + r.folded);
				if (r.cascadedEdits) bits.push("级联 " + r.cascadedEdits);
				if (r.cleaned) bits.push("清签名 " + r.cleaned);
				if (r.relinked) bits.push("接链成功 " + r.relinked);
				if (r.relinkSkipped) bits.push("接链跳过 " + r.relinkSkipped);
				const outcome = bits.length ? bits.join(" · ") : "无变化";
				if (r.partial) {
					failed += 1;
					issues.add("部分操作未完成");
					const reasons = (r.relinkSkipReasons || []).map((x) => "entry " + x.entry + "：" + x.reason).join("；");
					lines.push('<span class="no">✕ 部分失败</span>  ' + g.name.slice(0, 30) + "  " + outcome + "；" + (reasons || "部分断链未修复"));
				} else {
					lines.push('<span class="ok">✓ 执行完成</span>  ' + g.name.slice(0, 30) +
						"  " + g.sizeMB + " → " + r.sizeMB + " MB   " + outcome + "   " + (r.backup ? "备份 " + r.backup : "未写盘"));
				}
			} else if (r.note && !r.checks) {
				// 「这一类没有可做的事」不是失败：不写盘、不改文件，只是没有工作。
				// 界面上不该出现红叉——用户明确说过，看到失败就是体验坏了。
				lines.push('<span class="ok">✓ 已检查</span>  ' + g.name.slice(0, 30) + "  " + r.note);
			} else {
				failed += 1;
			const red = (r.checks || []).filter((c) => !c[1]).map((c) => c[0] + ":" + c[2]).join("   ");
			issues.add("拒绝写盘");
			const why = (r.reason || "") + (red ? "\n      " + red : "");
			lines.push('<span class="no">✕ 拒绝</span>  ' + g.name.slice(0, 30) + "  " +
				(why.trim() || "未给出原因（这条本身是缺陷：拒绝必须说出哪条判据红了）"));
		}
		}
		// 先落日志，再重扫（append）：顺序颠倒的话「扫描完成」会盖掉执行结果。
		// 扫描/执行之后**必须重扫**：列表还停在执行前，磁盘已经不是那样了 ——
		// 之前只在全成功时重扫，于是「有拒绝」的那一次列表永远比磁盘多几条，
		// 人再点一次执行，就是在对已经不存在的条目动手。
		pushLog(lines);
		await runScan({ append: true });

		if (failed) setState(afterApplyScan(getState(), failed, issues));
	} finally {
		applying = false;
	}
}

/* ── 启动 ─────────────────────────────────────── */
subscribe(repaint);
repaint();
scan();
