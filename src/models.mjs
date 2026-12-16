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

// Magpie 的模型 chip 会在 name 里不包含模型 id（忽略大小写和符号）时，于名字
// 后面再补一段灰色的原始 id（rawId）。魔搭上游 id 都带厂商路径（如
// "deepseek-ai/DeepSeek-V4.1-Flash-1214"），把它直接当 Magpie 的模型 id 既
// 会让名字里不得不塞厂商名，也会在名字后补出整串原始 id。
//
// 所以给 Magpie 的公开 id 只取最后一段（"DeepSeek-V4.1-Flash-1214"），
// 显示名只留模型名；上游真正要的完整 id 放在 api.id 里，Magpie 发请求前会
// 用 apiId 把 body 里的 model 换回原始 id。catalog / learned 仍按原始 id 存。
export function publicModelId(id) {
  const raw = String(id || "")
  const slash = raw.lastIndexOf("/")
  return slash >= 0 ? raw.slice(slash + 1) || raw : raw
}

function orgOf(id) {
  const raw = String(id || "")
  const slash = raw.indexOf("/")
  return slash > 0 ? raw.slice(0, slash) : ""
}

// 不同的厂有可能撞出同一个尾段（实测：MusePublic/Qwen-Image-Edit 与
// Qwen/Qwen-Image-Edit，Qwen-Ambassador/Qwen3.8-27B 与 Qwen/Qwen3.8-27B）。
// Magpie 的模型表按公开 id 作键，撞了会丢一个；按「状态更可用、厂商名与
// 模型名一致」挑一个留下。
function statusRank(status) {
  switch (String(status || "")) {
    case "ok":
      return 0
    case "limited":
      return 1
    case "unknown":
      return 2
    case "error":
      return 3
    case "blocked":
    case "denied":
      return 4
    case "gone":
    case "unsupported":
      return 5
    default:
      return 2
  }
}

function preferredRawId(profileId, a, b) {
  const ea = entryOf(profileId, a)
  const eb = entryOf(profileId, b)
  const sa = statusRank(ea?.status)
  const sb = statusRank(eb?.status)
  if (sa !== sb) return sa < sb ? a : b
  const ta = publicModelId(a)
  const tb = publicModelId(b)
  const oa = orgOf(a)
  const ob = orgOf(b)
  const ma = oa && ta.toLowerCase().startsWith(oa.toLowerCase()) ? 0 : 1
  const mb = ob && tb.toLowerCase().startsWith(ob.toLowerCase()) ? 0 : 1
  if (ma !== mb) return ma < mb ? a : b
  return a
}

function uniquePublicIds(profileId, ids) {
  const byPublic = new Map()
  for (const id of ids) {
    const pub = publicModelId(id)
    if (!pub) continue
    const prev = byPublic.get(pub)
    byPublic.set(pub, prev ? preferredRawId(profileId, prev, id) : id)
  }
  return [...byPublic.values()]
}

