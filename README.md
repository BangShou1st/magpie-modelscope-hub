# magpie-modelscope-hub

插件列表里的显示名：**ModelScope Hub**（`package.json` 的 `magpie.name`）。

一个 magpie 插件包，把魔搭（ModelScope）两件事合到一起：

| | 国内站 modelscope.cn | 国际站 modelscope.ai |
| --- | --- | --- |
| 模型调用（API-Inference） | ✅ `modelscope-cn` | ✅ `modelscope-ai` |
| 魔粒用量卡（余额 / 今日发放 / 今日花费） | ✅ | ✅ |
| 每日签到（自动领当日魔粒） | ✅ | ✅ |
| 账号显示名写回 | ✅ | ✅ |

上游是两个互不相干的插件：`magpie-plugin-msmoli`（只签到，不提供模型）和
`magpie-plugin-ms-ai`（只做国际站推理，顺带国际站签到）。本插件把它们合成
一份代码：装一个插件，两个站各一张卡，每张卡都能调用、能签到、有用量。

---

## 为什么是「一个包、两个 provider」

不是偷懒，是 magpie 的接口决定的：`internal/plugin/host.js` 的 `info()` 列
provider 的模型时，只用 `accountsOf(readAuth(), id)[0]` —— **第一个账号** ——
的身份去问一次 `provider.models` 钩子。一个 provider 里混装国内站和国际站的
令牌，模型目录只会反映第一个账号那个站；另一个站的账号一调用就是 401。

所以两个站各自一个 provider：各有自己的模型目录、用量卡、签到记录，互不串。
但安装、卸载、升级、开关仍然是**一个插件**（`magpie plugin add/rm` 一条命令）。

代价是登录一次只能登一个站：令牌属于哪个站，就登到哪个 provider 上（见下）。

---

## 安装

从 npm 装（推荐，更新检查走 npm，不占 GitHub 限额）：

```powershell
magpie plugin add magpie-modelscope-hub@latest
```

从 GitHub 装（想看源码提交时用）：

```powershell
magpie plugin add github:BangShou1st/magpie-modelscope-hub
```

从本地目录装（改源码时用）：

```powershell
magpie plugin add "D:\magpie-plugin\magpie-modelscope-hub"
magpie plugin list          # 应能看到 ModelScope Hub，Provides 两个 provider
```

卸载：

```powershell
magpie plugin rm magpie-modelscope-hub
```

改完源码要重启 magpie（本地目录插件不走 `magpie plugin update`）。

## 登录

令牌在各自站点个人中心生成，形如 `ms-…`；**国内站的令牌在国际站无效，反之亦然**。

```powershell
# 国内站
magpie plugin login modelscope-cn

# 国际站
magpie plugin login modelscope-ai
```

两个站都要用就登两次、各放一个账号。同一个 provider 下可以放多个账号（多把
令牌轮询），每个账号的签到、余额各自独立。

---

## 它怎么工作

### 调用

`auth.loader` 把该账号的请求转发到本站的 API-Inference：

- 国内站 `https://api-inference.modelscope.cn/v1`
- 国际站 `https://api-inference.modelscope.ai/v1`

上游答案原样交回，只额外说明它对「登录」意味着什么：

| 状态 | 含义 | 对账号的处理 |
| --- | --- | --- |
| 401 | 令牌被这一站拒绝 | 标为需要重新登录（`signIn: expired`） |
| 402 | 魔粒用完 | 丢弃用量缓存，下一张卡立刻按「用完」停用 |
| 403 | 没有该模型权限 | 不算登录问题 |
| 429 | 网关限流 | 不算登录问题，退避交给 magpie |

### 模型目录

`provider.models` 每列一次就问一次厂商的 `/models`，按令牌缓存 30 分钟。但
`/v1/models` 只回 id：上下文多大、收不收图、是不是思考模型、能不能调、一次
扣多少魔粒，一个都没有。

