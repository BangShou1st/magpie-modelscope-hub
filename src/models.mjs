// 模型列表。
//
// provider.models 钩子每次列 provider 时被问一次（magpie 用该 provider 的
// 第一个账号身份来问），所以缓存按 token 存在，2 分钟内不重复打 /models。
// 登录前或不登录时，返回 catalog 里那些确认可调的 —— 不再是一份手写兜底。
//
// 钩子返回的必须是「完整的 OpenCode 模型形态」：magpie 原样接收钩子的条目，
// 精简声明会被读成不支持推理、不支持工具、不能看图。
//
// 模型知识都从 catalog.json 读（见 src/catalog.mjs）。目录里出现 catalog
// 没见过的 id 时，这里补探三样：免费的那半（模型页的 pipeline 标签、仓库
// config.json 的声明窗口，两个 GET），一次最小 chat（能不能调、是不是思考
// 模型），复用这次 chat 的前后账单差（一次扣多少魔粒），再对思考模型发一次
// 非法 reasoning_effort 拿网关的档位枚举（400，不计费；模型卡兜底）。每个
// 新 id 花 1–2 魔粒，但比让用户点进去吃 401 强；结果同时写 catalog 内存和
// learned 缓存，重启不丢。
//
// 补探只做最新的几个：magpie 给 models 钩子的预算是 20 秒（pluginListWait），
// 一次上架一批模型时不能把选择器拖到转圈，剩下的留给下一次列模型。

import { PATHS, TIMEOUT_MS, UA, apiBase, siteBase } from "./sites.mjs"
import { beijingDay, expiredError, ledgerTiers } from "./net.mjs"
import { applyLearned, rememberLearned } from "./learned.mjs"
import { RATE_POLLS, RATE_POLL_MS, rateFromTiers } from "./rates.mjs"
import { effortsFrom, effortsFromError } from "./efforts.mjs"
import {
  contextOf,
  displayName,
  effortsOf,
  entryOf,
  isListedDead,
  loadCatalog,
  modalityOf,
  rateOf,
  remember,
  siteModels,
  statusFromValue,
} from "./catalog.mjs"

// 只缓存原始 /v1/models 列表，2 分钟内不重复打厂商；最终条目每次从
// catalog + learned 重建，这样运行时补探的窗口/倍率/档位下一次列模型
// 就能看到，不会被一份旧的成品列表挡住。
const MODELS_TTL_MS = 2 * 60 * 1000
const STATE_MAX = 256
const modelsCache = new Map()

// 补探：最多几个、每个多久。一次上架一批模型时不能把 20 秒预算吃光，
// 剩下的留给下一次列模型（结果会写进 catalog 内存和 learned 缓存）。
const ENRICH_MAX = 3
const ENRICH_TIMEOUT_MS = 5000
const ENRICH_RETRY_MS = 10 * 60 * 1000
const RATE_BUDGET_MS = 4500
const enrichTried = new Map()

