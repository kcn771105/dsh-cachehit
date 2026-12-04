# dsh-cachehit

把 prompt cache 命中率变成可量化、可执行的指标：读本机会话日志，告诉你 **miss 浪费在哪、哪条路由根本没缓存、下一步该怎么走**。

纯 node 内建模块，零依赖、零构建、只读本机日志，不发任何网络请求。

```
命中率 = cacheRead / (inputTokens + cacheReadTokens)
```

这个数字就是账单：Miss 掉的 token 按全价重付，命中部分按缓存价。命中率每掉 10 个点，长上下文会话的成本立刻涨一大截，而且没有任何报错、没有任何界面提示。

## 它回答什么

| 问题 | 工具 |
| --- | --- |
| 我的命中率为什么低？浪费了多少 token？ | `cache_audit` |
| 想把命中率提到 99%，该怎么做？ | `cache_target` |
| 哪条 provider\|model\|effort 根本没缓存？ | `cache_routes` |
| 下一步继续 / 换模型 / 改历史 / 折叠，哪个最贵？ | `cache_plan` |
| 这一刀折叠划不划算（n\* 盈亏线）？ | `cache_fold` |
| 最近 15 个会话整体什么状况？ | `cache_sweep` |
| 直接给我能照着做的动作清单 | `cache_rules` |

## 把命中率拉到 99%

命中率只有四个减法项，`cache_target` 直接按目标反算每一项的预算：

```
hit = 1 − (冷启动 + 上游丢缓存 + 折叠重付 + 前缀被改) / 总 token
```

要 99%，可控浪费必须 ≤ 总 token 的 1%。实测一段 1504 万 token 的会话：

```json
{
  "hitRatePct": 97.42,
  "gapPoints": 1.58,
  "allowedMissTokens": 150447,
  "observedMissTokens": 387424,
  "foldCostTokens": 68523,
  "foldsDone": 5,
  "foldsAffordable": 2,
  "verdict": "fewer-folds"
}
```

差 1.58 点，全在折叠上：**单次折叠 = 折叠时的整份前缀重付（≈68.5K tok），这段会话只承受得起 2 次，实际折了 5 次**。把 5 次并成 1 次省 ≈274K tok，命中率直接到 99.2%。

四条操作口径，按贡献排序：

1. **少折叠、晚折叠、合并折叠**。折叠是唯一的「主动」浪费：每次成本 ≈ 当时前缀大小，与折叠质量无关——摘要写得再好也是整份重付。用 `cache_fold` 先算 n\*（回本轮数），够回本才折；一个长任务里能并成就并成一次。
2. **上下文压在可缓存窗口内**。命中率天花板 ≈ 窗口 ÷ 上下文：窗口 115K、上下文 230K，命中率封顶 50%，换 provider 也救不了。超窗就用早折叠 / 外置落盘 / 任务分会话三选一，`cache_target` 会直接告诉你现在的封顶值。
3. **锁死 provider + model + reasoningEffort**。中途换 = 上一份前缀整份作废，一次就是 lastTotal 个 token。
4. **append-only，不在中段改历史**。改历史中段 → 断点之后全 miss，等价成本是断点后所有 token；要补信息就追加到尾部。

剩下的冷启动与上游丢缓存只占很小一块，且只能靠「减少总请求数」摊薄——想再往上走，就缩短会话、减少来回，而不是优化 prompt 措辞。

## 安装

```bash
git clone git@github.com:kcn771105/dsh-cachehit.git
cd dsh-cachehit
node install.mjs                 # 装到默认 profile（DESKTOP 环境是 ~/.dsh/profiles/desktop）
node install.mjs --dry-run       # 只看会改什么
node install.mjs --profile myprofile
node install.mjs --uninstall
```