这些字段全部放在仓库根目录的 **`catalog.json`** 里，由 `scripts/sync-catalog.mjs`
探测量出来，源码里没有第二份手写表。登录前或拉取失败时，兜底列表也只从
`catalog.json` 里取「确认可调」的那部分：

- 国内站 20 个（40 个条目里 20 个实测调不动，被滤掉）
- 国际站 24 个（没有 `modelscope.ai` 令牌，只有免费属性，状态一律 `unknown`）

### catalog.json 里每个字段怎么来的

| 字段 | 探测方式 | 花魔粒吗 |
| --- | --- | --- |
| id 列表 | `GET /v1/models` | 免费 |
| 收不收图（`modality`） | 模型页 `/api/v1/models/<id>` 的 `Data.Tasks` pipeline 标签，配合模型卡的 `ACCEPTS_VISION` | 免费 |
| 上下文（`ctx`） | 仓库 `config.json` 的 `max_position_embeddings` | 免费 |
| 真实上限（`ctxReal`） | 发一个超长请求，读报错 `Range of input length should be [1, 258048]`；被拒的请求不计费 | 免费 |
| 能不能调（`status`） | 一次 `max_tokens: 16` 的 chat | 约 1–2 魔粒/个 |
| 是不是思考模型（`reasoning`） | 同一次 chat 看 `reasoning_content` / `usage.completion_tokens_details.reasoning_tokens` | 0（复用上面那次） |
| 档位（`efforts`） | 故意传一个非法的 `reasoning_effort`，网关回 `must be one of: 'none','minimal',…` | 免费（400） |
| 魔粒倍率（`rate`） | 最小请求 + 当天账单 `SPEND_CONFIRM` 的 `model_tier` 变化 | 1 次调用 |

三条反直觉的实测结论，都是踩过的坑：

- **图片能力不能靠「发图试试」判断**。给纯文本的 `XingChen-AGI/Xing4.1-Preview`
  发一张 32×32 红图，它返回 200 并正常聊天，只是完全没看图——网关不校验、模型
  也不报错。只有 pipeline 标签和模型卡是可信的。
- **档位不要从模型卡正则里抠**。网关对非法值的 400 回复里就是该模型的合法枚举，
  每个模型还不一样：`Qwen3.8-Flash-Next` 是 7 档（没有 `off`），`Qwen4` 是 8 档。
- **`has no provider supported` 不等于模型不存在**。国内站 40 个条目里 9 个是
  这句、9 个是令牌没授权（401/403）、2 个 404、1 个 429，真正能调的只有 20 个。

### 怎么更新目录

```powershell
npm run sync                     # 两个站，7 天内测过的沿用，只补新的
npm run sync -- --fresh          # 全部重测（约 40 次调用）
npm run sync -- --cn --free      # 只拉免费属性，不花魔粒
node scripts/sync-catalog.mjs --only "Qwen/Qwen4-35B-A3B" --fresh   # 单测一条
```

每测完 3 个模型就落盘一次，中途 Ctrl-C 不会白花已经花掉的魔粒。国内站 40 条
全量大约 5 分钟。

目录里没有的新 id 不用等下一次 sync：`provider.models` 拉到未知 id 时只补拉免费
的两样（pipeline + `config.json`），10 分钟内不重复试，属性按默认值先列出来。

### 图片与多模态

`/v1/models` 同样给不了「收不收图」。在 magpie 里 `image: false` 不是「不知道」，
而是**明说「不支持」**：网关会把图片先描述成文字，视觉模型也用不上自家的眼睛。
所以 `modality` 分三种，sync 时按 pipeline 标签 + 模型卡判定：

| modality | 依据 | 声明 |
| --- | --- | --- |
| `vision` | pipeline `image-text-to-text`，或模型卡写 accepts images | 收图，出文本 |
| `text` | pipeline `text-generation` | 只说自己是文本模型，不硬写「不收图」 |
| `image` | pipeline `image-to-image`（Qwen-Image-Edit 两个） | 只收图、只出图；`output.text: false`，magpie 会把它从聊天列表摘掉，只在画图入口出现 |

