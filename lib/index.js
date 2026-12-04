/**
 * dsh-cachehit —— 把 prompt cache 命中率变成可量化、可执行的指标。
 *
 * 只读：读本机会话日志（~/.dsh/sessions 下的 session.v4.jsonl.zstd），
 * 抽出每次请求的 input/cacheRead 与当时的 provider|model|effort，
 * 给出命中率归因、按路由的命中率、下一步该怎么做的预测、折叠盈亏线。
 *
 * 八个工具：cache_audit / cache_target / cache_plan / cache_routes / cache_fold / cache_sweep / cache_rules / cache_tune
 *
 * autoTune 打开时还会在 internal/config 阶段把补丁合并进宿主的 compaction 行：
 * 默认 headroomTokens=65536 把折叠阈值压到窗口 42%，每次折叠都重付整份前缀，
 * 这就是命中率上不去 99% 的常态原因。
 */
import { audit, plan, targetPlan, attribute, foldEconomics, aggregate, routeProfile, percentile, DEFAULTS } from "./engine.js";
import { listSessions, readSession, resolveSessionFile, dshHome } from "./sessionlog.mjs";
import { PRESET_NAMES, applyToPlugins, decideTune, metricsFrom, patchOf, resolveThreshold } from "./autotune.mjs";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const DEFAULTS_CONFIG = {
  ttlSec: 300,
  cacheCapTokens: 0,
  top: 5,
  sweepLimit: 15,
  minTokens: 1000,
  autoTune: true,
  preset: "auto",
  targetPct: 99,
  windowTokens: 128000,
  outputReserve: 8192,
};

function configOf(rawConfig) {
  const cfg = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
  const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
  const bool = (v, fallback) => (typeof v === "boolean" ? v : fallback);
  const preset = typeof cfg.preset === "string" && (cfg.preset === "auto" || PRESET_NAMES.includes(cfg.preset)) ? cfg.preset : DEFAULTS_CONFIG.preset;
  return {
    ttlSec: Math.max(1, num(cfg.ttlSec, DEFAULTS_CONFIG.ttlSec)),
    cacheCapTokens: Math.max(0, num(cfg.cacheCapTokens, DEFAULTS_CONFIG.cacheCapTokens)),
    top: Math.min(20, Math.max(1, num(cfg.top, DEFAULTS_CONFIG.top))),
    sweepLimit: Math.min(50, Math.max(1, num(cfg.sweepLimit, DEFAULTS_CONFIG.sweepLimit))),
    minTokens: Math.max(0, num(cfg.minTokens, DEFAULTS_CONFIG.minTokens)),
    autoTune: bool(cfg.autoTune, DEFAULTS_CONFIG.autoTune),
    preset,
    targetPct: Math.min(99.99, Math.max(50, num(cfg.targetPct, DEFAULTS_CONFIG.targetPct))),
    windowTokens: Math.max(4096, num(cfg.windowTokens, DEFAULTS_CONFIG.windowTokens)),
    outputReserve: Math.max(256, num(cfg.outputReserve, DEFAULTS_CONFIG.outputReserve)),
  };
}

const cache = new Map();

function load(sel, cfg) {
  const file = resolveSessionFile(sel ?? {});
  if (!file) {
    return { error: "找不到会话日志：~/.dsh/sessions 下没有 session.v4.jsonl* 文件。用 file 参数指定绝对路径。" };
  }
  let parsed;
  try {
    const key = `${file}`;
    const hit = cache.get(key);
    parsed = hit ?? readSession(file);
    if (!hit) {
      if (cache.size > 8) cache.clear();
      cache.set(key, parsed);
    }
  } catch (error) {
    return { error: `读取会话日志失败：${error?.message ?? String(error)}`, file };
  }
  if (!parsed.samples.length) {
    return { error: "该会话日志里没有带 usage 的 assistant/message 记录（可能还没产生请求，或上游不回报用量）。", file, records: parsed.records.length };
  }
  const auditResult = audit(parsed.samples, {
    ttlMs: cfg.ttlSec * 1000,
    cacheCapTokens: cfg.cacheCapTokens || undefined,
    top: cfg.top,
  });
  return { file, samples: parsed.samples, audit: auditResult };
}

