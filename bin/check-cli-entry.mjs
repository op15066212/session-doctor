#!/usr/bin/env node
// 判据：把后端装到**中文目录**下，直接跑它必须真的起服务。
// 服务的真实事故（2026-11-26）：invokedDirectly 用 new URL(import.meta.url).pathname 取路径，
// 那是 URL 编码串（会话医生 → %E4%BC%9A%E8%AF%9D%E5%8C%BB%E7%94%9F），与 argv[1] 永远不相等。
// 结果：装到含中文的目录后，跑后端 rc=0、stdout 与 stderr 全空、什么都不做。
// 产品名就叫「会话医生」，所以这条必踩 —— 而纯 ASCII 路径下一切正常，本地测不出来。
import { mkdirSync, writeFileSync, readFileSync, rmSync, cpSync, mkdtempSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { get as httpGet } from "node:http";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { parsePort } from "./session-doctor.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
// 目录名里必须带非 ASCII：这是本判据的整个要点。
const ROOT = mkdtempSync(join(tmpdir(), "session-doctor-cli-会话医生-"));
process.once("exit", () => rmSync(ROOT, { recursive: true, force: true }));
mkdirSync(join(ROOT, "bin"), { recursive: true });
mkdirSync(join(ROOT, "sessions"), { recursive: true });

// 与安装包保持同一目录结构：版本号只从根清单读取。
cpSync(join(REPO, "package.json"), join(ROOT, "package.json"));
cpSync(join(REPO, "bin", "session-doctor.mjs"), join(ROOT, "bin", "session-doctor.mjs"));
cpSync(join(REPO, "bin", "session-doctor"), join(ROOT, "bin", "session-doctor"), { recursive: true });
mkdirSync(join(ROOT, "bin", "lib"), { recursive: true });
cpSync(join(REPO, "bin", "lib"), join(ROOT, "bin", "lib"), { recursive: true });

let fail = 0;
const ok = (name, cond, detail = "") => { console.log((cond ? "OK   " : "FAIL ") + name + (detail ? "  [" + detail + "]" : "")); if (!cond) fail += 1; };
ok("端口参数优先于环境变量", parsePort(["--port", "7790"], { SESSION_DOCTOR_PORT: "7788" }) === 7790);
ok("环境变量提供默认端口", parsePort([], { SESSION_DOCTOR_PORT: "7791" }) === 7791);
ok("默认端口保持 7788", parsePort([], {}) === 7788);
ok("拒绝端口 0，不随机分配", (() => { try { parsePort(["--port", "0"], {}); return false; } catch { return true; } })());
ok("拒绝越界端口", (() => { try { parsePort(["--port", "65536"], {}); return false; } catch { return true; } })());
ok("拒绝缺少端口值", (() => { try { parsePort(["--port"], {}); return false; } catch { return true; } })());


const base = { SESSION_DOCTOR_DIR: join(ROOT, "sessions"), SESSION_DOCTOR_BACKUP: join(ROOT, "backups") };

// ① 服务必须真的起得来：进程还活着 + 端口接得住请求。
// 写成独立函数而不是 new Promise(async ...)：异步 executor 的异常会被吞掉，
// 判据自己失败时会静默挂住 —— 那正是这条判据要挡的形状。
const probe = async () => {
  // Only the test asks the OS for a free candidate; the application gets a fixed port.
  const port = await new Promise((resolve, reject) => {
    const reservation = createServer();
    reservation.once("error", reject);
    reservation.listen(0, "127.0.0.1", () => {
      const { port } = reservation.address();
      reservation.close(error => error ? reject(error) : resolve(port));
    });
  });
  const child = spawn(process.execPath, [join(ROOT, "bin", "session-doctor.mjs"), "--port", String(port), "--no-open"], {
    env: { ...process.env, ...base }, stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "", err = "", exited = null;
  child.stdout.setEncoding("utf8").on("data", chunk => { out += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { err += chunk; });
  child.once("exit", code => { exited = code; });
  child.once("error", error => { err += error.message; });
  const closed = new Promise(resolve => child.once("close", resolve));
  try {
    for (let i = 0; child.pid && i < 30 && child.exitCode === null && child.signalCode === null; i += 1) {
      try {
        const info = await new Promise((resolve, reject) => {
          const request = httpGet({ hostname: "127.0.0.1", port, path: "/api/ping" }, response => {
            response.setEncoding("utf8");
            let body = "";
            response.on("data", chunk => {
              body += chunk;
              if (body.length > 4096) request.destroy(new Error("Unexpected probe response"));
            });
            response.on("error", reject);
            response.once("end", () => {
              try { resolve(response.statusCode === 200 ? JSON.parse(body) : null); }
              catch (error) { reject(error); }
            });
          });
          request.setTimeout(500, () => request.destroy(new Error("Local probe timed out")));
          request.on("error", reject);
        });
        if (info?.pid === child.pid && info.app === "session-doctor" &&
            info.dir === base.SESSION_DOCTOR_DIR && info.backup === base.SESSION_DOCTOR_BACKUP)
          return { hit: true, exited, out, err };
      } catch { /* 端口还未就绪，或响应不是本测试进程 */ }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return { hit: false, exited, out, err };
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
};
const live = await probe();
ok("中文目录下后端真的起服务", live.hit && live.exited === null, "接到=" + live.hit + " 提前退出=" + live.exited + " stderr=" + String(live.err).slice(0, 80));
ok("启动有话说（不是静默）", String(live.out).includes("界面"), JSON.stringify(String(live.out).slice(0, 60)));
// ② 坏样本：把修复撤掉（改回 URL.pathname），服务必须起不来。
// 这条是判据的判据：如果它不红，说明上面那条绿是因为别的原因绿的，不是因为修好了。
const BROKEN = "const invokedDirectly = (() => { try { return Boolean(process.argv[1]) && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\\/([A-Za-z]:)/, \"$1\")); } catch { return false; } })();";
const GOOD = readFileSync(join(ROOT, "bin", "session-doctor.mjs"), "utf8");
const srcStart = GOOD.indexOf("// ── CLI：只有直接跑这个文件时才执行");
const srcEnd = GOOD.indexOf("if (isMainThread && invokedDirectly) {");
if (srcStart < 0 || srcEnd < 0) {
  ok("坏样本：能定位到入口判定段", false, "找不到这段注释或 if，判据失效");
} else {
  writeFileSync(join(ROOT, "bin", "session-doctor.mjs"), GOOD.slice(0, srcStart) + BROKEN + "\n\n" + GOOD.slice(srcEnd));
  const broken = await probe();
  ok("坏样本：撤掉修复后服务静默退出", !broken.hit && broken.exited === 0, "接到=" + broken.hit + " 提前退出=" + broken.exited);
  // 还原，避免后续步骤读到坏文件
  writeFileSync(join(ROOT, "bin", "session-doctor.mjs"), GOOD);
}
console.log(fail === 0 ? "RESULT=PASS" : "RESULT=FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);