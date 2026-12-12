# 会话医生

**扫描 pi 会话、列出能修的异常；执行前先做完整备份，结构检查不过就不写盘。**

你通常只要双击桌面的「会话医生-安装.exe」。命令行用法见下。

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

顶栏有三个页签，切换的是整个主面板（列表、统计、全选、执行都跟着走），不是一个弹窗：**常规清理**看异常，**大体积清理**按体积看瘦身候选，**整档瘦身**按类一次折完（工具结果 / 图片 / 思考，对应 pi-context-shake 的 tools / images / thinking）。三页各自是一个模块单例（`bin/session-doctor/pages.js`）：状态留在模块内，切页不重建，加一页只加一个对象。换页会清空勾选并回到全部视图——两页条目不同源，留着上一页的勾选会让人以为这一页也勾了。

瘦身**只折叠，不删会话**，也不改条目 id。折叠后保留头尾，正文仍能展开看，所有修复和瘦身默认从扫描源跳过最近 **3 个大轮**。每条用户消息开始一轮，中间的助手回复与工具调用都归入同一轮。顶部可设置跳过 0 到 1000 轮，修改后自动重扫并在本机记住。设为 0 扫描全部。

面板按四组分：工具结果、长正文、思考、图片。每组显示条数与可省体积，可以只收缩一组。

阈值照 `pi-context-shake` 的公开口径：工具结果与文本超过 **2048 字节**才折，只检查扫描范围内的内容。判定复用 `findAnomalies` 同一个函数，只换 opts —— 不另写一套规则。

折叠本身走和常规清理同一个 `/api/apply` 通道，所以同样有备份、同样的写盘前结构检查。
## 能修哪些、各改什么

| 操作 | 处理内容 | 写入范围 |
| --- | --- | --- |
| 删除 | 空调用、重复 system 快照、悬空改写、孤立 thinking、空白正文、无效改写 | 删掉匹配的那条 |
| 折叠 | 重复图片、图片超限、过长正文/thinking/工具参数 | 保留头尾，中间写占位 |
| 摘除调用块 | 没有结果的 toolCall | 只移除该块，同条其他内容保留 |
| 修复父链 | parentId 指向不存在的条目 | 只改 parentId，不删正文 |
| 清理签名 | thinkingSignature | 只删字段，不删 thinking 正文 |

坏行与断链只报告，不进执行选择。

- 清签名要你显式勾选。
- 只处理协议与模型都明确兼容的 openai-completions 消息。
- Anthropic、Bedrock、OpenAI 的 Responses 接口与未知模型一律保留签名。

清签名会同时处理原消息和相关 context_edit 的替换内容，只移除 thinking 块上的 thinkingSignature。隐藏消息仍隐藏，最新正文不回退。

纯签名这一步单独核对正文与元数据；后续折叠用清理后的内容，避免把签名又写回去。在线插件追加改写，离线医生备份后重写，两条路径不共用写盘方式。

写盘前在 `.session-backups/<时间戳>/` 建备份，只留最近 10 份，且只清理本工具自己建的备份目录。

## 扫哪些文件

只看符合 pi 会话结构的 `sessions/**/*.jsonl`（每行一个 JSON 的会话文件），排除 `subagent-artifacts/`、`subagents/` 与 `pi-async/`。`bin/check-scan-scope.mjs` 用样本验这个范围。

图片上限按当前会话链算；超限时从较早的图片开始折叠，保留最近的。这里修的是文件。请求前裁剪由私有扩展 `~/.pi/agent/extensions/magpie-image-cap.ts` 单独负责，两件事不能混成一件。

## 把思考正文补回来

`bin/restore-thinking.mjs` 能从备份补回 thinking 正文：

```bash
node bin/restore-thinking.mjs
node bin/restore-thinking.mjs --write
```

写回前检查行数、id、parentId 不变，只补正文，不补 thinkingSignature。

## 实现与覆盖

`bin/lib/session-fix.mjs` 是异常判定与结果计算的唯一实现，仓库自包含。死调用用调用 id 与结果 id 两个集合求差；同一条消息里只摘掉没结果的调用。`bin/check-fix-source.mjs` 检查安装包用的是实体实现，不是转发路径。

扫描用 Node 流逐行读，只保留最近的有界数量文件。

大列表用仓内自带的 Preact、htm 与 `@tanstack/virtual-core` 做虚拟滚动，只渲染可视行，不把整份列表挂进 `DOM`（浏览器的页面树）。第三方版本与 MIT 许可证见 `bin/session-doctor/vendor/NOTICE.md`。

安装器用 electron-builder 的 NSIS（Windows 安装包生成器）目标；这个依赖只在构建时用，不进运行载荷。

覆盖检查在候选集 `n≤4` 上用容斥算逐项覆盖：从「至少被哪些检查覆盖」的累积量恢复「恰由哪些检查覆盖」。

候选集之外不下覆盖结论。

**唯一元理论：可废止推理的形式化——非单调逻辑 + TMS 真值维护 + Dung 论辩 + AGM 修订。**

| 主线 | 在这个工具里的落点 | 判据 |
| --- | --- | --- |
| 非单调逻辑 | 写盘前的拒绝过 `answerSet`：两条规则（无可执行修复、断链不可验），默认放行 | `node gate.mjs`
| TMS 真值维护 | 每条修复带来自哪次勾选、`interpret()` 的 `evidence` 留来源与时刻，撤回整条进 `deadLetter` | 同上 |
| Dung 论辩 | 两条拒绝规则互不攻击；加第三条时按攻击图摆，不按 if 先后 | 反例：只命中一条规则时照常放行 |
| AGM 修订 | 写盘前做完整备份，结构检查不过就一个字节都不写；改完只动命中那条 | 同上 |

三条铁律的落点：结论可溯源（每条修复带来源与时刻）、可回退是一等公民（写盘前备份、失败不写）、置信度以修订史输出而不是概率（拒绝或放行，无中间态）。

每条规则要用能跑的命令与具体坏样本作证：命题、命令加期望退出码、具体反例、第二入口给同一个答案。缺一件，这条规则就只是排字。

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

退出码：`0` 全绿，`1` 有失败，`2` 环境缺失。总检查用 glob 发现 `bin/check-*.mjs`。实跑 `node gate.mjs` → 22 条判据全绿、rc=0。

打包用 electron-builder 的 NSIS（Windows 安装包生成器）与本地 Electron 运行时；构建依赖的装法见[安装包文档](tools/session-doctor-installer/README.md)。

产物是桌面的 `会话医生-安装.exe`，可卸载；覆盖前先备份旧安装包。安装包没有代码签名证书，Windows 可能提示未知发布者。