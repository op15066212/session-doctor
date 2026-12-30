# 如何验证会话医生

在仓库根目录执行。测试数据使用合成样本或获准的副本；不要为验证清理效果去修改真实会话。

| 目标 | 命令 | 关注点 |
| --- | --- | --- |
| 确认有哪些检查 | `node gate.mjs --list` | 自动发现的检查，不依赖文档里的固定数字 |
| 窗格尺寸 | `node bin/check-split-size.mjs` | 拖动、重开和缩窗共用上限；小屏、超大值和无效输入 |
| 文档引用 | `node bin/check-doc-paths.mjs` | 首页里的路径是否存在 |
| 扫描范围 | `node bin/check-scan-scope.mjs` | 子目录排除、可识别的会话；`check-scan-resources.mjs` 核对超过旧容量上限的大文件、多文件扫描及修复后备份 |
| 保护边界 | `node bin/check-protected-boundary.mjs` | 删除压缩链上的悬空编辑后复扫、核对备份与重放；保留压缩起点和保护段引用；含多级编辑、乱序、环和跨轮工具结果 |
| 断链原样恢复 | `node bin/check-recover-parent.mjs` | HTTP 扫描和接链：恢复同会话备份中的空中断条目，复查正文与新备份；无来源、外会话、环和非空条目均不能作为恢复依据 |
| 写盘与并发 | `node bin/check-write-revision.mjs` | 拒绝改写正文、覆盖层、顺序与并发更新；备份可回读 |
| 签名与正文 | `node bin/check-signature-semantics.mjs` | 校验保留正文与不支持的模型 |
| 运行时绑定 | `node bin/check-electron-env.mjs` | 临时目录验证预览、显式路径、重复绑定和冲突；另查本机运行时，界面仍须端到端验证 |
| 全部检查 | `npm run check` | 查看每一项的通过、失败和跳过原因 |

退出码 0 表示至少一项通过且没有失败，仍可能有跳过；1 表示有失败，2 表示全部跳过或未发现检查。未知参数、重复参数或同时指定多个模式会在读取检查目录前退出，返回 64。子进程只有明确返回 2 才算环境缺失；其他非零返回值和异常终止算失败。`node gate.mjs --selftest` 检查分类和并发参数。`GATE_CONCURRENCY` 仅接受正安全整数，否则使用默认并发度 2。

快速检查 `node gate.mjs --fast` 会标明主动跳过的项目，不能证明桌面界面已通过。安装包还需按[构建说明](../tools/session-doctor-installer/README.md)核对实际产物。

## 手动压测

在仓库根运行。以下是 Node 本机后端压测，不是已安装 Electron 界面验收。每个场景使用临时目录，默认只扫描；真实会话只复制，不修改源文件。

- 分档：将 `N` 分别换成 100、1000、10000、100000，运行 `node bin/perf-session-doctor.mjs turns N`。
- 单轮 10,000 次工具调用：`node bin/perf-session-doctor.mjs tools 10000`。
- 5 GB、10 GB：分别运行 `node bin/perf-session-doctor.mjs bytes 5` 和 `node bin/perf-session-doctor.mjs bytes 10`。填充使用独立扩展记录，不代表单条消息可达 GB 级。
- 四份真实会话：`node bin/perf-session-doctor.mjs real "%USERPROFILE%\.pi\agent\sessions"`（cmd.exe）。从该目录内选择最大的四份可扫描文件。
- 在同一个 cmd.exe 中运行 `set "SESSION_DOCTOR_PERF_REPAIR=1"` 后再运行上述容量或真实会话场景，可额外尝试临时副本上的修复。按样本记录无候选项、失败及成功，不把仅扫描算为修复。运行完可用 `set "SESSION_DOCTOR_PERF_REPAIR="` 还原环境变量。
- 建议单独运行容量档；修复期间同时保留原临时副本、完整备份及待写文件，预留至少三倍大小的可用空间。RSS 是定时采样的服务进程峰值，包含扫描与写入工作线程；延迟不含生成样本及备份摘要复核。
