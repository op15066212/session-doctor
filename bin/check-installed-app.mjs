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
  { type: "context_edit", id: "ed", parentId: "a1", targetId: "a1", replacement: { content: signed("edited answer") } }];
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
  assert.equal(stale.ok, false, JSON.stringify(stale));
  assert.equal(stale.stale, true, JSON.stringify(stale));
  assert.match(stale.reason || "", /过期|重新扫描/);
  assert.equal(fs.readFileSync(file, "utf8"), mutated, "stale apply wrote to disk");
  const scanReply2 = await fetch(base + "/api/scan");
  const scanned2 = await scanReply2.json();
  const scannedFile2 = scanned2.find(f => f.path === file);
  const candidate2 = scannedFile2?.anomalies.find(a => a.kind === "thinking-signature" && !a.aggregate);
  assert(candidate2, "Rescan did not return signature candidate");
  const reply = await fetch(base + "/api/apply", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: file, snapshot: scannedFile2.snapshot, entries: [{ kind: candidate2.kind, entry: candidate2.entry, block: candidate2.block, anomalyId: candidate2.anomalyId, repairCandidateId: candidate2.repairCandidateId }] }) });
  const result = await reply.json(); assert.equal(reply.status, 200, JSON.stringify(result)); assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.cleaned, 1);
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