// 只显示模型名，不带 "厂商 · " 前缀（用户明确不要）。公开 id 已经是尾段，
// 和名字的字母数字一致，不会再触发 Magpie 的 rawId 补显。
function modelName(id, knownName) {
  const pub = publicModelId(id)
  const base = knownName || displayName(pub)
  return idKey(base).includes(idKey(pub)) ? base : displayName(pub)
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
  const pub = publicModelId(id)
  return {
    id: pub,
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
  const ids = uniquePublicIds(
    profile.id,
    Object.keys(siteModels(profile.id)).filter((id) => {
      const status = entryOf(profile.id, id)?.status
      // blocked：这个账号调不动（换账号能好）；error：上次探活没结论。
      // 两类都不算「确认可调」，不进兜底。
      if (status === "denied" || status === "blocked" || status === "error") return false
      return statusFromValue(status) === "active" && !isListedDead(profile.id, id)
    }),
  )
  return Object.fromEntries(
    ids.map((id) => {
      const entry = modelEntry(profile, id, undefined)
      return [entry.id, entry]
    }),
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

// 从免费 GET 的模型页 / config.json 里提取声明信息。拿不到就返回空。
function factsFrom(metaValue, configValue) {
  const patch = {}
  let readme = ""
  if (metaValue) {
    const data = metaValue?.Data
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
  if (configValue) {
    const c = configValue
    const n =
      c?.max_position_embeddings ??
      c?.text_config?.max_position_embeddings ??
      c?.llm_config?.max_position_embeddings ??
      c?.language_config?.max_position_embeddings
    if (typeof n === "number" && n > 0) patch.ctx = n
  }
  return { patch, readme }
}

function hasReasoningFields(body) {
  const choice = body?.choices?.[0]
  const message = choice?.message ?? choice?.delta
  if (typeof message?.reasoning_content === "string" && message.reasoning_content.length) return true
  if (typeof message?.reasoning === "string" && message.reasoning.length) return true
  return Number(body?.usage?.completion_tokens_details?.reasoning_tokens) > 0
}

function reasoningFromText(text) {
  if (!text) return false
  const trimmed = text.trim()
  if (trimmed.startsWith("{")) {
    try {
      return hasReasoningFields(JSON.parse(trimmed))
    } catch {}
  }
  for (const line of text.split(/\r?\n/)) {
    const raw = line.trim()
    if (!raw.startsWith("data:")) continue
    const payload = raw.slice(5).trim()
    if (!payload || payload === "[DONE]") continue
    try {
      if (hasReasoningFields(JSON.parse(payload))) return true
    } catch {}
  }
  return false
}

function cancelBody(response) {
  try {
    response?.body?.cancel?.().catch?.(() => {})
  } catch {}
}

// 推理接口自己返回了 200：用户已经真实花了魔粒，这就是「测到了」。
// 不管入口是「获取模型」还是模型旁的「测试」/正常对话，都只记这一次；
// 免费 GET 的窗口与模态、响应里的 reasoning 和免费 400 枚举的档位随后补齐。
export function needsCallLearning(profileId, id) {
  const raw = String(id || "")
  return Boolean(raw) && !listedInCatalog(profileId, raw) && !isTested(profileId, raw)
}

export function noteSuccessfulCall(profile, id, token, response, beforePromise) {
  const modelId = String(id || "")
  if (!modelId || listedInCatalog(profile.id, modelId) || isTested(profile.id, modelId)) {
    cancelBody(response)
    return Promise.resolve()
  }
  // 先同步落盘永久标记：后面的免费补全都失败/进程退出，也不会再花第二次。
  rememberLearned(profile.id, modelId, { status: "ok", testedAt: Date.now() })

  const k = `${profile.id}\u0000${modelId}`
  const job = (async () => {
    const base = siteBase(profile)
    const rateTask = beforePromise
      ? (async () => {
          const before = await beforePromise.catch(() => null)
          return before ? pollRate(profile, token, before) : null
        })()
      : Promise.resolve(null)
    const [textRes, metaRes, configRes] = await Promise.allSettled([
      response?.text?.() ?? Promise.resolve(""),
      getJson(`${base}/api/v1/models/${modelId}`),
      getJson(`${base}/api/v1/models/${modelId}/repo?Revision=master&FilePath=config.json`),
    ])
    const facts = factsFrom(
      metaRes.status === "fulfilled" ? metaRes.value : null,
      configRes.status === "fulfilled" ? configRes.value : null,
    )
    const reasoning = textRes.status === "fulfilled" ? reasoningFromText(textRes.value) : false
    const patch = { ...facts.patch }
    if (reasoning) patch.reasoning = true
    if (Object.keys(patch).length) rememberLearned(profile.id, modelId, patch)

    const menuTask = reasoning ? effortMenu(profile, modelId, token) : null
    const [measured, menu] = await Promise.all([rateTask, menuTask])
    const extra = {}
    if (measured) {
      extra.rate = measured.rate
      extra.rateTier = measured.tier
    }
    if (reasoning) {
      const efforts = menu ?? (facts.readme ? effortsFrom(facts.readme) : [])
      if (efforts.length) extra.efforts = efforts
    }
    if (Object.keys(extra).length) rememberLearned(profile.id, modelId, extra)
  })().catch(() => {}).finally(() => {
    if (inflight.get(k) === job) inflight.delete(k)
  })
  inflight.set(k, job)
  return job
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
      // 正常非流式回答在 choice.message；魔搭部分新模型会返回 choice.delta 形态。
      const choice = body?.choices?.[0]
      const message = choice?.message ?? choice?.delta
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

  const facts = factsFrom(
    meta.status === "fulfilled" ? meta.value : null,
    config.status === "fulfilled" ? config.value : null,
  )
  const patch = { ...facts.patch }
  const readme = facts.readme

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

  const byId = new Map(rows.map((m) => [m.id, m]))
  const out = Object.fromEntries(
    uniquePublicIds(profile.id, rows.map((m) => m.id)).map((id) => {
      const entry = modelEntry(profile, id, byId.get(id)?.created)
      return [entry.id, entry]
    }),
  )
  return Object.keys(out).length ? out : fallback
}