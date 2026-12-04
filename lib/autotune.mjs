/**
 * 自动调优层：把「命中率为什么不是 99%」翻译成宿主 compaction 插件的配置，
 * 并在插件加载时自动落到运行时配置里 —— 不需要用户手改 cordis.yml。
 *
 * 核心机制（读宿主 @deepseek-ai/dsh-compaction-basic 的配置面）：
 *   触发阈值 = floor(min(W * thresholdRatio, W - O - headroomTokens))
 * 默认 headroomTokens = 65536，在 W=128K / O=8K 时把阈值压到 54272 ——
 * 上下文只能长到窗口的 42% 就被折叠，而每折一次都要把整份前缀重付一遍，
 * 于是每次折叠都是一次整份前缀的 cache miss。
 *
 * 所以自动提命中率的头号杠杆不是改写 prompt，而是：
 *   1. 把 headroomTokens 降到只留一次输出预留（阈值上移到 W-2O 附近）
 *   2. thresholdRatio 提到 0.9+（让第二个 min 项成为唯一约束）
 *   3. compactionRetries: 0 / maxOverflowRetries: 1（折叠失败不连环折）
 *   4. 必要时 auto: false —— 只在 /compact 或溢出时折，平时一次都不折
 */

export const COMPACTION_PKG = "@deepseek-ai/dsh-compaction-basic";
export const COMPACT_CMD_PKG = "@deepseek-ai/dsh-command-compact";

/** 预设：patch 只包含我们管的键，其余宿主配置原样保留。 */
export const PRESETS = {
  /** 不动宿主：宿主默认阈值，行为与装本插件前一致。 */
  off: { keys: {}, auto: true },
  /** 晚折：阈值上移到 W-2O 附近，折叠次数降一半以上。 */
  balanced: {
    auto: true,
    keys: { thresholdRatio: 0.9, retainRatio: 0.16, compactionRetries: 0, maxOverflowRetries: 1 },
  },
  /** 不折：自动折叠关掉，只在 /compact 或确认溢出时折一次。 */
  strict: {
    auto: false,
    keys: { thresholdRatio: 0.9, retainRatio: 0.12, compactionRetries: 0, maxOverflowRetries: 1 },
  },
};

export const PRESET_NAMES = Object.keys(PRESETS);

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

/**
 * 宿主实际会用的触发阈值。
 * W=窗口, O=输出预留, B=headroomTokens, ratio=thresholdRatio
 */
export function resolveThreshold({ windowTokens, outputReserve, headroomTokens, thresholdRatio }) {
  const W = Math.max(1, Math.round(num(windowTokens, 128000)));
  const O = Math.max(0, Math.round(num(outputReserve, 8192)));
  const B = Math.max(0, Math.round(num(headroomTokens, 65536)));
  const ratio = clamp(num(thresholdRatio, 0.8), 0.1, 1);
  const byRatio = Math.floor(W * ratio);
  const byHeadroom = W - O - B;
  const threshold = Math.floor(Math.min(byRatio, byHeadroom));
  return {
    windowTokens: W,
    outputReserve: O,
    headroomTokens: B,
    thresholdRatio: ratio,
    threshold,
    thresholdRatioOfWindowPct: Number(((threshold / W) * 100).toFixed(2)),
    boundBy: byRatio <= byHeadroom ? "thresholdRatio" : "headroomTokens",
  };
}

/** 把一个预设展开成完整 patch（headroomTokens 按窗口算，不写死 65536）。 */
export function patchOf(presetName, { windowTokens = 128000, outputReserve = 8192 } = {}) {
  const preset = PRESETS[presetName] ?? PRESETS.balanced;
  const W = Math.max(1, Math.round(num(windowTokens, 128000)));
  const O = Math.max(1, Math.round(num(outputReserve, 8192)));
  if (presetName === "off" || presetName === undefined || presetName === null) return {};
  const headroom = Math.max(1024, Math.min(O, Math.floor(W * 0.08)));
  const patch = { ...preset.keys, headroomTokens: headroom };
  if (presetName === "strict") patch.auto = false;
  return patch;
}

/**
 * 决策：从最近的命中率画像挑预设。
 * metrics = { hitRatePct, targetPct, foldsDone, foldsAffordable, foldCostTokens,
 *             causeShare: { "fold-repay": 0.6, ... }, deadRoutes: [...], contextNowTokens, capTokens }
 */
