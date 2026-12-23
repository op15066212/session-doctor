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
- 正常构建在独立临时目录生成输入，正常结束或抛错时清理该目录。不会读取或覆盖用 `--layout` 生成的 `app/`；`dist/` 仍是安装包输出位置。
- 需要同时更新桌面安装包时，用 `npm run build -- --copy-to-desktop` 代替普通构建。它会替换桌面上的“会话医生-安装.exe”，不会自动安装。
- 构建不带参数时只写 `dist/`；两个选项互斥。拼错、重复或组合选项会在打包和改写目录之前返回 2。

## 产物与退路

- 覆盖前把桌面旧包存进 `~/.pi/agent/backups/session-doctor-installers/`。 复制成功且大小一致后，只保留最近两份自动备份。其他命名的文件和子目录不清理。
- 若需回退，核对旧安装包版本并另存当前会话和备份，再运行旧安装程序。安装包备份和会话内容备份是两件事。

## 验证对象

构建与验收共用 [layout.mjs](layout.mjs)。构建完成后运行 `node bin/check-installer.mjs`，解开实际安装包，检查整个 resources/app 的文件集合和字节，再启动隔离会话。构建、解包和默认检查都不接受换行差异。用 `node bin/check-installer.mjs --selftest` 可离线检查判据。

若要对照另一份检出生成的本机安装，使用 `node bin/check-installed-app.mjs --app "安装目录\resources\app" --electron "安装目录\会话医生.exe" --source-eol`。仅该选项允许指定文本类型的 CRLF/LF 差异；输出 layout.exact 和 layout.eol 区分逐字节相同与仅换行不同。此结果不等于安装包字节相同，也不验证 Electron 可执行文件的来源。

[构建脚本](build-installer.mjs) · [构建依赖](package.json) · [完整检查](../../dtt/inject-audit.md)
