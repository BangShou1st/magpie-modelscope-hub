// 画图模型（文生图 / 图像编辑）的发现与元数据。
//
// 魔搭的 /v1/models 只列聊天模型（外加两个图生图模型），真正的文生图模型
// （Qwen-Image、Z-Image、FLUX.2……）不在里面。好在模型库和模型页有两个
// 免费的公开接口：
//
//   PUT  {site}/api/v1/dolphin/models
//        按「支持推理 API-Inference」+ 图像任务筛出候选（按默认热度排序）
//   GET  {site}/api/v1/inference/list_model_providers?ModelId=…
//        确认该模型在 API-Inference 上真的有 provider，顺便读到每次扣多少魔粒
//   GET  {site}/api/v1/inference/{id}/api_inference_example
//        读它是文生图还是图生图、示例里带不带 image_url（能不能改图）
//
// 全流程免费、不花魔粒，也不需要手写模型表：用户点「重新获取模型」时重新
// 发现一次；发现结果写进 learned.json（media.drawers），平时直接复用。
// catalog.json 里的 sites.<id>.drawers 是发版时 sync 出来的预缓存，没联网
// 或还没发现过时兜底用。

import { UA, canonicalModelId, siteBase } from "./sites.mjs"
import { loadCatalog } from "./catalog.mjs"
import { DRAWER_VERSION, learnedMedia, rememberDrawers } from "./learned.mjs"

const LIBRARY_PAGES = 3
const PAGE_SIZE = 100
const CANDIDATES = 60
const LIMIT = 12
const REQUEST_TIMEOUT_MS = 8000
const FIRST_WAIT_MS = 4500
const REFRESH_WAIT_MS = 12000

const inflight = new Map()

function tailOf(id) {
  const raw = String(id || "")
  const slash = raw.lastIndexOf("/")
  return slash >= 0 ? raw.slice(slash + 1) || raw : raw
}

function joinSignal(signal, ms) {
  const timeout = AbortSignal.timeout(ms)
  if (!signal) return timeout
  try {
    return AbortSignal.any([signal, timeout])
  } catch {
    return timeout
  }
}

