#!/usr/bin/env node
// 只接入已有的纯运行时；--check 不写盘，不覆盖现有目录或链接。
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findElectron } from "../../bin/lib/electron-env.mjs";

const vendor = join(dirname(fileURLToPath(import.meta.url)), "vendor");
const link = join(vendor, "electron");
const exe = process.platform === "win32" ? "electron.exe" : "electron";
const args = process.argv.slice(2);
const from = args.filter(arg => arg !== "--check");
if (args.length - from.length > 1 || (from.length && (from.length !== 2 || from[0] !== "--from" || !from[1]))) {
	console.error("用法：node setup-electron.mjs [--check] [--from 运行时目录或可执行文件]");
	process.exit(1);
}

function requested(input) {
	if (!input) return undefined;
	const path = resolve(input);
	return basename(path) === exe && !statSync(path, { throwIfNoEntry: false })?.isDirectory() ? path : join(path, exe);
}

function main() {
	const checkOnly = args.includes("--check");
	const result = findElectron(requested(from[1]));
	if (!result.exe) throw new Error(result.reason);
	const file = realpathSync.native(result.exe);
	if (!statSync(file).isFile() || !findElectron(file).exe) throw new Error("需要纯 Electron 运行时");
	const root = dirname(file);
	if (!existsSync(join(root, exe)) || realpathSync.native(join(root, exe)) !== file) throw new Error("运行时目录中没有 " + exe);
	if (lstatSync(link, { throwIfNoEntry: false })) {
		if (realpathSync.native(link) !== root) throw new Error("vendor/electron 已指向其他目录，未替换");
		console.log("已接入 Electron：" + root);
		return;
	}
	console.log("找到 Electron：" + root);
	if (checkOnly) return;
	mkdirSync(vendor, { recursive: true });
	symlinkSync(root, link, process.platform === "win32" ? "junction" : "dir");
	if (realpathSync.native(join(link, exe)) !== file) throw new Error("请核对新建链接的实际目标");
	console.log("已接入 vendor/electron");
}

try { main(); } catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
