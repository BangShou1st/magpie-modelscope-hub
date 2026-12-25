#!/usr/bin/env node
// 把「厂商没说、只能自己量」的字段量出来，写进 catalog.json。
//
// /v1/models 只回 id：上下文、收不收图、是不是思考模型、能不能调，四个都
// 拿不到。以前靠四张手写表补，上新模型要人改四个文件，漏一条就是静默降级。
// 这个脚本把「补表」变成一条命令：
//
//   node scripts/sync-catalog.mjs          # 增量（7 天内测过的不重测）
//   node scripts/sync-catalog.mjs --free   # 只拉免费属性，不花魔粒
//   node scripts/sync-catalog.mjs --fresh  # 全部重测
//
// 数据来源与代价：
//   /v1/models                      列表              免费
//   模型页 /api/v1/models/<id>       pipeline、模型卡  免费
//   仓库 config.json                声明窗口          免费
//   带 reasoning_effort 的 chat      能不能调、思考、档位 见下
//     · 思考模型：网关回 400 + 档位枚举（没走到推理）      免费（不计费）
//     · 非思考模型：忽略该字段回 200（就是原来那次探活）    1 次调用
//   超限请求                         真实窗口          免费（被拒不扣魔粒）
//
// 令牌从 magpie 的 plugin-auth.json 读（--auth 可以指别处）。没有令牌时
// 只做免费那半，status 记 unknown —— 不假装测过。

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { AI, CN, isAutoAlias } from "../src/sites.mjs"
import { displayName } from "../src/catalog.mjs"
import { effortsFrom, effortsFromError } from "../src/efforts.mjs"
import { reasoningInBody } from "../src/probe.mjs"
import { discoverDrawers } from "../src/media.mjs"

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const UA = "magpie-modelscope-hub-sync"

const args = process.argv.slice(2)
const has = (f) => args.includes(f)
const valueOf = (f, fallback) => {
  const at = args.indexOf(f)
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback
}

const FREE_ONLY = has("--free")
const FRESH = has("--fresh")
const QUIET = has("--quiet")
const ONLY_DRAWERS = has("--only-drawers")
const OUT = path.resolve(ROOT, valueOf("--out", "catalog.json"))
const AUTH = path.resolve(valueOf("--auth", "D:/Magpie/data/plugin-auth.json"))
const STALE_DAYS = Number(valueOf("--days", "7"))
// --only a/b,c/d：只重测这几条，别为了修一个模型把四十个都再打一遍。
const ONLY_IDS = (() => {
  const at = args.indexOf("--only")
  if (at < 0) return null
  const raw = args[at + 1]
  const list = raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : []
  return list.length ? new Set(list) : null
})()

const sites = [
  { profile: CN, key: "modelscope-cn", label: "国内站" },
  { profile: AI, key: "modelscope-ai", label: "国际站" },
].filter((s) => !has("--cn") && !has("--ai") ? true : has("--cn") ? s.key === "modelscope-cn" : s.key === "modelscope-ai")

const log = (...a) => { if (!QUIET) console.log(...a) }

function readTokens() {
  try {
    return JSON.parse(fs.readFileSync(AUTH, "utf8"))
  } catch {
    return {}
  }
}

function tokenFor(auth, key) {
  const entry = auth[key]
  return entry?.type === "api" && entry.key ? String(entry.key) : ""
}

function readOld() {
  try {
    return JSON.parse(fs.readFileSync(OUT, "utf8"))
  } catch {
    return { updated: "", sites: {} }
  }
}

const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
const daysSince = (d) => {
  const t = Date.parse(`${d}T00:00:00Z`)
  return Number.isFinite(t) ? Math.floor((Date.parse(`${today}T00:00:00Z`) - t) / 86400e3) : Infinity
}

