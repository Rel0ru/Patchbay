// Runs test/session.test.mjs in N parts at once: the same file with the top-level
// blocks of the other parts skipped, each part with its own stub server.
import { readFileSync, writeFileSync, unlinkSync } from "node:fs"; import { spawn } from "node:child_process";
const N = Number(process.argv[3]) || 6, engine = process.argv[2] || "chromium", R = process.cwd() + "/test/";
const src = readFileSync(R + "session.test.mjs", "utf8"); let blocks = 0; for (const _ of src.matchAll(/^\{$/gm)) blocks++;
const t0 = Date.now();
const run = (cmd, env) => new Promise((ok) => { const c = spawn(process.execPath, cmd, { env: { ...process.env, ...env } }); let o = ""; c.stdout.on("data", (d) => (o += d)); c.stderr.on("data", (d) => (o += d)); c.on("exit", (code) => ok({ code, o })); });
const parts = await Promise.all([...Array(N).keys()].map(async (k) => { let i = -1; const f = `${R}.part-${engine}-${k}.test.mjs`; writeFileSync(f, src.replace(/^\{$/gm, () => (++i % N === k ? "{" : "if (false) {"))); const PORT = String(8810 + k + (engine === "webkit" ? 20 : 0)); const srv = spawn(process.execPath, [R + "server.mjs"], { env: { ...process.env, PORT }, stdio: "ignore" }); for (let t = 0; t < 50; t++) { try { if ((await fetch(`http://localhost:${PORT}/api/config`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 100)); } const r = await run([f, engine], { PORT }); srv.kill(); unlinkSync(f); return r; }));
let ok = 0; parts.forEach((p, k) => { ok += (p.o.match(/^  ok /gm) || []).length; const bad = p.o.split("\n").filter((l) => /FAIL|Error|✗|at .*part-/.test(l)); if (p.code || bad.length) console.log(`part ${k} exit ${p.code}\n` + bad.slice(0, 20).join("\n")); });
console.log(`${blocks} blocks, ${ok} checks passed, ${Math.round((Date.now() - t0) / 1000)}s, ${parts.every((p) => p.code === 0) ? "ALL PASSED" : "FAILURES"}`);
