/**
 * Electron 运行时的探测与判别 —— 唯一一处。
 *
 * 为什么要独立成模块：check-ui-e2e.mjs 用它启动探针，check-electron-env.mjs 用它验证
 * 「环境探测本身」是否正确。两份各写一遍时，判据验的是副本，不是跑的那份。
 *
 * 两个必须区分的东西：
 *   1. Electron 运行时（node_modules/electron/dist/electron.exe）—— 可以跑任意 app 目录
 *   2. 打包后的应用（旁边有 resources/app.asar）—— 只跑自己的界面，忽略传入的 app 目录
 * 2026-12-06 实测：把打包应用当运行时时，页面照跑、探针一行不执行、out.json 永不出现，
 * 判据只看到「有扫描日志、没有结果文件」。这不是环境缺失，是环境不对，退出码必须分开。
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// 本仓根：vendor 候选要相对仓库推导，不能写成 ~/.pi/agent/projects/... —— 那是猜出来的路径，
// 2026-12-06 复核发现本机并不存在该目录。
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** 可执行文件旁边是否带自己的 app 负载（resources/app.asar 或 resources/app）。 */
export function isBundledApp(p) {
	const dir = dirname(p);
	return existsSync(join(dir, "resources", "app.asar")) || existsSync(join(dir, "resources", "app"));
}

/**
 * 找 Electron：环境变量 → 已知安装位置 → node 能解析的包。
 * 返回 { exe, source } 或 { exe: null, reason }。不抛异常：环境缺失是要被报告的，不是崩。
 */
export function findElectron(env = process.env.SESSION_DOCTOR_ELECTRON, accept = () => true, extra = []) {
	const exeName = process.platform === "win32" ? "electron.exe" : "electron";
	const home = homedir();
	const candidates = [
		// 本工具自己的 vendor（setup-electron.mjs 会建目录联接指过来）
		join(REPO_ROOT, "tools", "session-doctor-desktop", "vendor", "electron", exeName),
		// PiDeck 装的 Electron
		join(home, "AppData", "Local", "Programs", "PiDeck", "resources", "app.asar.unpacked", "node_modules", "electron", "dist", exeName),
		join(home, "AppData", "Roaming", "npm", "node_modules", "electron", "dist", exeName),
		// 保留仍使用旧工作树名的本机安装。
		join(home, "src", "PiDeck", "jump-rw2", "node_modules", "electron", "dist", exeName),
		...extra,
	];

	if (env) {
		if (!existsSync(env)) return { exe: null, reason: "SESSION_DOCTOR_ELECTRON 指向的文件不存在：" + env };
		if (isBundledApp(env)) return { exe: null, bundled: env, reason: "这是打包后的应用，不是 Electron 运行时：" + env };
		if (!accept(env)) return { exe: null, reason: "发行目录缺少打包所需的文件：" + dirname(env) };
		return { exe: env, source: "env" };
	}
	const usable = p => existsSync(p) && !isBundledApp(p) && accept(p);
	for (const p of candidates) if (usable(p)) return { exe: p, source: "path" };

	try {
		const require = createRequire(import.meta.url);
		const resolved = require("electron");
		if (typeof resolved === "string" && usable(resolved)) {
			return { exe: resolved, source: "package" };
		}
	} catch { /* 没装就是没装 */ }

	return { exe: null, reason: "本机没找到 Electron 运行时（装一个，或设 SESSION_DOCTOR_ELECTRON 指向 electron.exe）" };
}

/** 构建只接受带版本文件的纯运行时；不继承桌面启动用的可执行文件覆盖项。 */
export function findBuildRuntime(dist = process.env.SESSION_DOCTOR_ELECTRON_DIST) {
	const name = process.platform === "win32" ? "electron.exe" : "electron";
	const legacy = join(homedir(), "src", "PiDeck", "v099", "node_modules", "electron", "dist", name);
	return findElectron(dist ? join(dist, name) : "", p => existsSync(join(dirname(p), "version")), [legacy]);
}