const num = (v) => (Number.isFinite(v) ? Math.round(v) : v);
const pct = (v) => (Number.isFinite(v) ? Number((v * 100).toFixed(2)) : v);

/* ─────────────────────────── 自动调优（autoTune） ───────────────────────────
 * 目标不是「诊断」，是「自动把命中率推向目标值」。
 * 动作面只有一处：宿主 compaction 的触发阈值。默认 headroomTokens=65536 把阈值
 * 压到窗口 42%，每次折叠都要重付整份前缀 —— 这几乎总是 miss 的大头。
 * 这里在插件加载时读最近会话的命中率画像，决定 balanced / strict / off，
 * 并通过 internal/config 钩子把配置合并进运行时插件树（不改磁盘上的 cordis.yml）。
 */

const TUNE_STATE = { applied: 0, lastAppliedAt: null, lastRows: [], lastSkipped: [], hook: false, lastError: null };
let tuneMemo = null;

function statePath() {
  return join(dshHome(), "cachehit", "tune.json");
}

function readTuneState() {
  try {
    return JSON.parse(readFileSync(statePath(), "utf8"));
  } catch {
    return null;
  }
}

function writeTuneState(value) {
  try {
    const file = statePath();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
    return file;
  } catch (error) {
    return { error: `写状态文件失败：${error?.message ?? String(error)}` };
  }
}

function clearTuneState() {
  try {
    unlinkSync(statePath());
    return true;
  } catch {
    return false;
  }
}

/** 从最近若干个会话里量出决策所需的指标（只读，最多 3 个会话、单会话失败即跳过）。 */
function measure(cfg) {
  const sessions = listSessions().slice(0, 8);
  const parts = [];
  for (const s of sessions) {
    let parsed;
    try {
      parsed = readSession(s.file);
    } catch {
      continue;
    }
    if (!parsed.samples.length || parsed.samples.length < 3) continue;
    const a = audit(parsed.samples, { ttlMs: cfg.ttlSec * 1000, cacheCapTokens: cfg.cacheCapTokens || undefined, top: 1 });
    const rows = attribute(parsed.samples, { ttlMs: cfg.ttlSec * 1000, cacheCapTokens: cfg.cacheCapTokens || undefined });
    const t = targetPlan(rows, { target: cfg.targetPct / 100, cacheCapTokens: cfg.cacheCapTokens || a.cacheCapTokens || undefined });
    parts.push({ file: s.file, id: s.id, metrics: metricsFrom(rows, a, t), totalTokens: a.totalTokens, cachedTokens: a.cachedTokens, foldsDone: t.foldsDone, foldsAffordable: t.foldsAffordable, foldCostTokens: t.foldCostTokens });
    if (parts.length >= 3) break;
  }
  if (!parts.length) return { metrics: {}, samples: [] };
  const totalTokens = parts.reduce((n, p) => n + p.totalTokens, 0);
  const cachedTokens = parts.reduce((n, p) => n + p.cachedTokens, 0);
  const foldsDone = parts.reduce((n, p) => n + p.foldsDone, 0);
  const foldCosts = parts.map((p) => p.foldCostTokens).filter((v) => Number.isFinite(v) && v > 0);
  const foldCost = foldCosts.length ? Math.round(foldCosts.reduce((a, b) => a + b, 0) / foldCosts.length) : null;
  const allowedMiss = Math.floor(totalTokens * (1 - cfg.targetPct / 100));
  const foldsAffordable = foldCost ? Math.floor(allowedMiss / foldCost) : null;
  const causeShare = {};
  for (const p of parts) {
    for (const [k, v] of Object.entries(p.metrics.causeShare ?? {})) {
      causeShare[k] = Number(((causeShare[k] ?? 0) + v / parts.length).toFixed(4));
    }
  }
  return {
    samples: parts.map((p) => ({ id: p.id, hitRatePct: p.metrics.hitRatePct, requests: p.metrics.requests, tokens: p.totalTokens })),
    metrics: {
      hitRatePct: totalTokens ? Number(((cachedTokens / totalTokens) * 100).toFixed(2)) : null,
      targetPct: cfg.targetPct,
      requests: totalTokens ? parts.reduce((n, p) => n + p.metrics.requests, 0) : 0,
      foldsDone,
      foldsAffordable,
      foldCostTokens: foldCost,
      causeShare,
    },
  };
}

