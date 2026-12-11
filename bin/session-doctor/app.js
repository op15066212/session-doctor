/**
 * 接线层：api（请求）· store（状态）· components（视图）三者在这里汇合。
 *
 * 一个动作 = 改一次 state，视图由 subscribe → render 自动重画。
 * 动作里**绝不直接碰 DOM** —— 那是「点了状态变了但没重画」的来源。
 */
import { h, render } from "./vendor/preact.mjs";
import htm from "./vendor/htm.mjs";
import { api } from "./api.js";
import { PHASE, ALL, getState, currentPage, setPage, PAGE, setState, subscribe, togglePick, toggleAll, toggleActions, toggleKind, groupPicks, unavailablePicks } from "./store.js";
import { fmtMB, fmtClock, shortName } from "./format.js";
import { PAGES, pageById, modeState, toggleMode, SHAKE } from "./pages.js";
import { TopBar, ErrorBar, WarnBar, StatusBar, Sidebar, Toolbar, RowList, LogPanel, Splitter, ConfirmDialog } from "./components.js";

// 记住上次拖出来的分割位置：侧栏宽度、日志高度。读不到就用 CSS 默认值。
// 读到之后必须夹一次（2026-12-10 实测）：日志面板被拖到占满整屏时，h 会被原样存下来，
// 重启后主面板只剩几十像素，三个页签的列表全看不见——用户以为是页面坏了。
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
try {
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
let ui = { slim: false, asking: false, log: ["就绪。点右上角「重新扫描」开始。"] };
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
	const busy = state.phase === PHASE.SCAN || state.phase === PHASE.APPLY;
	const pid = currentPage();
	const page = pageById(pid);
	const body = page.render({
		state, ui, busy,
		togglePick: (a, on) => togglePick(a.fileIdx, a, on),
		onShake: { toggle: (id) => { toggleMode(id); setState({}); }, run: () => doShake(modeState()) },
	});
	return html`
		<${TopBar} state=${state} onScan=${scan} page=${pid} onSetPage=${setPage} pages=${PAGES} />
		<${ErrorBar} state=${state} onRetry=${scan} />
		<${WarnBar} state=${state} />
		<${StatusBar} state=${state} onOpenSlim=${() => setPage(PAGE.SLIM)} />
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
			<${ConfirmDialog}
				open=${ui.asking}
				title="确认执行？"
				body=${ui.askBody || ""}
				onCancel=${() => setUi({ asking: false })}
				onConfirm=${doApply} />
`;
}

/* ── 动作 ─────────────────────────────────────── */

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
		const res = await api.scan();
		// 序号变了 = 已经有更新的一次扫描在跑，这份结果作废。
		// 不回写是唯一能让「谁的结果算数」有答案的办法：按到达顺序写，就是让慢的那次赢。
		if (my !== scanSeq) return;

		if (!res.ok) {
			setState({ phase: PHASE.ERROR, error: res.error, warn: "", progress: null });
			pushLog(['<span class="no">扫描失败</span>  ' + res.error]);
			return;
		}
		const ms = Math.round(performance.now() - t0);
		const n = res.data.reduce((k, f) => k + f.anomalies.length, 0);
		// 保留当前视图：执行完的重扫若跳回「全部会话」，人刚盯着的那个文件就丢了，
		// 而他要看的恰恰是那个文件有没有被改坏。下标越界才回 ALL。
		const keep = getState().cur;
		const cur = keep !== ALL && res.data[keep] ? keep : ALL;
		setState({
			phase: PHASE.IDLE, files: res.data, cur, picks: new Set(),
			stamp: fmtClock(), durationMs: ms, progress: null, error: "", warn: "",
		});
		const line = "扫描完成：" + res.data.length + " 个文件，" + n + " 条异常（用时 " + ms + " ms）。";
		pushLog([line]);
	} finally {
		// 只有最新那一次扫描才有权把锁放掉：老的那次放锁，会让第二次扫描的标志被清掉。
		if (my === scanSeq) scanning = false;
	}
}

/** 整档瘦身：对选中范围每个文件提交「按类全清」的聚合项，服务端自己重判定。 */
async function doShake(modes) {
	const kinds = SHAKE.kindsOf(modes);
	if (!kinds.length || applying) return;
	applying = true;
	setState({ phase: PHASE.APPLY, progress: { done: 0, total: kinds.length, note: "整档瘦身中" } });
	const st = getState();
	const targets = st.cur === ALL ? st.files : [st.files[st.cur]].filter(Boolean);
	let folded = 0, failed = 0;
	for (const f of targets) {
		const items = kinds.map((kind) => ({ kind, entry: -1, block: null, aggregate: true }));
		const out = await api.apply(f.path, f.snapshot, items);
		if (out.ok && out.data && out.data.ok) { folded += out.data.folded || 0; pushLog("已瘦身 " + shortName(f.name, 22) + "：" + (out.data.folded || 0) + " 块"); }
		else { failed += 1; pushLog("瘦身失败 " + shortName(f.name, 22) + "：" + ((out.data && out.data.reason) || out.error || "未知原因")); }
	}
	applying = false;
	setState({ phase: PHASE.IDLE, progress: null });
	pushLog("整档瘦身完成：共 " + folded + " 块" + (failed ? "，" + failed + " 份失败" : ""));
	await runScan({ silent: true });
}

