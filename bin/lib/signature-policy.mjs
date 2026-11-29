// Signature-only transforms. Canonical source: session-doctor/bin/lib/signature-policy.mjs.
// Semantics: https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/session-format.md
// A null replacement remains hidden; the latest edit replaces content, not message metadata.
export function canCleanSignature(message) {
  if (message?.role !== "assistant" || message.api !== "openai-completions") return false;
  const provider = String(message.provider || "");
  const model = String(message.model || message.id || "");
  if (!provider || !model || /anthropic|bedrock/i.test(provider) || /claude|anthropic|opus|sonnet|haiku/i.test(model)) return false;
  if (!/qwen|deepseek|kimi|glm|gpt|(?:^|\/)o[134](?:-|$)/i.test(model)) return false;
  return true;
}

export function hasThinkingSignature(content) {
  return Array.isArray(content) && content.some(b => b?.type === "thinking" && typeof b.thinkingSignature === "string");
}

// Returns the original array on a no-op. Never mutates input or strips other block types.
export function stripThinkingSignatures(content) {
  if (!hasThinkingSignature(content)) return content;
  return content.map(b => {
    if (b?.type !== "thinking" || typeof b.thinkingSignature !== "string") return b;
    const { thinkingSignature, ...rest } = b;
    return rest;
  });
}

export function effectiveContent(entry, edit) {
  if (!edit) return entry?.message?.content;
  if (edit.replacement === null) return null;
  // Malformed edits are not a reason to resurrect original content.
  return edit.replacement?.content;
}
