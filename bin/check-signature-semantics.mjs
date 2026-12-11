#!/usr/bin/env node
// @guards D10,D11
// rc=0: signature-only cleanup preserves effective bodies and omission; mutations below must fail.
import assert from "node:assert/strict";
import { applyClean, findAnomalies, measure, verify, KIND, applyFold } from "./lib/session-fix.mjs";
import { stripThinkingSignatures, effectiveContent } from "./lib/signature-policy.mjs";
const block = text => [{ type: "thinking", thinking: text, thinkingSignature: "sig", cache_control: { type: "ephemeral" } }, { type: "text", text }];
const raw = (content, patch = {}) => ({ type: "message", id: "a1", parentId: null, message: { role: "assistant", api: "openai-completions", provider: "test", model: "qwen", content, ...patch } });
const edit = (content, id = "ed", parentId = "a1") => ({ type: "context_edit", id, parentId, targetId: "a1", replacement: content === null ? null : { content } });
const linesOf = es => es.map(e => JSON.stringify(e));
const selected = [{ kind: KIND.THINKING_SIGNATURE, entry: 0 }];
const normalize = es => {
  const e = es[0]; const last = es.filter(x => x.type === "context_edit").at(-1);
  return stripThinkingSignatures(effectiveContent(e, last));
};
let checked = 0;
for (const hidden of [false, true]) for (const rawSigned of [false, true]) for (const replacementSigned of [false, true]) {
  const es = [raw(rawSigned ? block("original") : stripThinkingSignatures(block("original"))), edit(replacementSigned ? block("changed") : stripThinkingSignatures(block("changed")))];
  if (hidden) es.push(edit(null, "hide", "ed"));
  const lines = linesOf(es); const input = JSON.stringify(es);
  const r = applyClean(lines, es, selected); const after = r.lines.map(JSON.parse);
  assert.deepEqual(normalize(after), normalize(es));
  assert.equal(JSON.stringify(es), input);
  assert.equal(r.cleaned, rawSigned || replacementSigned ? 1 : 0);
  assert.equal(r.replacementsCleaned, replacementSigned ? 1 : 0);
  assert.deepEqual(applyClean(r.lines, after, selected).lines, r.lines);
  const v = verify(measure(lines), measure(r.lines), { signatureOnly: true, cleanIds: ["a1"], cleaned: r.cleaned });
  assert.equal(v.ok, true, JSON.stringify(v.checks.filter(([, pass]) => !pass)));
  checked++;
}
// Replacement-only fields must be discovered, not merely cleanable through a private API.
const onlyEdit = [raw([{ type: "text", text: "body" }]), edit(block("changed"))];
assert.equal(findAnomalies(onlyEdit, { keepTurns: 0 }).filter(a => a.kind === KIND.THINKING_SIGNATURE).length, 1);
for (const patch of [{ api: "anthropic-messages" }, { api: "openai-responses" }, { provider: "anthropic" }, { model: "claude-sonnet" }, { api: undefined }, { model: "hidden" }]) {
  const es = [raw(block("protected"), patch), edit(block("protected edited"))]; const lines = linesOf(es);
  assert.deepEqual(applyClean(lines, es, selected).lines, lines);
  assert.equal(findAnomalies(es, { keepTurns: 0 }).some(a => a.kind === KIND.THINKING_SIGNATURE), false);
}
// A later fold must consume cleaned lines, not stale objects that reintroduce signatures.
const image = { type: "image", mimeType: "image/png", data: "x".repeat(32) };
const mixed = [raw([...block("body"), image])]; const mixedLines = linesOf(mixed);
const cleaned = applyClean(mixedLines, mixed, selected);
const folded = applyFold(cleaned.lines, cleaned.lines.map(JSON.parse), [{ entry: 0, block: 2, kind: KIND.BIG_IMAGE }]);
assert.equal(folded.lines.join("").includes('"thinkingSignature"'), false);
// Negative samples: the verifier rejects changed body, lost omission and leftover replacement signature.
const fixture = [raw(block("body")), edit(block("changed"))];
const before = measure(linesOf(fixture)); const expected = { signatureOnly: true, cleanIds: ["a1"], cleaned: 1 };
const good = applyClean(linesOf(fixture), fixture, selected).lines;
const wrongBody = good.map(JSON.parse); wrongBody[1].replacement.content[1].text = "WRONG";
assert.equal(verify(before, measure(linesOf(wrongBody)), expected).ok, false);
const wrongRaw = good.map(JSON.parse); wrongRaw[0].message.content[1].text = "WRONG";
assert.equal(verify(before, measure(linesOf(wrongRaw)), expected).ok, false);
const rawOnly = fixture.map(e => structuredClone(e)); rawOnly[0].message.content = stripThinkingSignatures(rawOnly[0].message.content);
assert.equal(verify(before, measure(linesOf(rawOnly)), expected).ok, false);
const hidden = [raw(block("body")), edit(null)]; const resurrected = [raw(stripThinkingSignatures(block("body"))), edit(stripThinkingSignatures(block("body")))];
assert.equal(verify(measure(linesOf(hidden)), measure(linesOf(resurrected)), expected).ok, false);
console.log("PASS signature semantics: " + checked + " combinations, protocol protection, fold composition and 3 rejected mutations");
