// 模型列表。
//
// provider.models 每次被 Magpie 询问时都现拉一次免费的 /v1/models（不缓存、
// 不过期），再合并 catalog.json + learned.json。自动列模型（启动、定时刷新、
// 保存供应商等）永远不花魔粒：不发 chat、不探档位、不轮询账单。
//
// 只有用户主动点「获取模型 / 重新获取模型」时，Magpie 才会给钩子传
// refresh: true。这时对 catalog 里没有、且 learned 里没有当前版本 probeV
// 结论的模型（没测过，或旧版探测逻辑留下的结论）并发做一次探测：
//   - 两个免费 GET：模型页 pipeline、仓库 config.json 的声明窗口
//   - 一次 max_tokens: 4 且带非法 reasoning_effort: "__probe__" 的 chat，同时
//     回答三件事：能不能调、是不是思考模型、有哪些档位 ——
//       · 思考模型：网关参数校验不过，回 400 + 合法档位枚举（没走到推理，
//         0 魔粒）；这个 400 就说明请求已经路由到 provider 并校验了参数，算 ok
//       · 非思考模型：忽略这个字段，照常回 200（就是原本探活要花的那次
//         最小 chat，1–2 魔粒）
//   - 拿到明确结论（200 或 400 枚举）才写 testedAt + probeV；之后永久不再测
//   - 只有 200 那一笔扣了魔粒，前后读账单算倍率；400 枚举没有倍率可读
//   - 超时/断网/401/429/5xx/其它 400 没结论，不写标记，下次手动获取再试
//
// 不设「每次最多测几个」的上限：一次点击把所有未测新模型全部发起。每个
// 完成一个就落盘一个；Magpie 20 秒等待过后剩下的仍在插件进程里跑完，下次
// 列模型自动带上，用户不需要再点。
//
// 钩子返回的必须是「完整的 OpenCode 模型形态」：magpie 原样接收钩子的条目，
// 精简声明会被读成不支持推理、不支持工具、不能看图。

import { PATHS, TIMEOUT_MS, UA, apiBase, canonicalModelId, isAutoAlias, siteBase } from "./sites.mjs"
import { expiredError, ledgerTiers } from "./net.mjs"
import { applyLearned, isTested, needsProbe, rememberLearned, PROBE_VERSION } from "./learned.mjs"
import { RATE_POLLS, RATE_POLL_MS, rateFromTiers } from "./rates.mjs"
import { effortsFrom, effortsFromError } from "./efforts.mjs"
import { reasoningInBody, reasoningInText } from "./probe.mjs"
import { drawerOf, drawersFor, prepareDrawers } from "./media.mjs"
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
  const raw = canonicalModelId(id)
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

function modalitiesOf(modality, drawer) {
  if (drawer) {
    // 画图模型：文字提示词都要，图生图/改图还要收图。
    return drawer.edit
      ? { input: { text: true, image: true }, output: { text: false, image: true }, attachment: true }
      : { input: { text: true }, output: { text: false, image: true }, attachment: false }
  }
  if (modality === "image") {
    return { input: { text: true, image: true }, output: { text: false, image: true }, attachment: true }
  }
  if (modality === "vision") {
    return { input: { text: true, image: true }, output: { text: true }, attachment: true }
  }
  // 纯文本只写 text: true，不写 image: false —— 后者在 magpie 里是「明确
  // 不收图」，会让网关先拿别的模型把图描述成文字再发过来。
  return { input: { text: true }, output: { text: true }, attachment: false }
}

export function modelEntry(profile, id, created) {
  const rawId = String(id || "")
  const modelId = canonicalModelId(rawId)
  const known = entryOf(profile.id, modelId)
  const drawer = drawerOf(profile.id, modelId)
  const modality = drawer || modalityOf(known) === "image" ? "image" : modalityOf(known)
  const isImage = modality === "image"
  const { input, output, attachment } = modalitiesOf(modality, drawer)
  const context = contextOf(known)
  const rate = rateOf(profile, modelId) ?? (typeof drawer?.rate === "number" && drawer.rate > 0 ? drawer.rate : undefined)
  const efforts = isImage ? [] : effortsOf(known)
  const dead = isListedDead(profile.id, modelId) || statusFromValue(known?.status) === "deprecated"
  const pub = publicModelId(modelId)
  return {
    id: pub,
    providerID: profile.id,
    name: modelName(modelId, known?.name),
    api: { id: rawId, url: apiBase(profile), npm: "@ai-sdk/openai-compatible" },
    status: dead ? "deprecated" : "active",
    // 窗口：实测值 > 仓库声明值 > 128K。dsh 按「窗口 − 72K」当压缩阈值，
    // 报小了会把 1M 的对话在 5 万令牌处就压掉。画图模型没有对话窗口。
    limit: isImage ? { context: context ?? 0, output: 0 } : { context: context ?? 128000, output: 8192 },
    // 计费是魔粒按次扣，不按 token，所以成本字段报 0（和上游两个插件一致）。
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    options: {},
    headers: {},
    capabilities: {
      temperature: !isImage,
      // 只信实测：/models 回不了「这是不是思考模型」，猜一个 true 会让用户
      // 在非思考模型上看到强度选择器，选了也不生效。
      reasoning: !isImage && known?.reasoning === true,
      attachment,
      toolcall: !isImage,
      input,
      output,
      interleaved: false,
    },
    release_date: releaseDate(created),
    // 推理强度：sync 或手动探测从网关 400 枚举里读出来的，模型卡只兜底。
    // 空对象表示「这个模型没有分档」，不是「还没做」。
    variants: Object.fromEntries(efforts.map((e) => [e, { reasoningEffort: e }])),
    // 魔粒倍率：调一次扣多少魔粒，只写实测过的（画图模型是发现时的每次成本）。
    // magpie 的模型选择器会把它画成「2×」这样的标签。
    ...(rate !== undefined ? { rate } : {}),
    // 画图模型在模型旁标一下是文生图还是也能改图 / 只能图生图。
    ...(drawer ? { tag: drawer.kind === "img2img" ? "图生图/改图" : drawer.edit ? "文生图/改图" : "文生图" } : {}),
  }
}