function rememberList(key, rows) {
  modelsCache.set(key, { at: Date.now(), rows })
  while (modelsCache.size > STATE_MAX) modelsCache.delete(modelsCache.keys().next().value)
  return rows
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
    // 推理强度：sync 或运行时从网关 400 枚举里读出来的，模型卡只兜底。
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

// 目录里的新 id：两个免费的 GET，加一次最小 chat。失败就沉默 —— 目录照列，
// 属性按默认值，下次列模型再试（十分钟内不重复试同一个）。
async function enrich(profile, id, token) {
  const now = Date.now()
  const tried = enrichTried.get(id)
  if (tried && now - tried < ENRICH_RETRY_MS) return
  enrichTried.set(id, now)
  while (enrichTried.size > STATE_MAX) enrichTried.delete(enrichTried.keys().next().value)

  // 已知 ok、只是没倍率：别再跑一遍 meta/config/status，免得一次临时 400
  // 把目录里确认可调的模型标死；只补一次 chat + 账单。
  const known = entryOf(profile.id, id)
  const fromLearned = known?.__learned instanceof Set ? known.__learned : null
  const staleStatus = fromLearned?.has("status") &&
    (() => {
      const age = daysSince(known.checked)
      return age === null || age >= 7
    })()
  if (!staleStatus && known?.status === "ok" && known.modality !== "image" && typeof known.rate !== "number") {
    await measureRate(profile, id, token)
    return
  }

  const base = siteBase(profile)
  const [meta, config, before] = await Promise.allSettled([
    getJson(`${base}/api/v1/models/${id}`),
    getJson(`${base}/api/v1/models/${id}/repo?Revision=master&FilePath=config.json`),
    token ? ledgerTiers(profile, token, AbortSignal.timeout(3000)) : Promise.resolve(null),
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
  if (token) {
    const probe = await probeAlive(profile, id, token)
    if (probe) {
      const probeFields = { ...probe }
      delete probeFields.error
      Object.assign(patch, probeFields)
      if (probe.status === "ok") {
        // 这次探活本来就扣了 1–2 魔粒；前后读两次账单，把单价一起读出来。
        // 账单是 (天, 档位) 聚合的，只有一个档位变化才归因，否则不猜。
        patch.rateTried = now
        const rateTask = before.status === "fulfilled" && before.value
          ? pollRate(profile, token, before.value)
          : null
        // 档位与账单轮询并行，别把 20 秒预算串行吃掉。
        const menuTask = probe.reasoning ? effortMenu(profile, id, token) : null
        const [measured, menu] = await Promise.all([rateTask, menuTask])
        if (measured) {
          patch.rate = measured.rate
          patch.rateTier = measured.tier
        }
        const efforts = probe.reasoning
          ? (menu ?? (readme ? effortsFrom(readme) : []))
          : []
        if (efforts.length) patch.efforts = efforts
      }
    }
  }
  patch.checked = beijingDay()
  if (Object.keys(patch).length) {
    remember(profile.id, id, patch)
    rememberLearned(profile.id, id, patch)
  }
}

// 只补倍率：不动 status/窗口/档位。一次 chat + 账单轮询；读不到账单就
// 不花这次 chat，直接留到下一个小时。
async function measureRate(profile, id, token) {
  const patch = { rateTried: Date.now() }
  const before = await ledgerTiers(profile, token, AbortSignal.timeout(3000)).catch(() => null)
  if (before) {
    const probe = await probeAlive(profile, id, token)
    if (probe?.status === "ok") {
      const measured = await pollRate(profile, token, before)
      if (measured) {
        patch.rate = measured.rate
        patch.rateTier = measured.tier
      }
    }
  }
  remember(profile.id, id, patch)
  rememberLearned(profile.id, id, patch)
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

function daysSince(date) {
  const raw = String(date || "").trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null
  const then = Date.parse(`${raw}T00:00:00Z`)
  const today = Date.parse(`${beijingDay()}T00:00:00Z`)
  return Number.isFinite(then) ? Math.floor((today - then) / 86400e3) : null
}

// 什么时候该重新探一个 id：
//   - catalog 里没有，或没有 status
//   - status 是 learned 填的，但已经超过 7 天（运行时结论会过期）
//   - status=ok、不是画图、但还没有倍率，且距离上次测倍率超过 1 小时
function needsProbe(providerId, id) {
  const entry = entryOf(providerId, id)
  if (!entry || !entry.status) return true
  const fromLearned = entry.__learned instanceof Set ? entry.__learned : null
  if (fromLearned?.has("status")) {
    const age = daysSince(entry.checked)
    if (age === null || age >= 7) return true
  }
  if (
    entry.status === "ok" &&
    entry.modality !== "image" &&
    typeof entry.rate !== "number"
  ) {
    const tried = Number(entry.rateTried) || 0
    if (!tried || Date.now() - tried > 60 * 60 * 1000) return true
  }
  return false
}

export async function modelsFor(profile, providerModels, auth, signal) {
  applyLearned(loadCatalog())
  const fallback = providerModels && Object.keys(providerModels).length ? providerModels : fallbackEntries(profile)
  const key = auth?.type === "api" ? String(auth.key || "").trim() : ""
  if (!key) return fallback

  let rows
  const hit = modelsCache.get(key)
  if (hit && Date.now() - hit.at < MODELS_TTL_MS) {
    rows = hit.rows
  } else {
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

      // 新上架的排前面；已经试过的排后面，避免同一批里前 3 个失败时
      // 后面的模型永远轮不到。
      const unknown = rows
        .filter((m) => needsProbe(profile.id, m.id))
        .sort((a, b) => {
          const tried = (enrichTried.get(a.id) ?? 0) - (enrichTried.get(b.id) ?? 0)
          return tried || (b.created ?? 0) - (a.created ?? 0)
        })
        .slice(0, ENRICH_MAX)
      if (unknown.length) await Promise.all(unknown.map((m) => enrich(profile, m.id, key)))
      rememberList(key, rows)
    } catch (err) {
      if (err?.signIn === "expired") throw err
      return fallback
    }
  }

  const out = Object.fromEntries(rows.map((m) => [m.id, modelEntry(profile, m.id, m.created)]))
  return Object.keys(out).length ? out : fallback
}