目录里查不到的 id 一律当纯文本，不声明图片能力——将来上的视觉模型仍能收到图，
不会被本地网关先挡掉。

### 上下文窗口

`/v1/models` 不报窗口大小。窗口优先级是 **实测值 > 仓库声明值 > 128K**：

| 模型 | config 声明 | 实测 |
| --- | --- | --- |
| `Qwen/Qwen3.5-*` 全系 | 262144 | 258048（预留 4K） |
| `Qwen/Qwen3.8-*`、`Qwen4-35B-A3B` | 262144 / 1048576 | 983616 |
| `deepseek-ai/DeepSeek-V4-Pro-0813` | 1048576 | 1000000 |
| `MiniMax/MiniMax-M1-80k` | 10240000（外推位置） | 81920（按名字） |

差几千不重要，差一个量级很重要：dsh 按「窗口 − 72K」当压缩阈值，把 1M 的模型
报成 128K，一条 66K 的对话就会「压缩失败、切不过去」。

两条例外：`ctx <= 131072` 的模型不实测（config 一直准，而 SQL 类小模型吃十几万
字符的探针要跑好几分钟）；名字里带 `-80k` 这类写法时以名字为准，因为 config
往往填的是外推位置。

输出上限没有按模型的可靠来源，统一 8192。

### 推理强度

`/v1/models` 给不了「是不是思考模型」「支持哪几档」。两个都只信实测：

- `reasoning`：那次探活 chat 的响应里出现 `reasoning_content`，或 usage 里
  `reasoning_tokens > 0`
- `efforts`：传 `reasoning_effort: "__probe__"`，网关 400 回
  `'reasoning_effort' must be one of: 'none', 'off', …`，照单全收

档位用 OpenCode 的写法 `{ <档位>: { reasoningEffort: <档位> } }`，由
`@ai-sdk/openai-compatible` 发成请求体的 `reasoning_effort`。没有枚举、模型卡也
没写的 id 一律不猜：`variants` 留空、`reasoning` 不写 true。一个填了档位但上游
不认的变体，会让用户选「high」而实际仍是默认档——比没有更糟。

国内站 20 个可用模型里，9 个标了思考，8 个有档位。

### 每个模型消耗多少魔粒（倍率）

官方只给三档价：轻量 0.5、主流 1、旗舰 2 魔粒/次，但**没有「哪个模型属于哪档」
的接口**。`/v1/models` 只回 id；模型详情 API 里没有价格、`magicube` 或 `tier`
字段；模型页上那句「预计消耗魔粒」是前端算的。所以这张表也是实测出来的：

1. 对每个模型打一次 `max_tokens: 1` 的最小请求
2. 读当天账单，看 `SPEND_CONFIRM` 里哪个 `model_tier` 的 `count` 加了 1
3. 加的 `total_amount / count` 就是单价

2026-11-19 对国内站逐个测过（`_probe/rate-sweep.mjs`），结果写在 `catalog.json`
的 `rate` 字段里，交给 magpie：

| 单价 | 模型 |
| --- | --- |
| 0.5 魔粒/次 | `nex-agi/Nex-N2.5-mini` |
| 1 魔粒/次 | `MiniMax/MiniMax-M1-80k`、`mistralai/Mistral-Large-Instruct-2407`、`nex-agi/Nex-N2.5-Pro`、`opencompass/CompassJudger-1-32B-Instruct`、`Qwen/Qwen3.5-122B-A10B`、`Qwen/Qwen3.5-27B`、`Qwen/Qwen3.5-35B-A3B`、`Qwen/Qwen3.8-27B`、`Qwen/Qwen3.8-Flash-Next`、`Shanghai_AI_Laboratory/Intern-S2-Preview`、`XGenerationLab/XiYanSQL-QwenCoder-32B-2412 / 2504` |
| 2 魔粒/次 | `deepseek-ai/DeepSeek-V4-Pro-0813`、`deepseek-ai/DeepSeek-V4.1-Flash-1017`、`Qwen/Qwen3.5-397B-A17B`、`ZhipuAI/GLM-5.2` |

