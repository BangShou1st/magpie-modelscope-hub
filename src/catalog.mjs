// 模型目录：所有「厂商没说、只能自己量」的字段都放在 catalog.json 里。
//
// /v1/models 只回 id。上下文、收不收图、是不是思考模型、能不能调，四个都拿
// 不到。2026-12-04 实测：国内站 40 个条目里 23 个调不动（8 个 "has no
// provider supported"、8 个要求单独授权、2 个根本没上架、3 个 403、1 个网关
// 映射错了模型），而当时四张手写表还把这些 id 全当 active。
//
// 所以这些是数据，不是代码：scripts/sync-catalog.mjs 量窗口/状态/档位，
// scripts/measure-rates.mjs 量倍率；运行时只在用户点「获取模型」时对新模型
// 探测一次，结果永久写进 learned 缓存。这个模块只负责查。查不到的 id 一律
// 不猜 —— 默认 128K、纯文本、不标思考，交给 learned 里测到的字段补。

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { canonicalModelId } from "./sites.mjs"

const CATALOG_PATH = fileURLToPath(new URL("../catalog.json", import.meta.url))

// 一条记录长这样：
//   {
//     "name": "Qwen4 35B A3B",
//     "modality": "vision",          // text | vision | image
//     "pipeline": ["image-text-to-text"],
//     "ctx": 1048576,                // 仓库 config.json 的声明值
//     "ctxReal": 1048576,            // 服务端真实上限，超限探测读出来的
//     "reasoning": true,
//     "efforts": ["low", "high", "xhigh", "off"],
//     "status": "ok",                // ok | limited | denied | gone | unsupported | unknown
//     "rate": 2,                     // 魔粒/次，sync 或运行时实测；没测过就没有这个键
//     "checked": "2026-12-04"
//   }
let cache
let listedBySite = new Map()

// 记下 catalog.json 里原本就有的 id。applyLearned / remember 会往内存
// catalog 里补运行时学到的模型，这些不算「catalog 已有的」，不能靠
// entryOf 有没有返回来判断。
function snapshotListed(cat) {
  listedBySite = new Map()
  for (const [siteId, site] of Object.entries(cat?.sites ?? {})) {
    const models = site?.models
    if (models && typeof models === "object") {
      listedBySite.set(siteId, new Set(Object.keys(models).map(canonicalModelId)))
    }
  }
}

export function loadCatalog() {
  if (cache) return cache
  try {
    cache = JSON.parse(readFileSync(CATALOG_PATH, "utf8"))
  } catch {
    // 目录文件缺失或被改坏不该让插件起不来：当作空目录，所有模型按默认值列。
    cache = { sites: {} }
  }
  snapshotListed(cache)
  return cache
}

export function listedInCatalog(providerId, id) {
  loadCatalog()
  return listedBySite.get(providerId)?.has(canonicalModelId(id)) ?? false
}

export function catalogUpdated() {
  return String(loadCatalog().updated ?? "")
}

export function siteModels(providerId) {
  return loadCatalog().sites?.[providerId]?.models ?? {}
}

export function entryOf(providerId, id) {
  return siteModels(providerId)[canonicalModelId(id)]
}

// 写回内存 catalog（测试与同进程即时可见用）。永久事实都落在 learned.json，
// 这里不加 checked 之类的日期字段，也没有任何过期逻辑。
export function remember(providerId, id, patch) {
  const cat = loadCatalog()
  cat.sites ??= {}
  cat.sites[providerId] ??= { models: {} }
  cat.sites[providerId].models ??= {}
  const old = cat.sites[providerId].models[id] ?? {}
  cat.sites[providerId].models[id] = { ...old, ...patch }
  return cat.sites[providerId].models[id]
}

// "deepseek-ai/DeepSeek-V4.1-Flash-1017" → "DeepSeek V4.1 Flash 1017"。
export function displayName(id) {
  const tail = canonicalModelId(id).split("/").pop() || ""
  return tail.replace(/[-_]/g, " ").replace(/\s+/g, " ").trim()
}

// 目录里的状态到 magpie 的 status。只有「模型本身没了」才摘掉：
//   gone（404）/ unsupported（上游没部署）→ deprecated，选择器和路由组里滤掉
//   denied / blocked（401、403、「请先绑定阿里云账号」）→ active
//   limited（429 挤爆）→ active
//   unknown（没测过）→ active
//
// denied/blocked 是账号层的：同一把令牌调不动，换个账号、绑定阿里云之后就能用。
// 标成 deprecated 会让模型在实时目录里也消失，用户换了账号反而看不到了 ——
// 宁可让他点进去吃一个说得清的 401。兜底列表那边单独把这两类排掉，见 models.mjs。
export function statusFromValue(value) {
  const s = String(value || "")
  if (s === "gone" || s === "unsupported") return "deprecated"
  return "active"
}

// 整站级别的人工黑名单。国际站没有令牌就测不了，那边这两份名单沿用
// 2026-11-02 逐个 provider test 的结论；有令牌重扫后由 sync 用实测覆盖。
// 它们是数据不是代码：catalog.json 的 sites.<provider>.deprecated(+/Prefixes)。
export function isListedDead(providerId, id) {
  const site = loadCatalog().sites?.[providerId]
  if (!site) return false
  const canonical = canonicalModelId(id)
  const exact = Array.isArray(site.deprecated) ? site.deprecated.map(canonicalModelId) : []
  if (exact.includes(canonical)) return true
  const prefixes = Array.isArray(site.deprecatedPrefixes) ? site.deprecatedPrefixes : []
  return prefixes.some((p) => typeof p === "string" && p && canonical.startsWith(p))
}

// 测试用：换一份目录，别去动仓库里那份真数据。
export function _setCatalog(next) {
  cache = next
  snapshotListed(next)
}

// 魔粒倍率只写实测过的。国际站还没有人测过（那边按 USD 计价，字段对不上），
// 所以只认国内站的数字。
export function rateOf(profile, id) {
  if (profile?.id !== "modelscope-cn") return undefined
  const rate = entryOf(profile.id, id)?.rate
  return typeof rate === "number" && Number.isFinite(rate) ? rate : undefined
}

// catalog 里的 modality 已经是最终判定（sync 时按 pipeline + 模型卡一起读），
// 所以这里不做推断，缺省就是 text。
export function modalityOf(entry) {
  const m = String(entry?.modality ?? "")
  return m === "vision" || m === "image" ? m : "text"
}

export function effortsOf(entry) {
  const list = entry?.efforts
  return Array.isArray(list) ? list.filter((e) => typeof e === "string" && e) : []
}

// Magpie 的 1M 徽章用 n / 1e6，整数直接写 "1M"，非整数保留一位小数。
// 1 MiB = 1048576 会被写成 "1.0M"，和厂商按十进制写的 1000000（"1M"）
// 看起来不统一。1M / 2M / 10M 这类和整百万差不到 5% 的窗口，统一报成
// 十进制整百万，徽章就只会出现 "1M"，dsh 按窗口减 72K 的压缩阈值也不受影响。
function tidyContext(n) {
  const millions = n / 1_000_000
  const rounded = Math.round(millions)
  if (rounded >= 1 && Math.abs(millions - rounded) <= 0.05) return rounded * 1_000_000
  return n
}

// 上下文窗口：实测值优先于声明值。两个都没有才回落 128K。
export function contextOf(entry) {
  for (const n of [entry?.ctxReal, entry?.ctx]) {
    if (typeof n === "number" && Number.isFinite(n) && n > 0) return tidyContext(n)
  }
  return undefined
}
