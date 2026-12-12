#!/usr/bin/env node
// rc=0 final NSIS payload matches source/version; rc=1 mismatch; rc=2 missing build environment.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export function equalPayload(expectedVersion, packedVersion, expected, actual) {
  return expectedVersion === packedVersion && Object.entries(expected).every(([name, source]) => actual[name] === source);
}
if (process.argv.includes("--selftest")) {
  const expected = { core: "source", policy: "rules" };
  assert(equalPayload("1", "1", expected, expected));
  for (const [version, files] of [["2", expected], ["1", { core: "changed", policy: "rules" }], ["1", { core: "source" }]]) assert(!equalPayload("1", version, expected, files));
  console.log("PASS installer verifier rejects wrong version, modified source and missing policy");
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
  const actualVersion = JSON.parse(fs.readFileSync(path.join(app, "package.json"), "utf8")).version;
  const files = ["bin/lib/session-fix.mjs", "bin/lib/signature-policy.mjs", "bin/session-doctor.mjs"];
  const expected = Object.fromEntries(files.map(f => [f, fs.readFileSync(path.join(root, f), "utf8")]));
  const actual = Object.fromEntries(files.map(f => [f, fs.readFileSync(path.join(app, f), "utf8")]));
  assert(equalPayload(version, actualVersion, expected, actual), "Final installer does not match current source/version");
  assert(!fs.existsSync(path.join(app, "node_modules/fast-check")), "Development dependency leaked into desktop payload");
  console.log(execFileSync(process.execPath, [path.join(root, "bin/check-installed-app.mjs"), "--app", app, "--electron", path.join(payload, "会话医生.exe")], { encoding: "utf8", timeout: 30000 }).trim());
  console.log("PASS final NSIS payload: version " + version + ", 3 canonical source files exact, no test dependencies");
} finally {
  // Electron 在 Windows 上可能暂时占用文件。清理失败要报错，但不能覆盖安装校验的原始异常。
  try {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    console.error("Failed to remove temporary installer payload:", error);
    process.exitCode = 1;
  }
}
