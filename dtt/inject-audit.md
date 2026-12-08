# 交付验证条件

## 安装包必须反推运行实体

命题：最终载荷与装完的程序都能用内置 Electron 启动同一后端，并保持纯清签名语义。原检查只解出核心文件比字节，没证明包内运行时能执行这些文件。

- 证明项：`node bin/check-installer.mjs`，期望 rc=0；解出完整载荷后在临时会话上真实调用 `/api/apply`，核对备份逐字节相同、最新回答保留。
- 第二入口：`node bin/check-installed-app.mjs --app <装后 resources/app> --electron <装后 exe>`，期望 rc=0。
- 反例：错误版本、缺策略、错误核心源，三种都必须红。

## 插件要经过实际宿主加载和调用

命题：部署目录里的两个插件由 Pi 宿主成功加载、注册钩子，并执行工具拦截和清签名边界。

证明项：`node bin/check-host-plugins.mjs`，期望 rc=0。

- 普通工具参数放行；三个 Unicode 转义连写被拦；四次重复思考被拦。
- 隐藏消息不恢复，最新正文不回退，持久化之后第二次零新增。
- 第二入口是两个插件各自的单测；宿主或插件缺失返回 2，不当作成功。

## 说明文档与依赖边界

命题：说明文档里对会话扫描上限、长列表虚拟化、安装包构建依赖的描述与代码一致。

证明项：`node bin/check-scan-scope.mjs` 与 `node bin/check-runtime-deps.mjs`，各期望 rc=0。前者用超深目录和非会话目录做反例，后者核对 electron-builder 不进运行载荷。

反例：把 500 文件上限改成无界、去掉虚拟化、或让打包依赖进入运行依赖，对应检查都应红。

## 形式化验证（Lean 4）

命题：本文件写的判定规则有可计算的模型，与代码同构的那一层由定理固定，不靠读注释相信。

- 证明项：`cd C:/Users/15066212pp/.pi/agent/formal && lake build` → 期望 rc=0。
- 模型有两份：`formal/Formal/BooleanLattice.lean` 记布尔格的计数与反演；`formal/Formal/Session.lean` 记会话空壳判定。

- 布尔格的定理：mu_sum_nil、mu_sum_all_false、mu_sum_nonempty、inversion_two_bits、inversion_three_bits。

- 会话判定的定理：shell_implies、not_shell_of_tokens、not_shell_of_protected、not_shell_of_user、shell_of_all。
- 反例：把阈值比较改成相反方向、或换一种计数办法，对应定理不再成立，文件内已列出。
- 边界：形式化覆盖判定模型（计数、阈值、容斥），不覆盖整仓语义；实现与模型的一致性由本仓测试与总检查支撑。
