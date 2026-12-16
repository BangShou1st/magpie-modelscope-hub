// 模型列表。
//
// provider.models 每次被 Magpie 询问时都现拉一次免费的 /v1/models（不缓存、
// 不过期），再合并 catalog.json + learned.json。自动列模型（启动、定时刷新、
// 保存供应商等）永远不花魔粒：不发 chat、不探档位、不轮询账单。
//
// 只有用户主动点「获取模型 / 重新获取模型」时，Magpie 才会给钩子传
// refresh: true。这时对 catalog 里没有、且从未真正测过（learned 里没有
// testedAt）的模型并发做一次探测：
//   - 两个免费 GET：模型页 pipeline、仓库 config.json 的声明窗口
//   - 一次 max_tokens: 4 的最小 chat（1–2 魔粒），判断能不能调、是不是思考模型
//   - 只有 HTTP 200 才算测到，立刻写入 testedAt；之后永久不再测
//   - 同一笔 chat 前后读账单算出倍率（免费 GET）
//   - 思考模型再发一次非法 reasoning_effort 的 400 请求拿档位枚举（不扣费）
//   - 超时/断网/401/429/400/5xx 没真正测到，不写标记，下次手动获取再试
//
// 不设「每次最多测几个」的上限：一次点击把所有未测新模型全部发起。每个
// 完成一个就落盘一个；Magpie 20 秒等待过后剩下的仍在插件进程里跑完，下次
// 列模型自动带上，用户不需要再点。
//
// 钩子返回的必须是「完整的 OpenCode 模型形态」：magpie 原样接收钩子的条目，
// 精简声明会被读成不支持推理、不支持工具、不能看图。

import { PATHS, TIMEOUT_MS, UA, apiBase, siteBase } from "./sites.mjs"
import { expiredError, ledgerTiers } from "./net.mjs"
import { applyLearned, isTested, rememberLearned } from "./learned.mjs"
import { RATE_POLLS, RATE_POLL_MS, rateFromTiers } from "./rates.mjs"
import { effortsFrom, effortsFromError } from "./efforts.mjs"
import {
  contextOf,
  displayName,
  effortsOf,
  entryOf,
  isListedDead,
  listedInCatalog,
  loadCatalog,
  modalityOf,
  rateOf,
  siteModels,
  statusFromValue,
} from "./catalog.mjs"

const ENRICH_TIMEOUT_MS = 5000
const RATE_BUDGET_MS = 4500

// 正在探测的模型（provider + id）。用户连点「获取模型」时不重复发起 chat，
// 而是等同一次探测结束。
const inflight = new Map()

// 测试用：清掉进行中探测的记录（现在没有模型列表缓存了，名字保留兼容）。
export function resetModelsCache() {
  inflight.clear()
}

function releaseDate(created) {
  if (!created || !Number.isFinite(created)) return ""
  const d = new Date(created * 1000)
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10)
}

