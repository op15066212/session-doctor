#!/usr/bin/env node
/**
 * 环境判据：探测 Electron 运行时的那套逻辑本身要对。
 *
 * 为什么需要它：UI e2e 的失败方式有两种，长得却像同一种 ——
 *   「这台机器没装 Electron」（环境缺失）与「拿打包后的应用当运行时」（环境不对）。
 * 后者更贵：页面照跑、探针一行不执行、out.json 永不出现（2026-12-06 实测）。
 * 这条判据把两种情形与判别函数本身钉住，坏样本在临时目录里造，不依赖本机装了什么。
 */
import { copyFileSync, realpathSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { isBundledApp, findElectron, findBuildRuntime } from "./lib/electron-env.mjs";

let failed = 0;
const t = (label, ok, detail) => {
	console.log((ok ? "ok   " : "FAIL ") + label + (detail ? "  [" + detail + "]" : ""));
	if (!ok) failed += 1;
};

const exeName = process.platform === "win32" ? "electron.exe" : "electron";
const tmp = mkdtempSync(path.join(os.tmpdir(), "electron-env-"));
try {
	// 坏样本 1：打包后的应用（旁边有 resources/app.asar）
	const bundledDir = path.join(tmp, "bundled");
	mkdirSync(path.join(bundledDir, "resources"), { recursive: true });
	writeFileSync(path.join(bundledDir, "resources", "app.asar"), "x");
	writeFileSync(path.join(bundledDir, exeName), "");

	// 好样本：纯运行时（旁边没有 app 负载）
	const plainDir = path.join(tmp, "plain");
	mkdirSync(plainDir, { recursive: true });
	writeFileSync(path.join(plainDir, exeName), "");

	t("打包应用被认出来（旁边有 app.asar）", isBundledApp(path.join(bundledDir, exeName)) === true);
	t("纯运行时不被误判", isBundledApp(path.join(plainDir, exeName)) === false);

	// 环境变量指向打包应用：必须拒绝，并说清是哪一种不对
	const r1 = findElectron(path.join(bundledDir, exeName));
	t("指向打包应用时拒绝并说明", r1.exe === null && Boolean(r1.bundled), r1.reason || "");
	t("好样本能被当成运行时", findElectron(path.join(plainDir, exeName)).exe === path.join(plainDir, exeName));

	// 环境变量指向不存在的文件：不许静默回退到别的运行时（那会让人以为配置生效了）
	writeFileSync(path.join(bundledDir, "version"), "43.8.7");
	t("打包拒绝已绑定应用的目录", !findBuildRuntime(bundledDir).exe);
	t("打包不回退到其他目录", !findBuildRuntime(path.join(tmp, "missing")).exe);
	t("可启动但缺少版本文件时不能打包", !findBuildRuntime(plainDir).exe);
	writeFileSync(path.join(plainDir, "version"), "43.8.7");
	t("打包接受显式指定的纯发行目录", findBuildRuntime(plainDir).exe === path.join(plainDir, exeName));
	const r2 = findElectron(path.join(tmp, "nope", exeName));
	t("指向不存在的文件时报原因", r2.exe === null && /不存在/.test(String(r2.reason)), r2.reason || "");
	// 用离线假发行目录验证绑定行为；不启动窗口，不接触当前 vendor。
	const project = path.join(tmp, "fixture");
	const desktop = path.join(project, "tools", "session-doctor-desktop");
	const setup = path.join(desktop, "setup-electron.mjs");
	const link = path.join(desktop, "vendor", "electron");
	mkdirSync(desktop, { recursive: true });
	mkdirSync(path.join(project, "bin", "lib"), { recursive: true });
	copyFileSync(new URL("../tools/session-doctor-desktop/setup-electron.mjs", import.meta.url), setup);
	copyFileSync(new URL("./lib/electron-env.mjs", import.meta.url), path.join(project, "bin", "lib", "electron-env.mjs"));
	const run = (...args) => spawnSync(process.execPath, [setup, ...args], {
		env: { ...process.env, SESSION_DOCTOR_ELECTRON: "" }, timeout: 15000, encoding: "utf8",
	}).status;
	t("预览不建链接", run("--check", "--from", plainDir) === 0 && !existsSync(link));
	t("拒绝打包应用", run("--from", bundledDir) === 1 && !existsSync(link));
	t("参数缺失不回退", run("--from") === 1 && !existsSync(link));
	t("接入后自动探测同一来源", run("--from", path.join(plainDir, exeName)) === 0 && run("--check") === 0 && realpathSync.native(link) === realpathSync.native(plainDir));
	t("显式错路不回退", run("--check", "--from", path.join(tmp, "absent")) === 1);
	const other = path.join(tmp, "other");
	mkdirSync(other);
	writeFileSync(path.join(other, exeName), "");
	t("不替换已有绑定", run("--from", other) === 1 && realpathSync.native(link) === realpathSync.native(plainDir));
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

// 真实环境：本机应能定位一个纯运行时。找不到是环境缺失（rc=2），不算代码坏。
const real = findElectron();
if (!real.exe) {
	console.log("跳过（rc=2 环境缺失）：" + real.reason);
	process.exit(failed ? 1 : 2);
}
t("本机能定位纯 Electron 运行时", existsSync(real.exe) && !isBundledApp(real.exe), real.exe);
process.exit(failed ? 1 : 0);
