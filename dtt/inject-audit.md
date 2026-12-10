# 交付验证条件

本文件只写当前成立的判定条件：不放过程记录，不放日期，也不放走过的弯路。

## 元理论：四条主线 + 执行层

唯一元理论是可废止推理的形式化（非单调 + TMS + Dung + AGM）：结论可被新证据推翻；没有本回合跑过的命令作证，不得声称完成。

执行层是三层骨架，唯一编辑出处 `C:/Users/15066212pp/projects/pi-wish-three-layer/three-layer.mjs`：

- 执行链管流程：观察→裁决→行动→复核，状态可导出、可从断点续跑。
- 默认放行加例外阻断管取舍：命中规则才拒绝，理由写进返回。
- 许愿到承诺管立项：没有证伪条件的愿望升不成承诺。

## 三个自有项目的检查入口

- `pi-escape-guard`：`npm run verify`，期望 rc=0（16 步，含 8 个 selftest）；另 `tsc --noEmit` rc=0。
- `pi-think-sentry`：`npm run verify`，期望 rc=0（20 步，含 10 个 selftest）；另 `tsc --noEmit` rc=0。
- `session-doctor`：`node gate.mjs`，期望 rc=0（22 条）。
- 三处骨架是否一致：两个仓各有 `node scripts/check-three-layer.mjs`，期望 rc=0；`--selftest` 喂不存在的出处必须报红。

## 文档写作

- 自有 Markdown 用 plain-chinese 的检查：`node ~/.config/magpie/library/skills/plain-chinese/verify.js <文件> --doc-terms`，期望 6/6 通过。
- `bin/session-doctor/vendor/` 下是第三方许可原文，一个字不改；范围见 `DOC-SCOPE.md`。
- 文档里的路径、命令要能在盘上核对：会话医生用 `bin/check-doc-paths.mjs`，两个插件用各自的 `npm run check:docs`。

## 形式化（Lean 4）

命题：三个项目的判定规则有可编译的模型，同构的那一层由定理固定。

- 证明项：`cd C:/Users/15066212pp/.pi/agent/formal && lake build`，期望 rc=0。
- 七个模块各管一件事：

  - `Formal/PlainChinese.lean`：段落与分点阈值。
  - `Formal/Escape.lean`：转义计数与拦截。
  - `Formal/Dup.lean`：重复行判定。
  - `Formal/BooleanLattice.lean`：布尔格 μ 与容斥。
  - `Formal/Doc.lean`：全部通过等价于逐条通过。
  - `Formal/Session.lean`：会话空壳判定。
  - `Formal/Wish.lean`：许愿升承诺的三道门，以及元愿望不可退让（永不进撤回；缺证伪条件或超预算时留在议程记待定，照样受预算与冲突门约束）。
- 反例：把阈值比较方向改反、把计数改成累计、或让判定接受任一条件，对应定理不再成立。
- 边界：形式化覆盖判定模型，不覆盖整仓语义。

## 复用

- 运行时依赖三个项目都是 0 个；需要的能力用成熟实现：preact + htm、TanStack virtual-core、electron-builder 的 portable 目标、`node:readline`、`node:crypto`。
- 判断与理由见本仓的 `docs/reuse-decisions.md`。

## 边界

这份文件只声明条件；条件不变时不需要改。