// 未登录时给选择器的那份：catalog 里确认可调的，死模型不进列表。
// denied / blocked 也不进 —— 它们不是「模型没了」，而是「这个账号现在调不动」，
// 列出来只会让用户挨个点出 401。登录后实时目录里它们照样在（status=active），
// 换个账号或绑定阿里云之后直接可用。
export function fallbackEntries(profile) {
  applyLearned(loadCatalog())
  const chatIds = Object.keys(siteModels(profile.id)).filter((id) => {
    const status = entryOf(profile.id, id)?.status
    // blocked：这个账号调不动（换账号能好）；error：上次探活没结论。
    // 两类都不算「确认可调」，不进兜底。
    if (status === "denied" || status === "blocked" || status === "error") return false
    return statusFromValue(status) === "active" && !isListedDead(profile.id, id)
  })
  // 画图模型不在 /v1/models 里，来自发现缓存或 catalog.json 的预缓存。
  const drawerIds = drawersFor(profile.id).map((d) => d.id)
  const ids = uniquePublicIds(profile.id, [...new Set([...chatIds, ...drawerIds])])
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

function cancelBody(response) {
  try {
    response?.body?.cancel?.().catch?.(() => {})
  } catch {}
}

// 推理接口自己返回了 200：用户已经真实花了魔粒，这就是「测到了」。
// 不管入口是「获取模型」还是模型旁的「测试」/正常对话，都只记这一次；
// 免费 GET 的窗口与模态、响应里的 reasoning 和免费 400 枚举的档位随后补齐。
// 响应里能看出思考的，顺便把 probeV 记上（已拿到确定结论）；看不出来的
// 不额外花钱去问，留给下次点「获取模型」时用统一探针补测。
export function needsCallLearning(profileId, id) {
  const raw = canonicalModelId(id)
  return Boolean(raw) && !listedInCatalog(profileId, raw) && !isTested(profileId, raw)
}

export function noteSuccessfulCall(profile, id, token, response, beforePromise) {
  const rawId = String(id || "")
  const modelId = canonicalModelId(rawId)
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
    const reasoning = textRes.status === "fulfilled" ? reasoningInText(textRes.value) : false
    const patch = { ...facts.patch }
    if (reasoning) patch.reasoning = true
    if (Object.keys(patch).length) rememberLearned(profile.id, modelId, patch)

    // 档位探针必须发实际调用的上游 id（可能带 :auto 后缀）；读模型页和存档用去掉后缀的原 id。
    const menuTask = reasoning ? effortMenu(profile, rawId || modelId, token) : null
    const [measured, menu] = await Promise.all([rateTask, menuTask])
    const extra = {}
    if (measured) {
      extra.rate = measured.rate
      extra.rateTier = measured.tier
    }
    if (reasoning) {
      const efforts = menu ?? (facts.readme ? effortsFrom(facts.readme) : [])
      if (efforts.length) extra.efforts = efforts
      extra.probeV = PROBE_VERSION
    }
    if (Object.keys(extra).length) rememberLearned(profile.id, modelId, extra)
  })().catch(() => {}).finally(() => {
    if (inflight.get(k) === job) inflight.delete(k)
  })
  inflight.set(k, job)
  return job
}