不用 git 也行：从 [Releases](https://github.com/kcn771105/dsh-cachehit/releases) 下 zip，解压后同样 `node install.mjs`。

装完重启 DSH，`cache_audit` 等 7 个工具即出现。改动的只是 `~/.dsh/plugins/<pkg>` 与 `<profile>/node_modules/<pkg>` 两个链接，以及 profile 的 `package.json`（`dependencies` + `dsh.profile.bundles`），改前自动备份成 `package.json.bak-<时间戳>`。

## 真实输出

`cache_audit`（2701 次请求的历史会话）：

```json
{
  "requests": 2701,
  "hitRatePct": 86.8,
  "controllableMissTokens": 67322650,
  "cacheCapTokens": 307840,
  "deadRoutes": [{ "conf": "trae|deepseek-v4.1-flash|high", "requests": 255, "wastedTokens": 61746263 }],
  "bestRoute": { "conf": "deepseek-account-vision|deepseek-flash|high", "hitRate": 0.994 }
}
```

翻译：整体 86.8% 看着还行，但 **91.7% 的浪费集中在一条路由上**——`trae` 的 flash 那条 255 次请求命中率 0.0%，白付 6174 万 token。换掉它，剩下全是健康路由。

`cache_plan`（当前会话，上下文 74.9K，间隔 20s）：

```json
{
  "recommended": "continue",
  "actions": [
    { "action": "continue", "expectedHit": 0.978, "extraTokens": 1648 },
    { "action": "switch-model", "expectedHit": 0, "extraTokens": 74904 },
    { "action": "edit-history", "expectedHit": 0.428, "extraTokens": 41197 },
    { "action": "fold", "expectedHit": 0, "extraTokens": 74904 }
  ]
}
```

`cache_fold`（前缀 300K、摘要 20K、每轮省 60K、还剩 20 轮）：

```json
{ "repayTokens": 320000, "breakevenTurns": 6, "remainingTurns": 20, "netIfHeld": 880000, "verdict": "fold-now" }
```

## miss 归因口径

按优先级判定，每条带 `lever`（该动哪个旋钮）与 `lostTokens`：

| cause | 判据 | lever |
| --- | --- | --- |
| `cold-start` | 本会话第一条 | — |
| `switch` | 上一条与这条的 provider\|model\|effort 不同 | `pin-config` |
| `no-cache-route` | 该路由 ≥3 次请求且命中率 <5% | `switch-route` |
| `cache-cap` | 上条总量 > 窗口×1.3，且 cacheRead 贴着窗口上下沿 | `keep-under-cap` |
| `fold-repay` | 总量比上条跌 15%+ 且命中 <50% | `defer-fold` |
| `idle-expiry` | 间隔 > TTL 且命中 <85% | `keep-warm` |
| `upstream-miss` | 命中 <10%（前缀没变却不命中 → 上游丢缓存） | `retry-warm` |
| `prefix-break` | 命中 10–85%（前缀被改） | `append-only` |

`controllableMiss` = 除 `cold-start` / `upstream-miss` 之外的浪费，也就是**你动得了的那部分**。`cache_audit` 的 `recoverablePointsPct` 就是把这部分拿回来能涨几个点。

`cacheCapTokens` 是实测的可缓存窗口上限（cacheRead 的 p90）。上下文一旦长期越过它，命中率会被硬性压住——这时候该做的是控制上下文体量，不是换 provider。

## 共享给别人

1. 整个 `dsh-cachehit/` 目录打包成 zip（保留顶层目录）。
2. 对方解压，`cd dsh-cachehit && node install.mjs`。
3. 重启 DSH。

没有 npm 依赖、没有编译产物、没有账号，所以对方机器上不需要装别的东西；node ≥22 即可。日志按对方的 `~/.dsh/sessions` 本地读取，插件不上传任何内容。

## 配置

`cordis.patch.yml` 里可整体覆盖（也可在 profile 层覆盖）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `ttlSec` | 300 | 服务端缓存 TTL；超过它再请求按冷启动估价 |
| `cacheCapTokens` | 0 | 0 = 按实测 cacheRead p90 自动估 |
| `top` | 5 | `cache_audit` 返回的最差请求条数 |
| `sweepLimit` | 15 | `cache_sweep` 默认扫多少会话 |
| `minTokens` | 1000 | 低于该 token 的会话跳过 |

## 实现要点（踩过的坑）

- 会话日志是 `session.v4.jsonl.zstd`，但它是**多个独立 zstd frame 拼接**的：`zstdDecompressSync` 只解第一帧，只能拿到会话头。必须按 magic `28 B5 2F FD` 切段逐帧解——16MB 的文件能解出 1 万多帧、55MB 文本。
- 记录类型：`request/header`（`data.header.config.{provider,model,reasoningEffort}`）、`model/selection`、`assistant/message`（`data.usage.{inputTokens,cacheReadTokens,outputTokens}`）。
- 文件名是编码过的 cwd：非 `[A-Za-z0-9._-]` 字符转成 `~` + 4 位十六进制码点（`F:\deep seek` → `--F-deep~0020seek--`）。

## 测试

```bash
npm test        # engine 12 条 + 插件加载 10 条
```

覆盖：健康会话、死路由、闲置过期、折叠重付、换模型、超窗口、前缀被改、折叠盈亏线、下一步预测、跨会话聚合、脏输入容错。

## 授权

MIT。
