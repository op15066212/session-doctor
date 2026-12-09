# 复用与自写的边界

结论：能用成熟库的都复用，自写只留给这个项目独有的判定规则。

## 已经复用的

- 前端：preact + htm，纯静态的模块（ESM），不需要构建步骤。
- 虚拟滚动：TanStack virtual-core，不是自写；行高由 CSS 变量 `--row` 给，缓冲 8 行。
- 打包：electron-builder 的 portable 目标，产出单文件 exe；官方文档写明它就是「免安装的单文件」。
- 读文件：node:readline 逐行读每行一条记录的文本（JSONL），不把整份读进内存。
- 指纹：node:crypto 的 md5，不自己写哈希。

## 自写且说得过去

- 转义段扫描：一条正则加计数，十几行，查不到直接对应的库。
- 会话异常判定：这是本项目的业务规则，本来就没有库能替。
- 两段式索引：先算一次索引，再只读判定，属于结构安排，不是通用能力。

## 查过但不适用

- `escape-string-regexp`：它转义正则里的特殊字符，和「检测连续的转义序列」不是一回事。
- `jsonlint`：它是校验工具，不做流式读取；逐行读用 node:readline 就够。

## 执行层：三层骨架

写盘前的拒绝不再是散落的 if，而是两条规则过一次裁决（`bin/lib/three-layer.mjs` 的 `answerSet`）：无可执行修复、断链不可验。

加一条拒绝理由只改规则表，不改流程。骨架的唯一编辑出处是 `C:/Users/15066212pp/projects/three-layer/three-layer.mjs`。

许愿本身是元理论加元要求，不可退让：骨架里标 `meta: true` 的愿望不受预算与冲突约束，缺证伪条件时进 `pending` 留档而不被撤回。判据 `node --test projects/three-layer/meta-wish.test.mjs` 期望 4 条全过。

## 怎么复核

上面每条都能在盘上打开：`bin/session-doctor/vendor/` 有库文件与许可证，`package.json` 写明三个前端库。

边界：这份只记复用判断，不代替库自己的文档。
