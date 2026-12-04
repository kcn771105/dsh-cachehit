import assert from "node:assert/strict";
import {
  COMPACTION_PKG,
  PRESETS,
  applyToPlugins,
  choosePreset,
  decideTune,
  mergeRow,
  metricsFrom,
  patchOf,
  resolveThreshold,
} from "../lib/autotune.mjs";

// 1. 阈值公式：宿主默认 headroomTokens=65536 把 128K 窗口压到 42%
const def = resolveThreshold({ windowTokens: 128000, outputReserve: 8192, headroomTokens: 65536, thresholdRatio: 0.8 });
assert.equal(def.threshold, 54272);
assert.equal(def.boundBy, "headroomTokens");
assert.ok(def.thresholdRatioOfWindowPct < 45);
console.log(`PASS 默认阈值 — W=128000 O=8192 B=65536 ratio=0.8 → ${def.threshold} tok（窗口的 ${def.thresholdRatioOfWindowPct}%，被 headroomTokens 卡住）`);

// 2. 降 headroom 后阈值翻倍
const tuned = resolveThreshold({ windowTokens: 128000, outputReserve: 8192, headroomTokens: 8192, thresholdRatio: 0.9 });
assert.equal(tuned.threshold, 111616);
assert.ok(tuned.threshold > def.threshold * 2 - 1);
assert.equal(tuned.boundBy, "headroomTokens");
console.log(`PASS 晚折阈值 — 同窗口 B=8192 ratio=0.9 → ${tuned.threshold} tok（+${((tuned.threshold / def.threshold - 1) * 100).toFixed(1)}%）`);

// ratio 成为约束时也要正确取 min
const ratioBound = resolveThreshold({ windowTokens: 128000, outputReserve: 8192, headroomTokens: 8192, thresholdRatio: 0.5 });
assert.equal(ratioBound.threshold, 64000);
assert.equal(ratioBound.boundBy, "thresholdRatio");

// 3. 预设展开
assert.deepEqual(patchOf("off", {}), {});
const balanced = patchOf("balanced", { windowTokens: 128000, outputReserve: 8192 });
assert.equal(balanced.headroomTokens, 8192);
assert.equal(balanced.thresholdRatio, 0.9);
assert.equal(balanced.auto, undefined, "balanced 不动 auto");
const strict = patchOf("strict", { windowTokens: 128000, outputReserve: 8192 });
assert.equal(strict.auto, false);
assert.equal(strict.compactionRetries, 0);
assert.equal(strict.maxOverflowRetries, 1);
const smallWindow = patchOf("balanced", { windowTokens: 32768, outputReserve: 8192 });
assert.equal(smallWindow.headroomTokens, 2621, "小窗口按 W*0.08 收窄 headroom");
console.log(`PASS 预设展开 — balanced B=${balanced.headroomTokens} / strict auto=${strict.auto} / 32K 窗口 B=${smallWindow.headroomTokens}`);

// 4. 决策：达标不动手
const onTarget = choosePreset({ hitRatePct: 99.2, targetPct: 99, foldsDone: 1, foldsAffordable: 1 });
assert.equal(onTarget.preset, "off");
assert.match(onTarget.reason, /已达标/);
console.log("PASS 决策 达标 — 99.2% ≥ 99% → off（不动宿主）");

// 折叠为主因且超预算 ≥2 次 → strict
const strictPick = choosePreset({ hitRatePct: 97.4, targetPct: 99, foldsDone: 5, foldsAffordable: 2, causeShare: { "fold-repay": 0.6 } });
assert.equal(strictPick.preset, "strict");
assert.match(strictPick.reason, /折叠是主因/);
console.log("PASS 决策 折叠过载 — 5 次/预算 2 次 → strict");

// 只超一点 → balanced
const mild = choosePreset({ hitRatePct: 98.8, targetPct: 99, foldsDone: 3, foldsAffordable: 2, causeShare: { "fold-repay": 0.45 } });
assert.equal(mild.preset, "balanced");
console.log("PASS 决策 轻微超预算 — 3 次/预算 2 次 → balanced");

// 死路由为主因 → balanced + 指向 cache_routes
const dead = choosePreset({ hitRatePct: 86.8, targetPct: 99, foldsDone: 0, foldsAffordable: null, causeShare: { "no-cache-route": 0.92 } });
assert.equal(dead.preset, "balanced");
assert.match(dead.reason, /死路由/);
console.log("PASS 决策 死路由 — 占 miss 92% → balanced 且提示换路由");

