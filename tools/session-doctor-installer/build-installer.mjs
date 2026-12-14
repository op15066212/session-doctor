#!/usr/bin/env node
// Standard NSIS packaging via electron-builder; application rules remain in bin/lib/.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const APP = path.join(HERE, "app");
const DIST = path.join(HERE, "dist");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const junk = /\.(bak|orig|tmp|log|rej)$|~$/;
const copy = (from, to) => { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.cpSync(from, to, { recursive: true, filter: p => !junk.test(p) }); };
fs.rmSync(APP, { recursive: true, force: true });
fs.mkdirSync(APP, { recursive: true });
for (const name of ["main.mjs", "icon.png", "icon.ico"]) copy(path.join(ROOT, "tools/session-doctor-desktop", name), path.join(APP, name));
copy(path.join(ROOT, "bin/session-doctor.mjs"), path.join(APP, "bin/session-doctor.mjs"));
copy(path.join(ROOT, "bin/lib"), path.join(APP, "bin/lib"));
copy(path.join(ROOT, "bin/session-doctor"), path.join(APP, "bin/session-doctor"));
const main = path.join(APP, "main.mjs");
const source = fs.readFileSync(main, "utf8");
const adjusted = source.replace('from "../../bin/session-doctor.mjs"', 'from "./bin/session-doctor.mjs"');
if (source === adjusted) throw new Error("Desktop entry import did not match; refusing a broken layout");
fs.writeFileSync(main, adjusted);
fs.writeFileSync(path.join(APP, "package.json"), JSON.stringify({ name: "session-doctor", productName: "会话医生", version: pkg.version, private: true, type: "module", main: "main.mjs", description: pkg.description, author: "session-doctor" }, null, 2) + "\n");
for (const file of ["session-fix.mjs", "signature-policy.mjs"]) {
  if (!fs.readFileSync(path.join(APP, "bin/lib", file)).equals(fs.readFileSync(path.join(ROOT, "bin/lib", file)))) throw new Error("Layout differs from canonical source: " + file);
}
console.log("Layout ready: " + APP);
if (process.argv.includes("--layout")) process.exit(0);
let builder;
try { builder = createRequire(import.meta.url)("electron-builder"); }
catch { console.error("Install build-only dependencies: npm --prefix tools/session-doctor-installer ci"); process.exit(2); }
const candidates = [process.env.SESSION_DOCTOR_ELECTRON_DIST,
  path.join(ROOT, "tools/session-doctor-desktop/vendor/electron"),
  path.join(os.homedir(), "src/PiDeck/jump-rw2/node_modules/electron/dist"),
  path.join(os.homedir(), "src/PiDeck/v099/node_modules/electron/dist"),
  path.join(os.homedir(), "AppData/Roaming/npm/node_modules/electron/dist")].filter(Boolean);
const electronDist = candidates.find(p => fs.existsSync(path.join(p, "electron.exe")) && fs.existsSync(path.join(p, "version")));
if (!electronDist) { console.error("Set SESSION_DOCTOR_ELECTRON_DIST to a complete Electron dist directory"); process.exit(2); }
const electronVersion = fs.readFileSync(path.join(electronDist, "version"), "utf8").trim().replace(/^v/, "");
await builder.build({ projectDir: APP, publish: "never", targets: builder.Platform.WINDOWS.createTarget("nsis", builder.Arch.x64), config: {
  appId: "local.session-doctor", productName: "会话医生", electronDist, electronVersion, publish: null,
  asar: false, npmRebuild: false, electronLanguages: ["zh-CN", "en-US", "zh-TW"],
  directories: { output: DIST }, files: ["main.mjs", "icon.png", "icon.ico", "bin/**/*"],
  artifactName: "SessionDoctor-" + pkg.version + "-setup.exe",
  win: { icon: path.join(APP, "icon.ico"), signExecutable: false },
  nsis: { installerIcon: path.join(APP, "icon.ico"), uninstallerIcon: path.join(APP, "icon.ico"), oneClick: false, perMachine: false, allowElevation: false, allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true, createStartMenuShortcut: true, shortcutName: "会话医生", runAfterFinish: false }
} });
const installer = path.join(DIST, "SessionDoctor-" + pkg.version + "-setup.exe");
if (fs.statSync(installer).size < 1024 * 1024) throw new Error("Installer unexpectedly small");
for (const file of ["session-fix.mjs", "signature-policy.mjs"]) {
  const packed = path.join(DIST, "win-unpacked/resources/app/bin/lib", file);
  if (!fs.readFileSync(packed).equals(fs.readFileSync(path.join(ROOT, "bin/lib", file)))) throw new Error("Packed source mismatch: " + file);
}
console.log("Installer: " + installer + " (" + fs.statSync(installer).size + " bytes)");
if (process.argv.includes("--copy-to-desktop")) {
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
