/**
 * 纯函数引擎：把"每次请求的用量序列"变成"命中率归因 + 可执行杠杆"。
 * 无 fs、无三方依赖，便于单测。
 *
 * sample: { seq, time, input, cacheRead, output, provider, model, effort, system?:string }
 * row:    sample + { gapMs, total, prevTotal, hit, miss, cause, loss }
 */

export const DEFAULTS = {
  ttlMs: 300_000,
  foldShrink: 0.85,
  okHit: 0.85,
  breakHit: 0.10,
  evictHit: 0.10,
};

const confOf = (s) => `${s?.provider ?? "?"}|${s?.model ?? "?"}|${s?.effort ?? "?"}`;

export function percentile(values, p) {
  const xs = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!xs.length) return null;
  const idx = Math.min(xs.length - 1, Math.max(0, Math.round((xs.length - 1) * p)));
  return xs[idx];
}

/**
 * 服务端可缓存窗口的实测估计：cacheRead 的高分位平台。
 * 上下文超过它之后，超出的部分每轮都按全价重付 —— 这是命中率的硬天花板。
 */
export function detectCacheCap(samples, p = 0.9) {
  const reads = (Array.isArray(samples) ? samples : []).map((s) => s?.cacheRead ?? 0);
  const cap = percentile(reads, p);
  if (!cap) return null;
  return { capTokens: Math.round(cap), percentile: p, samples: reads.filter((v) => v > 0).length };
}

/**
 * 按 provider|model|effort 分段统计：这是命中率最大的杠杆。
 * 一个 cacheRead 恒为 0 的路由，会把整段会话的命中率直接砍掉十几个百分点。
 */
export function routeProfile(samples) {
  const groups = {};
  for (const s of Array.isArray(samples) ? samples : []) {
    if (!s || typeof s !== "object") continue;
    const conf = confOf(s);
    const total = (s.input ?? 0) + (s.cacheRead ?? 0);
    const b = (groups[conf] ||= { conf, provider: s.provider ?? "?", model: s.model ?? "?", effort: s.effort ?? "?", requests: 0, tokens: 0, cached: 0, reads: [] });
    b.requests += 1;
    b.tokens += total;
    b.cached += s.cacheRead ?? 0;
    if ((s.cacheRead ?? 0) > 0) b.reads.push(s.cacheRead);
  }
  return Object.values(groups).map((b) => {
    const hitRate = b.tokens ? b.cached / b.tokens : 0;
    const medianCacheRead = percentile(b.reads, 0.5);
    const p90 = percentile(b.reads, 0.9);
    const verdict =
      b.requests < 3 ? "unproven" :
      hitRate < 0.05 || medianCacheRead === null ? "no-cache" :
      hitRate < 0.5 ? "weak-cache" :
      hitRate < 0.85 ? "mediocre" : "healthy";
    return {
      conf: b.conf,
      provider: b.provider,
      model: b.model,
      effort: b.effort,
      requests: b.requests,
      tokens: b.tokens,
      cached: b.cached,
      hitRate,
      medianCacheRead,
      p90CacheRead: p90,
      verdict,
      wastedTokens: Math.round(b.tokens - b.cached),
    };
  }).sort((a, b) => b.wastedTokens - a.wastedTokens);
}

export function hitOf(sample) {
  const total = (sample?.input ?? 0) + (sample?.cacheRead ?? 0);
  return total > 0 ? sample.cacheRead / total : 0;
}

