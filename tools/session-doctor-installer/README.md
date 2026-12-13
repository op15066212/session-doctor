# 会话医生安装包

**用 electron-builder（MIT 许可证）生成 Windows 安装包；装的时候能选目录，装完有桌面与开始菜单快捷方式，也能卸载。**

不再自己拼 7-Zip 自解压文件。

## 构建

在 session-doctor 仓库根目录运行：

```bash
npm --prefix tools/session-doctor-installer ci
npm run build
node tools/session-doctor-installer/build-installer.mjs --layout
```

构建依赖只装在打包目录，不进桌面应用的运行时。版本从根目录 `package.json` 读，构建器里不再写第二份版本号。

需要一份完整 Electron 发行目录，里面要有可执行程序 `electron.exe` 和版本文件 `version`。可用 `SESSION_DOCTOR_ELECTRON_DIST` 指定目录。

不指定时依次看本工具自带的 vendor 与本机 PiDeck 开发目录。缺环境返回 2，不冒充成功。

## 产物与退路

- 正式产物：`dist/SessionDoctor-<version>-setup.exe`，只有使用 `npm run build -- --copy-to-desktop` 才会额外复制为桌面 `会话医生-安装.exe`。
- 覆盖前把桌面旧包存进 `~/.pi/agent/backups/session-doctor-installers/`。
- `app/`、`dist/` 是生成物，不提交 Git；交付只给安装包。
- 没有代码签名证书，Windows 可能提示未知发布者；不宣称已签名。

## 源码与校验

`bin/lib/` 整体从本仓复制，含 `session-fix.mjs` 与 `signature-policy.mjs`，没有指向私有目录的转发。主进程只改一处相对导入路径；对不上就拒绝打包。

打包后逐字节比较构建目录的核心源与仓库源。`bin/check-installer.mjs` 从最终安装包解出完整载荷，再用包内 Electron 启动包内后端。

随后它在临时会话上执行清签名，核对备份与最新正文，并检查进程 pid：旧服务的响应不算新包通过。真实会话不参与测试。

后端用同源静态文件，保留 `asar: false`。打包依赖把 `minimatch` 固定到 `11.0.1`，避开 `GHSA-g3hv-75wg-m249` 的受影响版本。变更后要跑一次 `npm --prefix tools/session-doctor-installer audit` 并重新构建。
