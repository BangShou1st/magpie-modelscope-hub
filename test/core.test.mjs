import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { CN, canonicalModelId, isAutoAlias } from "../src/sites.mjs"
import { beijingDay, bucketize, nextBeijingReset, summarize, vendorTime } from "../src/net.mjs"
import { usageCard } from "../src/usage.mjs"
import { fallbackEntries, modelEntry, publicModelId } from "../src/models.mjs"
import { _setCatalog, displayName, entryOf, listedInCatalog, loadCatalog, rateOf, statusFromValue } from "../src/catalog.mjs"
import { _resetLearned, _setLearnedPath, applyLearned, isTested, loadLearned, needsProbe, rememberLearned } from "../src/learned.mjs"
import { rateFromTiers } from "../src/rates.mjs"
import { effortsFrom, effortsFromError } from "../src/efforts.mjs"
import { ModelScopeAiPlugin, ModelScopeCnPlugin, _internal } from "../index.mjs"

process.env.MAGPIE_MODELSCOPE_LEARNED = "off"

const DAY = "2026-11-18"

function row(over = {}) {
  return { type: "EARN", rule_key: "daily_active", gmt_created: DAY, total_amount: 200, ...over }
}

// 目录测试用一份注入的假数据：真目录会随厂商上架下架变化，拿它断言
// 具体 id 的存活，测试会在模型下架那天莫名其妙地红。
function useCatalog(models, providerId = "modelscope-cn") {
  _setCatalog({ updated: "2026-12-04", sites: { [providerId]: { models } } })
}

test("vendorTime 按北京时间解析，不按本机时区", () => {
  assert.equal(vendorTime("2026-11-18 09:00:00"), "2026-11-18T01:00:00.000Z")
  assert.equal(vendorTime("2026-11-18T09:00"), "2026-11-18T01:00:00.000Z")
  assert.equal(vendorTime(""), "")
  assert.equal(vendorTime("not a time"), "")
})

test("beijingDay 跟着北京时间翻日", () => {
  // 2026-11-17 16:30Z 已经是北京时间 18 日 00:30
  assert.equal(beijingDay(Date.parse("2026-11-17T16:30:00Z")), "2026-11-18")
  assert.equal(beijingDay(Date.parse("2026-11-17T15:30:00Z")), "2026-11-17")
})

test("nextBeijingReset 落在下一个北京时间 00:35", () => {
  const at = Date.parse("2026-11-17T16:30:00Z") // 北京 18 日 00:30，已过 00:35 吗？没有
  const reset = Date.parse(nextBeijingReset(at))
  assert.equal(new Date(reset + 8 * 3600e3).toISOString().slice(11, 16), "00:35")
  assert.ok(reset > at)
})

test("summarize 只把当日行算进卡片，并把签到发放和普通奖励分开", () => {
  const rows = [
    row({ total_amount: 200, expire_days: 1, expire_at: "2026-11-19 00:10:00" }),
    row({ rule_key: "aliyun_bindlogin", total_amount: 50, expire_days: 1, expire_at: "2026-11-19 00:20:00" }),
    row({ rule_key: "invite", total_amount: 30, expire_days: 90, expire_at: "2027-02-01 00:00:00" }),
    { type: "SPEND_CONFIRM", gmt_created: DAY, total_amount: 4, count: 2, model_tier: "ultra" },
    { type: "SPEND_CONFIRM", gmt_created: DAY, total_amount: 1, count: 1, model_tier: "standard" },
    { type: "EXPIRE", gmt_created: DAY, total_amount: 10 },
    row({ gmt_created: "2026-11-17", total_amount: 999 }),
  ]
  const s = summarize(rows, DAY)
  assert.equal(s.found, true)
  assert.equal(s.credit, 250)
  assert.equal(s.earned, 280)
  assert.equal(s.spent, 5)
  assert.equal(s.calls, 3)
  assert.deepEqual(s.tiers.ultra, { amount: 4, count: 2 })
  assert.deepEqual(s.tiers.standard, { amount: 1, count: 1 })
  assert.equal(s.dailyGranted, 250)
  assert.equal(s.longGranted, 30)
  assert.equal(s.dailyExpiresAt, "2026-11-18T16:10:00.000Z")
  assert.equal(s.reset, "2026-11-18T16:10:00.000Z")
  assert.equal(s.dailyExpired, 10)
})

