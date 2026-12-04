/**
 * dsh-cachehit —— 把 prompt cache 命中率变成可量化、可执行的指标。
 *
 * 只读：读本机会话日志（~/.dsh/sessions 下的 session.v4.jsonl.zstd），
 * 抽出每次请求的 input/cacheRead 与当时的 provider|model|effort，
 * 给出命中率归因、按路由的命中率、下一步该怎么做的预测、折叠盈亏线。
 *
 * 七个工具：cache_audit / cache_target / cache_plan / cache_routes / cache_fold / cache_sweep / cache_rules
 */
import { audit, plan, targetPlan, attribute, foldEconomics, aggregate, routeProfile, percentile, DEFAULTS } from "./engine.js";
import { listSessions, readSession, resolveSessionFile, dshHome } from "./sessionlog.mjs";

const DEFAULTS_CONFIG = {
  ttlSec: 300,
  cacheCapTokens: 0,
  top: 5,
  sweepLimit: 15,
  minTokens: 1000,
};

function configOf(rawConfig) {
  const cfg = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
  const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
  return {
    ttlSec: Math.max(1, num(cfg.ttlSec, DEFAULTS_CONFIG.ttlSec)),
    cacheCapTokens: Math.max(0, num(cfg.cacheCapTokens, DEFAULTS_CONFIG.cacheCapTokens)),
    top: Math.min(20, Math.max(1, num(cfg.top, DEFAULTS_CONFIG.top))),
    sweepLimit: Math.min(50, Math.max(1, num(cfg.sweepLimit, DEFAULTS_CONFIG.sweepLimit))),
    minTokens: Math.max(0, num(cfg.minTokens, DEFAULTS_CONFIG.minTokens)),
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
  };
  try {
    const dispose = ctx.inject(["tools"], register);
    return typeof dispose === "function" ? dispose : () => {};
  } catch {
    return () => {};
  }
}