const idKey = (value) => String(value || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")

// Magpie 的模型 chip 会在 name 里不包含 id（忽略大小写和符号）时，于名字后面
// 再补一段灰色的原始 id（rawId）。把厂商前缀并进名字里，让 id 的字符都包含在
// name 中，就不会再在后面冒出 "deepseek-ai/DeepSeek-V4.1-Flash-1214" 这一串。
function modelName(id, knownName) {
  const base = knownName || displayName(id)
  if (!base || idKey(base).includes(idKey(id))) return base
  const raw = String(id || "")
  const slash = raw.indexOf("/")
  if (slash > 0) {
    const org = raw.slice(0, slash)
    const withOrg = `${org} · ${base}`
    if (idKey(withOrg).includes(idKey(id))) return withOrg
    const rest = raw.slice(slash + 1).replace(/[-_/]+/g, " ").trim()
    const fallback = `${org} · ${rest || base}`
    if (idKey(fallback).includes(idKey(id))) return fallback
  }
  return base
}

function modalitiesOf(modality) {
  if (modality === "image") {
    return { input: { image: true }, output: { text: false, image: true }, attachment: true }
  }
  if (modality === "vision") {
    return { input: { text: true, image: true }, output: { text: true }, attachment: true }
  }
  // 纯文本只写 text: true，不写 image: false —— 后者在 magpie 里是「明确
  // 不收图」，会让网关先拿别的模型把图描述成文字再发过来。
  return { input: { text: true }, output: { text: true }, attachment: false }
}

export function modelEntry(profile, id, created) {
  const known = entryOf(profile.id, id)
  const modality = modalityOf(known)
  const { input, output, attachment } = modalitiesOf(modality)
  const context = contextOf(known)
  const rate = rateOf(profile, id)
  const efforts = effortsOf(known)
  const dead = isListedDead(profile.id, id) || statusFromValue(known?.status) === "deprecated"
  return {
    id,
    providerID: profile.id,
    name: modelName(id, known?.name),
    api: { id, url: apiBase(profile), npm: "@ai-sdk/openai-compatible" },
    status: dead ? "deprecated" : "active",
    // 窗口：实测值 > 仓库声明值 > 128K。dsh 按「窗口 − 72K」当压缩阈值，
    // 报小了会把 1M 的对话在 5 万令牌处就压掉。
    limit: { context: context ?? 128000, output: 8192 },
    // 计费是魔粒按次扣，不按 token，所以成本字段报 0（和上游两个插件一致）。
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    options: {},
    headers: {},
    capabilities: {
      temperature: true,
      // 只信实测：/models 回不了「这是不是思考模型」，猜一个 true 会让用户
      // 在非思考模型上看到强度选择器，选了也不生效。
      reasoning: known?.reasoning === true,
      attachment,
      toolcall: true,
      input,
      output,
      interleaved: false,
    },
    release_date: releaseDate(created),
    // 推理强度：sync 或手动探测从网关 400 枚举里读出来的，模型卡只兜底。
    // 空对象表示「这个模型没有分档」，不是「还没做」。
    variants: Object.fromEntries(efforts.map((e) => [e, { reasoningEffort: e }])),
    // 魔粒倍率：调一次扣多少魔粒，只写实测过的。magpie 的模型选择器会把它
    // 画成「2×」这样的标签。
    ...(rate !== undefined ? { rate } : {}),
  }
}

// 未登录时给选择器的那份：catalog 里确认可调的，死模型不进列表。
// denied / blocked 也不进 —— 它们不是「模型没了」，而是「这个账号现在调不动」，
// 列出来只会让用户挨个点出 401。登录后实时目录里它们照样在（status=active），
// 换个账号或绑定阿里云之后直接可用。
export function fallbackEntries(profile) {
  applyLearned(loadCatalog())
  return Object.fromEntries(
    Object.keys(siteModels(profile.id))
      .filter((id) => {
        const status = entryOf(profile.id, id)?.status
        // blocked：这个账号调不动（换账号能好）；error：上次探活没结论。
        // 两类都不算「确认可调」，不进兜底。
        if (status === "denied" || status === "blocked" || status === "error") return false
        return statusFromValue(status) === "active" && !isListedDead(profile.id, id)
      })
      .map((id) => [id, modelEntry(profile, id, undefined)]),
  )
}

async function getJson(url, signal) {
  const res = await fetch(url, {
    headers: { "user-agent": "magpie-modelscope-hub" },
    signal: signal ?? AbortSignal.timeout(ENRICH_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

// 一次最小请求，回答「这个新 id 现在能不能调、是不是思考模型」。
// extra 可以带 reasoning_effort: "__probe__"，让网关用 400 回一份档位枚举。
async function probeAlive(profile, id, token, extra = {}) {
  try {
    const res = await fetch(`${apiBase(profile)}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": UA },
      body: JSON.stringify({ model: id, messages: [{ role: "user", content: "ok" }], max_tokens: 4, ...extra }),
      signal: AbortSignal.timeout(ENRICH_TIMEOUT_MS),
    })
    const text = await res.text().catch(() => "")
    if (res.status === 200) {
      let body = null
      try {
        body = JSON.parse(text)
      } catch {}
      const message = body?.choices?.[0]?.message
      return {
        status: "ok",
        reasoning: Boolean(message?.reasoning_content) || Boolean(body?.usage?.completion_tokens_details?.reasoning_tokens),
      }
    }
    if (res.status === 401 || res.status === 403) return { status: "denied" }
    if (res.status === 404) return { status: "gone" }
    if (res.status === 429) return { status: "limited" }
    if (/does not exist/i.test(text)) return { status: "gone" }
    if (res.status === 400) {
      let error = text
      try {
        error = JSON.parse(text)?.error?.message || text
      } catch {}
      return { status: "unsupported", error: String(error).slice(0, 500) }
    }
    return null
  } catch {
    return null
  }
}

// 对一个从未测过的模型做一次完整探测。只有 chat 返回 200 才落 testedAt；
// 之后读账单/拿档位都是免费的，失败也只是少两个字段，不会重测。
async function probeNewModel(profile, id, token) {
  const base = siteBase(profile)
  const [meta, config, before] = await Promise.allSettled([
    getJson(`${base}/api/v1/models/${id}`),
    getJson(`${base}/api/v1/models/${id}/repo?Revision=master&FilePath=config.json`),
    ledgerTiers(profile, token, AbortSignal.timeout(3000)),
  ])

  const patch = {}
  let readme = ""
  if (meta.status === "fulfilled") {
    const data = meta.value?.Data
    readme = String(data?.ReadMeContent || "")
    const tasks = data?.Tasks
    const list = Array.isArray(tasks) ? tasks : tasks ? [tasks] : []
    const pipeline = list.map((t) => t?.Name).filter(Boolean)
    if (pipeline.length) {
      patch.pipeline = pipeline
      patch.modality = pipeline.includes("image-to-image")
        ? "image"
        : pipeline.includes("image-text-to-text")
          ? "vision"
          : "text"
    }
  }
  if (config.status === "fulfilled") {
    const c = config.value
    const n =
      c?.max_position_embeddings ??
      c?.text_config?.max_position_embeddings ??
      c?.llm_config?.max_position_embeddings ??
      c?.language_config?.max_position_embeddings
    if (typeof n === "number" && n > 0) patch.ctx = n
  }

  const probe = await probeAlive(profile, id, token)
  if (!probe || probe.status !== "ok") return

  // 真正测到了（这次 chat 已扣魔粒）：先落盘永久标记，后面免费步骤即使
  // 失败或进程退出，这个模型也算测过，不会再花第二次。
  patch.status = "ok"
  patch.reasoning = probe.reasoning
  patch.testedAt = Date.now()
  rememberLearned(profile.id, id, patch)

  // 同一笔 chat 的前后账单差算倍率；思考模型并行探档位枚举。
  const rateTask =
    before.status === "fulfilled" && before.value
      ? pollRate(profile, token, before.value)
      : null
  const menuTask = probe.reasoning ? effortMenu(profile, id, token) : null
  const [measured, menu] = await Promise.all([rateTask, menuTask])

  const extra = {}
  if (measured) {
    extra.rate = measured.rate
    extra.rateTier = measured.tier
  }
  const efforts = probe.reasoning
    ? (menu ?? (readme ? effortsFrom(readme) : []))
    : []
  if (efforts.length) extra.efforts = efforts
  if (Object.keys(extra).length) rememberLearned(profile.id, id, extra)
}

// 对思考模型发一个非法的 reasoning_effort，网关回 400 + 合法枚举。
// 这个请求不计费；拿不到枚举就返回 null，交给模型卡兜底。
async function effortMenu(profile, id, token) {
  const probe = await probeAlive(profile, id, token, { max_tokens: 8, reasoning_effort: "__probe__" })
  if (!probe || probe.status !== "unsupported" || !probe.error) return null
  const found = effortsFromError(probe.error)
  return found.length ? found : null
}

async function pollRate(profile, token, before) {
  const deadline = Date.now() + RATE_BUDGET_MS
  for (let i = 0; i < RATE_POLLS; i++) {
    const left = deadline - Date.now()
    if (left <= 0) break
    await new Promise((resolve) => setTimeout(resolve, Math.min(RATE_POLL_MS, left)))
    const budget = deadline - Date.now()
    if (budget <= 0) break
    const after = await ledgerTiers(profile, token, AbortSignal.timeout(Math.min(2500, budget))).catch(() => null)
    if (!after) continue
    const hit = rateFromTiers(before, after)
    if (hit) return hit
  }
  return null
}

// 这次手动获取模型要测哪些：catalog 原文件里没有、learned 里也没有 testedAt。
function untestedIds(profileId, rows) {
  return rows.filter((m) => !listedInCatalog(profileId, m.id) && !isTested(profileId, m.id))
}

export async function modelsFor(profile, providerModels, auth, signal, opts = {}) {
  applyLearned(loadCatalog())
  const fallback = providerModels && Object.keys(providerModels).length ? providerModels : fallbackEntries(profile)
  const key = auth?.type === "api" ? String(auth.key || "").trim() : ""
  if (!key) return fallback

  let rows
  try {
    const res = await fetch(`${apiBase(profile)}${PATHS.models}`, {
      headers: { authorization: `Bearer ${key}`, "user-agent": "magpie-modelscope-hub" },
      signal: signal ?? AbortSignal.timeout(TIMEOUT_MS),
    })
    if (res.status === 401) throw expiredError(profile, "模型列表", res.status)
    // 403 是这把令牌没有列目录的权限，不是登录失效：退回兜底列表。
    if (!res.ok) return fallback
    const body = await res.json()
    const data = body?.data ?? body?.Data
    if (!Array.isArray(data) || data.length === 0) return fallback
    rows = data.filter((m) => typeof m?.id === "string" && m.id).map((m) => ({ id: m.id, created: m.created }))
    if (!rows.length) return fallback
  } catch (err) {
    if (err?.signIn === "expired") throw err
    return fallback
  }

  if (opts?.refresh === true) {
    const pending = []
    for (const m of untestedIds(profile.id, rows)) {
      const k = `${profile.id}\u0000${m.id}`
      let job = inflight.get(k)
      if (!job) {
        job = probeNewModel(profile, m.id, key)
          .catch(() => {})
          .finally(() => {
            if (inflight.get(k) === job) inflight.delete(k)
          })
        inflight.set(k, job)
      }
      pending.push(job)
    }
    if (pending.length) {
      await Promise.allSettled(pending)
      applyLearned(loadCatalog())
    }
  }

  const out = Object.fromEntries(rows.map((m) => [m.id, modelEntry(profile, m.id, m.created)]))
  return Object.keys(out).length ? out : fallback
}