返回「has no provider supported」或 401 的模型测不到，就不给 `rate`——没数不猜。
新上架、还没测过的模型也不显示倍率，不是「免费」。国际站按 USD 计价、字段对不上，
那边不写倍率。

magpie 的模型选择器会把它画成 `2×` 这样的小标签，和 WorkBuddy 的 `credits`
倍率是同一个字段（`internal/plugin/providers.go` 的 `Rate`）。

### 一次请求花了多少魔粒？

逐笔归因厂商仍然不给：响应里只有 token 用量，账单只有按 (天, 档位) 聚合的
`SPEND_CONFIRM` 行。但按次计费、单价已知，所以插件自己把这一笔的魔粒补进响应的
`usage.credit`——magpie 的用量账本本来就收这个字段（WorkBuddy 的 `credit` 同一个
位置，`internal/usage/ledger.go`）：

- 非流式：直接改写响应 JSON 的 `usage`
- 流式：给请求补 `stream_options.include_usage`，再改最后那块 usage
- 只写 2xx：4xx/5xx 不扣魔粒；没实测过单价的模型留空，不猜

这样 `magpie usage --csv` 的 `credits` 列、GUI 的用量页都能逐条看到
「这一笔 2 魔粒」，并按模型汇总。2026-11-19 实测：网关走 `Qwen/Qwen3.8-27B`
一条记 `credits=1`，走 `DeepSeek-V4.1-Flash-1017` 记 `credits=2`。

这张卡上的「今天花了 5 魔粒 · 3 次（旗舰 2×2、标准 1×1）」仍来自厂商账单，
是实际扣款；逐条 credits 是按单价算的，两者对得上，但并发取消的请求可能只出现在
账单里、没有逐条记录。

### 用量卡

两个锚点各按自己的时钟刷新，两次读之间用插件亲眼看见的调用做估算：

- 余额：每 30 分钟读一次；估算花掉锚点的 80%，或剩不到 4 魔粒（两次旗舰调用）时提前读
- 当日账单：翻日时读；估算把当日发放花完时读，但最多 5 分钟一次

估算每笔按旗舰档 2 魔粒算，只会高估消耗、不会高估余额 —— 最坏是提前问一次厂商，
不会出现「以为还有、实际已见底」把账号误停到第二天。

卡片三行：

- **今日发放**（`aside`，只展示）：今日到账 / 已花
- **长期魔粒**（`aside`，只展示）：expire_days > 1 的一次性奖励
- **合计**（参与路由）：`limit = 余额 + 今日已花`，即这笔钱真实的总额；余额归零时
  `used:100` + 下一个北京时间 00:35 的 `resetsAt`，magpie 停用到那时，签到到账后自动恢复

余额没有可分母的配额时（账单读不到、或今天只有长期池），画成钱包窗口
（`balance`，无百分比），路由按余额称重。

### 签到

ModelScope 没有签到接口。`GET /api/v1/users/login/info` 本身就是一次网页登录，
服务端把它算作当天签到并发放（`daily_active` 200 + 绑定阿里云 50），一天一次。
所以流程是：

1. 先读当日账单 —— 已有发放行 → `done`（不是虚假的 `claimed`）
2. 没有 → 用网页会话（`Cookie: m_session_id=<token>`）碰一次 `login/info`
3. 再读账单核对 → 有新增发放行 → `claimed`（带上到账魔粒数）
4. 账本读得到但今天没有发放行 → `inactive`（"登录已触达，但今天没有到账记录"）
5. 账本压根读不到 → `failed`（宿主半小时后重试）

magpie 自己按「每个账号每个北京日一次、失败半小时后重问」调度，插件不加节流，
也不处理验证码（遇到风控 403 会说清楚，不会假称签到成功）。

### 账号名

