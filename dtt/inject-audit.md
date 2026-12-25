# 如何验证会话医生

在仓库根目录执行。测试数据使用合成样本或获准的副本；不要为验证清理效果去修改真实会话。

| 目标 | 命令 | 关注点 |
| --- | --- | --- |
| 确认有哪些检查 | `node gate.mjs --list` | 自动发现的检查，不依赖文档里的固定数字 |
| 文档引用 | `node bin/check-doc-paths.mjs` | 首页里的路径是否存在 |
| 扫描范围 | `node bin/check-scan-scope.mjs` | 子目录排除、可识别的会话；`check-scan-resources.mjs` 核对超过旧容量上限的大文件、多文件扫描及修复后备份 |
| 保护边界 | `node bin/check-protected-boundary.mjs` | 删除压缩链上的悬空编辑后复扫、核对备份与重放；保留压缩起点和保护段引用；含多级编辑、乱序、环和跨轮工具结果 |
| 写盘与并发 | `node bin/check-write-revision.mjs` | 拒绝改写正文、覆盖层、顺序与并发更新；备份可回读 |
| 签名与正文 | `node bin/check-signature-semantics.mjs` | 校验保留正文与不支持的模型 |
| 运行时绑定 | `node bin/check-electron-env.mjs` | 临时目录验证预览、显式路径、重复绑定和冲突；另查本机运行时，界面仍须端到端验证 |
| 全部检查 | `npm run check` | 查看每一项的通过、失败和跳过原因 |

退出码 0 表示至少一项通过且没有失败，仍可能有跳过；1 表示有失败，2 表示全部跳过或未发现检查。未知参数、重复参数或同时指定多个模式会在读取检查目录前退出，返回 64。子进程只有明确返回 2 才算环境缺失；其他非零返回值和异常终止算失败。`node gate.mjs --selftest` 检查分类和并发参数。`GATE_CONCURRENCY` 仅接受正安全整数，否则使用默认并发度 2。

快速检查 `node gate.mjs --fast` 会标明主动跳过的项目，不能证明桌面界面已通过。安装包还需按[构建说明](../tools/session-doctor-installer/README.md)核对实际产物。
