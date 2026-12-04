import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 造一个假 DSH 家目录：sessions/--fake--/session-1/session.v4.jsonl
const home = mkdtempSync(join(tmpdir(), "cachehit-home-"));
const ws = join(home, "sessions", "--fake--", "session-1");
mkdirSync(ws, { recursive: true });
const file = join(ws, "session.v4.jsonl");

const rec = (type, data, seq, time) => JSON.stringify({ type, data, seq, time });
const lines = [
  rec("request/header", { header: { config: { provider: "deadrelay", model: "m1", reasoningEffort: "high" } } }, 0, Date.now() - 125_000),
];
let t = Date.now() - 120_000;
let seq = 1;
for (let i = 0; i < 5; i++) {
  t += 5_000;
  lines.push(rec("assistant/message", { usage: { inputTokens: 4000, cacheReadTokens: 0, outputTokens: 20 }, source: { provider: "deadrelay", model: "m1" } }, seq++, t));
}
lines.push(rec("request/header", { header: { config: { provider: "goodrelay", model: "m1", reasoningEffort: "high" } } }, seq++, t + 1000));
for (let i = 0; i < 6; i++) {
  t += 5_000;
  lines.push(rec("assistant/message", { usage: { inputTokens: 40, cacheReadTokens: 3960, outputTokens: 20 }, source: { provider: "goodrelay", model: "m1" } }, seq++, t));
}
writeFileSync(file, lines.join("\n"), "utf8");

process.env.DSH_HOME = home;
const { apply } = await import("../lib/index.js");

const tools = new Map();
const ctx = {
  inject(_names, fn) {
    fn({ tools: { register: (definition) => tools.set(definition.name, definition) } });
    return {};
  },
};

apply(ctx, {});

const names = [...tools.keys()].sort();
assert.deepEqual(names, ["cache_audit", "cache_fold", "cache_plan", "cache_routes", "cache_rules", "cache_sweep", "cache_target"]);
console.log(`PASS 注册 — ${names.length} 个工具：${names.join(" / ")}`);

const run = async (name, args) => {
  const definition = tools.get(name);
  const raw = await definition.execute(args ?? {});
  assert.equal(typeof raw, "string", `${name} 应返回字符串`);
  const parsed = JSON.parse(raw);
  assert.equal(typeof parsed, "object");
  return parsed;
};

const auditResult = await run("cache_audit", { file });
assert.ok(auditResult.hitRatePct > 0 && auditResult.hitRatePct < 100, `hit ${auditResult.hitRatePct}`);
assert.equal(auditResult.requests, 11);
assert.ok(auditResult.causes.some((c) => c.cause === "no-cache-route"), JSON.stringify(auditResult.causes.map((c) => c.cause)));
assert.equal(auditResult.deadRoutes.length, 1);
assert.ok(auditResult.worstRequests.length >= 1);
console.log(`PASS cache_audit — hit=${auditResult.hitRatePct}% 死路由=${auditResult.deadRoutes.length} 可控浪费=${auditResult.controllableMissTokens} tok`);

const routes = await run("cache_routes", { file });
assert.equal(routes.routes.length, 2);
assert.equal(routes.deadRoutes[0].conf, "deadrelay|m1|high");
assert.ok(routes.bestRoute && routes.bestRoute.hitRatePct > 90);
console.log(`PASS cache_routes — 死路由 hit=${routes.deadRoutes[0].hitRatePct}% 最佳=${routes.bestRoute.conf} hit=${routes.bestRoute.hitRatePct}%`);

const planned = await run("cache_plan", { file });
assert.ok(planned.actions.length === 4);
assert.equal(planned.recommended, "continue");
assert.equal(planned.source, "session-log");
console.log(`PASS cache_plan — 推荐=${planned.recommended} continue 预期命中=${(planned.actions[0].expectedHit * 100).toFixed(0)}%`);

const fold = await run("cache_fold", { prefixTokens: 120_000, summaryTokens: 2_000, savedPerTurn: 4_000, remainingTurns: 8 });
assert.equal(fold.breakevenTurns, 31);
assert.equal(fold.verdict, "defer");
console.log(`PASS cache_fold — n*=${fold.breakevenTurns} 剩 8 轮 → ${fold.verdict}`);

const target = await run("cache_target", { file, target: 0.99 });
assert.equal(target.targetPct, 99);
assert.ok(typeof target.hitRatePct === "number");
assert.ok(Array.isArray(target.notes) && target.notes.length >= 1);
assert.ok(Array.isArray(target.path) && target.path.length >= 1);
console.log(`PASS cache_target — hit=${target.hitRatePct}% 差 ${target.gapPoints} 点 裁决=${target.verdict} 路径=${target.path.length} 步`);

const rules = await run("cache_rules", { file });assert.ok(rules.rules.length >= 1);
assert.ok(rules.rules[0].saves.includes("tok"));
console.log(`PASS cache_rules — ${rules.rules.length} 条，首条 lever=${rules.rules[0].lever}`);

const sweep = await run("cache_sweep", { limit: 5 });
assert.equal(sweep.scannedSessions, 1);
assert.ok(sweep.globalCauses.length >= 1);
assert.ok(sweep.globalRoutes.length === 2);
console.log(`PASS cache_sweep — 扫描 ${sweep.scannedSessions} 会话 合并 hit=${sweep.hitRatePct}% 路由=${sweep.globalRoutes.length}`);

// 默认解析：不给 file，应取到唯一那个会话
const byDefault = await run("cache_audit", {});
assert.equal(byDefault.requests, 11);
console.log("PASS 默认解析 — 不给 file 时自动取最近会话");

// 容错：路径不存在 / 空日志 / 坏 config / 无 inject
const missing = await run("cache_audit", { file: join(home, "nope", "session.v4.jsonl") });
assert.ok(missing.error);
const emptyDir = join(home, "sessions", "--fake--", "session-2");
mkdirSync(emptyDir, { recursive: true });
writeFileSync(join(emptyDir, "session.v4.jsonl"), "", "utf8");
const empty = await run("cache_audit", { file: join(emptyDir, "session.v4.jsonl") });
assert.ok(empty.error);
const badFold = await run("cache_fold", { prefixTokens: 0, savedPerTurn: 0 });
assert.equal(badFold.verdict, "defer");

apply({ inject() { throw new Error("boom"); } }, {});
apply({}, null);
apply({ inject: (n, fn) => fn({ tools: { register() {} } }) }, { ttlSec: "abc", top: 999 });
apply({ inject: (n, fn) => fn({ tools: { register() {} } }) }, "__CONFIG__");
console.log("PASS 容错 — 坏路径/空日志/坏 config/抛错 ctx/无 inject 均不抛");

rmSync(home, { recursive: true, force: true });
console.log("\nload: 10/10 通过");