async function getJson(url, headers) {
  const res = await fetch(url, { headers: { "user-agent": UA, ...headers }, signal: AbortSignal.timeout(20000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

// ── 免费的三个来源 ────────────────────────────────────────────────

async function listIds(profile) {
  const body = await getJson(`${profile.api.replace(/\/+$/, "")}/models`, {})
  // :auto 是 API-Provider 的自动路由别名，不是新模型：忽略，避免目录里多出
  // 一倍条目、对别名做模型页请求（404）并误花魔粒探测。
  return (body?.data ?? [])
    .map((m) => m?.id)
    .filter((id) => typeof id === "string" && id && !isAutoAlias(id))
}

// pipeline 标签是「收不收图」唯一可信的来源。实测过：给纯文本的
// Xing4.1-Preview 发一张 32×32 的图，它一样回 200，只是完全没看那张图 ——
// 网关不校验，模型也不报错，所以「发图试试」判不出图片能力。
async function pageMeta(profile, id) {
  try {
    const j = await getJson(`${profile.site}/api/v1/models/${id}`)
    const t = j?.Data?.Tasks
    const list = Array.isArray(t) ? t : t ? [t] : []
    return {
      pipeline: list.map((x) => x?.Name).filter(Boolean),
      readme: String(j?.Data?.ReadMeContent || ""),
    }
  } catch {
    return { pipeline: [], readme: "" }
  }
}

// 仓库 config 里的 max_position_embeddings。VLM 的窗口常在 text_config 里。
async function repoContext(profile, id) {
  try {
    const j = await getJson(`${profile.site}/api/v1/models/${id}/repo?Revision=master&FilePath=config.json`)
    const pick = (o) =>
      o?.max_position_embeddings ??
      o?.text_config?.max_position_embeddings ??
      o?.llm_config?.max_position_embeddings ??
      o?.language_config?.max_position_embeddings ??
      o?.thinker_config?.text_config?.max_position_embeddings
    const n = pick(j)
    return typeof n === "number" ? n : undefined
  } catch {
    return undefined
  }
}

// pipeline 说 text-generation、模型卡却明写收图的（Step-5-Preview 就是：
// 标 text-generation，正文写 "accepts text, images, and video"）。
// 规则要严，模型卡里提一句 image 的地方太多了，宽规则会把纯文本模型也标成视觉。
const ACCEPTS_VISION = [/accepts?\s+text,\s*images?/i, /supports?\s+(?:image|video)\s+inputs?/i, /accepts?\s+(?:image|video)\s+inputs?/i]

function modalityFrom(pipeline, readme) {
  if (pipeline.includes("image-to-image")) return "image"
  if (pipeline.includes("image-text-to-text")) return "vision"
  if (ACCEPTS_VISION.some((re) => re.test(readme))) return "vision"
  return "text"
}

// 档位从网关 400 的枚举里读（具体文案解析在 src/efforts.mjs，运行时同一套），
// 每个模型 schema 不同，比从模型卡里正则可可靠得多：
//   Qwen3.8-Flash-Next → none/minimal/low/medium/high/xhigh/max（没有 off）
//   Qwen4              → 上面这份多一个 off
// 模型卡那套正则只当兜底。
//
// 统一探针：一次 max_tokens: 4 且带非法 reasoning_effort: "__probe__" 的 chat
// 同时回答「能不能调、是不是思考模型、有哪些档位」——
//   - 思考模型：网关校验不过，回 400 + 合法档位枚举（没走到推理，0 魔粒）。
//     能回枚举说明请求已经路由到某个 provider 并校验了参数，算 ok。
//   - 非思考模型：忽略这个字段，照常回 200（就是原来那次探活调用，1–2 魔粒）。
// 不再单独再打一次 400 探针。

// 名字里写死窗口的（MiniMax-M1-80k），config 往往是外推位置，名字更可信。
function namedContext(id) {
  const m = id.match(/-(\d+)k(?:-|$)/i)
  return m ? Number(m[1]) * 1024 : undefined
}

// ── 要花魔粒的探测 ───────────────────────────────────────────────

async function chat(profile, token, id, extra = {}) {
  const t0 = Date.now()
  try {
    const res = await fetch(`${profile.api.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": UA },
      body: JSON.stringify({ model: id, messages: [{ role: "user", content: "回答：ok" }], max_tokens: 16, ...extra }),
      signal: AbortSignal.timeout(120000),
    })
    const text = await res.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {}
    return {
      status: res.status,
      ms: Date.now() - t0,
      reasoning: reasoningInBody(json),
      error: String(json?.error?.message ?? (res.ok ? "" : text)).slice(0, 2000),
    }
  } catch (err) {
    return { status: 0, ms: Date.now() - t0, reasoning: false, error: `EXC ${err?.message ?? err}` }
  }
}

async function probeModel(profile, token, id) {
  const probe = await chat(profile, token, id, { max_tokens: 4, reasoning_effort: "__probe__" })
  const efforts = probe.status === 400 ? effortsFromError(probe.error) : []
  return { ...probe, efforts, reasoning: efforts.length ? true : probe.reasoning }
}

function statusFromProbe(probe, modality) {
  // 画图模型（Qwen-Image-Edit 这类）不在 chat 端点上，403 只是因为拿聊天
  // 请求去敲它了，不代表模型没了。标 unknown，别把它从画图入口摘掉。
  if (modality === "image") return "unknown"
  const msg = probe.error || ""
  if (probe.efforts?.length) return "ok"
  if (probe.status === 200) return "ok"
  if (probe.status === 429) return "limited"
  if (probe.status === 404) return "gone"
  // 账号层：这把令牌被拒、或者账号还没绑阿里云。换个账号/绑上就能用，
  // 所以不能当成「模型死了」写进 deprecated。
  if (probe.status === 401 || probe.status === 403) return "blocked"
  if (/bind your alibaba cloud account/i.test(msg)) return "blocked"
  if (/has no provider supported|Unsupported model|Service route not found/i.test(msg)) return "unsupported"
  if (/does not exist|Invalid model id/i.test(msg)) return "gone"
  return "error"
}

// 超限请求换真实窗口。被拒的请求不计费，所以这条几乎白拿。
// 报错长这样：Range of input length should be [1, 258048]（实测 Qwen3.5-397B，
// config 写的是 262144 —— 声明值和真实上限差的正是预留的 4K）。
//
// 起点压到 26 万字符，不是直接照声明的 1M 构造：
//   MiniMax-M1-80k 的 config 写 10M（外推位置），照它构造要发 35MB 的请求，
//   而且永远试不出它真正的 80K。小窗口模型在起点就该被拒。
// 通过了就翻倍，最多四轮 —— 1M 窗口的模型第三轮才超。
async function probeContext(profile, token, id, guess) {
  let target = Math.min(262144, Math.ceil((guess ?? 131072) * 1.15))
  for (let round = 0; round < 4; round++) {
    const filler = "字".repeat(target)
    const res = await fetch(`${profile.api.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": UA },
      body: JSON.stringify({ model: id, messages: [{ role: "user", content: `${filler}\n只回答 OK` }], max_tokens: 4 }),
      signal: AbortSignal.timeout(180000),
    }).catch(() => null)
    if (!res) return undefined
    const text = await res.text().catch(() => "")
    if (res.status === 200) {
      // 没超，说明估算低了
      target = Math.ceil(target * 2)
      continue
    }
    let msg = text
    try {
      msg = JSON.parse(text)?.error?.message ?? text
    } catch {}
    const m =
      String(msg).match(/\[\s*1\s*,\s*(\d+)\s*\]/) ||
      String(msg).match(/maximum context length is (\d+)/i) ||
      String(msg).match(/input length[^0-9]{0,30}(\d{4,})/i)
    if (m) return Number(m[1])
    return undefined
  }
  return undefined
}

// 文档写了哪几档，就逐档发一次看它认不认。400 的那档不写。
// ── 主流程 ───────────────────────────────────────────────────────

const auth = readTokens()
const old = readOld()
const next = { updated: today, sites: { ...(old.sites ?? {}) } }

// 每测完几个就落盘一次。一次全量要几分钟，中途被 Ctrl-C 或者网络挂住，
// 已测出来的部分不该白花钱。
function flush() {
  fs.writeFileSync(OUT, `${JSON.stringify(next, null, 2)}\n`)
}

for (const { profile, key, label } of sites) {
  const token = tokenFor(auth, key)
  log(`\n== ${label}（${profile.id}）${token ? "" : "  [没有令牌，只拉免费属性]"}`)

  // 画图模型不在 /v1/models 里，从模型库 + API-Inference 信息免费发现一批，
  // 写进 catalog.json 的 sites.<id>.drawers 作为发版时的预缓存。
  let drawers = null
  try {
    drawers = await discoverDrawers(profile, { signal: AbortSignal.timeout(30000) })
  } catch {}
  if (ONLY_DRAWERS) {
    next.sites[key] = { ...(old.sites?.[key] ?? {}) }
    if (drawers?.length) next.sites[key].drawers = drawers
    flush()
    log(`  画图模型 ${drawers?.length ?? 0} 个`)
    continue
  }

  let ids
  try {
    ids = await listIds(profile)
  } catch (err) {
    log(`  拉目录失败：${err.message}，跳过`)
    continue
  }
  if (ONLY_IDS) ids = ids.filter((id) => ONLY_IDS.has(id))
  log(`  目录 ${ids.length} 个`)

  const models = { ...(old.sites?.[key]?.models ?? {}) }
  next.sites[key] = { ...(old.sites?.[key] ?? {}), models }
  let probed = 0
  let reused = 0

  for (const id of ids) {
    const prev = models[id] ?? {}
    const fresh = FRESH || daysSince(prev.checked) >= STALE_DAYS || !prev.status
    const meta = await pageMeta(profile, id)
    const ctx = await repoContext(profile, id)

    let record = {
      ...prev,
      name: displayName(id),
      pipeline: meta.pipeline,
      modality: modalityFrom(meta.pipeline, meta.readme),
      ...(ctx ? { ctx } : {}),
    }
    // 名字里带 80k 的，config 却是 10M，这种按名字来。
    const named = namedContext(id)
    if (named) record.ctxReal = named

    if (!fresh || !token || FREE_ONLY) {
      // 免费那半每次都刷（上游改 pipeline 标签不用等 7 天），付费那半沿用。
      if (!record.status) record.status = token ? record.status ?? "unknown" : "unknown"
      models[id] = record
      if (!fresh) reused++
      continue
    }

    const probe = await probeModel(profile, token, id)
    const status = statusFromProbe(probe, record.modality)
    // 429 只是这一刻挤爆，模型本身还在：它上一次测出来的思考能力和档位
    // 仍然有效，别因为一次限流就把选择器上的强度选择抹掉。
    const keepOld = status === "limited" && typeof prev.reasoning === "boolean"
    record = {
      ...record,
      status,
      reasoning: keepOld ? prev.reasoning : probe.reasoning,
      ...(keepOld && prev.efforts ? { efforts: prev.efforts } : {}),
      note: status === "ok" ? "" : probe.error.slice(0, 80),
      checked: today,
    }

    if (status === "ok") {
      if (record.reasoning) {
        // 网关自己报的枚举优先，模型卡那套正则只当拿不到枚举时的兜底。
        const candidates = probe.efforts.length ? probe.efforts : effortsFrom(meta.readme)
        if (candidates.length) record.efforts = candidates
        else delete record.efforts
      } else {
        delete record.efforts
      }
      // 小窗口模型的 config 一直准，实测只是白花时间：XiYanSQL 这种 32K 的
      // SQL 模型吃 15 万字符的探针要跑好几分钟，而它本来也不会让 dsh 压错。
      // 真正会压错的是 1M 窗口被报成 128K 那类，只测 128K 以上的。
      const real = ctx && ctx > 131072 ? await probeContext(profile, token, id, ctx) : undefined
      if (real) record.ctxReal = real
    } else {
      delete record.efforts
      delete record.ctxReal
      // 画图模型从没在 chat 端点上测通过，reasoning 这个字段对它没意义
      if (record.modality === "image") delete record.reasoning
    }

    models[id] = record
    probed++
    const bits = [id, status, record.modality, record.ctxReal ?? record.ctx ?? "-", record.reasoning ? "think" : "-", record.efforts?.join("/") ?? ""]
    log(`  ${bits.join("  ")}`)
    if (probed % 3 === 0) flush()
  }

  // 上次在目录里、这次没了的：留一条 gone，别让旧条目继续当可用。
  // 只测了指定 id 的那次不算「没了」。
  if (!ONLY_IDS) {
    for (const id of Object.keys(models)) {
      if (!ids.includes(id)) models[id] = { ...models[id], status: "gone", checked: today }
    }
  }

  // 上次在黑名单里、这次实测能调的：以这次为准。黑名单是上一个账号的结论，
  // 不能盖过刚测出来的 ok。
  const site = next.sites[key]
  if (Array.isArray(site.deprecated)) {
    site.deprecated = site.deprecated.filter((id) => models[id]?.status !== "ok")
  }

  flush()
  log(`  探测 ${probed}，沿用 ${reused}`)
  if (drawers?.length) {
    site.drawers = drawers
    flush()
    log(`  画图模型 ${drawers.length} 个`)
  }
}

flush()
log(`\n写出 ${OUT}`)