// 没有数据 → 保守 balanced
assert.equal(choosePreset({ hitRatePct: null }).preset, "balanced");

// 5. decideTune 汇总
const decided = decideTune({ hitRatePct: 97.4, targetPct: 99, foldsDone: 5, foldsAffordable: 2, causeShare: { "fold-repay": 0.6 } }, { windowTokens: 128000, outputReserve: 8192 });
assert.equal(decided.preset, "strict");
assert.equal(decided.thresholdBefore, 54272);
assert.equal(decided.thresholdAfter, 111616);
assert.equal(decided.thresholdGainPct, 105.7);
assert.equal(decided.auto, false);
console.log(`PASS decideTune — ${decided.preset} 阈值 ${decided.thresholdBefore}→${decided.thresholdAfter}（+${decided.thresholdGainPct}%）`);

// 显式预设优先于自动判断
const forced = decideTune({ hitRatePct: 99.9 }, { preset: "strict" });
assert.equal(forced.preset, "strict");
assert.match(forced.reason, /手动指定/);

// 6. 合并：只动 compaction 行、只覆盖自己管的键
const row = { id: "c1", name: COMPACTION_PKG, config: { thresholdRatio: 0.8, modelPolicies: [{ provider: "p", model: "m", thresholdRatio: 0.7 }] } };
const merged = mergeRow(row, { thresholdRatio: 0.9, headroomTokens: 8192 });
assert.equal(merged.config.thresholdRatio, 0.9);
assert.equal(merged.config.headroomTokens, 8192);
assert.deepEqual(merged.config.modelPolicies, [{ provider: "p", model: "m", thresholdRatio: 0.7 }], "modelPolicies 原样保留");
assert.equal(merged.id, "c1");
assert.equal(mergeRow({ name: "other", config: { a: 1 } }, { b: 2 }).config.a, 1);
console.log("PASS mergeRow — 覆盖 thresholdRatio/headroomTokens，保留 id 与 modelPolicies");

// 7. applyToPlugins：递归 group、跳过 disabled、忽略无关行
const config = {
  plugins: [
    { name: "keep-me", config: { x: 1 } },
    { name: COMPACTION_PKG, config: { thresholdRatio: 0.8 } },
    { group: true, config: [{ name: COMPACTION_PKG, config: {} }, { name: "other" }] },
    { name: "@deepseek-ai/dsh-command-compact" },
  ],
};
const applied = applyToPlugins(config, { thresholdRatio: 0.9 });
assert.equal(applied.applied.length, 2);
assert.equal(applied.config.plugins[1].config.thresholdRatio, 0.9);
assert.equal(applied.config.plugins[2].config[0].config.thresholdRatio, 0.9);
assert.equal(applied.config.plugins[0].config.x, 1, "无关行不动");
assert.equal(config.plugins[1].config.thresholdRatio, 0.8, "原对象不被就地修改");
console.log(`PASS applyToPlugins — 命中 ${applied.applied.length} 行（含 group 内），原对象不变`);

const skipped = applyToPlugins({ plugins: [{ name: COMPACTION_PKG, disabled: true, config: {} }] }, { thresholdRatio: 0.9 });
assert.equal(skipped.applied.length, 0);
assert.equal(skipped.skipped[0].why, "disabled-by-other-plugin");
console.log("PASS applyToPlugins 跳过 — 已被别的插件 disabled 的行不动");

assert.deepEqual(applyToPlugins(config, {}).applied, [], "空 patch 不遍历副作用");
assert.deepEqual(applyToPlugins({}, { thresholdRatio: 0.9 }).applied, [], "无 plugins 数组时安全返回");

// 8. metricsFrom 接线
const rows = [
  { total: 1000, prevTotal: 900, cacheRead: 0, cause: "fold-repay", loss: 900 },
  { total: 1000, prevTotal: 1000, cacheRead: 980, cause: "ok", loss: 20 },
];
const auditResult = { hitRate: 0.49, requests: 2, causes: [{ cause: "fold-repay", shareOfMiss: 0.98 }] };
const metrics = metricsFrom(rows, auditResult, { targetPct: 99, foldsDone: 1, foldsAffordable: 0, foldCostTokens: 900 });
assert.equal(metrics.hitRatePct, 49);
assert.equal(metrics.causeShare["fold-repay"], 0.98);
assert.equal(metrics.foldsDone, 1);
console.log("PASS metricsFrom — 审计结果→决策指标 接线正确");

console.log("\nautotune: 12/12 通过");
