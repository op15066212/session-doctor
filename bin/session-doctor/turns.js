// 扫描、修复和界面共享同一个默认值。每条用户消息开始一轮。
export const DEFAULT_KEEP_TURNS = 30;

// 只有明确存下的十进制整数才覆盖默认保护。空字符串不能等同于主动选择 0。
export function savedKeepTurns(raw) {
  if (typeof raw !== 'string' || !/^(0|[1-9][0-9]{0,3})$/.test(raw)) return DEFAULT_KEEP_TURNS;
  const n = Number(raw);
  return n <= 1000 ? n : DEFAULT_KEEP_TURNS;
}
