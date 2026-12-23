#!/usr/bin/env node
// rc=0 final NSIS payload matches source/version; rc=1 mismatch; rc=2 missing build environment.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { verifyLayout } from "../tools/session-doctor-installer/layout.mjs";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (process.argv.includes("--selftest")) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "layout-test-"));
  try {
    const expected = new Map([["app.js", Buffer.from("A\n")], ["icon.png", Buffer.from([10])]]);
    const put = (name, bytes) => fs.writeFileSync(path.join(temp, name), bytes);
    put("app.js", "A\n");
    assert.throws(() => verifyLayout(expected, temp), /缺少文件/);
    put("icon.png", Buffer.from([10]));
    assert.equal(verifyLayout(expected, temp).exact, 2);
    put("app.js", "A\r\n");
    assert.throws(() => verifyLayout(expected, temp), /内容不同/);
    assert.deepEqual(verifyLayout(expected, temp, true).eol, ["app.js"]);
    put("icon.png", Buffer.from([13, 10]));
    assert.throws(() => verifyLayout(expected, temp, true), /内容不同/);
    put("icon.png", Buffer.from([10]));
    put("app.js", "B\n");
    assert.throws(() => verifyLayout(expected, temp, true), /内容不同/);
    put("app.js", "A\n");
    put("extra.log", "x");
    assert.throws(() => verifyLayout(expected, temp, true), /多余文件/);
    console.log("PASS 严格与跨检出对照：换行、二进制、改写、缺件和多余文件");

    // Run the entry in a synthetic tree so a regression cannot replace a real app or installer.
    const rel = "tools/session-doctor-installer";
    const builder = path.join(temp, rel, "build-installer.mjs");
    const scaffold = (name, value) => {
      fs.mkdirSync(path.dirname(path.join(temp, name)), { recursive: true });
      put(name, value);
    };
    scaffold(rel + "/build-installer.mjs", fs.readFileSync(path.join(root, rel, "build-installer.mjs")));
    scaffold(rel + "/layout.mjs", 'export const layout = () => new Map([["fixture.txt", Buffer.from("new")]]); export const verifyLayout = () => {};');
    scaffold("bin/lib/electron-env.mjs", 'export const findBuildRuntime = () => { throw Error("unexpected build"); };');
    scaffold("package.json", '{"version":"1.0.0"}');
    scaffold(rel + "/app/keep.txt", "old");
    const run = (...args) => spawnSync(process.execPath, [builder, ...args], { cwd: temp, encoding: "utf8", timeout: 10000 });
    for (const args of [["--layuot"], ["--layout", "--copy-to-desktop"], ["--layout", "--layout"], ["extra"]]) {
      const result = run(...args);
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /Usage:/);
      assert.equal(fs.readFileSync(path.join(temp, rel, "app/keep.txt"), "utf8"), "old");
      assert(!fs.existsSync(path.join(temp, rel, "dist")));
    }
    assert.equal(run("--layout").status, 0);
    assert.equal(fs.readFileSync(path.join(temp, rel, "app/fixture.txt"), "utf8"), "new");
    assert(!fs.existsSync(path.join(temp, rel, "dist")));
    console.log("PASS 构建入口：未知、重复和冲突参数拒绝写入，单独布局可用");
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  process.exit(0);
}
const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
const installer = process.env.SESSION_DOCTOR_INSTALLER || path.join(root, "tools/session-doctor-installer/dist/SessionDoctor-" + version + "-setup.exe");
const seven = process.env.SEVENZIP || "C:/Program Files/7-Zip/7z.exe";
if (!fs.existsSync(installer) || !fs.existsSync(seven)) { console.error("Installer or 7-Zip is unavailable; build first (rc=2)"); process.exit(2); }
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-packed-check-"));
const run = args => execFileSync(seven, args, { encoding: "utf8", timeout: 120000, maxBuffer: 1024 * 1024 * 4 });
try {
  run(["t", installer]);
  run(["x", "-y", installer, "$PLUGINSDIR/app-64.7z", "-o" + temp]);
  const archive = path.join(temp, "$PLUGINSDIR/app-64.7z");
  assert(fs.existsSync(archive), "NSIS application archive missing");
  const payload = path.join(temp, "payload");
  run(["x", "-y", archive, "-o" + payload]);
  const app = path.join(payload, "resources/app");
  console.log(execFileSync(process.execPath, [path.join(root, "bin/check-installed-app.mjs"), "--app", app, "--electron", path.join(payload, "会话医生.exe")], { encoding: "utf8", timeout: 30000 }).trim());
  console.log("PASS 安装包 " + version + "：应用目录逐文件字节一致，隔离会话验证通过");
} finally {
  // Electron 在 Windows 上可能暂时占用文件。清理失败要报错，但不能覆盖安装校验的原始异常。
  try {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    console.error("Failed to remove temporary installer payload:", error);
    process.exitCode = 1;
  }
}
