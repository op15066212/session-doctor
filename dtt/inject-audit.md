# 交付验证条件

本文件只写当前成立的判定条件：不放过程记录，不放日期，也不放走过的弯路。

## 三个自有项目的检查入口

- `pi-escape-guard`：`npm run verify`，期望 rc=0（14 步，含 7 个 selftest）。
- `pi-think-sentry`：`node scripts/gate.mjs`，期望 rc=0（18 步，含 9 个 selftest）。
- `session-doctor`：`node gate.mjs`，期望 rc=0（22 条）。
- 两个 TypeScript 项目另有 `tsc --noEmit`，期望 rc=0。

## 文档写作

- 自有 Markdown 用 plain-chinese 的检查：`node ~/.config/magpie/library/skills/plain-chinese/verify.js <文件> --doc-terms`，期望 6/6 通过。
- 三个项目共 19 份自有 Markdown 全部通过。

- `bin/session-doctor/vendor/` 下是第三方许可原文，一个字不改；范围见 `DOC-SCOPE.md`。
- 文档里的数字、路径、命令都要能在盘上核对：`scripts/check-doc-accuracy.mjs`（escape、think 两处）与 `bin/check-scan-scope.mjs`（会话医生）。

## 形式化（Lean 4）

命题：三个项目的判定规则有可编译的模型，同构的那一层由定理固定。

- 证明项：`cd C:/Users/15066212pp/.pi/agent/formal && lake build`，期望 rc=0。
- 六个模块各管一件事：

  - `Formal/PlainChinese.lean`：段落长度与分点阈值。
  - `Formal/Escape.lean`：转义计数与拦截。
  - `Formal/Dup.lean`：重复行判定。
  - `Formal/BooleanLattice.lean`：布尔格 μ 与容斥。
  - `Formal/Doc.lean`：全部通过等价于逐条通过，以及坏样本计数。
  - `Formal/Session.lean`：会话空壳判定。
- 反例：把阈值比较方向改反、把计数改成累计、或让判定接受任一条件，对应定理不再成立。
- 边界：形式化覆盖判定模型，不覆盖整仓语义。

## 复用

- 运行时依赖三个项目都是 0 个；需要的能力用成熟实现：preact + htm、TanStack virtual-core、electron-builder 的 portable 目标、`node:readline`、`node:crypto`。
- 判断与理由见 `session-doctor/docs/reuse-decisions.md`。

## 边界

这份文件只声明条件；条件不变时不需要改。
