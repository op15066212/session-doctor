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

export function commit(wishes, { budget = Infinity } = {}) {
  const committed = [];
  const retracted = [];
  const pending = [];
  const order = wishes.slice().sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : 1));
  for (const w of order) {
    if (w.meta === true) {
      if (hasWitness(w.falsifier)) committed.push(w);
      else pending.push({ id: w.id, why: '元愿望没有证伪条件，留在议程上' });
      continue;
    }
    if (!hasWitness(w.falsifier)) { retracted.push({ id: w.id, why: '没有证伪条件' }); continue; }
    if (w.cost > budget) { retracted.push({ id: w.id, why: '成本 ' + w.cost + ' 超过预算 ' + budget }); continue; }
    const clash = committed.find((c) => c.conflicts.includes(w.id) || w.conflicts.includes(c.id));
    if (clash) { retracted.push({ id: w.id, why: '与已承诺的 ' + clash.id + ' 冲突' }); continue; }
    committed.push(w);
  }
  return { committed, retracted, pending };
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