// 一次最小请求，同时回答「这个新 id 现在能不能调、是不是思考模型、有哪些
// 档位」。请求体固定带一个非法的 reasoning_effort: "__probe__"：
//   - 思考模型：网关参数校验不过，回 400 + 合法档位枚举（没走到推理，0 魔粒）；
//     能回枚举说明已经路由到某个 provider 并校验了参数，按 ok 记
//   - 非思考模型：忽略这个字段，照常回 200（就是原本探活要花的那次最小 chat）
//   - 401/403 denied、404 gone、429 limited、其余 400 unsupported
// charged 表示这一笔真的扣了魔粒（200），后面才去读账单算倍率。
async function probeAlive(profile, id, token) {
  try {
    const res = await fetch(`${apiBase(profile)}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": UA },
      body: JSON.stringify({
        model: id,
        messages: [{ role: "user", content: "ok" }],
        max_tokens: 4,
        reasoning_effort: "__probe__",
      }),
      signal: AbortSignal.timeout(ENRICH_TIMEOUT_MS),
    })
    const text = await res.text().catch(() => "")
    if (res.status === 200) {
      let body = null
      try {
        body = JSON.parse(text)
      } catch {}
      return { status: "ok", reasoning: reasoningInBody(body), efforts: [], charged: true }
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
      const efforts = effortsFromError(String(error))
      if (efforts.length) return { status: "ok", reasoning: true, efforts, charged: false }
      return { status: "unsupported", error: String(error).slice(0, 500) }
    }
    return null
  } catch {
    return null
  }
}

// 对一个需要（重新）探测的模型跑一次统一探针。拿到明确结论（200 或 400 档位
// 枚举）才落 testedAt + probeV；之后不再探。200 那一笔才去读账单算倍率。
async function probeNewModel(profile, id, token) {
  const rawId = String(id || "")
  const modelId = canonicalModelId(rawId)
  const base = siteBase(profile)
  const [meta, config, before] = await Promise.allSettled([
    getJson(`${base}/api/v1/models/${modelId}`),
    getJson(`${base}/api/v1/models/${modelId}/repo?Revision=master&FilePath=config.json`),
    ledgerTiers(profile, token, AbortSignal.timeout(3000)),
  ])

  const facts = factsFrom(
    meta.status === "fulfilled" ? meta.value : null,
    config.status === "fulfilled" ? config.value : null,
  )
  const patch = { ...facts.patch }

  const probe = await probeAlive(profile, rawId, token)
  if (!probe || probe.status !== "ok") return

  // 400 枚举（0 魔粒）或 200 都算测到了：先落盘永久标记 + 版本号，后面免费步骤
  // 即使失败或进程退出，这个模型也算测过，不会再花第二次。
  const efforts = probe.reasoning
    ? (probe.efforts.length ? probe.efforts : (facts.readme ? effortsFrom(facts.readme) : []))
    : []
  patch.status = "ok"
  patch.reasoning = probe.reasoning
  patch.efforts = efforts
  patch.testedAt = Date.now()
  patch.probeV = PROBE_VERSION
  rememberLearned(profile.id, modelId, patch)

  // 只有 200 那一笔真的扣了魔粒，才有前后账单差可读；400 枚举没花钱，也就
  // 没有倍率——留给之后真实调用时补，或发版前 npm run rate 批量测。
  if (!probe.charged) return
  if (before.status !== "fulfilled" || !before.value) return
  const measured = await pollRate(profile, token, before.value)
  if (measured) rememberLearned(profile.id, modelId, { rate: measured.rate, rateTier: measured.tier })
}

// 给已知的思考模型要一份档位枚举（发带非法 reasoning_effort 的探针，网关回
// 400 枚举、不扣费）。拿不到枚举就返回 null，交给模型卡兜底。
async function effortMenu(profile, id, token) {
  const probe = await probeAlive(profile, id, token)
  if (!probe || probe.status !== "ok" || !probe.reasoning) return null
  return probe.efforts.length ? probe.efforts : null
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

// 这次手动获取模型要测哪些：catalog 原文件里没有，且 learned 里没有当前版本
// probeV 结论的（没测过，或旧版探测逻辑留下的结论要按新探针重测一次）。
function untestedIds(profileId, rows) {
  return rows.filter((m) => !listedInCatalog(profileId, m.id) && needsProbe(profileId, m.id))
}

export async function modelsFor(profile, providerModels, auth, signal, opts = {}) {
  applyLearned(loadCatalog())
  const fallback = providerModels && Object.keys(providerModels).length ? providerModels : fallbackEntries(profile)
  const key = auth?.type === "api" ? String(auth.key || "").trim() : ""
  if (!key) return fallback

  // 和 /v1/models 并行：点「重新获取模型」时重新发现画图模型；平时只第一次
  // 补一次。全程免费、不花魔粒，也不影响下面聊天模型的探测逻辑。
  const drawerTask = prepareDrawers(profile, { refresh: opts?.refresh === true, signal }).catch(() => null)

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
    // :auto 是 API-Provider 的自动选择别名，不是模型本身：带后缀的行全部丢掉，
    // 只保留不带后缀的原模型 id。只存在 :auto 的模型没有魔粒额度（调用回
    // 409 PROVIDER_API_KEY_NOT_CONFIGURED），不能当新模型列出来再拿去探测。
    rows = data
      .filter((m) => typeof m?.id === "string" && m.id && !isAutoAlias(m.id))
      .map((m) => ({ id: m.id, created: m.created }))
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
    await Promise.allSettled([...pending, drawerTask])
    applyLearned(loadCatalog())
  } else {
    await drawerTask
  }

  // 画图模型不在 /v1/models 里，补到同一个列表里（同 id 不重复）。
  const seen = new Set(rows.map((m) => m.id))
  for (const d of drawersFor(profile.id)) {
    if (!d?.id || seen.has(d.id)) continue
    seen.add(d.id)
    rows.push({ id: d.id })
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