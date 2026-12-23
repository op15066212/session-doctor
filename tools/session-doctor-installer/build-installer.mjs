#!/usr/bin/env node
// Standard NSIS packaging via electron-builder; application rules remain in bin/lib/.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { layout, verifyLayout } from "./layout.mjs";
import { findBuildRuntime } from "../../bin/lib/electron-env.mjs";
const args = process.argv.slice(2);
const mode = args[0];
if (args.length > 1 || (args.length === 1 && !["--layout", "--copy-to-desktop"].includes(mode))) {
  console.error("Usage: node tools/session-doctor-installer/build-installer.mjs [--layout | --copy-to-desktop]");
  process.exit(2);
}
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const DIST = path.join(HERE, "dist");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const expected = layout(ROOT);
function writeLayout(app) {
  for (const [name, bytes] of expected) {
    const file = path.join(app, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  verifyLayout(expected, app);
}
if (mode === "--layout") {
  const app = path.join(HERE, "app");
  fs.rmSync(app, { recursive: true, force: true });
  writeLayout(app);
  console.log("Layout ready: " + app);
  process.exit(0);
}
let builder;
try { builder = createRequire(import.meta.url)("electron-builder"); }
catch { console.error("Install build-only dependencies: npm --prefix tools/session-doctor-installer ci"); process.exit(2); }
const runtime = findBuildRuntime();
if (!runtime.exe) {
  console.error("Set SESSION_DOCTOR_ELECTRON_DIST to a pure Electron dist directory:", runtime.reason);
  process.exit(2);
}
const electronDist = path.dirname(runtime.exe);
const electronVersion = fs.readFileSync(path.join(electronDist, "version"), "utf8").trim().replace(/^v/, "");
// Each package build owns its input directory. The inspectable --layout output is separate.
const app = fs.mkdtempSync(path.join(os.tmpdir(), "session-doctor-package-"));
try {
  writeLayout(app);
  await builder.build({ projectDir: app, publish: "never", targets: builder.Platform.WINDOWS.createTarget("nsis", builder.Arch.x64), config: {
    appId: "local.session-doctor", productName: "会话医生", electronDist, electronVersion, publish: null,
    asar: false, npmRebuild: false, electronLanguages: ["zh-CN", "en-US", "zh-TW"],
    directories: { output: DIST }, files: ["main.mjs", "icon.png", "icon.ico", "bin/**/*"],
    artifactName: "SessionDoctor-" + pkg.version + "-setup.exe",
    win: { icon: path.join(app, "icon.ico"), signExecutable: false },
    nsis: { installerIcon: path.join(app, "icon.ico"), uninstallerIcon: path.join(app, "icon.ico"), oneClick: false, perMachine: false, allowElevation: false, allowToChangeInstallationDirectory: true,
      createDesktopShortcut: true, createStartMenuShortcut: true, shortcutName: "会话医生", runAfterFinish: false }
  } });
} finally {
  fs.rmSync(app, { recursive: true, force: true });
}
const installer = path.join(DIST, "SessionDoctor-" + pkg.version + "-setup.exe");
if (fs.statSync(installer).size < 1024 * 1024) throw new Error("Installer unexpectedly small");
verifyLayout(expected, path.join(DIST, "win-unpacked/resources/app"));
console.log("Installer: " + installer + " (" + fs.statSync(installer).size + " bytes)");
if (mode === "--copy-to-desktop") {
  const desktop = path.join(os.homedir(), "Desktop/会话医生-安装.exe");
  const backupDir = path.join(os.homedir(), ".pi/agent/backups/session-doctor-installers");
  fs.mkdirSync(backupDir, { recursive: true });
  if (fs.lstatSync(backupDir).isSymbolicLink()) throw new Error("Refusing linked backup directory");
  const backups = fs.readdirSync(backupDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && /^\d{13}-setup\.exe$/.test(entry.name))
    .map(entry => entry.name).sort();
  if (fs.existsSync(desktop)) {
    const name = Date.now() + "-setup.exe";
    fs.copyFileSync(desktop, path.join(backupDir, name), fs.constants.COPYFILE_EXCL);
    backups.push(name);
  }
  fs.copyFileSync(installer, desktop);
  if (fs.statSync(desktop).size !== fs.statSync(installer).size) throw new Error("Desktop copy size mismatch");
  for (const old of backups.slice(0, -2)) {
    const file = path.join(backupDir, old);
    if (fs.lstatSync(file).isFile()) fs.rmSync(file);
  }
  console.log("Installer: " + desktop + " (" + fs.statSync(desktop).size + " bytes)");
}