/** 把用量序列展开成逐行归因。归因互相排斥，loss 之和 = 总 miss。 */
export function attribute(samples, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const rows = [];
  let prev = null;
  for (const s of Array.isArray(samples) ? samples : []) {
    if (!s || typeof s !== "object") continue;
    const total = (s.input ?? 0) + (s.cacheRead ?? 0);
    if (total <= 0) continue;
    const gapMs = prev ? Math.max(0, (s.time ?? 0) - (prev.time ?? 0)) : 0;
    const prevTotal = prev ? (prev.input ?? 0) + (prev.cacheRead ?? 0) : 0;
    const hit = total > 0 ? (s.cacheRead ?? 0) / total : 0;

    let cause = "ok";
    const route = opts.routes ? opts.routes[confOf(s)] : null;
    const cap = route?.p90CacheRead ?? opts.cacheCap ?? null;
    if (!prev) cause = "cold-start";
    else if (confOf(s) !== confOf(prev)) cause = "switch";
    else if (route && route.verdict === "no-cache") cause = "no-cache-route";
    else if (cap && prevTotal > cap * 1.3 && (s.cacheRead ?? 0) >= cap * 0.8 && (s.cacheRead ?? 0) <= cap * 1.15) cause = "cache-cap";
    else if (total < prevTotal * opts.foldShrink && hit < 0.5) cause = "fold-repay";
    else if (gapMs > opts.ttlMs && hit < opts.okHit) cause = "idle-expiry";
    else if (hit < opts.evictHit) cause = "upstream-miss";
    else if (hit < opts.okHit) cause = "prefix-break";

    const reusable = Math.min(prevTotal, total);
    const loss = cause === "ok" || cause === "cold-start" ? 0 : Math.max(0, reusable - (s.cacheRead ?? 0));

    rows.push({
      seq: s.seq ?? null,
      time: s.time ?? 0,
      gapMs,
      gapSec: Math.round(gapMs / 1000),
      total,
      prevTotal,
      hit,
      input: s.input ?? 0,
      cacheRead: s.cacheRead ?? 0,
      output: s.output ?? 0,
      conf: confOf(s),
      prevConf: prev ? confOf(prev) : null,
      cause,
      loss,
    });
    prev = s;
  }
  return rows;
}

/** 按 gap 分桶的实测命中曲线 —— 用来回答"闲置多久会掉到多少"。 */
export function gapCurve(rows) {
  const buckets = [
    { label: "0-10s", max: 10_000 },
    { label: "10-60s", max: 60_000 },
    { label: "1-5min", max: 300_000 },
    { label: "5-10min", max: 600_000 },
    { label: ">10min", max: Infinity },
  ];
  const acc = buckets.map((b) => ({ ...b, n: 0, sum: 0, hits: [] }));
  for (const r of rows) {
    if (r.cause === "cold-start") continue;
    const b = acc.find((x) => r.gapMs < x.max);
    if (!b) continue;
    b.n += 1;
    b.sum += r.hit;
    b.hits.push(r.hit);
  }
  return acc.map((b) => ({
    gap: b.label,
    n: b.n,
    hit: b.n ? b.sum / b.n : null,
    median: b.hits.length ? median(b.hits) : null,
  }));
}

export function median(values) {
  const xs = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!xs.length) return null;
  const mid = xs.length >> 1;
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}

const CAUSE_TEXT = {
  "cold-start": {
    label: "会话首请求（无法命中，不计浪费）",
    rule: "首请求必然全价，把最长的固定前缀（系统提示、工具表）放在最前面即可，首请求之后再谈命中率。",
    lever: "ordering",
  },
  switch: {
    label: "provider/model/effort 切换 → 上一份前缀整份作废",
    rule: "同一任务链内锁定 provider + model + reasoningEffort。要换模型，先给当前任务收尾，再开新会话；中途换 = 前缀全价重付一次。",
    lever: "pin-config",
  },
  "cache-cap": {
    label: "上下文超出服务端可缓存窗口 → 超出部分每轮全价",
    rule: "命中率的天花板 ≈ 可缓存窗口 ÷ 上下文大小。实测窗口是该路由 cacheRead 的 p90：常驻上下文控制在窗口以内，命中率才可能上 90%；超出部分每轮按全价重付。压上下文只有三条路：早折叠、外置落盘、任务分会话。",
    lever: "keep-under-cap",
  },
  "no-cache-route": {
    label: "该路由完全不返回缓存（cacheRead 恒为 0）",
    rule: "同一模型换一条会缓存的路由：把 provider/model 指到实测 hitRate>90% 的那条。命中率为 0 的路由，无论你 prompt 怎么稳定都是全价 —— 换路由是本插件能量化出来的最大一笔钱。",
    lever: "switch-route",
  },
  "fold-repay": {
    label: "压缩/折叠后重付前缀",
    rule: "折叠前先算 breakeven：repay ÷ 每轮节省 = 回本所需轮数。剩余轮数 < 回本轮数就别折，等快收尾或确实要腾窗口时再折。",
    lever: "fold-timing",
  },
  "idle-expiry": {
    label: "闲置超过 TTL → 服务端缓存过期",
    rule: "同一任务的连续请求尽量串起来做完；预计要离开超过 TTL 就先收口当前分支，回来开新任务而不是接着旧上下文磨。",
    lever: "batch",
  },
  "upstream-miss": {
    label: "前缀未变却全 miss（服务端驱逐/节点轮换）",
    rule: "这类不可控。只做一件事：长任务里把关键结论落盘，别指望上下文一直热着；重放时用落盘内容重建而不是重读全history。",
    lever: "externalize",
  },
  "prefix-break": {
    label: "前缀被改（历史中段被编辑/注入内容变化）",
    rule: "不要在历史中段插入或修改内容（改早期消息、往前缀里塞可变字段如时间戳、随机 id、动态清单）。要补充信息就追加到尾部。",
    lever: "append-only",
  },
  ok: { label: "正常复用", rule: "保持现状。", lever: "none" },
};

