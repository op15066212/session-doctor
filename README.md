# 会话医生

**扫描 pi 会话、列出能修的异常；执行前先做完整备份，结构检查不过就不写盘。**

安装后从开始菜单打开「会话医生」。命令行用法见下。

## 运行

```bash
node bin/session-doctor.mjs
node bin/session-doctor.mjs --no-open
node bin/session-doctor.mjs --port 7799
node bin/session-doctor.mjs --dir <目录>
```

默认扫描 `~/.pi/agent/sessions`。开发时用 Electron 入口：

```bash
node tools/session-doctor-desktop/setup-electron.mjs
node tools/session-doctor-desktop/launch.mjs
```

## 会话瘦身（大体积）


顶部的轮数决定哪些内容不检查。默认跳过最近 **3 个大轮**，可设置为 0 到 1000。每条用户消息开始一轮，随后的助手回复和工具调用都算在这一轮。修改后自动重扫并在本机记住。设为 0 时检查全部大轮。

例如，设置为 10 时，最近 10 个大轮不参与扫描和修复。对更早的记录，旧状态清理按类型分别保留最新 3 条快照。这里的「条」是快照数，不是大轮数。

异常与瘦身候选显示在同一张清单，不重复列出。可以按操作或类型勾选，确认框会区分折叠内容、移除图片、移除无结果调用等动作。

文字和工具参数按 UTF-8 字节计量，超过 2048 字节才进入瘦身候选。扫描和执行都使用同一轮次设置，保护范围内的记录不参与判定或修改。
## 能修哪些、各改什么

| 操作 | 处理内容 | 写入范围 |
| --- | --- | --- |
| 删除条目 | 空调用、重复快照、悬空或无效改写、孤立思考、空白正文、旧状态 | 删除匹配条目；必要时清理失效引用、重接父链或合并相邻用户消息 |
| 折叠 | 长正文、思考、工具参数；重复或超限图 | 长内容保留头尾，图片用占位图替换；原内容从备份恢复 |
| 移除图片或调用 | 参与扫描的旧图（即使未重复）、没有结果的调用 | 只移除对应块 |
| 修复链接 | 父指针失效、压缩起点可确认 | 修改父指针或压缩起点；无可靠依据的压缩起点只报告 |
| 清理签名 | 明确兼容的 OpenAI Completions 协议和模型 | 只去掉签名字段，保留思考正文；同时处理相关改写 |

坏行只报告。全选也可包含清理签名和修复链接，确认框会明确列出。Anthropic、Bedrock、OpenAI Responses 与未知模型的签名保留。

写入前核对旧段的变换和整份文件的结构。不更改受保护轮次；若删除会使其引用失效，拒绝写入该文件。校验通过后才整份备份并写入。

备份默认在 `~/.pi/agent/.session-backups/<时间戳>/`，可用 `--backup` 改目录。保留最新 10 份，另外保留未满 7 天的旧备份；只清理工具识别的备份目录。

## 扫哪些文件

只看符合 pi 会话结构的 `sessions/**/*.jsonl`（每行一个 JSON 的会话文件），排除 `subagent-artifacts/`、`subagents/` 与 `pi-async/`。`bin/check-scan-scope.mjs` 用样本验这个范围。

图片上限按参与检查的会话链计算。旧轮次中的原图可以移除；重复或超限项可能用占位图替换。文件清理与模型请求前的图片裁剪是不同操作。

## 把思考正文补回来

`bin/restore-thinking.mjs` 能从备份补回 thinking 正文：

```bash
node bin/restore-thinking.mjs
node bin/restore-thinking.mjs --write
```

写回前检查行数、id、parentId 不变，只补正文，不补 thinkingSignature。

## 实现与覆盖

`bin/lib/session-fix.mjs` 是异常判定与结果计算的唯一实现，仓库自包含。死调用用调用 id 与结果 id 两个集合求差；同一条消息里只摘掉没结果的调用。`bin/check-fix-source.mjs` 检查安装包用的是实体实现，不是转发路径。

服务器逐行读取会话。按体积从大到小最多检查 500 份，界面提示超出上限未扫描的数量。

大列表用仓内自带的 Preact、htm 与 `@tanstack/virtual-core` 做虚拟滚动，只渲染可视行，不把整份列表挂进 `DOM`（浏览器的页面树）。第三方版本与 MIT 许可证见 `bin/session-doctor/vendor/NOTICE.md`。

安装器用 electron-builder 的 NSIS（Windows 安装包生成器）目标；这个依赖只在构建时用，不进运行载荷。

覆盖检查在候选集 `n≤4` 上用容斥算逐项覆盖：从「至少被哪些检查覆盖」的累积量恢复「恰由哪些检查覆盖」。

候选集之外不下覆盖结论。

**唯一元理论：可废止推理的形式化——非单调逻辑 + TMS 真值维护 + Dung 论辩 + AGM 修订。**

| 主线 | 在这个工具里的落点 | 判据 |
| --- | --- | --- |
| 非单调逻辑 | 扫描候选不是写入许可；执行时重新核对文件与选择。选项已失效或整份校验失败时拒绝写入。 | `node gate.mjs` |
| 真值维护（TMS） | 返回本次校验、跳过原因和备份入口。未接入每项证据的持久化或撤回账本。 | 检查执行响应 |
| 论辩（Dung） | 无改动与无接链依据两条规则独立拒绝；任一命中不写，未验证也不写。当前没有规则攻击图。 | 检查写入分支 |
| 修订（AGM） | 写入前备份；先确认所选动作，必要时重接父链、清理失效引用或合并相邻用户消息。 | 核对备份及结果 |

正常、边界和失败样本都进入检查。失败或未验证不算通过。

```bash
node bin/check-anomaly-coverage.mjs --selftest
node bin/check-anomaly-coverage.mjs
node gate.mjs --list
```

## 检查与打包

```bash
node gate.mjs
node gate.mjs --fast
node bin/check-doc-paths.mjs
node bin/check-fix-source.mjs
node tools/session-doctor-installer/build-installer.mjs
```

退出码：`0` 至少一项通过且无失败，`1` 有失败，`2` 全部因环境缺失而跳过。总检查自动发现 `bin/check-*.mjs`；其中 `check-protected-boundary.mjs` 通过真实服务验证跨轮引用保护。

打包用 electron-builder 的 NSIS（Windows 安装包生成器）与本地 Electron 运行时；构建依赖的装法见[安装包文档](tools/session-doctor-installer/README.md)。

安装包默认保存在 `tools/session-doctor-installer/dist/`。添加 `--copy-to-desktop` 才会备份并更新桌面安装包。安装包没有代码签名证书，Windows 可能提示未知发布者。