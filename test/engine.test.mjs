import assert from "node:assert/strict";
import {
  attribute, audit, plan, targetPlan, foldEconomics, aggregate, routeProfile, percentile, detectCacheCap, gapCurve, median, hitOf,
} from "../lib/engine.js";

const C = (provider, model, effort = "high") => ({ provider, model, effort });
const A = C("relayA", "m1");
const B = C("relayB", "m1");

/** 造一串请求：每次 input/cacheRead 与时间由 fn 给 */
function series(n, fn) {
  return Array.from({ length: n }, (_, i) => {
    const { input, cacheRead, t, conf } = fn(i);
    return { seq: i, time: t, input, cacheRead, output: 10, ...(conf ?? {}) };
  });
}

// ── 1. 健康会话：命中率贴上限，无归因浪费
{
  const samples = series(10, (i) => ({ input: 50, cacheRead: 950, t: i * 1000, conf: A }));
  const a = audit(samples);
  assert.equal(a.requests, 10);
  assert.ok(a.hitRate > 0.94, `healthy hit ${a.hitRate}`);
  assert.equal(a.controllableMiss, 0);
  assert.deepEqual(a.causes.map((c) => c.cause), ["cold-start"]);
  console.log(`PASS 健康会话 — hit=${(a.hitRate * 100).toFixed(1)}% 可控浪费=0`);
}

// ── 2. 死路由：cacheRead 恒 0，归因 no-cache-route
{
  const samples = series(6, (i) => ({ input: 2000, cacheRead: 0, t: i * 20_000, conf: A }));
  const a = audit(samples);
  const dead = a.causes.find((c) => c.cause === "no-cache-route");
  assert.ok(dead, "应识别死路由");
  assert.equal(dead.lever, "switch-route");
  assert.ok(dead.lostTokens >= 2000 * 5, `死路由浪费 ${dead.lostTokens}`);
  assert.equal(a.deadRoutes.length, 1);
  assert.equal(a.hitRate, 0);
  console.log(`PASS 死路由 — ${dead.requests} 次请求浪费 ${dead.lostTokens} tok，hit=0%，lever=switch-route`);
}

// ── 3. 闲置过期：间隔超 TTL 且命中塌陷
{
  const samples = [
    { seq: 0, time: 0, input: 100, cacheRead: 900, output: 1, ...A },
    { seq: 1, time: 10_000, input: 100, cacheRead: 900, output: 1, ...A },
    { seq: 2, time: 10_000 + 900_000, input: 900, cacheRead: 100, output: 1, ...A },
  ];
  const a = audit(samples);
  const idle = a.causes.find((c) => c.cause === "idle-expiry");
  assert.ok(idle, "应识别闲置过期");
  assert.equal(idle.lever, "batch");
  assert.ok(a.ttlEvidence.idleHit === null || a.ttlEvidence.idleHit < 0.9);
  console.log(`PASS 闲置过期 — ${idle.requests} 次，浪费 ${idle.lostTokens} tok，TTL=${a.ttlEvidence.ttlSec}s`);
}

// ── 4. 折叠重付：总量骤降 + 命中低
{
  const samples = [
    { seq: 0, time: 0, input: 0, cacheRead: 100_000, output: 1, ...A },
    { seq: 1, time: 5_000, input: 100_000, cacheRead: 0, output: 1, ...A },
    { seq: 2, time: 10_000, input: 39_800, cacheRead: 200, output: 1, ...A },
  ];
  const rows = attribute(samples);
  assert.equal(rows[2].cause, "fold-repay");
  const a = audit(samples);
  assert.ok(a.causes.some((c) => c.cause === "fold-repay"));
  console.log(`PASS 折叠重付 — 100000→40000，浪费 ${rows[2].loss} tok`);
}

// ── 5. 换模型：prefix 整份作废
{
  const samples = [
    { seq: 0, time: 0, input: 0, cacheRead: 50_000, output: 1, ...A },
    { seq: 1, time: 6_000, input: 50_000, cacheRead: 0, output: 1, ...B },
  ];
  const rows = attribute(samples);
  assert.equal(rows[1].cause, "switch");
  assert.ok(rows[1].loss >= 50_000);
  const a = audit(samples);
  assert.ok(a.causes.some((c) => c.cause === "switch" && c.lever === "pin-config"));
  console.log(`PASS 换模型 — 一次切换浪费 ${rows[1].loss} tok，lever=pin-config`);
}

// ── 6. 超可缓存窗口：上下文持续长大，cacheRead 卡在窗口上限
{
  const sizes = [50_000, 100_000, 200_000, 300_000];
  const samples = sizes.map((total, i) => ({
    seq: i, time: i * 20_000, input: total - 32_000, cacheRead: 32_000, output: 1, ...A,
  }));
  const a = audit(samples);
  const capCause = a.causes.find((c) => c.cause === "cache-cap");
  assert.ok(capCause, `causes=${a.causes.map((c) => c.cause)}`);
  assert.equal(capCause.lever, "keep-under-cap");
  assert.ok(a.cacheCapTokens >= 32_000);
  assert.ok(capCause.requests >= 2);
  console.log(`PASS 超窗口 — cap=${a.cacheCapTokens} tok，${capCause.requests} 次超窗，浪费 ${capCause.lostTokens} tok`);
}

