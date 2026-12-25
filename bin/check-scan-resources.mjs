import assert from "node:assert/strict";
import { appendFileSync, createReadStream, existsSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const temp = mkdtempSync(join(tmpdir(), "doctor-scan-large-"));
const dir = join(temp, "sessions");
const backup = join(temp, "backups");
let server;
try {
	mkdirSync(dir);
	const large = join(dir, "large.jsonl");
	const small = join(dir, "small.jsonl");
	const smallBytes = '{"type":"session","version":3}\nnot a JSON record\n';
	writeFileSync(small, smallBytes);
	const hash = createHash("sha256"), padding = "p".repeat(1024 * 1024);
	for (let i = 0; i < 385; i++) {
		const line = JSON.stringify({ type: "custom", customType: "large-fixture", id: "c" + i, parentId: i ? "c" + (i - 1) : null, data: padding }) + "\n";
		appendFileSync(large, line);
		if (i < 200) hash.update(line);
	}
	const digest = async path => {
		const h = createHash("sha256");
		for await (const chunk of createReadStream(path)) h.update(chunk);
		return h.digest("hex");
	};
	for (let i = 0; i < 10; i++) {
		const role = i % 2 ? "assistant" : "user";
		const content = [{ type: "text", text: "keep " + i }];
		if (role === "assistant") content.push({ type: "image", data: "YWJj", mimeType: "image/png" });
		appendFileSync(large, JSON.stringify({
			type: "message", id: "m" + i, parentId: i ? "m" + (i - 1) : "c384", message: { role, content },
		}) + "\n");
	}
	const previous = statSync(large).size;
	assert.ok(previous > 384 * 1024 * 1024, "fixture must exceed previous file limit");
	process.env.SESSION_DOCTOR_DIR = dir;
	process.env.SESSION_DOCTOR_BACKUP = backup;
	const { startServer } = await import("./session-doctor.mjs");
	server = await startServer({ port: 0 });
	assert.equal(server.reused, false);
	const base = "http://127.0.0.1:" + server.port;
	const [response, ping] = await Promise.all([
		fetch(base + "/api/scan", { signal: AbortSignal.timeout(35_000) }),
		fetch(base + "/api/ping", { signal: AbortSignal.timeout(5_000) }),
	]);
	assert.equal(ping.status, 200);
	assert.equal(response.status, 200);
	assert.deepEqual(JSON.parse(response.headers.get("X-Session-Deferred")), {});
	const rows = await response.json();
	assert.deepEqual(rows.map(r => r.name), ["large.jsonl", "small.jsonl"]);
	assert.equal(rows[0].snapshot, hash.digest("hex"));
	assert.equal(rows[0].entries, 395);
	assert.equal(rows[1].entries, 2, "malformed JSON lines keep their index");
	assert.equal(statSync(large).size, previous);
	assert.equal(readFileSync(small, "utf8"), smallBytes);
	assert.equal(existsSync(backup), false);
	assert.ok((await (await fetch(base + "/api/scan")).json()).every((row, i) => row.snapshot === rows[i].snapshot));
	const before = await digest(large);
	const candidate = rows[0].slim[0];
	assert.ok(candidate, "large file must expose a repair candidate");
	const rejected = await fetch(base + "/api/apply", {
		method: "POST", headers: { "content-type": "application/json" },
		body: JSON.stringify({ path: large, snapshot: "stale", entries: [candidate] }),
	});
	assert.equal((await rejected.json()).stale, true);
	assert.equal(await digest(large), before);
	assert.equal(existsSync(backup), false);
	const apply = await fetch(base + "/api/apply", {
		method: "POST", headers: { "content-type": "application/json" },
		body: JSON.stringify({ path: large, snapshot: rows[0].snapshot, entries: [candidate] }),
		signal: AbortSignal.timeout(45_000),
	});
	const result = await apply.json();
	assert.equal(apply.status, 200, result.reason);
	assert.equal(result.ok, true, result.reason);
	assert.equal(result.stripped, 1);
	assert.notEqual(await digest(large), before);
	const [group] = readdirSync(backup);
	assert.equal(await digest(join(backup, group, "large.jsonl")), before, "backup must equal original bytes");
	const tail = readFileSync(small, "utf8");
	assert.equal(tail, smallBytes);
	console.log("OK scan includes file above the old 384 MiB limit; secondary session and ping remain available");
} finally {
	if (server && !server.reused) await server.close();
	rmSync(temp, { recursive: true, force: true });
}