/** 汇总：命中率、归因桶、浪费排名、按杠杆排序的规则。 */
export function audit(samples, options = {}) {
  const routes = routeProfile(samples);
  const routeMap = Object.fromEntries(routes.map((r) => [r.conf, r]));
  const capInfo = options.cacheCapTokens ? { capTokens: options.cacheCapTokens } : detectCacheCap(samples);
  const cap = capInfo?.capTokens ?? null;
  const rows = attribute(samples, { ...options, routes: options.routes ? { ...routeMap, ...options.routes } : routeMap, cacheCap: cap });
  const totalTok = rows.reduce((a, r) => a + r.total, 0);
  const cachedTok = rows.reduce((a, r) => a + r.cacheRead, 0);
  const missTok = totalTok - cachedTok;
  const hitRate = totalTok ? cachedTok / totalTok : null;

  const buckets = {};
  for (const r of rows) {
    const b = (buckets[r.cause] ||= { cause: r.cause, n: 0, loss: 0, tokens: 0, ...CAUSE_TEXT[r.cause] });
    b.n += 1;
    b.loss += r.loss;
    b.tokens += r.total;
  }
  const list = Object.values(buckets)
    .filter((b) => b.cause !== "ok")
    .map((b) => ({
      cause: b.cause,
      label: b.label,
      requests: b.n,
      lostTokens: Math.round(b.loss),
      shareOfMiss: missTok ? b.loss / missTok : 0,
      rule: b.rule,
      lever: b.lever,
      avgLossPerHit: b.n ? Math.round(b.loss / b.n) : 0,
    }))
    .sort((a, b) => b.lostTokens - a.lostTokens);

  const worst = rows
    .filter((r) => r.loss > 0)
    .sort((a, b) => b.loss - a.loss)
    .slice(0, Math.max(1, Math.min(options.top ?? 5, 20)))
    .map((r) => ({
      seq: r.seq,
      at: r.time ? new Date(r.time).toISOString() : null,
      gapSec: r.gapSec,
      cause: r.cause,
      lostTokens: Math.round(r.loss),
      hit: Number(r.hit.toFixed(3)),
      from: r.prevConf,
      to: r.conf,
    }));

  const gaps = gapCurve(rows);
  const controllableMiss = list.filter((b) => b.lever !== "externalize").reduce((a, b) => a + b.lostTokens, 0);
  const potentialHitRate = totalTok ? Math.min(1, (cachedTok + controllableMiss) / totalTok) : null;
  const overCap = rows.filter((r) => cap && r.total > cap);
  const excessTokens = overCap.reduce((a, r) => a + (r.total - cap), 0);

  return {
    requests: rows.length,
    totalTokens: totalTok,
    cachedTokens: cachedTok,
    missTokens: missTok,
    hitRate,
    missRate: 1 - hitRate,
    cacheCapTokens: cap,
    capPercentile: capInfo?.percentile ?? null,
    routes: routes.slice(0, 8).map((r) => ({
      conf: r.conf,
      requests: r.requests,
      hitRate: Number(r.hitRate.toFixed(3)),
      medianCacheRead: r.medianCacheRead,
      verdict: r.verdict,
      wastedTokens: r.wastedTokens,
    })),
    deadRoutes: routes.filter((r) => r.verdict === "no-cache").map((r) => ({ conf: r.conf, requests: r.requests, wastedTokens: r.wastedTokens })),
    bestRoute: routes.filter((r) => r.verdict === "healthy").sort((a, b) => b.hitRate - a.hitRate)[0] ?? null,
    overCapRequests: overCap.length,
    excessTokensOverCap: excessTokens,
    cappedCeiling: cap && totalTok ? Math.min(1, (cachedTok + Math.max(0, totalTok - excessTokens) * 0.9) / totalTok) : null,
    controllableMiss,
    potentialHitRate,
    recoverablePoints: hitRate !== null && potentialHitRate !== null ? (potentialHitRate - hitRate) * 100 : null,
    causes: list,
    worstRequests: worst,
    byConfig: byConfig(rows),
    gapCurve: gaps,
    ttlEvidence: {
      ttlSec: Math.round((options.ttlMs ?? DEFAULTS.ttlMs) / 1000),
      idleHit: gaps.find((g) => g.gap === ">10min")?.hit ?? null,
      warmHit: gaps.find((g) => g.gap === "0-10s")?.hit ?? null,
    },
  };
}

