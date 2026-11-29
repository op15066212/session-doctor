#!/usr/bin/env node
// Actual host loader + ExtensionRunner + SessionManager; no model requests and no production writes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
const hostEntry = process.env.PI_HOST_ENTRY || path.join(os.homedir(), "AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const deployment = process.env.PI_PLUGIN_ROOT || path.join(os.homedir(), ".pi/agent/extensions");
const names = ["pi-think-sentry", "pi-escape-guard"];
const pluginPaths = names.map(name => path.join(deployment, name));
if (!fs.existsSync(hostEntry) || pluginPaths.some(p => !fs.existsSync(path.join(p, "src/index.ts")))) { console.error("Host or deployed plugins unavailable (rc=2)"); process.exit(2); }
const timer = setTimeout(() => { console.error("Host integration exceeded 60s"); process.exit(1); }, 60000); timer.unref();
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-host-plugins-"));
process.env.CURB_CONFIG_FILE = path.join(sandbox, "sentry.json");
process.env.CURB_STATE_FILE = path.join(sandbox, "state.json");
process.env.PI_THINK_SENTRY_LEDGER = path.join(sandbox, "ledger.jsonl");
process.env.ESC_GUARD_CONFIG = path.join(sandbox, "escape.json");
fs.writeFileSync(process.env.CURB_CONFIG_FILE, JSON.stringify({ signature: { on: true, keepTurns: 0 }, lang: { on: false }, dup: { on: true, min: 4 } }));
fs.writeFileSync(process.env.ESC_GUARD_CONFIG, JSON.stringify({ on: true, block: { on: true, min: 3 } }));
try {
  const host = await import(pathToFileURL(hostEntry).href);
  const loaded = await host.discoverAndLoadExtensions(pluginPaths, sandbox, sandbox);
  assert.equal(loaded.errors.length, 0, JSON.stringify(loaded.errors)); assert.equal(loaded.extensions.length, 2);
  const sm = host.SessionManager.inMemory(sandbox);
  const runner = new host.ExtensionRunner(loaded.extensions, loaded.runtime, sandbox, sm, {});
  const errors = []; runner.onError(e => errors.push(e));
  const model = { provider: "test", api: "openai-completions", id: "qwen" };
  runner.getModel = () => model;
  assert(runner.hasHandlers("tool_call")); assert(runner.hasHandlers("turn_end"));
  assert(runner.getRegisteredCommands().some(c => c.name === "think-sentry"));
  const message = thinking => ({ role: "assistant", api: model.api, provider: model.provider, model: model.id,
    content: [{ type: "thinking", thinking, thinkingSignature: "signature" }, { type: "text", text: "answer" }] });
  const target = sm.appendMessage(message("正常的推理内容。"));
  const tool = input => ({ type: "tool_call", toolName: "read", toolCallId: "test-call", input });
  assert.equal(await runner.emitToolCall(tool({ path: "plain.txt" })), undefined);
  const escaped = String.fromCharCode(92) + "u4f60" + String.fromCharCode(92) + "u597d" + String.fromCharCode(92) + "u4e16";
  const blockedEscape = await runner.emitToolCall(tool({ path: escaped }));
  assert.equal(blockedEscape.block, true); assert.match(blockedEscape.reason, /转义/);
  const repeated = sm.appendMessage(message("重复的一行。\n重复的一行。\n重复的一行。\n重复的一行。"));
  const blockedThinking = await runner.emitToolCall(tool({ path: "ordinary.txt" }));
  assert.equal(blockedThinking.block, true); assert.match(blockedThinking.reason, /复|重复/);
  sm.appendContextEdit(target, { content: [{ type: "thinking", thinking: "edited thought", thinkingSignature: "edited sig" }, { type: "text", text: "latest answer" }] });
  sm.appendContextEdit(repeated, null);
  const build = proposals => {
    let parent = sm.getLeafId();
    const materialized = proposals.map((e, i) => { const entry = { ...e, id: "proposal-" + i, parentId: parent }; parent = entry.id; return entry; });
    return host.buildSessionProjection([...sm.getEntries(), ...materialized], parent);
  };
  const boundary = await runner.emitBoundary({ type: "turn_end", outcome: "completed" }, build);
  assert.equal(boundary.valid, true); assert.equal(boundary.entries.length, 1);
  assert.equal(boundary.entries[0].targetId, target);
  assert.equal(boundary.entries[0].replacement.content[1].text, "latest answer");
  assert.equal(boundary.entries[0].replacement.content[0].thinkingSignature, undefined);
  for (const e of boundary.entries) sm.appendContextEdit(e.targetId, e.replacement);
  const again = await runner.emitBoundary({ type: "turn_end", outcome: "completed" }, build);
  assert.equal(again.entries.length, 0); assert.equal(errors.length, 0, JSON.stringify(errors));
  console.log(JSON.stringify({ ok: true, at: new Date().toISOString(), installed: names.length, registered: loaded.extensions.length,
    callable: 2, hostLoader: true, realToolGate: true, signatureBoundary: true, hiddenPreserved: true, idempotent: true,
    paths: pluginPaths.map(p => fs.realpathSync(p)) }));
  await runner.shutdown();
} finally { clearTimeout(timer); fs.rmSync(sandbox, { recursive: true, force: true }); }
