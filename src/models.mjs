// 模型列表。
//
// provider.models 钩子每次列 provider 时被问一次（magpie 用该 provider 的
// 第一个账号身份来问），所以缓存按 token 存在，30 分钟内不重复打 /models。
// 登录前或不登录时，返回 catalog 里那些确认可调的 —— 不再是一份手写兜底。
//
// 钩子返回的必须是「完整的 OpenCode 模型形态」：magpie 原样接收钩子的条目，
// 精简声明会被读成不支持推理、不支持工具、不能看图。
//
// 模型知识都从 catalog.json 读（见 src/catalog.mjs）。目录里出现 catalog
// 没见过的 id 时，这里补探两样：免费的那半（模型页的 pipeline 标签、仓库
// config.json 的声明窗口，两个 GET），以及一次最小 chat —— 新上架的模型
// 到底能不能调、是不是思考模型，只有真发一次才知道。每个新 id 花 1 魔粒，
// 但比让用户点进去吃 401 强。档位枚举仍然留给 sync：那要额外请求。
//
// 补探只做最新的几个：magpie 给 models 钩子的预算是 20 秒（pluginListWait），
// 一次上架一批模型时不能把选择器拖到转圈，剩下的留给下一次列模型。

import { PATHS, TIMEOUT_MS, UA, apiBase, siteBase } from "./sites.mjs"
import { expiredError } from "./net.mjs"
import { contextOf, displayName, effortsOf, entryOf, isListedDead, modalityOf, rateOf, remember, siteModels, statusFromValue } from "./catalog.mjs"

const MODELS_TTL_MS = 30 * 60 * 1000
const STATE_MAX = 256
const modelsCache = new Map()

// 补探：最多几个、每个多久。一次上架一批模型时不能把 20 秒预算吃光，
// 剩下的留给下一次列模型（结果记在内存里，不会重复探）。
const ENRICH_MAX = 3
const ENRICH_TIMEOUT_MS = 5000
const ENRICH_RETRY_MS = 10 * 60 * 1000
const enrichTried = new Map()

function rememberList(key, value) {
  modelsCache.set(key, { at: Date.now(), value })
  while (modelsCache.size > STATE_MAX) modelsCache.delete(modelsCache.keys().next().value)
  return value
}

export function resetModelsCache() {
  modelsCache.clear()
  enrichTried.clear()
}

function releaseDate(created) {
  if (!created || !Number.isFinite(created)) return ""
  const d = new Date(created * 1000)
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10)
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
    name: known?.name || displayName(id),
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
    // 推理强度：只有 sync 时逐档实测通过的才写进来。空对象表示「这个模型
    // 没有分档」，不是「还没做」。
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
// 和 sync 里的 statusFromProbe 同一套判定，只是不读档位（那要额外请求）。
async function probeAlive(profile, id, token) {
  try {
    const res = await fetch(`${apiBase(profile)}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": UA },
      body: JSON.stringify({ model: id, messages: [{ role: "user", content: "ok" }], max_tokens: 4 }),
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
    if (res.status === 400) return { status: "unsupported" }
    return null
  } catch {
    return null
  }
}

// 目录里的新 id：两个免费的 GET，加一次最小 chat。失败就沉默 —— 目录照列，
// 属性按默认值，下次列模型再试（十分钟内不重复试同一个）。
async function enrich(profile, id, token) {
  const now = Date.now()
  const tried = enrichTried.get(id)
  if (tried && now - tried < ENRICH_RETRY_MS) return
  enrichTried.set(id, now)
  while (enrichTried.size > STATE_MAX) enrichTried.delete(enrichTried.keys().next().value)

  const base = siteBase(profile)
  const [meta, config] = await Promise.allSettled([
    getJson(`${base}/api/v1/models/${id}`),
    getJson(`${base}/api/v1/models/${id}/repo?Revision=master&FilePath=config.json`),
  ])

  const patch = {}
  if (meta.status === "fulfilled") {
    const tasks = meta.value?.Data?.Tasks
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
  if (token) {
    const probe = await probeAlive(profile, id, token)
    if (probe) Object.assign(patch, probe)
  }
  if (Object.keys(patch).length) remember(profile.id, id, patch)
}

export async function modelsFor(profile, providerModels, auth, signal) {
  const fallback = providerModels && Object.keys(providerModels).length ? providerModels : fallbackEntries(profile)
  const key = auth?.type === "api" ? String(auth.key || "").trim() : ""
  if (!key) return fallback
  const hit = modelsCache.get(key)
  if (hit && Date.now() - hit.at < MODELS_TTL_MS) return hit.value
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
    const rows = data.filter((m) => typeof m?.id === "string" && m.id).map((m) => ({ id: m.id, created: m.created }))
    if (!rows.length) return fallback

    // 新上架的排前面：一次上架一批时，先补探测最新的那几个。
    const unknown = rows
      .filter((m) => !entryOf(profile.id, m.id))
      .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))
      .slice(0, ENRICH_MAX)
    if (unknown.length) await Promise.all(unknown.map((m) => enrich(profile, m.id, key)))

    const out = Object.fromEntries(rows.map((m) => [m.id, modelEntry(profile, m.id, m.created)]))
    if (!Object.keys(out).length) return fallback
    return rememberList(key, out)
  } catch (err) {
    if (err?.signIn === "expired") throw err
    return fallback
  }
}