/**
 * 下一步该怎么做：给定当前状态（上轮 total、距上次请求多久、打算做什么），
 * 返回每个动作的预期下一跳命中率与代价。
 */
export function plan(state = {}, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const lastTotal = Math.max(0, state.lastTotal ?? 0);
  const gapSec = Math.max(0, state.gapSec ?? 0);
  const ttlSec = Math.round(opts.ttlMs / 1000);
  const warm = gapSec * 1000 <= opts.ttlMs;
  const curve = Array.isArray(state.curve) ? state.curve : null;

  const warmHit = curve?.find((c) => c.gap === "0-10s")?.hit ?? 0.95;
  const idleHit = curve?.find((c) => c.gap === ">10min")?.hit ?? 0.35;
  const cap = Number.isFinite(state.cacheCapTokens) && state.cacheCapTokens > 0 ? state.cacheCapTokens : null;
  const capBound = cap && lastTotal > cap ? cap / lastTotal : 1;
  const continueHit = Math.max(0, Math.min(warm ? warmHit : idleHit, capBound));

  const actions = [
    {
      action: "continue",
      expectedHit: continueHit,
      extraTokens: Math.round((1 - continueHit) * lastTotal),
      note: !warm
        ? `距上次 ${gapSec}s，已超 TTL(${ttlSec}s)，下一跳按冷启动估价。`
        : cap && lastTotal > cap
          ? `距上次 ${gapSec}s，TTL 内，但上下文 ${lastTotal} tok 超过可缓存窗口 ${cap} tok，命中率被压在 ${(capBound * 100).toFixed(0)}%。`
          : `距上次 ${gapSec}s，仍在 TTL(${ttlSec}s) 内，前缀应可整份复用。`,
    },
    {
      action: "switch-model",
      expectedHit: 0,
      extraTokens: lastTotal,
      note: "换 provider/model/effort 会让整份前缀重付一次，等价于丢失 lastTotal 个缓存 token。",
    },
    {
      action: "edit-history",
      expectedHit: Math.max(0, continueHit - 0.55),
      extraTokens: Math.round(lastTotal * Math.min(0.55, continueHit)),
      note: "改历史中段会在断点之后全 miss；等价成本是断点后所有 token。要补信息就追加到尾部。",
    },
    {
      action: "fold",
      expectedHit: 0,
      extraTokens: lastTotal,
      note: "折叠一次性重付前缀，回本要靠后续轮次；用 cache_fold_economics 算 n* 再决定。",
    },
  ];

  const best = [...actions].sort((a, b) => a.extraTokens - b.extraTokens)[0];
  return {
    state: { lastTotal, gapSec, ttlSec, warm, config: state.conf ?? null },
    recommended: best.action,
    actions: actions.map((a) => ({ ...a, expectedHit: Number(a.expectedHit.toFixed(3)) })),
    doNot: actions.filter((a) => a.extraTokens > 0 && a.action !== "continue").map((a) => `${a.action}: ${a.extraTokens} tok`),
  };
}

