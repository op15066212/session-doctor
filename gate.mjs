#!/usr/bin/env node
/**
 * 本仓总闸：跑 bin/ 下所有 check-*.mjs。
 *
 * 靠 glob 发现，不靠手工登记 —— 新写一条判据塞进 bin/ 就自动进执行面。
 *
 *   node gate.mjs           全部跑
 *   node gate.mjs --fast    跳过 check-ui-e2e（它要起真实 Electron，约 10 秒）
 *   node gate.mjs --list    只列判据
 *   node gate.mjs --selftest 退出码和并发参数反例
 *
 * 退出码：0 至少一项通过且无失败；1 有失败；2 全部跳过或未发现检查；64 参数用法错误。
 * 只有显式返回 2 和 --fast 主动省略的项目算跳过。
 */
import { readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, "bin");
function parseMode(args) {
	if (args.length === 0) return "full";
	if (args.length === 1 && ["--fast", "--list", "--selftest"].includes(args[0])) return args[0];
	return null;
}

const mode = parseMode(process.argv.slice(2));
if (mode === null) {
	console.error("用法：node gate.mjs [--fast | --list | --selftest]（只可选一个模式）");
	process.exit(64);
}

const SLOW = new Set(["check-ui-e2e.mjs"]);

// 要起真实 Electron、解安装包的判据和别的判据抢 CPU 时会假红，必须独占跑。
const EXCLUSIVE = new Set(["check-skip-coverage.mjs", "check-ui-e2e.mjs", "check-installer.mjs", "check-installed-app.mjs"]);

function exitKind(rc) {
	if (rc === 0) return "green";
	return rc === 2 ? "skip" : "red";
}

/** 只有明确约定的 2 表示环境缺失。异常退出和未知返回值必须报错。 */
export function classify(results) {
	const groups = { green: [], red: [], skip: [] };
	for (const result of results) groups[exitKind(result.rc)].push(result);
	if (groups.red.length) return { ...groups, rc: 1 };
	const rc = groups.green.length ? 0 : 2;
	return { ...groups, rc };
}

function concurrency(value) {
	const n = Number(value);
	return Number.isSafeInteger(n) && n > 0 ? n : 2;
}

if (mode === "--selftest") {
	// 坏样本三条：任何一条分类错就 rc=1。
	const fake = [
		{ name: "check-ok.mjs", rc: 0 },
		{ name: "check-bad.mjs", rc: 1 },
		{ name: "check-env.mjs", rc: 2 }
	];
	const a = classify(fake);
	const cases = [
		["rc=0/1/2 各一条 → 绿 1 红 1 跳过 1", a.green.length === 1 && a.red.length === 1 && a.skip.length === 1],
		["有红时整体 rc=1", a.rc === 1],
		["只有绿 → rc=0", classify([{ rc: 0 }]).rc === 0],
		["全跳过 → rc=2（不能报绿）", classify([{ rc: 2 }, { rc: 2 }]).rc === 2],
		["进程崩了（rc=null）算红不算跳过", classify([{ rc: null }]).red.length === 1],
		["未知退出码不得被其他成功掩盖", classify([{rc: 0}, {rc: 3}]).rc === 1],
		["非法并发度回退为 2", ["bad", "1.5", "0", "-2", "Infinity"].every(v => concurrency(v) === 2)],
		["有效并发度不改变", concurrency("1") === 1 && concurrency("3") === 3],
		["无参数才默认全跑；三种合法模式各自独立", parseMode([]) === "full" &&
			["--fast", "--list", "--selftest"].every(flag => parseMode([flag]) === flag)],
		["未知或组合参数不得运行检查", [["--listt"], ["--fast", "--list"],
			["--selftest", "--selftest"], ["extra"]].every(args => parseMode(args) === null)]
	];
	let bad = 0;
	for (const [name, ok] of cases) {
		console.log((ok ? "PASS  " : "FAIL  ") + name);
		if (!ok) bad += 1;
	}
	console.log("selftest: " + (bad ? bad + " 条不符" : "分类口径对得上"));
	process.exit(bad ? 1 : 0);
}

const checks = readdirSync(BIN)
	.filter((f) => /^check-.*\.mjs$/.test(f))
	.sort();

if (mode === "--list") {
	for (const f of checks) console.log((SLOW.has(f) ? "[慢] " : "     ") + "bin/" + f);
	process.exit(0);
}

const results = [];
const limit = concurrency(process.env.GATE_CONCURRENCY);

function runOne(name) {
	return new Promise((resolve) => {
		const t0 = Date.now();
		const p = spawn(process.execPath, [join(BIN, name)], { stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		p.stdout?.on("data", (d) => { out += d; });
		p.stderr?.on("data", (d) => { out += d; });
		p.once("error", (err) => { out += err.message; });
		p.once("close", (rc) => resolve({ name, rc, out, secs: ((Date.now() - t0) / 1000).toFixed(1) }));
	});
}

function report({ name, rc, out, secs }) {
	results.push({ name, rc });
	const mark = { green: "ok   ", skip: "env? ", red: "RED  " }[exitKind(rc)];
	console.log(mark + name + "  " + secs + "s  rc=" + rc);
	if (rc !== 0) console.log(out.split("\n").slice(0, 25).map((l) => "      " + l).join("\n"));
}

const parallel = [], exclusive = [];
for (const name of checks) {
	if (mode === "--fast" && SLOW.has(name)) {
		results.push({ name, rc: 2, skipped: true });
		console.log("skip  " + name + "  (--fast)");
	} else if (EXCLUSIVE.has(name)) exclusive.push(name);
	else parallel.push(name);
}
for (let i = 0; i < parallel.length; i += limit) {
	const batch = await Promise.all(parallel.slice(i, i + limit).map(runOne));
	batch.forEach(report);
}
for (const name of exclusive) report(await runOne(name));

const { green, red, skip, rc } = classify(results);
console.log("");
console.log(results.length + " 条判据：绿 " + green.length + " / 红 " + red.length + " / 跳过 " + skip.length);
if (red.length) console.log("红：" + red.map((r) => r.name).join(", "));
if (skip.length) console.log("跳过：" + skip.map((r) => r.name + (r.skipped ? " (--fast)" : " (rc=2)")).join(", "));
process.exit(rc);