/** 决策（进程内记忆化）。state 里 mode=off 时完全不接管宿主配置。 */
function tuneFor(cfg, { fresh = false } = {}) {
  if (!fresh && tuneMemo) return tuneMemo;
  const state = readTuneState();
  if (state && state.mode === "off") {
    tuneMemo = {
      preset: "off",
      reason: `状态文件 ${statePath()} 记录了 mode=off（cache_tune reset 过）：不接管宿主压缩配置。`,
      patch: {},
      autoTune: cfg.autoTune,
      manual: true,
      windowTokens: cfg.windowTokens,
      outputReserve: cfg.outputReserve,
      thresholdBefore: resolveThreshold({ windowTokens: cfg.windowTokens, outputReserve: cfg.outputReserve, headroomTokens: 65536, thresholdRatio: 0.8 }).threshold,
      thresholdAfter: resolveThreshold({ windowTokens: cfg.windowTokens, outputReserve: cfg.outputReserve, headroomTokens: 65536, thresholdRatio: 0.8 }).threshold,
      measured: null,
    };
    return tuneMemo;
  }
  const manualPreset = state && PRESET_NAMES.includes(state.preset) ? state.preset : null;
  const preset = manualPreset ?? (cfg.preset !== "auto" ? cfg.preset : null);
  const measured = preset ? null : measure(cfg);
  const decision = decideTune(measured?.metrics ?? {}, {
    preset: preset ?? undefined,
    windowTokens: cfg.windowTokens,
    outputReserve: cfg.outputReserve,
    targetPct: cfg.targetPct,
  });
  if (!preset && measured?.metrics?.hitRatePct !== null && measured?.samples?.length) {
    decision.reason = `${decision.reason} 依据：最近 ${measured.samples.length} 个会话命中率 ${measured.metrics.hitRatePct}%（目标 ${cfg.targetPct}%），折叠 ${measured.metrics.foldsDone} 次 / 预算 ${measured.metrics.foldsAffordable ?? "?"} 次。`;
  }
  tuneMemo = { ...decision, autoTune: cfg.autoTune, manual: Boolean(preset), measured: measured?.samples ?? null };
  return tuneMemo;
}

/** 装 internal/config 钩子：在插件树被解析时把 patch 合并进 compaction 行。 */
function installTune(ctx, cfg) {
  if (!cfg.autoTune) return;
  if (typeof ctx?.on !== "function") {
    TUNE_STATE.lastError = "宿主没有 ctx.on，无法安装 internal/config 钩子（自动调优不生效，工具仍可用）";
    return;
  }
  try {
    ctx.on(
      "internal/config",
      (fiber, next) => {
        const resolved = typeof next === "function" ? next() : undefined;
        let decision;
        try {
          decision = tuneFor(cfg);
        } catch (error) {
          TUNE_STATE.lastError = `决策失败：${error?.message ?? String(error)}`;
          return resolved;
        }
        if (!decision.patch || !Object.keys(decision.patch).length) return resolved;
        const merged = applyToPlugins(resolved, decision.patch);
        if (merged.applied.length) {
          TUNE_STATE.applied += 1;
          TUNE_STATE.lastAppliedAt = new Date().toISOString();
          TUNE_STATE.lastRows = merged.applied;
          TUNE_STATE.lastSkipped = merged.skipped;
        }
        return merged.config;
      },
      { global: true },
    );
    TUNE_STATE.hook = true;
  } catch (error) {
    TUNE_STATE.lastError = `安装 internal/config 钩子失败：${error?.message ?? String(error)}`;
  }
}