/**
 * 折叠经济学：一次性重付 repay，每轮省 savedPerTurn，回本轮数 n* = ceil(repay / savedPerTurn)。
 * remainingTurns 已知时直接给裁决。
 */
export function foldEconomics(input = {}) {
  const prefixTokens = Math.max(0, input.prefixTokens ?? 0);
  const summaryTokens = Math.max(0, input.summaryTokens ?? 0);
  const savedPerTurn = Math.max(0, input.savedPerTurn ?? 0);
  const repay = prefixTokens + summaryTokens;
  const n = savedPerTurn > 0 ? Math.ceil(repay / savedPerTurn) : Infinity;
  const remainingTurns = Number.isFinite(input.remainingTurns) ? input.remainingTurns : null;
  const verdict =
    !Number.isFinite(n) ? "defer" :
    remainingTurns === null ? (n <= 20 ? "fold-ok" : "defer") :
    remainingTurns >= n ? "fold-now" : "defer";
  return {
    repayTokens: repay,
    savedPerTurn,
    breakevenTurns: Number.isFinite(n) ? n : null,
    remainingTurns,
    netIfHeld: remainingTurns === null ? null : -repay + savedPerTurn * remainingTurns,
    verdict,
    note:
      verdict === "fold-now"
        ? `还剩 ${remainingTurns} 轮 ≥ n*=${n}，折了净赚 ${-repay + savedPerTurn * remainingTurns} tok。`
        : verdict === "fold-ok"
          ? `n*=${n} 轮，短任务可接受；先确认剩下的轮数够回本。`
          : `n*=${n === Infinity ? "∞（每轮没省）" : n} 轮，剩下 ${remainingTurns ?? "未知"} 轮回不了本，先别折。`,
  };
}

/**
 * 目标倒推：要给定期望命中率（默认 99%），反算允许浪费多少 token、
 * 还能折叠几次、上下文最多多大、还差几点。
 */
