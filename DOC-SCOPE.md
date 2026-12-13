# 文档维护范围

[首页](README.md)只介绍实际行为、风险和恢复办法。桌面启动、安装包构建、验证方法分别由对应页面维护，不在多个地方重复整套步骤。

- 改使用参数时核对[服务入口](bin/session-doctor.mjs)及[桌面启动器](tools/session-doctor-desktop/launch.mjs)，避免把只在一种入口生效的设置写成全局设置。
- 改规则时同步[实现说明](docs/reuse-decisions.md)和[验证清单](dtt/inject-audit.md)。从仓库根目录运行 `node bin/check-doc-paths.mjs` 检查首页引用。这个检查不覆盖所有链接，也不验证文字是否符合运行行为。
- [第三方声明](bin/session-doctor/vendor/NOTICE.md)保留原文。不要为了缩短文档而删减许可或替换作者信息。