test("bucketize 在没有 expire_days 的老数据上靠规则名认当日发放", () => {
  const b = bucketize([row({ rule_key: "daily_active", total_amount: 200 })], DAY)
  assert.equal(b.dailyGranted, 200)
  const b2 = bucketize([row({ rule_key: "some_event", total_amount: 60 })], DAY)
  assert.equal(b2.dailyGranted, 0)
  assert.equal(b2.longGranted, 60)
})

test("usageCard 的合计窗口是一张钱包：余额多少就写多少", () => {
  const ledger = { ...summarize([row({ total_amount: 250, expire_days: 1 })], DAY) }
  const card = usageCard(100, ledger.earned, 50, ledger, 25)
  const total = card.windows.find((w) => w.name === "合计")
  // 之前这里是「已用 50 / 总额 150」，卡片画成「0 / 150 · 已用 0%」，
  // 明明有 100 可用却看着像没有。钱包窗口只报余额，不画进度条。
  assert.equal(total.balance, 100)
  assert.equal(total.used, undefined)
  assert.equal(total.limit, undefined)
  assert.equal(card.balance, "100")
  // 今日发放只展示，不参与路由
  const dayWindow = card.windows.find((w) => w.name === "今日发放")
  assert.equal(dayWindow.aside, true)
  assert.equal(dayWindow.limit, 250)
  assert.equal(dayWindow.used, 20)
  // 00:35 是签到调度余量，不是厂商到期时间；今日窗口不再把它写成 resetsAt
  assert.equal(dayWindow.resetsAt, undefined)
})

test("长期魔粒按剩余余额展示历史长期批次，今日窗口不冒充刷新时间", () => {
  const ledger = summarize([row({ total_amount: 250, expire_days: 1, expire_at: "2027-01-02 00:00:46" })], DAY)
  // 今日发 250、已花 50 → 今日剩 200；总可用 230，其中 30 是历史长期余额
  const card = usageCard(230, ledger.earned, 50, ledger, 25)
  const long = card.windows.find((w) => w.name === "长期魔粒")
  assert.ok(long)
  assert.equal(long.balance, 30)
  assert.equal(long.aside, true)
  const dayWindow = card.windows.find((w) => w.name === "今日发放")
  assert.equal(dayWindow.resetsAt, undefined)
  const total = card.windows.find((w) => w.name === "合计")
  assert.equal(total.balance, 230)
  assert.equal(total.runsOutAt, "2027-01-01T16:00:46.000Z")
})

test("今日发放窗口把已花和档位单价说清楚", () => {
  const ledger = summarize(
    [
      row({ total_amount: 250, expire_days: 1 }),
      { type: "SPEND_CONFIRM", gmt_created: DAY, total_amount: 4, count: 2, model_tier: "ultra" },
      { type: "SPEND_CONFIRM", gmt_created: DAY, total_amount: 1, count: 1, model_tier: "standard" },
    ],
    DAY,
  )
  const card = usageCard(245, ledger.earned, 5, ledger, 3)
  const w = card.windows.find((x) => x.name === "今日发放")
  assert.match(w.display, /已花 5/)
  assert.match(w.display, /3 次/)
  assert.match(w.display, /旗舰 2×2/)
  assert.match(w.display, /标准 1×1/)
})

test("usageCard 没有当日发放时画成钱包窗口，不编造百分比", () => {
  const card = usageCard(230, 0, 0, undefined, 0)
  assert.equal(card.windows.length, 1)
  assert.equal(card.windows[0].name, "合计")
  assert.equal(card.windows[0].balance, 230)
  assert.equal(card.windows[0].used, undefined)
})

test("usageCard 余额归零且今天没发东西时，给出到下一次发放的停用窗口", () => {
  const card = usageCard(0, 0, 0, undefined, 0)
  assert.equal(card.windows[0].used, 100)
  assert.equal(card.windows[0].span, 86400)
  assert.ok(Date.parse(card.windows[0].resetsAt) > Date.now())
})

test("usageCard 当日有发放但余额归零时，合计报已用 100% 并给下次重置", () => {
  const ledger = { ...summarize([row({ total_amount: 250, expire_days: 1 })], DAY) }
  const card = usageCard(0, ledger.earned, 250, ledger, 25)
  const total = card.windows.find((w) => w.name === "合计")
  // 空钱包没有百分比，路由组页面只会按「已用百分比」汇总——不补这一笔
  // 会把「合计」画成「剩余 100%」。这里明确 used:100，amount/limit 是
  // 真实花销与「花销 + 余额」的总量，resetsAt 指向下一次发放。
  assert.equal(total.used, 100)
  assert.equal(total.amount, 250)
  assert.equal(total.limit, 250)
  assert.equal(total.balance, undefined)
  assert.equal(total.span, 0)
  assert.ok(Date.parse(total.resetsAt) > Date.now())
})