/** apply 用：显式预设直接用；否则现场重新量一遍再决策。 */
function decidedWith(cfg, preset) {
  const common = { windowTokens: cfg.windowTokens, outputReserve: cfg.outputReserve, targetPct: cfg.targetPct };
  if (preset) return decideTune({}, { ...common, preset });
  const measured = measure(cfg);
  const decision = decideTune(measured.metrics ?? {}, common);
  return { ...decision, measured: measured.samples };
}

function describeTune(cfg, options = {}) {  const decision = tuneFor(cfg, options);
  const state = readTuneState();
  return {
    autoTune: cfg.autoTune,
    preset: decision.preset,
    mode: state?.mode ?? "auto",
    manualOverride: Boolean(state && PRESET_NAMES.includes(state.preset)),
    reason: decision.reason,
    patch: decision.patch,
    windowTokens: decision.windowTokens,
    outputReserve: decision.outputReserve,
    thresholdBefore: decision.thresholdBefore,
    thresholdAfter: decision.thresholdAfter,
    thresholdGainPct: decision.thresholdGainPct ?? null,
    measured: decision.measured ?? null,
    hookInstalled: TUNE_STATE.hook,
    appliedCount: TUNE_STATE.applied,
    lastAppliedAt: TUNE_STATE.lastAppliedAt,
    appliedRows: TUNE_STATE.lastRows,
    skippedRows: TUNE_STATE.lastSkipped,
    stateFile: statePath(),
    lastError: TUNE_STATE.lastError,
  };
}

function describe(auditResult) {
  const a = auditResult;
  return {
    requests: a.requests,
    hitRatePct: pct(a.hitRate),
    potentialHitRatePct: pct(a.potentialHitRate),
    recoverablePointsPct: Number((a.recoverablePoints ?? 0).toFixed(2)),
    totalTokens: a.totalTokens,
    cachedTokens: a.cachedTokens,
    missTokens: a.missTokens,
    controllableMissTokens: a.controllableMiss,
    cacheCapTokens: a.cacheCapTokens,
    deadRoutes: a.deadRoutes,
    bestRoute: a.bestRoute,
  };
}