// ── 7. 前缀被改：稳定路由但只复用了一部分
{
  const samples = [
    { seq: 0, time: 0, input: 0, cacheRead: 40_000, output: 1, ...A },
    { seq: 1, time: 8_000, input: 161_000, cacheRead: 24_000, output: 1, ...A },
  ];
  const rows = attribute(samples);
  assert.equal(rows[1].cause, "prefix-break");
  assert.ok(rows[1].loss > 0);
  console.log(`PASS 前缀被改 — 复用 ${rows[1].cacheRead}/${rows[1].prevTotal}，浪费 ${rows[1].loss} tok`);
}

// ── 8. 折叠盈亏线
{
  const defer = foldEconomics({ prefixTokens: 50_000, summaryTokens: 1_000, savedPerTurn: 1_000, remainingTurns: 10 });
  assert.equal(defer.breakevenTurns, 51);
  assert.equal(defer.verdict, "defer");
  const go = foldEconomics({ prefixTokens: 50_000, summaryTokens: 1_000, savedPerTurn: 1_000, remainingTurns: 60 });
  assert.equal(go.verdict, "fold-now");
  const unknown = foldEconomics({ prefixTokens: 6_000, summaryTokens: 500, savedPerTurn: 1_000 });
  assert.equal(unknown.verdict, "fold-ok");
  const hopeless = foldEconomics({ prefixTokens: 10_000, savedPerTurn: 0 });
  assert.equal(hopeless.breakevenTurns, null);
  assert.equal(hopeless.verdict, "defer");
  console.log(`PASS 折叠盈亏线 — n*=51 剩10轮→defer，剩60轮→fold-now 净赚 ${go.netIfHeld} tok`);
}

// ── 9. 下一步预测
{
  const p = plan({ lastTotal: 200_000, gapSec: 30, cacheCapTokens: 64_000 });
  const cont = p.actions.find((a) => a.action === "continue");
  assert.ok(cont.expectedHit <= 0.33, `超窗口后 continue 命中率应被压到 64/200 ${cont.expectedHit}`);
  const sw = p.actions.find((a) => a.action === "switch-model");
  assert.equal(sw.extraTokens, 200_000);
  const p2 = plan({ lastTotal: 200_000, gapSec: 30 });
  assert.ok(p2.actions.find((a) => a.action === "continue").expectedHit > 0.9);
  console.log(`PASS 下一步预测 — 200K 上下文@30s：continue hit=${(p2.actions[0].expectedHit * 100).toFixed(0)}%，换模型 +${sw.extraTokens} tok`);
}

// ── 10. 聚合与会话切分
{
  const s1 = audit(series(6, (i) => ({ input: 2000, cacheRead: 0, t: i * 1000, conf: A })));
  const s2 = audit(series(6, (i) => ({ input: 20, cacheRead: 980, t: i * 1000, conf: B })));
  const agg = aggregate([s1, s2]);
  assert.equal(agg.sessions, 2);
  assert.ok(agg.hitRate > 0.2 && agg.hitRate < 0.4, `agg hit ${agg.hitRate}`);
  assert.equal(agg.causes[0].cause, "no-cache-route");
  assert.ok(agg.perConfig.length === 2);
  console.log(`PASS 聚合 — 两会话 合并 hit=${(agg.hitRate * 100).toFixed(1)}%，首因=${agg.causes[0].cause}`);
}

// ── 11. 目标倒推：99% 需要多少次折叠预算
{
  const rows = attribute(
    [
      { t: 0, input: 40_000, cacheRead: 0, conf: A },
      { t: 5_000, input: 1_000, cacheRead: 99_000, conf: A },
      { t: 10_000, input: 60_000, cacheRead: 0, conf: A },      // 折叠后重付
      { t: 15_000, input: 1_000, cacheRead: 99_000, conf: A },
      { t: 20_000, input: 30_000, cacheRead: 0, conf: A },      // 又折一次
      { t: 25_000, input: 1_000, cacheRead: 99_000, conf: A },
    ],
    { ttlMs: 300_000 },
  );
  const t = targetPlan(rows, { target: 0.99 });
  assert.equal(t.targetPct, 99);
  assert.ok(t.hitRatePct > 0 && t.hitRatePct < 99);
  assert.ok(t.foldsDone >= 2, `foldsDone=${t.foldsDone}`);
  assert.ok(t.foldCostTokens > 0);
  assert.ok(t.notes.length >= 1);
  const easy = targetPlan(rows, { target: 0.5 });
  assert.equal(easy.verdict, "on-target");
  assert.equal(targetPlan([], { target: 0.99 }).verdict, "no-data");
  console.log(`PASS 目标倒推 — hit=${t.hitRatePct}% 差 ${t.gapPoints} 点，折了 ${t.foldsDone} 次/可承受 ${t.foldsAffordable} 次，单次成本 ${t.foldCostTokens} tok`);
}

// ── 12. 工具函数与脏输入
{
  assert.equal(percentile([1, 2, 3, 4], 0.5), 3);
  assert.equal(percentile([], 0.5), null);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(hitOf({ input: 1, cacheRead: 1 }), 0.5);
  assert.equal(detectCacheCap([{ cacheRead: 0 }]), null);
  const junk = attribute([null, undefined, {}, { input: 0, cacheRead: 0 }, "x", { input: 5, cacheRead: 5, time: 1 }]);
  assert.equal(junk.length, 1);
  assert.equal(audit([]).requests, 0);
  assert.equal(audit([]).hitRate, null);
  assert.deepEqual(gapCurve([]).length, 5);
  console.log("PASS 工具函数与脏输入 — null/空对象/零 token 均不抛");
}

console.log("\nengine: 12/12 通过");