export function targetPlan(rows, options = {}) {
  const target = Math.min(0.9999, Math.max(0.5, options.target ?? 0.99));
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  const totalTokens = list.reduce((a, r) => a + (r.input ?? 0) + (r.cacheRead ?? 0), 0);
  const cachedTokens = list.reduce((a, r) => a + (r.cacheRead ?? 0), 0);
  const hitRate = totalTokens ? cachedTokens / totalTokens : null;
  const ctrlRows = list.filter((r) => r.cause && r.cause !== "ok" && r.cause !== "cold-start" && CAUSE_TEXT[r.cause]?.lever !== "externalize");
  const controllableMiss = ctrlRows.reduce((a, r) => a + (r.loss ?? 0), 0);
  const observedMiss = totalTokens - cachedTokens;
  const allowedMiss = Math.floor(totalTokens * (1 - target));
  const foldRows = ctrlRows.filter((r) => r.cause === "fold-repay" || r.cause === "prefix-break");
  const foldCosts = foldRows.map((r) => Math.min(r.prevTotal ?? r.total, r.total)).filter((v) => v > 0);
  const foldCost = foldCosts.length ? Math.round(foldCosts.reduce((a, b) => a + b, 0) / foldCosts.length) : Math.round(percentile(list.map((r) => r.total), 0.5) ?? 0);
  const foldsDone = foldRows.length;
  const foldsAffordable = foldCost > 0 ? Math.floor(allowedMiss / foldCost) : null;
  const perTurnMiss = list.length ? Math.round(observedMiss / list.length) : 0;
  const contextNow = list.length ? list[list.length - 1].total : 0;
  const cap = options.cacheCapTokens ?? detectCacheCap(list);

  const gapPoints = hitRate == null ? null : Number(((target - hitRate) * 100).toFixed(2));
  const verdict =
    hitRate == null ? "no-data" :
    hitRate >= target ? "on-target" :
    foldsAffordable !== null && foldsDone > foldsAffordable ? "fewer-folds" :
    cap && contextNow > cap ? "shrink-context" :
    perTurnMiss > 0 ? "cheaper-turns" : "fewer-folds";

  const notes = [];
  if (hitRate != null && hitRate < target) {
    notes.push(`差 ${gapPoints} 点：现在 miss ${observedMiss} tok，目标下允许 ${allowedMiss} tok，超了 ${observedMiss - allowedMiss} tok。`);
  }
  if (foldsAffordable !== null) {
    notes.push(`单次折叠成本≈${foldCost} tok（折叠后整份前缀重付），这套口径下整段只能承受 ${foldsAffordable} 次，实际做了 ${foldsDone} 次。`);
  }
  if (cap && contextNow > cap) {
    notes.push(`当前上下文 ${contextNow} tok 已超实测可缓存窗口 ${cap} tok，超出的 ${contextNow - cap} tok 每轮都白付——先降体量再谈命中率。`);
  }
  if (foldsDone > 0 && foldsAffordable !== null && foldsDone > foldsAffordable && foldsDone > 1) {
    notes.push(`把 ${foldsDone} 次折叠并成 1 次，可省 ≈${(foldsDone - 1) * foldCost} tok。`);
  }
  if (perTurnMiss > 0 && foldsDone === 0) {
    notes.push(`均摊每轮 miss ${perTurnMiss} tok，主要来自冷启动与上游丢缓存；只能靠减少请求数摊薄。`);
  }

  return {
    targetPct: Number((target * 100).toFixed(2)),
    hitRatePct: hitRate == null ? null : Number((hitRate * 100).toFixed(2)),
    gapPoints,
    requests: list.length,
    totalTokens,
    cachedTokens,
    observedMissTokens: observedMiss,
    allowedMissTokens: allowedMiss,
    overBudgetTokens: Math.max(0, observedMiss - allowedMiss),
    foldCostTokens: foldCost,
    foldsDone,
    foldsAffordable,
    contextNowTokens: contextNow,
    capTokens: cap,
    verdict,
    notes,
  };
}

/** 跨会话汇总：整体命中率、按配置的命中率、浪费总量。 */
export function aggregate(sessions) {
  const list = Array.isArray(sessions) ? sessions.filter(Boolean) : [];
  const totalTokens = list.reduce((a, s) => a + (s.totalTokens ?? 0), 0);
  const cachedTokens = list.reduce((a, s) => a + (s.cachedTokens ?? 0), 0);
  const controllable = list.reduce((a, s) => a + (s.controllableMiss ?? 0), 0);
  const byCause = {};
  for (const s of list) {
    for (const c of s.causes ?? []) {
      const b = (byCause[c.cause] ||= { cause: c.cause, label: c.label, lostTokens: 0, requests: 0, lever: c.lever });
      b.lostTokens += c.lostTokens;
      b.requests += c.requests;
    }
  }
  const causes = Object.values(byCause).sort((a, b) => b.lostTokens - a.lostTokens);
  const perConfig = {};
  for (const s of list) {
    for (const [conf, v] of Object.entries(s.byConfig ?? {})) {
      const b = (perConfig[conf] ||= { conf, tokens: 0, cached: 0, requests: 0 });
      b.tokens += v.tokens;
      b.cached += v.cached;
      b.requests += v.requests;
    }
  }
  return {
    sessions: list.length,
    totalTokens,
    cachedTokens,
    hitRate: totalTokens ? cachedTokens / totalTokens : null,
    controllableMiss: controllable,
    causes,
    perConfig: Object.values(perConfig)
      .map((c) => ({ ...c, hitRate: c.tokens ? c.cached / c.tokens : null }))
      .sort((a, b) => b.tokens - a.tokens),
  };
}

/** 按配置切分单会话，用于"换模型值不值"的对照。 */
export function byConfig(rows) {
  const out = {};
  for (const r of rows) {
    const b = (out[r.conf] ||= { tokens: 0, cached: 0, requests: 0 });
    b.tokens += r.total;
    b.cached += r.cacheRead;
    b.requests += 1;
  }
  return out;
}
