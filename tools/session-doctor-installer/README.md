# 会话医生安装包

使用 [electron-builder](https://github.com/electron-userland/electron-builder)（MIT）生成 Windows NSIS 安装包。安装时可选择目录，创建桌面与开始菜单快捷方式，并提供卸载程序。不再自行拼接 7-Zip 自解压文件。

## 构建

在 session-doctor 仓库根目录运行：

```bash
npm --prefix tools/session-doctor-installer ci
npm run build
node tools/session-doctor-installer/build-installer.mjs --layout
```

构建依赖只装在打包目录，不进入桌面应用运行时。版本读取根目录 `package.json`，不会在构建器再写一份版本。

需要一份包含 `electron.exe` 和 `version` 的完整 Electron dist。设置 `SESSION_DOCTOR_ELECTRON_DIST` 可指定目录；没有时依次检查本工具 vendor 和本机 PiDeck 开发目录。构建缺环境返回 2，不会冒充成功。

## 产物与退路

- 正式产物：`dist/SessionDoctor-<version>-setup.exe`，同时复制为桌面 `会话医生-安装.exe`。
- 覆盖前将桌面旧包存入 `~/.pi/agent/backups/session-doctor-installers/`。
- `app/`、`dist/` 是生成物，不提交 Git；交付只提供安装包。
- 无代码签名证书，Windows 可能显示未知发布者；不宣称已签名。

## 源码与校验

`bin/lib/` 整体从本仓复制，包含 `session-fix.mjs` 与 `signature-policy.mjs`，没有指向私有目录的转发。主进程仅调整一处相对导入路径；失败即拒绝打包。

打包后逐字节比较构建目录中的核心源与仓库源。`bin/check-installer.mjs` 从最终安装包解出完整载荷，再用包内 Electron 启动包内后端，在临时会话上执行清签名并核对备份与最新正文。检查进程 pid，拒绝把旧服务的响应算作新包通过。真实会话不参与测试。后端使用同源静态文件，保留 `asar: false`。

打包依赖将 `minimatch` 固定到 `11.0.1`，避开 GHSA-g3hv-75wg-m249 的受影响版本。变更后须运行 `npm --prefix tools/session-doctor-installer audit` 并构建一次。
