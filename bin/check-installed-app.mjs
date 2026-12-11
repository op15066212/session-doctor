#!/usr/bin/env node
// Verify an installed app or an installer-extracted payload without reading real sessions.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const at = process.argv.indexOf("--app");
const defaultDist = path.join(root, "tools/session-doctor-installer/dist/win-unpacked");
const app = at < 0 ? path.join(defaultDist, "resources/app") : path.resolve(process.argv[at + 1]);
const nodeAt = process.argv.indexOf("--electron");
const executable = nodeAt < 0 ? path.join(defaultDist, "会话医生.exe") : path.resolve(process.argv[nodeAt + 1]);
if (!fs.existsSync(path.join(app, "bin/session-doctor.mjs")) || !fs.existsSync(executable)) { console.error("Installed app/runtime missing (rc=2)"); process.exit(2); }
const sourceVersion = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
assert.equal(JSON.parse(fs.readFileSync(path.join(app, "package.json"), "utf8")).version, sourceVersion);
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-installed-"));
const sessions = path.join(sandbox, "sessions"); fs.mkdirSync(sessions);
const file = path.join(sessions, "sample.jsonl");
const signed = text => [{ type: "thinking", thinking: text, thinkingSignature: "signature" }, { type: "text", text }];
const entries = [{ type: "session", version: 3, id: "test", timestamp: "2026-11-29T00:00:00.000Z", cwd: sandbox },
  { type: "message", id: "a1", parentId: null, message: { role: "assistant", api: "openai-completions", provider: "test", model: "qwen", content: signed("original") } },
  { type: "context_edit", id: "ed", parentId: "a1", targetId: "a1", replacement: { content: signed("edited answer") } },
  // 2026-12-11：所有检测都跳过最近 3 个大轮（一条 user 消息一个大轮）。
  // 这个 fixture 只验「装好的应用能扫出候选、能按内容指纹执行」，所以把待检的 a1 放在 3 个大轮之外，
  // 而不是去放宽判定 —— 放宽了，这条判据就管不到真实行为。
  { type: "message", id: "u1", parentId: "ed", message: { role: "user", content: [{ type: "text", text: "第 1 轮" }] } },
  { type: "message", id: "u2", parentId: "u1", message: { role: "user", content: [{ type: "text", text: "第 2 轮" }] } },
  { type: "message", id: "u3", parentId: "u2", message: { role: "user", content: [{ type: "text", text: "第 3 轮" }] } }];
const original = entries.map(JSON.stringify).join("\n") + "\n"; fs.writeFileSync(file, original);
const port = 17892;
try { await fetch("http://127.0.0.1:" + port + "/api/ping", { signal: AbortSignal.timeout(500) }); throw new Error("Validation port occupied; refusing reuse"); }
catch (e) { if (e.message.startsWith("Validation port occupied")) throw e; }
const child = spawn(executable, [path.join(app, "bin/session-doctor.mjs"), "--port", String(port), "--no-open"], {
  cwd: app, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", SESSION_DOCTOR_DIR: sessions, SESSION_DOCTOR_BACKUP: path.join(sandbox, "backups") }, stdio: ["ignore", "pipe", "pipe"] });
let error = ""; child.stderr.on("data", d => { error += d; });
const base = "http://127.0.0.1:" + port;
try {
  let ping;
  for (let i = 0; i < 80; i++) {
    try { const res = await fetch(base + "/api/ping", { signal: AbortSignal.timeout(500) }); if (res.ok) { ping = await res.json(); break; } } catch {}
    if (child.exitCode !== null) throw new Error("Installed server exited: " + error);
    await new Promise(r => setTimeout(r, 100));
  }
  assert(ping, "Installed process did not start: " + error); assert.equal(ping.pid, child.pid);
  const sourceFiles = ["bin/session-doctor.mjs", "bin/lib/session-fix.mjs", "bin/lib/signature-policy.mjs"];
  for (const f of sourceFiles) assert(fs.readFileSync(path.join(root, f)).equals(fs.readFileSync(path.join(app, f))), "Installed source mismatch " + f);
  const scanReply = await fetch(base + "/api/scan");
  const scanned = await scanReply.json();
  assert.equal(scanReply.status, 200, JSON.stringify(scanned));
  const scannedFile = scanned.find(f => f.path === file);
  assert(scannedFile, "Installed scan did not return test file");
  const candidate = scannedFile.anomalies.find(a => a.kind === "thinking-signature" && !a.aggregate);
  assert(candidate, "Installed scan did not return signature candidate");
  const mutated = original.replace("\"model\":\"qwen\"", "\"model\":\"qwen-mutated\"");
  fs.writeFileSync(file, mutated);
  const staleReply = await fetch(base + "/api/apply", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: file, snapshot: scannedFile.snapshot, entries: [{ kind: candidate.kind, entry: candidate.entry, block: candidate.block, anomalyId: candidate.anomalyId, repairCandidateId: candidate.repairCandidateId }] }) });
  const stale = await staleReply.json();
  assert.equal(staleReply.status, 200, JSON.stringify(stale));
  // 2026-12-10 语义变更：过期不再一律拒绝。用户明确要求「任何状态都成功」，
  // 拒绝本身就是他要修掉的失败体验。但保护一条都不能少，换成可核对的断言：
  //   ① 用户对**非目标字段**的改动必须还在（model 仍是 qwen-mutated，没被旧内容覆盖）
  //   ② 目标异常必须被处理掉（签名清了）
  //   ③ 备份里留的是执行前的样子
  assert.equal(stale.ok, true, JSON.stringify(stale));
  const afterStale = fs.readFileSync(file, "utf8");
  assert.ok(afterStale.includes("qwen-mutated"), "执行覆盖了用户对非目标字段的改动");
  assert.ok(!afterStale.includes('"thinkingSignature"'), "目标签名没有被清掉");
  // 第二次提交那一段已经不需要了：过期 apply 现在当场就把签名清掉了（见上）。
  // 保留对「清理是否正确」的核对，只是数据来源换成第一次的结果。
  assert.equal(stale.cleaned, 1, JSON.stringify(stale));
  const after = fs.readFileSync(file, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(after[2].replacement.content[1].text, "edited answer");
  assert(!JSON.stringify(after).includes('"thinkingSignature"'));
  const backupRoot = path.join(sandbox, "backups"); const dirs = fs.readdirSync(backupRoot); assert.equal(dirs.length, 1);
  assert.equal(fs.readFileSync(path.join(backupRoot, dirs[0], "sample.jsonl"), "utf8"), mutated);
  console.log(JSON.stringify({ ok: true, version: sourceVersion, executable, pid: child.pid, installedApp: app, backedUp: true, editedAnswerPreserved: true,
    policySHA256: createHash("sha256").update(fs.readFileSync(path.join(app, "bin/lib/signature-policy.mjs"))).digest("hex") }));
} finally {
  child.kill(); await new Promise(r => { if (child.exitCode !== null) r(); else { child.once("exit", r); setTimeout(r, 3000).unref(); } });
  fs.rmSync(sandbox, { recursive: true, force: true });
}