export function choosePreset(metrics = {}, options = {}) {
  const targetPct = clamp(num(options.targetPct ?? metrics.targetPct, 99), 50, 99.99);
  const hitRatePct = metrics.hitRatePct === null || metrics.hitRatePct === undefined ? null : num(metrics.hitRatePct, null);
  const foldsDone = Math.max(0, Math.round(num(metrics.foldsDone, 0)));
  const foldsAffordable = metrics.foldsAffordable === null || metrics.foldsAffordable === undefined ? null : Math.round(num(metrics.foldsAffordable, 0));
  const causeShare = metrics.causeShare && typeof metrics.causeShare === "object" ? metrics.causeShare : {};
  const foldShare = num(causeShare["fold-repay"], 0) + num(causeShare["prefix-break"], 0);
  const deadShare = num(causeShare["no-cache-route"], 0);

  if (hitRatePct === null) {
    return { preset: "balanced", reason: "没有可用的历史用量：先按保守的晚折策略（阈值上移到窗口内），不影响正确性。", evidence: { hitRatePct, targetPct } };
  }
  if (hitRatePct >= targetPct) {
    return {
      preset: "off",
      reason: `最近命中率 ${hitRatePct}% 已达标（目标 ${targetPct}%）：不动宿主配置，避免为了调优反而改动稳定前缀。`,
      evidence: { hitRatePct, targetPct },
    };
  }
  const gap = Number((targetPct - hitRatePct).toFixed(2));
  const foldDriven = foldsDone > 0 && (foldsAffordable === null || foldsDone > foldsAffordable || foldShare >= 0.4);
  if (foldDriven) {
    const over = foldsAffordable === null ? foldsDone : foldsDone - foldsAffordable;
    if (over >= 2 || foldShare >= 0.6) {
      return {
        preset: "strict",
        reason: `差 ${gap} 点，折叠是主因（做了 ${foldsDone} 次，预算 ${foldsAffordable ?? "?"} 次，fold-repay+prefix-break 占 miss ${(foldShare * 100).toFixed(1)}%）：关闭自动折叠，只在 /compact 或确认溢出时折一次。`,
        evidence: { hitRatePct, targetPct, foldsDone, foldsAffordable, foldShare },
      };
    }
    return {
      preset: "balanced",
      reason: `差 ${gap} 点，折叠偏多但幅度不大：把阈值上移到窗口内（W-2O），折叠次数至少减半，先不动 auto。`,
      evidence: { hitRatePct, targetPct, foldsDone, foldsAffordable, foldShare },
    };
  }
  if (deadShare >= 0.3) {
    return {
      preset: "balanced",
      reason: `差 ${gap} 点，主因是死路由（占 miss ${(deadShare * 100).toFixed(1)}%）：配置层面顺手晚折，路由要换到 cacheRead>0 的 provider|model（cache_routes 里有 bestRoute）。`,
      evidence: { hitRatePct, targetPct, deadShare },
    };
  }
  return {
    preset: "balanced",
    reason: `差 ${gap} 点，折叠不是主因：先晚折（阈值上移到 W-2O），再处理前缀稳定与请求间隔。`,
    evidence: { hitRatePct, targetPct, causeShare },
  };
}

/** 单行合并：只覆盖我们管的键，保留宿主其他键与 id/disabled 等结构。 */
export function mergeRow(row, patch) {
  if (!row || typeof row !== "object" || !patch || !Object.keys(patch).length) return row;
  if (row.name !== COMPACTION_PKG) return row;
  const existing = row.config && typeof row.config === "object" && !Array.isArray(row.config) ? row.config : {};
  return { ...row, config: { ...existing, ...patch } };
}

/**
 * 递归遍历运行时配置的插件树，把 patch 合并进 compaction 行。
 * 支持 group 行（config 是数组）与被 billion-context 之类插件 disabled 的行。
 */
export function applyToPlugins(config, patch) {
  const applied = [];
  const skipped = [];
  if (!patch || !Object.keys(patch).length) return { config, applied, skipped };
  if (!config || typeof config !== "object" || !Array.isArray(config.plugins)) {
    return { config, applied, skipped };
  }
  const walk = (rows) =>
    rows.map((row) => {
      if (!row || typeof row !== "object") return row;
      if (Array.isArray(row.config) && row.group) {
        return { ...row, config: walk(row.config) };
      }
      if (row.name !== COMPACTION_PKG) return row;
      if (row.disabled === true) {
        skipped.push({ name: row.name, why: "disabled-by-other-plugin" });
        return row;
      }
      applied.push(row.name);
      return mergeRow(row, patch);
    });
  return { config: { ...config, plugins: walk(config.plugins) }, applied, skipped };
}

/**
 * 把一份审计结果转成决策输入。rows = engine.attribute() 的输出。
 */
export function metricsFrom(rows, auditResult, targetPlanResult) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  const causeShare = {};
  for (const c of auditResult?.causes ?? []) {
    causeShare[c.cause] = Number(((c.shareOfMiss ?? 0) * 100).toFixed(2)) / 100;
  }
  return {
    hitRatePct: auditResult?.hitRate === null || auditResult?.hitRate === undefined ? null : Number((auditResult.hitRate * 100).toFixed(2)),
    targetPct: targetPlanResult?.targetPct ?? 99,
    requests: list.length || auditResult?.requests || 0,
    foldsDone: targetPlanResult?.foldsDone ?? 0,
    foldsAffordable: targetPlanResult?.foldsAffordable ?? null,
    foldCostTokens: targetPlanResult?.foldCostTokens ?? null,
    contextNowTokens: targetPlanResult?.contextNowTokens ?? null,
    capTokens: targetPlanResult?.capTokens ?? null,
    causeShare,
  };
}

/** 完整决策：给 metrics 与窗口口径，返回 { preset, patch, reason, evidence, threshold } */
export function decideTune(metrics, options = {}) {
  const windowTokens = num(options.windowTokens, 128000);
  const outputReserve = num(options.outputReserve, 8192);
  const presetName = PRESET_NAMES.includes(options.preset) ? options.preset : null;
  const chosen = presetName
    ? { preset: presetName, reason: `手动指定预设 ${presetName}。`, evidence: {} }
    : choosePreset(metrics, { targetPct: options.targetPct ?? metrics?.targetPct ?? 99 });
  const patch = patchOf(chosen.preset, { windowTokens, outputReserve });
  const before = resolveThreshold({ windowTokens, outputReserve, headroomTokens: 65536, thresholdRatio: 0.8 });
  const after = resolveThreshold({
    windowTokens,
    outputReserve,
    headroomTokens: patch.headroomTokens ?? 65536,
    thresholdRatio: patch.thresholdRatio ?? 0.8,
  });
  return {
    preset: chosen.preset,
    reason: chosen.reason,
    evidence: chosen.evidence ?? {},
    patch,
    windowTokens,
    outputReserve,
    thresholdBefore: before.threshold,
    thresholdAfter: after.threshold,
    thresholdGainPct: before.threshold ? Number(((after.threshold / before.threshold - 1) * 100).toFixed(1)) : null,
    auto: patch.auto === false ? false : true,
  };
}