function askApply() {
	const groups = groupPicks();
	const skipped = unavailablePicks();
	if (!groups.length && !skipped.length) return;
	const rem = groups.reduce((n, g) => n + g.rem, 0);
	const fold = groups.reduce((n, g) => n + g.fold, 0);
	const bytes = groups.reduce((n, g) => n + g.bytes, 0);
	setUi({
		asking: true,
		askBody: (groups.length
			? "将改动 " + groups.length + " 个文件：删 " + rem + " 条、折 " + fold + " 块，约省 " + fmtMB(bytes)
			: "没有可安全执行的选中项。")
			+ (skipped.length ? "\n\n将跳过 " + skipped.length + " 个没有可验证修复来源的异常，未写入这些项。" : "")
			+ "\n\n执行前每个文件整份备份到 .session-backups/<时间戳>/；结构判据不通过就拒绝写盘。",
	});
}

async function doApply() {	if (applying) return;
	const skipped = unavailablePicks();
	const groups = groupPicks();
	setUi({ asking: false });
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

		if (skipped.length) {
			failed += 1;
			for (const { file, anomaly } of skipped) lines.push('<span class="no">✕ 跳过，无法安全修复</span>  ' + file.slice(0, 30) + '  ' + (anomaly.why || "没有可验证的修复来源"));
		}
		for (const [i, g] of groups.entries()) {
			setState({
				phase: PHASE.APPLY,
				progress: { done: i, total: groups.length, note: "执行中 " + (i + 1) + "/" + groups.length + "：" + g.name.slice(0, 18) + "…" },
			});			const res = await api.apply(g.path, g.snapshot, g.entries);			if (!res.ok) {
				failed += 1;
			const why = res.error || "服务没给原因（这条本身是缺陷：失败必须说出为什么）";
			lines.push('<span class="no">✕ 失败</span>  ' + g.name.slice(0, 30) + "  " + why);
				continue;
			}
			const r = res.data;
			if (r.ok) {
				const bits = [];
				if (r.removed) bits.push("删 " + r.removed);
				if (r.stripped) bits.push("摘块 " + r.stripped);
				if (r.usersMerged) bits.push("并 user " + r.usersMerged);
				if (r.folded) bits.push("折 " + r.folded);
				if (r.cascadedEdits) bits.push("级联 " + r.cascadedEdits);
				if (r.relinked) bits.push("接链成功 " + r.relinked);
				if (r.relinkSkipped) bits.push("接链跳过 " + r.relinkSkipped);
				const outcome = bits.length ? bits.join(" · ") : "无变化";
				if (r.partial) {
					failed += 1;
					const reasons = (r.relinkSkipReasons || []).map((x) => "entry " + x.entry + "：" + x.reason).join("；");
					lines.push('<span class="no">✕ 部分失败</span>  ' + g.name.slice(0, 30) + "  " + outcome + "；" + (reasons || "部分断链未修复"));
				} else {
					lines.push('<span class="ok">✓ 执行完成</span>  ' + g.name.slice(0, 30) +
						"  " + g.sizeMB + " → " + r.sizeMB + " MB   " + outcome + "   " + (r.backup ? "备份 " + r.backup : "未写盘"));
				}
			} else if (r.stale && !g.__retried) {
				// 自愈：文件在扫描后变过。不让人看到「拒绝」，重新扫一次再提交同样意图。
				// 后端按内容指纹定位，重扫后 sig 仍对得上，所以这一次几乎必然成功。
				g.__retried = true;
				const fresh = await api.scan();
				const again = (fresh.ok ? fresh.data : []).find((x) => x.path === g.path);
				if (again) g.snapshot = again.snapshot;
				const retry = await api.apply(g.path, g.snapshot, g.entries);
				if (retry.ok && retry.data && retry.data.ok) {
					const rr = retry.data;
					lines.push('<span class="ok">✓ 执行完成</span>  ' + g.name.slice(0, 30) +
						"  " + g.sizeMB + " → " + rr.sizeMB + " MB   " + (rr.folded ? "折 " + rr.folded : "无变化") + "   备份 " + rr.backup);
				} else {
					failed += 1;
					const why2 = (retry.data && retry.data.reason) || retry.error || "重试后仍失败";
					lines.push('<span class="no">✕ 拒绝</span>  ' + g.name.slice(0, 30) + "  " + why2);
				}
			} else if (r.note && !r.checks) {
				// 「这一类没有可做的事」不是失败：不写盘、不改文件，只是没有工作。
				// 界面上不该出现红叉——用户明确说过，看到失败就是体验坏了。
				lines.push('<span class="ok">✓ 已检查</span>  ' + g.name.slice(0, 30) + "  " + r.note);
			} else {
				failed += 1;
			const red = (r.checks || []).filter((c) => !c[1]).map((c) => c[0] + ":" + c[2]).join("   ");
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

		if (failed) {
			// 部分文件被结构判据挡住 ≠ 连不上服务。停在 idle + warn：连接是好的，只是有几份没写。
			setState({ phase: PHASE.IDLE, warn: failed + " 个文件被拒绝写盘，其余已完成。原因见下方日志。", progress: null });
		}
	} finally {
		applying = false;
	}
}

/* ── 启动 ─────────────────────────────────────── */
subscribe(repaint);
repaint();
scan();