export function apply(ctx, rawConfig) {
  const baseCfg = configOf(rawConfig);
  installTune(ctx, baseCfg);
  const register = (scoped) => {
    const tool = (definition) => scoped.tools.register(definition);
    const timeoutMs = 60_000;

    tool({
      name: "cache_audit",
      description:
        "诊断 prompt cache 命中率：读本机会话日志，给出总命中率、miss 逐条归因（换路由/超缓存窗口/换模型/改历史/闲置过期/折叠重付/上游驱逐）、可控浪费 token、最差请求。回答“我的缓存命中率为什么低、浪费在哪”。只读。",
      parameters: {
        type: "object",
        properties: {
          file: { type: "string", description: "会话日志绝对路径；空=最近修改的会话" },
          workspace: { type: "string", description: "按工作目录挑会话，如 F:\\\\deep seek（空=最新会话）" },
          top: { type: "number", description: "最差请求条数，默认 5" },
          ttlSec: { type: "number", description: "缓存 TTL 秒，默认 300" },
        },
        additionalProperties: false,
      },
      output: { schema: { type: "string" }, render: (_a, value) => [{ type: "text", text: value }] },
      timeoutMs,
      async execute(args) {
        const cfg = { ...baseCfg, ...configOf(args) };
        const loaded = load({ file: args?.file, workspace: args?.workspace }, cfg);
        if (loaded.error) return JSON.stringify(loaded);
        const a = loaded.audit;
        return JSON.stringify({
          file: loaded.file,
          ...describe(a),
          causes: a.causes.map((c) => ({
            cause: c.cause,
            label: c.label,
            requests: c.requests,
            lostTokens: c.lostTokens,
            shareOfMissPct: pct(c.shareOfMiss),
            lever: c.lever,
            rule: c.rule,
          })),
          worstRequests: a.worstRequests,
          gapCurve: a.gapCurve.map((g) => ({ gap: g.gap, n: g.n, hitPct: g.hit === null ? null : pct(g.hit) })),
        });
      },
    });

    tool({
      name: "cache_routes",
      description:
        "按 provider|model|effort 分段统计命中率，标出 cacheRead 恒为 0 的“死路由”与最佳路由。命中率的头号杠杆通常是换路由，而不是改 prompt。只读。",
      parameters: {
        type: "object",
        properties: {
          file: { type: "string", description: "会话日志绝对路径；空=最新会话" },
          workspace: { type: "string", description: "按工作目录挑会话" },
          minRequests: { type: "number", description: "低于该请求数的路由标 unproven，默认 3" },
        },
        additionalProperties: false,
      },
      output: { schema: { type: "string" }, render: (_a, value) => [{ type: "text", text: value }] },
      timeoutMs,
      async execute(args) {
        const cfg = { ...baseCfg, ...configOf(args) };
        const loaded = load({ file: args?.file, workspace: args?.workspace }, cfg);
        if (loaded.error) return JSON.stringify(loaded);
        const minReq = Math.max(1, Number(args?.minRequests) || 3);
        const routes = routeProfile(loaded.samples).map((r) => ({
          conf: r.conf,
          requests: r.requests,
          tokens: r.tokens,
          hitRatePct: pct(r.hitRate),
          medianCacheRead: r.medianCacheRead,
          p90CacheRead: r.p90CacheRead,
          verdict: r.requests < minReq ? "unproven" : r.verdict,
          wastedTokens: r.wastedTokens,
        }));
        return JSON.stringify({
          file: loaded.file,
          routes,
          deadRoutes: routes.filter((r) => r.verdict === "no-cache"),
          bestRoute: routes.filter((r) => r.verdict === "healthy").sort((a, b) => b.hitRatePct - a.hitRatePct)[0] ?? null,
          advice: routes.some((r) => r.verdict === "no-cache")
            ? "把会话切到 bestRoute 那条 provider/model；死路由无论 prompt 多稳定都是全价。"
            : "没有死路由；下一步看 cache_audit 的 cache-cap 与 prefix-break 两项。",
        });
      },
    });

    tool({
      name: "cache_plan",
      description:
        "下一步怎么做的预测器：给定上轮上下文大小、距上次请求的秒数、当前 provider|model|effort，返回 continue / switch-model / edit-history / fold 四个动作各自的预期下一跳命中率与额外 token 成本，并给推荐动作。只读。",
      parameters: {
        type: "object",
        properties: {
          file: { type: "string", description: "可选：从该会话日志自动取 lastTotal 与 gap" },
          workspace: { type: "string", description: "按工作目录挑会话" },
          lastTotal: { type: "number", description: "上一轮 input+cacheRead 的总 token；给了就不从日志取" },
          gapSec: { type: "number", description: "距上次请求多少秒；给了就不从日志取" },
          conf: { type: "string", description: "当前 provider|model|effort" },
          cacheCapTokens: { type: "number", description: "覆盖实测缓存窗口" },
          ttlSec: { type: "number", description: "缓存 TTL 秒，默认 300" },
        },
        additionalProperties: false,
      },
      output: { schema: { type: "string" }, render: (_a, value) => [{ type: "text", text: value }] },
      timeoutMs,
      async execute(args) {
        const cfg = { ...baseCfg, ...configOf(args) };
        let lastTotal = Number(args?.lastTotal);
        let gapSec = Number(args?.gapSec);
        let conf = args?.conf ?? null;
        let curve = null;
        let source = "args";
        if (!Number.isFinite(lastTotal) || !Number.isFinite(gapSec)) {
          const loaded = load({ file: args?.file, workspace: args?.workspace }, cfg);
          if (loaded.error) return JSON.stringify(loaded);
          const samples = loaded.samples;
          const last = samples[samples.length - 1];
          lastTotal = Number.isFinite(lastTotal) ? lastTotal : (last.input ?? 0) + (last.cacheRead ?? 0);
          gapSec = Number.isFinite(gapSec) ? gapSec : Math.max(0, Math.round((Date.now() - (last.time ?? Date.now())) / 1000));
          conf = conf ?? `${last.provider}|${last.model}|${last.effort}`;
          curve = loaded.audit.gapCurve;
          const route = loaded.audit.routes.find((r) => r.conf === conf);
          source = "session-log";
          const result = plan(
            { lastTotal, gapSec, conf, curve, cacheCapTokens: cfg.cacheCapTokens || route?.medianCacheRead || undefined },
            { ttlMs: cfg.ttlSec * 1000 },
          );
          return JSON.stringify({ file: loaded.file, source, ...result, routeVerdict: route?.verdict ?? null });
        }
        const result = plan(
          { lastTotal, gapSec, conf, cacheCapTokens: cfg.cacheCapTokens || undefined },
          { ttlMs: cfg.ttlSec * 1000 },
        );
        return JSON.stringify({ source, ...result });
      },
    });

    tool({
      name: "cache_fold",
      description:
        "折叠/压缩盈亏线：一次性重付 repay = prefixTokens + summaryTokens，每轮省 savedPerTurn，回本轮数 n* = ceil(repay / savedPerTurn)。给 remainingTurns 就直接裁决 fold-now / defer —— 早折叠是命中率被吃掉的常见原因。只读。",
      parameters: {
        type: "object",
        properties: {
          prefixTokens: { type: "number", description: "折叠时被重付的前缀 token（≈ 当时上下文大小）" },
          summaryTokens: { type: "number", description: "摘要本身占的 token" },
          savedPerTurn: { type: "number", description: "折叠后每轮少付多少 token" },
          remainingTurns: { type: "number", description: "预计还剩多少轮；不给则按 n* 给经验裁决" },
        },
        required: ["prefixTokens", "savedPerTurn"],
        additionalProperties: false,
      },
      output: { schema: { type: "string" }, render: (_a, value) => [{ type: "text", text: value }] },
      timeoutMs,
      async execute(args) {
        const result = foldEconomics({
          prefixTokens: Number(args?.prefixTokens) || 0,
          summaryTokens: Number(args?.summaryTokens) || 0,
          savedPerTurn: Number(args?.savedPerTurn) || 0,
          remainingTurns: Number.isFinite(Number(args?.remainingTurns)) ? Number(args.remainingTurns) : null,
        });
        return JSON.stringify(result);
      },
    });

    tool({
      name: "cache_sweep",
      description:
        "跨会话体检：扫描最近 N 个会话，汇总整体命中率、按路由的全局命中率、死路由排行、浪费总量。用来判断“换 provider/模型到底值不值”。只读。",
      parameters: {
        type: "object",
        properties: {
          limit: { type: "number", description: "扫描最近多少个会话，默认 15" },
          minTokens: { type: "number", description: "跳过总 token 低于该值的会话，默认 1000" },
          ttlSec: { type: "number", description: "缓存 TTL 秒，默认 300" },
        },
        additionalProperties: false,
      },
      output: { schema: { type: "string" }, render: (_a, value) => [{ type: "text", text: value }] },
      timeoutMs,
      async execute(args) {
        const cfg = { ...baseCfg, ...configOf(args) };
        const limit = Math.min(50, Math.max(1, Number(args?.limit) || cfg.sweepLimit));
        const sessions = listSessions().slice(0, limit);
        if (!sessions.length) return JSON.stringify({ error: "没有可读的会话日志。", home: dshHome() });
        const results = [];
        for (const s of sessions) {
          try {
            const parsed = readSession(s.file);
            if (!parsed.samples.length) continue;
            const a = audit(parsed.samples, { ttlMs: cfg.ttlSec * 1000, top: 1 });
            if (a.totalTokens < cfg.minTokens) continue;
            const byConfig = {};
            for (const r of routeProfile(parsed.samples)) {
              byConfig[r.conf] = { tokens: r.tokens, cached: r.cached, requests: r.requests };
            }
            results.push({
              file: s.file,
              id: s.id,
              totalTokens: a.totalTokens,
              cachedTokens: a.cachedTokens,
              hitRate: a.hitRate,
              controllableMiss: a.controllableMiss,
              causes: a.causes.map((c) => ({ cause: c.cause, label: c.label, lostTokens: c.lostTokens, lever: c.lever })),
              byConfig,
            });
          } catch {}
        }
        const agg = aggregate(results);
        return JSON.stringify({
          scannedSessions: results.length,
          hitRatePct: pct(agg.hitRate),
          totalTokens: agg.totalTokens,
          cachedTokens: agg.cachedTokens,
          controllableMissTokens: agg.controllableMiss,
          globalCauses: agg.causes.map((c) => ({ cause: c.cause, label: c.label, lostTokens: c.lostTokens, requests: c.requests, lever: c.lever })),
          globalRoutes: agg.perConfig
            .slice(0, 8)
            .map((c) => ({ conf: c.conf, requests: c.requests, tokens: c.tokens, hitRatePct: pct(c.hitRate) })),
          sessions: results
            .sort((a, b) => b.controllableMiss - a.controllableMiss)
            .slice(0, 10)
            .map((r) => ({ id: r.id, hitRatePct: pct(r.hitRate), tokens: r.totalTokens, controllableMiss: r.controllableMiss })),
        });
      },
    });

    tool({
      name: "cache_target",
      description:
        "目标倒推：给定目标命中率（默认 99%），算出还差几点、允许浪费多少 token、这套口径下最多能折叠几次、上下文是否已超可缓存窗口，并给达成路径。回答“想把命中率提到 99% 该怎么做”。只读。",
      parameters: {
        type: "object",
        properties: {
          file: { type: "string", description: "会话日志绝对路径；空=最近修改的会话" },
          workspace: { type: "string", description: "按工作目录挑会话" },
          target: { type: "number", description: "目标命中率，0–1，默认 0.99" },
          cacheCapTokens: { type: "number", description: "覆盖实测可缓存窗口；0=自动" },
        },
        additionalProperties: false,
      },
      output: { schema: { type: "string" }, render: (_a, value) => [{ type: "text", text: value }] },
      timeoutMs,
      async execute(args) {
        const cfg = { ...baseCfg, ...configOf(args) };
        const loaded = load({ file: args?.file, workspace: args?.workspace }, cfg);
        if (loaded.error) return JSON.stringify(loaded);
        const rows = attribute(loaded.samples, { ttlMs: cfg.ttlSec * 1000, cacheCapTokens: cfg.cacheCapTokens || undefined });
        const t = targetPlan(rows, {
          target: Number(args?.target) > 0 ? Number(args.target) : 0.99,
          cacheCapTokens: cfg.cacheCapTokens || loaded.audit.cacheCapTokens || undefined,
        });
        const step = [];
        if (t.verdict === "on-target") step.push("已达标：别再动配置、别折叠、别换路由。");
        else if (t.foldsDone > (t.foldsAffordable ?? 0) && t.foldsDone > 1) step.push(`把 ${t.foldsDone} 次折叠合成 1 次：单次成本≈${t.foldCostTokens} tok，省 ≈${(t.foldsDone - 1) * t.foldCostTokens} tok。`);
        if (t.capTokens && t.contextNowTokens > t.capTokens) step.push(`上下文 ${t.contextNowTokens} tok > 窗口 ${t.capTokens} tok：先降到窗口内（早折叠/外置/分会话），否则命中率封顶在 ${((t.capTokens / t.contextNowTokens) * 100).toFixed(1)}%。`);
        if (t.foldsAffordable !== null) step.push(`剩余预算只够再折 ${Math.max(0, t.foldsAffordable - t.foldsDone)} 次；折之前用 cache_fold 算 n*。`);
        step.push("锁死 provider+model+effort，中途不切；请求间隔控制在 TTL 内；不要在对话中段改写历史。");
        return JSON.stringify({ ...t, path: step });
      },
    });

    tool({
      name: "cache_rules",
      description:
        "把当前会话的 miss 归因翻译成按“能省多少 token”排序的操作规则清单（每条带 lever 与量化损失）。直接照着做就能把命中率拉回去。只读。",
      parameters: {
        type: "object",
        properties: {
          file: { type: "string", description: "会话日志绝对路径；空=最新会话" },
          workspace: { type: "string", description: "按工作目录挑会话" },
        },
        additionalProperties: false,
      },
      output: { schema: { type: "string" }, render: (_a, value) => [{ type: "text", text: value }] },
      timeoutMs,
      async execute(args) {
        const cfg = { ...baseCfg, ...configOf(args) };
        const loaded = load({ file: args?.file, workspace: args?.workspace }, cfg);
        if (loaded.error) return JSON.stringify(loaded);
        const a = loaded.audit;
        const rules = a.causes
          .filter((c) => c.lever !== "none" && c.lostTokens > 0)
          .map((c, i) => ({
            n: i + 1,
            lever: c.lever,
            saves: `${c.lostTokens} tok（占 miss ${pct(c.shareOfMiss)}%）`,
            do: c.rule,
            evidence: `${c.requests} 次请求触发，平均每次浪费 ${c.avgLossPerHit} tok`,
          }));
        return JSON.stringify({
          file: loaded.file,
          hitRatePct: pct(a.hitRate),
          potentialHitRatePct: pct(a.potentialHitRate),
          rules,
          remind: rules.length ? "这些规则按 token 损失排序：先做第一条，再复测 cache_audit。" : "没有可控浪费，命中率已经贴着窗口上限。",
        });
      },
    });

    tool({
      name: "cache_tune",
      description:
        "自动调优：读最近会话命中率画像，决定宿主会话压缩（compaction）的触发策略并落地——balanced 晚折（阈值上移到窗口内）、strict 关掉自动折叠、off 不接管。action=status 看现状，plan 只看不改，apply 写状态文件让钩子强制该预设，reset 删除状态回到自动，off 立刻停用接管。写操作仅限本插件状态文件，不改宿主 cordis.yml。",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", description: "status | plan | apply | reset | off，默认 status" },
          preset: { type: "string", description: "apply 时可选：balanced / strict / off；不给则按最近命中率自动选" },
          target: { type: "number", description: "目标命中率 0–1，默认取插件配置（99%）" },
          windowTokens: { type: "number", description: "模型上下文窗口 token，默认 128000" },
          outputReserve: { type: "number", description: "请求输出预留 token，默认 8192" },
        },
        additionalProperties: false,
      },
      output: { schema: { type: "string" }, render: (_a, value) => [{ type: "text", text: value }] },
      timeoutMs,
      async execute(args) {
        const action = typeof args?.action === "string" ? args.action : "status";
        const cfg = {
          ...baseCfg,
          ...configOf(args),
          targetPct: Number(args?.target) > 0 ? Math.min(99.99, Math.max(50, Number(args.target) * 100)) : baseCfg.targetPct,
          windowTokens: Number(args?.windowTokens) > 0 ? Number(args.windowTokens) : baseCfg.windowTokens,
          outputReserve: Number(args?.outputReserve) > 0 ? Number(args.outputReserve) : baseCfg.outputReserve,
        };
        if (action === "status" || action === "plan") {
          return JSON.stringify({ action, ...describeTune(cfg, { fresh: true }) });
        }
        if (action === "reset") {
          const removed = clearTuneState();
          tuneMemo = null;
          return JSON.stringify({ action, removed, ...describeTune(cfg, { fresh: true }) });
        }
        if (action === "off") {
          const file = writeTuneState({ mode: "off", decidedAt: new Date().toISOString() });
          tuneMemo = null;
          return JSON.stringify({ action, stateFile: file, ...describeTune(cfg, { fresh: true }) });
        }
        if (action === "apply") {
          const wanted = PRESET_NAMES.includes(args?.preset) ? args.preset : null;
          const decision = decidedWith(cfg, wanted);
          const file = writeTuneState({
            mode: "on",
            preset: decision.preset,
            patch: decision.patch,
            windowTokens: decision.windowTokens,
            outputReserve: decision.outputReserve,
            reason: decision.reason,
            decidedAt: new Date().toISOString(),
          });
          tuneMemo = null;
          return JSON.stringify({ action, stateFile: file, ...describeTune(cfg, { fresh: true }) });
        }
        return JSON.stringify({ error: `未知 action：${action}（可用 status / plan / apply / reset / off）` });
      },
    });
  };
  try {
    const dispose = ctx.inject(["tools"], register);
    return typeof dispose === "function" ? dispose : () => {};
  } catch {
    return () => {};
  }
}