async function fetchJson(url, { method = "GET", body, signal, ms = REQUEST_TIMEOUT_MS } = {}) {
  const res = await fetch(url, {
    method,
    headers: { "user-agent": UA, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: joinSignal(signal, ms),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

// 模型库里混着几万个 LoRA 和第三方 Checkpoint：它们也能调，但一次列 12 个
// 个人转存模型没有意义。只留官方/主体系的基础模型（MiniMax-H3-Image 这类
// 带着官方标签的保留；纯 LoRA、Checkpoint、无标签的第三方转存剔除）。
export function isDrawerCandidate(m) {
  if (!m || typeof m !== "object") return false
  const tasks = (Array.isArray(m.Tasks) ? m.Tasks : []).map((t) => t?.Name).filter(Boolean)
  if (!tasks.some((t) => t === "text-to-image-synthesis" || t === "image-to-image")) return false
  const tags = (Array.isArray(m.Tags) ? m.Tags : []).map((t) => String(t).toLowerCase())
  if (tags.some((t) => t === "lora" || t === "checkpoint" || t === "ckpt")) return false
  const name = String(m.Name || "")
  if (/lora/i.test(name)) return false
  const owner = String(m.Path || "").toLowerCase()
  const base = (Array.isArray(m.BaseModel) ? m.BaseModel : m.BaseModel ? [m.BaseModel] : [])
    .map((b) => String(b || "").trim())
    .filter(Boolean)
  if (base.length && tags.length === 0) {
    const owners = base.map((b) => b.split("/")[0].toLowerCase()).filter(Boolean)
    if (owners.length && !owners.includes(owner)) return false
  }
  return true
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let at = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (at < items.length) {
      const i = at++
      out[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return out
}

async function libraryPage(profile, page, signal) {
  const body = {
    PageSize: PAGE_SIZE,
    PageNumber: page,
    SortBy: "Default",
    Target: "",
    SingleCriterion: [{ category: "inference_type", DateType: "int", predicate: "equal", IntValue: 1 }],
    Criterion: [{ category: "tasks", predicate: "contains", values: ["text-to-image-synthesis", "image-to-image"] }],
  }
  const j = await fetchJson(`${siteBase(profile)}/api/v1/dolphin/models`, { method: "PUT", body, signal, ms: REQUEST_TIMEOUT_MS })
  const models = j?.Data?.Model?.Models
  return Array.isArray(models) ? models : []
}

async function providerOf(profile, id, signal) {
  try {
    const j = await fetchJson(
      `${siteBase(profile)}/api/v1/inference/list_model_providers?ModelId=${encodeURIComponent(id)}`,
      { signal },
    )
    const providers = Array.isArray(j?.Data?.Providers) ? j.Data.Providers : []
    if (!providers.length) return null
    const p = providers.find((x) => typeof x?.EstimatedMagicGrainCost === "number") ?? providers[0]
    const cost = Number(p?.EstimatedMagicGrainCost)
    return {
      id,
      ...(Number.isFinite(cost) && cost > 0 ? { rate: cost } : {}),
      ...(typeof p?.CostTier === "string" && p.CostTier ? { tier: p.CostTier } : {}),
    }
  } catch {
    return null
  }
}

async function exampleOf(profile, id, signal) {
  try {
    const j = await fetchJson(`${siteBase(profile)}/api/v1/inference/${encodeURIComponent(id)}/api_inference_example`, { signal })
    const d = j?.Data
    if (!d || typeof d !== "object") return null
    const example = String(d.OpenAiExample || "")
    return {
      img2img: String(d.InferenceType || "").toLowerCase().includes("img2img"),
      imageUrl: /"image_url"\s*:/.test(example),
    }
  } catch {
    return null
  }
}

// catalog 里已经确认是画图模态的模型（比如 /v1/models 里列出的
// Qwen-Image-Edit）：它们可能在模型库热度榜 60 名之外，但照样能画，把它们
// 也拿去查一次成本/示例，补上 tag 和每次魔粒。数据来自 catalog，不写死 id。
function drawerSeeds(profileId) {
  const models = loadCatalog().sites?.[profileId]?.models
  if (!models || typeof models !== "object") return []
  return Object.entries(models)
    .filter(([id, entry]) => Boolean(id) && entry && typeof entry === "object" && entry.modality === "image")
    .map(([id]) => id)
}

// 发现一批可用的画图模型。返回 null 表示模型库完全没问到（网络问题，别覆盖
// 旧缓存）；返回 [] 表示问到了但一个也没筛出来。
export async function discoverDrawers(profile, { signal, limit = LIMIT, seeds } = {}) {
  const seedIds = [...new Set((Array.isArray(seeds) ? seeds : drawerSeeds(profile.id)).filter((id) => typeof id === "string" && id.trim()))]
  const pages = await Promise.allSettled(
    Array.from({ length: LIBRARY_PAGES }, (_, i) => libraryPage(profile, i + 1, signal)),
  )
  const fulfilled = pages.filter((p) => p.status === "fulfilled")
  if (!fulfilled.length) return null
  const rows = fulfilled.flatMap((p) => p.value)

  const seen = new Set(seedIds)
  const candidates = []
  for (const id of seedIds) candidates.push({ id, tasks: [], tags: [], seed: true })
  for (const m of rows) {
    if (!isDrawerCandidate(m)) continue
    const id = `${m.Path || ""}/${m.Name || ""}`.replace(/^\/+|\/+$/g, "")
    if (!id || id === "/" || seen.has(id)) continue
    seen.add(id)
    const tasks = (m.Tasks || []).map((t) => t?.Name).filter(Boolean)
    const tags = (m.Tags || []).map((t) => String(t).toLowerCase())
    candidates.push({ id, tasks, tags })
    if (candidates.length >= CANDIDATES + seedIds.length) break
  }
  if (!candidates.length) return []

  // 按模型库里的默认热度顺序成批确认，凑够 limit 个就停，不用把上百个候选
  // 全部问一遍（每次点击重取最多约 20 个免费请求）。种子模型（catalog 已知
  // 是画图模态）不占这 limit 个名额。
  const picked = []
  let libraryPicked = 0
  for (let i = 0; i < candidates.length && libraryPicked < limit; i += 4) {
    const batch = candidates.slice(i, i + 4)
    const checked = await Promise.all(batch.map((c) => providerOf(profile, c.id, signal)))
    for (let j = 0; j < batch.length; j++) {
      const c = batch[j]
      const p = checked[j]
      if (!p) continue
      if (!c.seed) {
        if (libraryPicked >= limit) continue
        libraryPicked++
      }
      picked.push({ ...p, tasks: c.tasks, tags: c.tags })
    }
  }
  if (!picked.length) return []

  const examples = await mapLimit(picked, 4, (p) => exampleOf(profile, p.id, signal))
  return picked.map((p, i) => {
    const ex = examples[i]
    const kind = ex ? (ex.img2img ? "img2img" : "txt2img") : p.tasks.includes("image-to-image") && !p.tasks.includes("text-to-image-synthesis") ? "img2img" : "txt2img"
    const edit = ex ? ex.img2img || ex.imageUrl : kind === "img2img" || p.tags.includes("image-editing")
    const out = { id: p.id, kind, edit }
    if (p.rate !== undefined) out.rate = p.rate
    if (p.tier) out.tier = p.tier
    if (p.tasks.length) out.tasks = p.tasks
    return out
  })
}

function waitFor(promise, ms, signal) {
  return new Promise((resolve) => {
    let done = false
    let timer
    const finish = (value) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      resolve(value)
    }
    timer = setTimeout(() => finish(null), ms)
    if (signal) {
      if (signal.aborted) finish(null)
      else signal.addEventListener("abort", () => finish(null), { once: true })
    }
    promise.then(finish, () => finish(null))
  })
}

function startDiscover(profile, signal) {
  const running = inflight.get(profile.id)
  if (running) return running
  const job = discoverDrawers(profile, { signal })
    .then((list) => {
      // 只在确实拿到列表时写缓存；空列表不覆盖已有结果。
      if (list && list.length) rememberDrawers(profile.id, list, DRAWER_VERSION)
      return list
    })
    .catch(() => null)
    .finally(() => {
      if (inflight.get(profile.id) === job) inflight.delete(profile.id)
    })
  inflight.set(profile.id, job)
  return job
}

function mediaCurrent(profileId) {
  const media = learnedMedia(profileId)
  return Boolean(media && media.scannedAt > 0 && (Number(media.version) || 0) >= DRAWER_VERSION)
}

// 列模型时调用：用户点「重新获取模型」（refresh）时重新发现并最多等 12 秒；
// 平时只在还没发现过/发现版本旧时后台补一次，最多等 4.5 秒，超时就让这次
// 列表先用 catalog.json 的预缓存返回。全程不花魔粒。
export function prepareDrawers(profile, { refresh = false, signal } = {}) {
  if (refresh) return waitFor(startDiscover(profile, signal), REFRESH_WAIT_MS, signal)
  if (mediaCurrent(profile.id)) return Promise.resolve(null)
  return waitFor(startDiscover(profile, null), FIRST_WAIT_MS, signal)
}

export function drawersFor(profileId) {
  const media = learnedMedia(profileId)
  if (media && media.scannedAt > 0) return media.drawers
  const site = loadCatalog().sites?.[profileId]
  const list = Array.isArray(site?.drawers) ? site.drawers : []
  return list
    .filter((d) => d && typeof d.id === "string" && d.id)
    .map((d) => ({
      id: d.id,
      kind: d.kind === "img2img" ? "img2img" : "txt2img",
      edit: d.edit === true,
      ...(typeof d.rate === "number" && d.rate > 0 ? { rate: d.rate } : {}),
      ...(typeof d.tier === "string" && d.tier ? { tier: d.tier } : {}),
      ...(Array.isArray(d.tasks) ? { tasks: d.tasks } : {}),
    }))
}

export function drawerOf(profileId, model) {
  const raw = canonicalModelId(model)
  if (!raw) return undefined
  const list = drawersFor(profileId)
  return list.find((d) => d.id === raw) ?? list.find((d) => tailOf(d.id) === raw)
}

export function resolveRawModel(profileId, model) {
  return drawerOf(profileId, model)?.id ?? canonicalModelId(model)
}

export function resetMediaCache() {
  inflight.clear()
}