`api` 类型的登录只有一把 key，magpie 默认显示成 `API key …a1b2`。读到站点用户名
后用 `client.auth.set` 写回账号：优先官方 `/openapi/v1/users/me`（Bearer，无副作用），
它答不出时才碰 `login/info`（那个接口会顺带签到，不能当普通查询用）。

---

## 与上游两个插件的差别

| | msmoli | ms-ai | 本插件 |
| --- | --- | --- | --- |
| 国内站调用模型 | ❌（说聊天交给内置 `modelscope` 预设） | ❌ | ✅ |
| 国际站调用模型 | ❌ | ✅ | ✅ |
| 国内站签到 / 余额 | ✅ | ❌ | ✅ |
| 国际站签到 / 余额 | ✅ | ✅ | ✅ |
| 签到时段窗口（默认 08:30–10:00 才领） | ✅ 配置文件可调 | ❌ | ❌ 交给 magpie 的 CheckinAt |
| 连签天数 streak | ✅ | ❌ | ❌ |
| 体积 | 4354 行（大量脱敏/探测加固） | 1070 行 | 约 900 行 |

脱敏那套（令牌回声、代理页面、乱码截断等）本插件没有搬：它服务的是「卡片和
日志里不出现令牌」。本插件的报错只带 HTTP 状态和厂商消息，不拼 token 原文，
所以那套机器在这里没有用武之地。

## 选项

没有插件级开关。站点地址与 API 地址可以用环境变量盖掉（测试或自建网关）：

| 环境变量 | 作用 |
| --- | --- |
| `MODELSCOPE_CN_API_BASE` | 国内站 API-Inference 地址 |
| `MODELSCOPE_CN_SITE_URL` | 国内站网页接口地址 |
| `MODELSCOPE_AI_API_BASE` | 国际站 API-Inference 地址 |
| `MODELSCOPE_AI_SITE_URL` | 国际站网页接口地址 |

## 测试

```powershell
cd D:\magpie-plugin\magpie-modelscope-hub
node --test
```

28 个用例：26 个单元（北京时间换算、账单汇总与额度分桶、用量卡三种形态、目录状态
映射、窗口优先级、档位顺序、倍率只认国内站、兜底只收可调、两个 provider 的钩子
形状）+ 1 个目录完整性检查（仓库里那份 `catalog.json` 每条都有状态、窗口、能力，
不会因为改坏了 JSON 让插件静默降级）+ 2 个端到端
（起一个本地假站点，跑通「签到 → 到账 → 用量卡 → 模型列表」和「401 标记过期」
两条链路，不联外网、不碰真令牌）。

## 从上游插件切换过来

`magpie-plugin-msmoli` 可以与本插件并存，但两边都会去签同一个账号：

```powershell
magpie plugin rm magpie-plugin-msmoli     # 或先留着，等新插件登录验证完再删
magpie plugin login modelscope-cn         # 用同一把 ms- 令牌登一次
```

本插件的账号和上游不共享：`plugin-auth.json` 里的登录按 provider id 存，
`msmoli` 的登录不会自动变成 `modelscope-cn` 的。令牌是同一个，重新登一次即可。

## 故障排查

| 现象 | 原因 |
| --- | --- |
| 卡片显示「令牌失效，或不是国际站 modelscope.ai 的令牌」 | 令牌登错了站：国内站令牌要登 `modelscope-cn` |
| 卡片只有「合计 230 可用」，没有今日发放 | 账单读不到（403 风控 / 网络），余额是好的 |
| 签到报「被魔搭风控拒绝（HTTP 403）」 | 站点风控；`failed` 会半小时后重试，别频繁手动点 |
| 模型列表比预期少 | `catalog.json` 缺失或没同步过：跑一次 `npm run sync`；国际站没令牌时只有免费属性，调不动的条目也会先列出来 |

## 不做的事

- 不自动注册账号、不绕过验证码、不破解风控
- 不读取或修改其他插件的凭据
- 不把 `/v1/models` 的条目当成「一定能调用」的证明（国际站那份黑名单就是实测出来的反例）
