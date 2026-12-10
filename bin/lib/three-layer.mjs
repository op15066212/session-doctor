// 三层骨架：执行链、非单调裁决、许愿到承诺。零依赖，纯函数。
//
// 唯一编辑出处是本文件；另外两处是逐字节副本，用 SHA-256 核对。
// 分工：本文件不判定业务对错，只提供三种形状——
//   1) runStages：观察→裁决→行动→复核，状态可导出、可从断点续跑；
//   2) answerSet：默认放行，例外阻断，新证据可推翻旧结论；
//   3) commit：愿望要有证伪条件才能升成承诺，证据没了就撤回。

export const STAGE = Object.freeze({ OBSERVE: 'observe', DECIDE: 'decide', ACT: 'act', REVIEW: 'review' });

export function wish({ id, goal, falsifier, cost = 0, priority = 0, conflicts = [], meta = false }) {
  if (typeof id !== 'string' || id === '') throw new Error('wish 需要非空 id');
  return { id, goal, falsifier, cost, priority, conflicts: conflicts.slice(), meta: meta === true };
}

export function hasWitness(falsifier) {
  if (!falsifier || typeof falsifier !== 'object') return false;
  const { cmd, expectRc } = falsifier;
  if (typeof cmd !== 'string' || cmd.trim() === '') return false;
  return expectRc === 0 || expectRc === 1;
}

export function answerSet(item, rules = []) {
  const blockedBy = [];
  for (const r of rules) {
    let hit = false;
    try { hit = r.when(item) === true; } catch (e) { hit = false; }
    if (hit) blockedBy.push({ id: r.id, why: r.why });
  }
  return {
    verdict: blockedBy.length ? 'blocked' : 'allowed',
    blockedBy,
    why: blockedBy.length ? blockedBy.map((b) => b.why).join('；') : '没有规则命中',
  };
}

// 一句话是关于目标的证据，不是目标本身。interpret 把原话摊成候选解释，按选择规则挑一个：
//   支持度更高者胜；并列最高 = 不裁决，全部留着等新证据。
// 结果带着原话、规则名、每个候选的依据，所以任何承诺都能追回它来自哪句话；
// 候选自己带证伪条件，新证据一到就能推翻当时的解释。
export function interpret({ utterance, candidates = [] } = {}) {
  if (typeof utterance !== 'string' || utterance === '') throw new Error('interpret 需要非空原话');
  const ranked = candidates
    .map((c, order) => ({ ...c, order }))
    .sort((a, b) => (b.support ?? 0) - (a.support ?? 0) || a.order - b.order);
  const top = ranked[0] || null;
  const tied = top ? ranked.filter((c) => (c.support ?? 0) === (top.support ?? 0)) : [];
  const chosen = !top ? null : tied.length > 1 ? null : top;
  return {
    utterance,
    rule: 'support-max;tie-pending',
    chosen,
    alternatives: chosen ? ranked.slice(1) : ranked,
    why: !top ? '没有候选解释' : chosen ? '支持度最高' : '支持度并列，不裁决',
    // 溯源：每条候选留下来源与时刻，结论能追回哪句话、按什么依据、什么时候。
    evidence: ranked.map((c) => ({
      id: c.id,
      source: c.source ?? null,
      at: c.at ?? null,
      support: c.support ?? 0,
    })),
  };
}

export function commit(wishes, { budget = Infinity, at = null } = {}) {
  const committed = [];
  const retracted = [];
  const pending = [];
  const order = [...wishes].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.id.localeCompare(b.id));
  const eligible = order.filter((w) => {
    const why = !hasWitness(w.falsifier) ? '没有证伪条件' : (w.cost ?? 0) > budget ? '超过预算' : '';
    if (!why) return true;
    (w.meta === true ? pending : retracted).push({ id: w.id, why });
    return false;
  });
  for (const w of eligible) {
    const rivals = eligible.filter((x) => x.id !== w.id &&
      ((x.conflicts ?? []).includes(w.id) || (w.conflicts ?? []).includes(x.id)));
    if (rivals.some((x) => (x.priority ?? 0) === (w.priority ?? 0))) {
      pending.push({ id: w.id, why: '同级冲突未裁决' });
    } else if (rivals.some((x) => (x.priority ?? 0) > (w.priority ?? 0))) {
      (w.meta === true ? pending : retracted).push({ id: w.id, why: '有更高优先级的冲突路线' });
    } else if (committed.length) {
      pending.push({ id: w.id, why: '本次只执行一项；原要求仍保留' });
    } else {
      committed.push(w);
    }
  }
  // 先记后改：被推翻的路线不丢，整条记进 deadLetter，带时刻，能审计它是被谁替代的。
  const deadLetter = retracted.map((r) => ({ ...r, at, supersededBy: null }));
  return { committed, retracted, pending, deadLetter };
}

export function runStages(stages, initial = {}, { resumeFrom = null } = {}) {
  const state = Object.assign({ trace: [], errors: [] }, initial);
  const names = Object.keys(stages);
  const at = resumeFrom ? names.indexOf(resumeFrom) : 0;
  const from = at < 0 ? 0 : at;
  for (let i = from; i < names.length; i++) {
    const name = names[i];
    try {
      const patch = stages[name](state);
      if (patch && typeof patch === 'object') Object.assign(state, patch);
      state.trace.push({ stage: name, ok: true });
    } catch (e) {
      state.errors.push({ stage: name, why: String(e && e.message ? e.message : e) });
      state.trace.push({ stage: name, ok: false });
      break;
    }
  }
  return { state, ok: state.errors.length === 0 };
}

export const ORDER = [STAGE.OBSERVE, STAGE.DECIDE, STAGE.ACT, STAGE.REVIEW];