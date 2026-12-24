# 会话医生桌面版

**已安装 Windows 版**：从开始菜单或桌面快捷方式打开，无需运行下面的源码命令。操作与恢复见[使用说明](../../README.md)。

## 从源码启动

需要 Node.js。Windows 用户可在本目录双击 [launch.cmd](launch.cmd)，或者从仓库根目录运行：

```bash
node tools/session-doctor-desktop/launch.mjs
```

启动器找到 Electron 时打开独立窗口，找不到时改用系统浏览器。两种方式都运行同一套本地服务。浏览器窗口关闭后，如果终端内服务仍在运行，可在该终端按 Ctrl+C 停止。

需要换端口时，在命令末尾加 `--port 7790`；也可在已安装版快捷方式的目标末尾加此参数。显式参数优先于 `SESSION_DOCTOR_PORT`，两者都没设置时用 `7788`。已经运行的桌面实例不会因再次启动而换端口，先关闭旧窗口。

## 想要独立窗口

先运行 `node tools/session-doctor-desktop/setup-electron.mjs --check` 查看可用的 Electron。已有完整发行目录时，运行 `node tools/session-doctor-desktop/setup-electron.mjs --from "./electron/dist"`，把示例路径换成实际位置。它创建目录连接，不会下载运行时。也可以用环境变量 `SESSION_DOCTOR_ELECTRON` 指定可执行文件。

启动器、设置工具与界面检查共用运行时探测。显式指定的路径无效或指向打包应用时会报错，不静默改用其他运行时。可用 --check 和 --from 组合预览。已绑定其他目录时不会替换；换机或移动发行目录后，先核对链接目标，只移除旧链接，不删除目标目录。

## 常见问题

- **打开的是旧目录**：同一端口可能已有服务。先核对目录，关闭旧实例，或按首页示例用另一端口启动浏览器服务。
- **想分发给其他电脑**：源码启动器不是安装包。请看[Windows 打包说明](../session-doctor-installer/README.md)。
- **排查启动失败**：从终端运行启动命令，记录错误和运行环境。无需附带私人会话。

[窗口入口](main.mjs) · [启动器](launch.mjs) · [运行时定位](setup-electron.mjs)