test("displayName 把厂商 id 读成人看的名字", () => {
  assert.equal(displayName("deepseek-ai/DeepSeek-V4.1-Flash-1017"), "DeepSeek V4.1 Flash 1017")
  assert.equal(displayName("Qwen/Qwen3-Coder-30B-A3B-Instruct"), "Qwen3 Coder 30B A3B Instruct")
})

test("modelEntry 只显示模型名，公开 id 取尾段，完整上游 id 放在 api.id", () => {
  useCatalog({ "Qwen/Qwen4-35B-A3B": { name: "Qwen4 35B A3B", status: "ok" } })
  const qwen = modelEntry(CN, "Qwen/Qwen4-35B-A3B")
  assert.equal(qwen.name, "Qwen4 35B A3B")
  assert.equal(qwen.id, "Qwen4-35B-A3B")
  assert.equal(qwen.api.id, "Qwen/Qwen4-35B-A3B")

  // 新模型不在目录里：同样只显示模型名，不带厂商前缀，也不再补原始 id
  const fresh = modelEntry(CN, "deepseek-ai/DeepSeek-V4.1-Flash-1214")
  assert.equal(fresh.name, "DeepSeek V4.1 Flash 1214")
  assert.equal(fresh.id, "DeepSeek-V4.1-Flash-1214")
  assert.equal(fresh.api.id, "deepseek-ai/DeepSeek-V4.1-Flash-1214")

  // Magpie 的 rawId 检查按公开 id 算：名字要包含公开 id 的全部字母数字
  const idKey = (v) => String(v || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")
  for (const id of ["Qwen/Qwen4-35B-A3B", "new-vendor/Some-New-Model", "deepseek-ai/DeepSeek-V4.1-Flash-1214"]) {
    const entry = modelEntry(CN, id)
    assert.equal(entry.id, publicModelId(id))
    assert.ok(idKey(entry.name).includes(idKey(entry.id)), `${entry.name} 缺少 ${entry.id}`)
    assert.equal(entry.name.includes(" · "), false)
  }
})

test(":auto 是 API-Provider 别名，不算独立模型；公开 id 与显示名去掉后缀，目录仍按原 id 查", () => {
  assert.equal(isAutoAlias("deepseek-ai/DeepSeek-V4.1-Flash-1214:auto"), true)
  assert.equal(isAutoAlias("deepseek-ai/DeepSeek-V4.1-Flash-1214"), false)
  assert.equal(canonicalModelId("x/y:auto"), "x/y")
  useCatalog({ "Qwen/Qwen4-35B-A3B": { name: "Qwen4 35B A3B", status: "ok", reasoning: true } })
  const entry = modelEntry(CN, "Qwen/Qwen4-35B-A3B:auto")
  assert.equal(entry.id, "Qwen4-35B-A3B")
  assert.equal(entry.name, "Qwen4 35B A3B")
  assert.equal(entry.api.id, "Qwen/Qwen4-35B-A3B:auto")
  assert.equal(entry.capabilities.reasoning, true)
  assert.equal(entryOf("modelscope-cn", "Qwen/Qwen4-35B-A3B:auto").status, "ok")
  assert.equal(listedInCatalog("modelscope-cn", "Qwen/Qwen4-35B-A3B:auto"), true)
  assert.equal(displayName("Qwen/Qwen4-35B-A3B:auto"), "Qwen4 35B A3B")
})

test("modelEntry 是完整形态：能力、限额、发布日都在", () => {
  useCatalog({
    "deepseek-ai/DeepSeek-V4.1-Flash-1017": {
      name: "DeepSeek V4.1 Flash 1017",
      modality: "vision",
      ctxReal: 1048576,
      reasoning: true,
      status: "ok",
    },
  })
  const entry = modelEntry(CN, "deepseek-ai/DeepSeek-V4.1-Flash-1017", 1780000000)
  assert.equal(entry.providerID, "modelscope-cn")
  // 1048576（1 MiB）规整为十进制 1M，Magpie 的 1M 徽章才统一显示 "1M" 而不是 "1.0M"
  assert.equal(entry.limit.context, 1000000)
  assert.equal(entry.capabilities.reasoning, true)
  assert.equal(entry.capabilities.input.image, true)
  assert.equal(entry.capabilities.toolcall, true)
  assert.equal(entry.release_date.length, 10)
  assert.equal(entry.api.npm, "@ai-sdk/openai-compatible")
  assert.equal(entry.cost.input, 0)
})

test("目录状态决定 magpie 的 status：只有模型本身没了才摘掉", () => {
  assert.equal(statusFromValue("ok"), "active")
  // 429 只是这一刻挤爆，不是没了
  assert.equal(statusFromValue("limited"), "active")
  // 没测过（没令牌）不假装是死的
  assert.equal(statusFromValue("unknown"), "active")
  // 账号层：这把令牌被拒、或没绑阿里云。换账号就能用，不能从列表里摘掉。
  assert.equal(statusFromValue("blocked"), "active")
  assert.equal(statusFromValue("denied"), "active")
  // 模型本身没了 / 上游没部署
  assert.equal(statusFromValue("gone"), "deprecated")
  assert.equal(statusFromValue("unsupported"), "deprecated")
  // 老目录里没有 status 字段
  assert.equal(statusFromValue(undefined), "active")
})

test("modelEntry 只把模型本身的消失标成 deprecated", () => {
  useCatalog({
    "dead/one": { status: "unsupported" },
    "dead/two": { status: "blocked" },
    "dead/three": { status: "gone" },
    "live/one": { status: "ok" },
    "busy/one": { status: "limited" },
  })
  assert.equal(modelEntry(CN, "dead/one").status, "deprecated")
  assert.equal(modelEntry(CN, "dead/two").status, "active")
  assert.equal(modelEntry(CN, "dead/three").status, "deprecated")
  assert.equal(modelEntry(CN, "live/one").status, "active")
  assert.equal(modelEntry(CN, "busy/one").status, "active")
  // 目录里压根没有的 id 不预设成死的
  assert.equal(modelEntry(CN, "brand/new").status, "active")
})

test("图片能力按目录里的 modality：视觉收图、画图模型不产出文本", () => {
  useCatalog({
    "vision/one": { modality: "vision" },
    "text/one": { modality: "text" },
    "image/one": { modality: "image" },
  })
  const v = modelEntry(CN, "vision/one")
  assert.equal(v.capabilities.input.image, true)
  assert.equal(v.capabilities.attachment, true)
  assert.equal(v.capabilities.output.text, true)
  // 纯文本不硬写 image:false（那是「明确不收图」），只说自己是文本模型
  const t = modelEntry(CN, "text/one")
  assert.equal(t.capabilities.input.image, undefined)
  assert.equal(t.capabilities.attachment, false)
  // 画图模型不是聊天模型：不产出文本，交给画图入口
  const i = modelEntry(CN, "image/one")
  assert.equal(i.capabilities.output.text, false)
  assert.equal(i.capabilities.output.image, true)
})

test("窗口按实测值优先于仓库声明值，两个都没有才回落 128K；整百万附近统一成 1M 显示", () => {
  useCatalog({
    "a/real": { ctx: 262144, ctxReal: 258048 },
    "b/declared": { ctx: 1048576 },
    "c/none": {},
    "d/real": { ctx: 1048576, ctxReal: 1000000 },
    "e/almost": { ctxReal: 983616 },
  })
  assert.equal(modelEntry(CN, "a/real").limit.context, 258048)
  assert.equal(modelEntry(CN, "b/declared").limit.context, 1000000)
  assert.equal(modelEntry(CN, "c/none").limit.context, 128000)
  assert.equal(modelEntry(CN, "d/real").limit.context, 1000000)
  assert.equal(modelEntry(CN, "e/almost").limit.context, 1000000)
})

test("推理强度只来自目录里实测通过的档位，顺序从弱到强", () => {
  useCatalog({
    "think/off": { reasoning: true, efforts: ["off", "low", "high", "xhigh"] },
    "think/switch": { reasoning: true },
    "plain/one": { reasoning: false },
  })
  const q = modelEntry(CN, "think/off")
  assert.equal(q.capabilities.reasoning, true)
  assert.deepEqual(Object.keys(q.variants), ["off", "low", "high", "xhigh"])
  assert.deepEqual(q.variants.high, { reasoningEffort: "high" })
  // 开关型思考没有分档：空对象表示「这个模型没有分档」，不是「还没做」
  assert.deepEqual(modelEntry(CN, "think/switch").variants, {})
  assert.equal(modelEntry(CN, "plain/one").capabilities.reasoning, false)
})

test("魔粒倍率只认国内站、只写实测过的", () => {
  useCatalog({ "a/two": { rate: 2 }, "a/half": { rate: 0.5 }, "a/none": {} })
  assert.equal(rateOf(CN, "a/two"), 2)
  assert.equal(rateOf(CN, "a/half"), 0.5)
  assert.equal(rateOf(CN, "a/none"), undefined)
  assert.equal(modelEntry(CN, "a/two").rate, 2)
  assert.equal(modelEntry(CN, "a/none").rate, undefined)
  // 魔粒倍率只对国内站有意义，别的 provider id 一律不给
  useCatalog({ "a/two": { rate: 2 } }, "modelscope-ai")
  assert.equal(rateOf({ id: "modelscope-ai" }, "a/two"), undefined)
})

test("rateFromTiers 只在一个档位变化时给单价", () => {
  const before = {
    standard: { count: 10, amount: 10 },
    ultra: { count: 2, amount: 4 },
  }
  assert.deepEqual(
    rateFromTiers(before, { standard: { count: 11, amount: 11 }, ultra: { count: 2, amount: 4 } }),
    { tier: "standard", rate: 1, count: 1, amount: 1 },
  )
  // 两个档位一起动：可能有别的模型并发调用，归因不了就不猜
  assert.equal(
    rateFromTiers(before, { standard: { count: 11, amount: 11 }, ultra: { count: 3, amount: 6 } }),
    null,
  )
  // 没有变化
  assert.equal(rateFromTiers(before, before), null)
})

test("effortsFrom 从模型卡里按固定顺序读档位", () => {
  assert.deepEqual(effortsFrom("supports `reasoning_effort`: `high`, `off`, `low`"), ["off", "low", "high"])
  assert.deepEqual(effortsFrom("no effort here"), [])
})

test("effortsFromError 读网关 400 的档位枚举，顺序固定", () => {
  assert.deepEqual(
    effortsFromError("reasoning_effort must be one of: 'high', 'none', 'off', 'low'"),
    ["off", "none", "low", "high"],
  )
  assert.deepEqual(effortsFromError("some other 400"), [])
})

test("effortsFromError 认各家 400 文案（DeepSeek / 星尘 / pydantic / MiniMax），ultra 不收", () => {
  // DeepSeek / Qwen：must be one of: 'none', … 'ultra' —— ultra 是 Magpie 的 Codex 专用档，折成 max 发，不列
  assert.deepEqual(
    effortsFromError("'reasoning_effort' must be one of: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'"),
    ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  )
  // 星尘 aipaas：message 是嵌套 JSON 字符串，reasoning_effort仅支持"none"/.../"xhigh"
  assert.deepEqual(
    effortsFromError('{"path":"/aipaas/lm/api/plan/v1/chat/completions","message":"reasoning_effort仅支持\\"none\\"/\\"minimal\\"/\\"low\\"/\\"medium\\"/\\"high\\"/\\"max\\"/\\"xhigh\\"","httpStatus":400}'),
    ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  )
  // 星尘 pydantic：Input should be 'none', … or 'max'
  assert.deepEqual(
    effortsFromError(`1 validation error:\n  {'type': 'literal_error', 'loc': 'body.reasoning_effort', 'msg': "Input should be 'none', 'minimal', 'low', 'medium', 'high', 'xhigh' or 'max'", 'input': '__probe__'}`),
    ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  )
  // MiniMax：(allowed: low, medium, high, xhigh, max)
  assert.deepEqual(
    effortsFromError('invalid params, invalid reasoning_effort: "__probe__" (allowed: low, medium, high, xhigh, max) (2013)'),
    ["low", "medium", "high", "xhigh", "max"],
  )
})

test("effortsFrom 模型卡兜底也不收 ultra", () => {
  assert.deepEqual(effortsFrom("supports `reasoning_effort`: `high`, `ultra`, `off`"), ["off", "high"])
})

test("learned 缓存只补 catalog 的空字段，不覆盖 sync 的结论", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-learned-"))
  t.after(() => {
    _resetLearned()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  _setLearnedPath(path.join(dir, "learned.json"))
  rememberLearned("modelscope-cn", "new/one", { status: "ok", ctx: 262144, rate: 1, testedAt: 123 })
  rememberLearned("modelscope-cn", "old/one", { ctx: 999, rate: 2 })

  const catalog = {
    sites: { "modelscope-cn": { models: { "old/one": { status: "ok", ctx: 128000 } } } },
  }
  applyLearned(catalog)
  const models = catalog.sites["modelscope-cn"].models
  assert.equal(models["new/one"].ctx, 262144)
  assert.equal(models["new/one"].rate, 1)
  assert.equal(models["old/one"].ctx, 128000) // catalog 的声明窗口优先
  assert.equal(models["old/one"].rate, 2) // 缺的字段由 learned 补
  assert.equal(isTested("modelscope-cn", "new/one"), true)
  assert.equal(isTested("modelscope-cn", "old/one"), false)
})

test("learned 老数据迁移：只有真正测到过的才补永久标记，计时字段全部丢掉", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-learned-legacy-"))
  const file = path.join(dir, "learned.json")
  fs.writeFileSync(file, JSON.stringify({
    sites: {
      "modelscope-cn": {
        models: {
          "new/ok": { status: "ok", rate: 1, rateTried: 111, checked: "2026-12-15" },
          "new/limited": { status: "limited", checked: "2026-12-16" },
          "new/rate-only": { rateTried: 222 },
          "new/tested": { status: "ok", testedAt: 333 },
        },
      },
    },
  }))
  t.after(() => {
    _resetLearned()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  _setLearnedPath(file)
  const loaded = loadLearned()
  const models = loaded.sites["modelscope-cn"].models
  assert.equal(isTested("modelscope-cn", "new/ok"), true)
  assert.equal(isTested("modelscope-cn", "new/tested"), true)
  // 429 和只写了 rateTried 的旧记录没真正测到，不算测过，也不保留过期字段
  assert.equal(isTested("modelscope-cn", "new/limited"), false)
  assert.equal(isTested("modelscope-cn", "new/rate-only"), false)
  assert.equal(models["new/limited"], undefined)
  assert.equal(models["new/rate-only"], undefined)
  for (const patch of Object.values(models)) {
    assert.equal("rateTried" in patch, false)
    assert.equal("checked" in patch, false)
  }
  // 加载时顺手把旧格式写回磁盘，避免文件里一直留着过期字段
  const disk = JSON.parse(fs.readFileSync(file, "utf8"))
  const saved = disk.sites["modelscope-cn"].models
  assert.deepEqual(Object.keys(saved).sort(), ["new/ok", "new/tested"])
  assert.equal(typeof saved["new/ok"].testedAt, "number")
  assert.equal("rateTried" in saved["new/ok"], false)
  assert.equal("checked" in saved["new/ok"], false)
})

test("learned 迁移：旧 :auto 别名记录并回原模型 id，不再留别名键", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-learned-auto-"))
  const file = path.join(dir, "learned.json")
  fs.writeFileSync(file, JSON.stringify({
    sites: {
      "modelscope-cn": {
        models: {
          "x/base": { status: "ok", ctx: 262144, testedAt: 100 },
          "x/base:auto": { status: "ok", reasoning: true, efforts: ["low", "high"], testedAt: 200, probeV: 2 },
          "x/only:auto": { status: "ok", reasoning: true, testedAt: 300, probeV: 2 },
        },
      },
    },
  }))
  t.after(() => {
    _resetLearned()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  _setLearnedPath(file)
  const models = loadLearned().sites["modelscope-cn"].models
  assert.deepEqual(Object.keys(models).sort(), ["x/base", "x/only"])
  // 原 id 自己的字段优先，别名记录只补缺的字段
  assert.equal(models["x/base"].ctx, 262144)
  assert.equal(models["x/base"].testedAt, 100)
  assert.equal(models["x/base"].reasoning, true)
  assert.deepEqual(models["x/base"].efforts, ["low", "high"])
  assert.equal(models["x/base"].probeV, 2)
  assert.equal(models["x/only"].reasoning, true)
  const disk = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.deepEqual(Object.keys(disk.sites["modelscope-cn"].models).sort(), ["x/base", "x/only"])
})

test("needsProbe：没有 probeV 的旧结论要重测，当前版本 probeV 的不再探", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-learned-probe-"))
  t.after(() => {
    _resetLearned()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  _setLearnedPath(path.join(dir, "learned.json"))
  rememberLearned("modelscope-cn", "new/none", { status: "ok", testedAt: 111 })
  rememberLearned("modelscope-cn", "new/v1", { status: "ok", testedAt: 111, probeV: 1 })
  rememberLearned("modelscope-cn", "new/v2", { status: "ok", testedAt: 111, probeV: 2 })
  assert.equal(needsProbe("modelscope-cn", "new/unknown"), true)
  assert.equal(needsProbe("modelscope-cn", "new/none"), true)
  assert.equal(needsProbe("modelscope-cn", "new/v1"), true)
  assert.equal(needsProbe("modelscope-cn", "new/v2"), false)
  // probeV 要落盘（不然重启后又当成旧记录重测）
  _resetLearned()
  _setLearnedPath(path.join(dir, "learned.json"))
  assert.equal(loadLearned().sites["modelscope-cn"].models["new/v2"].probeV, 2)
})

test("listedInCatalog 只认 catalog.json 原本的 id，learned 补进来的不算", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-learned-listed-"))
  t.after(() => {
    _resetLearned()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  _setLearnedPath(path.join(dir, "learned.json"))
  useCatalog({ "a/in": { status: "ok" } })
  rememberLearned("modelscope-cn", "a/new", { status: "ok", testedAt: 123 })
  applyLearned(loadCatalog())
  assert.equal(listedInCatalog("modelscope-cn", "a/in"), true)
  assert.equal(listedInCatalog("modelscope-cn", "a/new"), false)
})

test("兜底列表只收可调的，死模型不进选择器；公开 id 取尾段且不撞键", () => {
  useCatalog({
    "live/one": { status: "ok" },
    "busy/two": { status: "limited" },
    "dead/gone": { status: "gone" },
    "dead/denied": { status: "denied" },
    "dead/unsupported": { status: "unsupported" },
  })
  const list = fallbackEntries(CN)
  assert.deepEqual(Object.keys(list).sort(), ["one", "two"])
  for (const m of Object.values(list)) {
    assert.equal(m.providerID, "modelscope-cn")
    assert.ok(m.api.id.includes("/"))
    assert.equal(m.id, publicModelId(m.api.id))
  }
  // 两个厂商撞同一个尾段时只保留一个，优先可用状态
  useCatalog({
    "Qwen/Qwen3.8-27B": { status: "ok" },
    "Qwen-Ambassador/Qwen3.8-27B": { status: "blocked" },
  })
  const deduped = fallbackEntries(CN)
  assert.deepEqual(Object.keys(deduped), ["Qwen3.8-27B"])
  assert.equal(deduped["Qwen3.8-27B"].api.id, "Qwen/Qwen3.8-27B")
})

test("仓库里那份 catalog.json 是完整的：每条都有状态和检查日期", () => {
  _setCatalog(undefined) // 清掉注入，读真文件
  const cat = loadCatalog()
  const sites = Object.entries(cat.sites ?? {})
  assert.ok(sites.length >= 1, "catalog.json 至少有一个站点")
  for (const [provider, body] of sites) {
    const models = body?.models ?? {}
    const ids = Object.keys(models)
    assert.ok(ids.length > 0, `${provider} 没有模型`)
    const profile = { id: provider, api: "https://example.invalid/v1" }
    const idKey = (v) => String(v || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")
    for (const id of ids) {
      const m = models[id]
      assert.ok(["text", "vision", "image"].includes(m.modality), `${id} 的 modality 不合法`)
      assert.ok(typeof m.status === "string" && m.status, `${id} 没有 status`)
      // 只有真调通过的才算测过思考能力；国际站没令牌就只有免费属性，
      // 画图模型不在 chat 端点上，两者都不该硬写一个 reasoning。
      if (m.status === "ok" && m.modality !== "image") {
        assert.equal(typeof m.reasoning, "boolean", `${id} 没有 reasoning`)
      }
      if (m.status === "ok") assert.ok(m.checked, `${id} 是可调模型却没有检查日期`)
      for (const k of ["ctx", "ctxReal", "rate"]) {
        if (k in m) assert.equal(typeof m[k], "number", `${id} 的 ${k} 不是数字`)
      }
      if (m.efforts) assert.ok(Array.isArray(m.efforts) && m.efforts.length, `${id} 的 efforts 是空的`)
      const entry = modelEntry(profile, id)
      assert.equal(entry.id, publicModelId(id), `${id} 的公开 id 不对`)
      assert.ok(idKey(entry.name).includes(idKey(entry.id)), `${id} 的名字会触发 Magpie 补原始 id：${entry.name}`)
    }
  }
})

test("entryOf 只按 provider 分家，两个站的同名 id 互不串", () => {
  _setCatalog({
    sites: {
      "modelscope-cn": { models: { "x/y": { status: "ok", ctx: 1000 } } },
      "modelscope-ai": { models: { "x/y": { status: "gone", ctx: 2000 } } },
    },
  })
  assert.equal(entryOf("modelscope-cn", "x/y").ctx, 1000)
  assert.equal(entryOf("modelscope-ai", "x/y").ctx, 2000)
  assert.equal(entryOf("modelscope-cn", "nope"), undefined)
})

test("withCredit 把这一笔的魔粒写进 JSON 的 usage", async () => {
  const res = new Response(JSON.stringify({ model: "Qwen/Qwen3.8-27B", usage: { prompt_tokens: 3, completion_tokens: 1 } }), {
    headers: { "content-type": "application/json" },
  })
  const out = await _internal.withCredit(res, 1)
  const body = await out.json()
  assert.equal(body.usage.credit, 1)
  assert.equal(body.usage.prompt_tokens, 3)
})

test("withCredit 在 SSE 的 usage 块里补 credit，[DONE] 原样保留", async () => {
  const enc = new TextEncoder()
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode('data: {"choices":[],"usage":{"total_tokens":2}}\n\n'))
      c.enqueue(enc.encode("data: [DONE]\n\n"))
      c.close()
    },
  })
  const out = await _internal.withCredit(new Response(stream, { headers: { "content-type": "text/event-stream" } }), 0.5)
  const text = await out.text()
  assert.match(text, /"usage":\{"total_tokens":2,"credit":0\.5\}/)
  assert.match(text, /data: \[DONE\]/)
})

test("requestModel 从请求体里认出模型；读不出来不硬猜", () => {
  assert.equal(_internal.requestModel({ body: JSON.stringify({ model: "ZhipuAI/GLM-5.2" }) }), "ZhipuAI/GLM-5.2")
  assert.equal(_internal.requestModel({ body: "not json" }), undefined)
  assert.equal(_internal.requestModel({}), undefined)
})

test("withUsageOption 只给流式 chat 请求补 include_usage", () => {
  const body = JSON.stringify({ model: "Qwen/Qwen3.8-27B", stream: true, messages: [] })
  const init = _internal.withUsageOption("https://api-inference.modelscope.cn/v1/chat/completions", { body, method: "POST" })
  const json = JSON.parse(init.body)
  assert.equal(json.stream_options.include_usage, true)
  // 非流式不动
  assert.equal(_internal.withUsageOption("https://x/v1/chat/completions", { body: JSON.stringify({ stream: false }) }).body, JSON.stringify({ stream: false }))
  // 别动非 chat 端点
  const other = { body }
  assert.equal(_internal.withUsageOption("https://x/v1/embeddings", other), other)
})

test("插件导出两个实例，每个都带 config / auth（loader、usage、checkin）/ provider", async () => {
  _setCatalog(undefined) // 上一条注入的假目录别带到这条：这里要看真 catalog 的兜底
  const tagged = _internal.withSignIn(new Response("x", { status: 401 }), "expired")
  assert.equal(tagged.status, 401)
  assert.equal(tagged.headers.get("x-magpie-sign-in"), "expired")
  for (const [fn, id, name] of [
    [ModelScopeCnPlugin, "modelscope-cn", "魔搭 ModelScope（国内站）"],
    [ModelScopeAiPlugin, "modelscope-ai", "魔搭 ModelScope（国际站）"],
  ]) {
    const plugin = await fn({})
    assert.equal(plugin.auth.provider, id)
    assert.equal(typeof plugin.auth.loader, "function")
    assert.equal(typeof plugin.auth.usage, "function")
    assert.equal(typeof plugin.auth.checkin, "function")
    assert.equal(plugin.provider.id, id)
    const cfg = { provider: {} }
    await plugin.config(cfg)
    assert.equal(cfg.provider[id].name, name)
    assert.equal(cfg.provider[id].npm, "@ai-sdk/openai-compatible")
    assert.ok(Object.keys(cfg.provider[id].models).length >= 1, `${id} 的兜底是空的`)
  }
})
