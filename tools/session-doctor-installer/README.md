# 构建 Windows 安装包

仅面向需要制作安装程序的维护者。只想运行软件，请看[使用说明](../../README.md)。

## 核对版本和图标

构建脚本从根目录的 `package.json` 读取版本。安装后核对标题栏和左上角显示的版本。程序、安装器和卸载器共用 [桌面图标](../session-doctor-desktop/icon.ico)。更换图标后重新构建，分别检查安装包和安装后的程序。当前构建关闭了可执行文件签名，图标和版本号不能证明发布者身份。

## 准备环境

在 Windows x64 上准备 Node.js、npm 和完整 Electron 发行目录。目录至少需要包含可运行的 electron.exe、version 及 Electron 运行时资源。找不到运行时时，把环境变量 `SESSION_DOCTOR_ELECTRON_DIST` 指向该目录，而不是可执行文件。

## 从仓库根目录构建

```bash
npm --prefix tools/session-doctor-installer ci
npm run build
```

构建使用 electron-builder 生成 Windows 安装向导，版本来自仓库根目录的 [package.json](../../package.json)。产物在本目录 dist 下，文件名为 SessionDoctor-版本号-setup.exe。app 和 dist 都是生成目录，不要在里面修改源码。程序未签名，Windows 可能提示未知发布者。

- 只检查应用目录布局：`node tools/session-doctor-installer/build-installer.mjs --layout`。这会重新生成 app 目录，不会生成安装程序。
- 需要同时更新桌面安装包时，用 `npm run build -- --copy-to-desktop` 代替普通构建。它会替换桌面上的“会话医生-安装.exe”，不会自动安装。

## 产物与退路

- 覆盖前把桌面旧包存进 `~/.pi/agent/backups/session-doctor-installers/`。 复制成功且大小一致后，只保留最近两份自动备份。其他命名的文件和子目录不清理。
- 若需回退，核对旧安装包版本并另存当前会话和备份，再运行旧安装程序。安装包备份和会话内容备份是两件事。

## 验证对象

构建脚本检查打包目录内的核心文件。构建完成后运行 `node bin/check-installer.mjs`，检查从实际安装包解出的程序。只通过布局检查不能证明安装包可用。

[构建脚本](build-installer.mjs) · [构建依赖](package.json) · [完整检查](../../dtt/inject-audit.md)
