#!/usr/bin/env node
// 源码启动器和 UI 验收使用同一个 Electron 探测器。未指定运行时且找不到时，改用浏览器。
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { findElectron } from "../../bin/lib/electron-env.mjs";
import { startServer } from "../../bin/session-doctor.mjs";

const APP = dirname(fileURLToPath(import.meta.url));
const passthrough = process.argv.slice(2);

function openBrowser(link) {
	const cmd = process.platform === "win32"
		? `start "" "${link}"`
		: process.platform === "darwin" ? `open "${link}"` : `xdg-open "${link}"`;
	spawn(cmd, { shell: true, detached: true, stdio: "ignore" }).unref();
}

const { exe: electron, reason } = findElectron();
if (!electron && process.env.SESSION_DOCTOR_ELECTRON) {
	console.error(reason);
	process.exit(1);
}
if (electron) {
	// --user-data-dir 指到应用自己目录：多份拷贝、换机器都不打架，也不污染别的 Electron 应用。
	const userData = join(APP, ".userdata");
	mkdirSync(userData, { recursive: true });
	const child = spawn(electron, [APP, "--user-data-dir=" + userData, ...passthrough], {
		stdio: "inherit",
		detached: false,
	});
	child.on("exit", (code) => process.exit(code ?? 1));
	child.on("error", (error) => {
		console.error("Electron 起不来：" + error.message);
		console.error("  " + electron);
		process.exit(1);
	});
} else {
	console.log("[提示] 没找到 Electron，用浏览器版启动。界面在浏览器标签页里，功能完全一样。");
	console.log("       想要独立窗口：npm i -g electron，或放一份到 vendor/electron/electron.exe");
	const port = Number(process.env.SESSION_DOCTOR_PORT || 7788);
	const started = await startServer({ port });
	const link = "http://127.0.0.1:" + started.port + "/";
	if (started.reused) {
		console.log("已经在跑了（pid " + started.info.pid + "），直接打开界面。");
		if (!passthrough.includes("--no-open")) openBrowser(link);
		setTimeout(() => process.exit(0), 400);
	} else {
		console.log("界面 " + link);
		if (!passthrough.includes("--no-open")) openBrowser(link);
		console.log("按 Ctrl+C 结束。");
		process.on("SIGINT", async () => { await started.close(); process.exit(0); });
	}
}
