// 运行时学到的属性：用户主动点「获取模型」时，对 catalog 里没有的模型
// 做一次探测，测到的窗口/模态/状态/倍率/档位永久保存在这里。
//
// 规则：
//   - 只有探针给出明确结论才写入 testedAt + probeV：chat 返回 200，或者
//     400 + 档位枚举（网关已把请求路由到 provider 并校验了参数）。超时、
//     断网、401/429/5xx、其它 400 不算测过，下次用户手动获取模型可以再试。
//   - probeV 是探测逻辑的版本号。改过「怎么测思考/档位」就抬 PROBE_VERSION：
//     旧版本写下的记录（没有 probeV 或低于当前）会在下次点「获取模型」时按
//     新探针自动重测一次，测完才写新的 probeV。
//   - 写过当前版本 probeV 就永远不再探，没有任何过期/重试计时。
//   - 合并进 catalog 时 catalog 已有的字段优先，学到的只补空。
//
// 文件默认 %LOCALAPPDATA%\magpie-modelscope-hub\learned.json（Windows）
// 或 ~/.cache/magpie-modelscope-hub/learned.json；MAGPIE_MODELSCOPE_LEARNED
// 可以改路径，设成 off 就只记在进程内存里不落盘（测试用）。

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { canonicalModelId } from "./sites.mjs"

const OFF = "off"

// 探测逻辑版本。v1：看 chat 200 响应里有没有 reasoning_content（会漏掉
// reasoning_effort 被忽略的模型，比如 1214 / Xing4.0）；v2：统一用带非法
// reasoning_effort 的探针 + 多家 400 文案解析。抬它会让旧 learned 记录自动重测。
export const PROBE_VERSION = 2

// 画图模型（catalog.drawers / learned.media）的发现逻辑版本。 /v1/models
// 不列文生图模型，只能从魔搭模型库 + 模型页的 API-Inference 信息里找。
// 改过筛选/读取方式就抬它，用户下次列模型时会重新发现一次（全程免费）。
export const DRAWER_VERSION = 1

const FIELDS = new Set([
  "name",
  "modality",
  "pipeline",
  "ctx",
  "ctxReal",
  "status",
  "reasoning",
  "efforts",
  "rate",
  "rateTier",
  "testedAt",
  "probeV",
])

let cache
let cachePath

function defaultPath() {
  const fromEnv = process.env.MAGPIE_MODELSCOPE_LEARNED
  if (fromEnv === OFF) return ""
  if (fromEnv) return fromEnv
  const base = process.env.LOCALAPPDATA || process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache")
  return path.join(base, "magpie-modelscope-hub", "learned.json")
}

export function learnedFile() {
  if (cachePath === undefined) cachePath = defaultPath()
  return cachePath
}

// 老版本 learned 里可能有 status=ok / rate 却没有 testedAt：那说明当时
// 确实吃过一次 200，补上永久标记。没有成功证据的旧条目（只有 rateTried、
// checked 或 limited/error 状态）直接丢弃 —— 它们没真正测到，不算测过。
function normalizeStored(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return null
  const out = {}
  for (const key of FIELDS) {
    if (patch[key] !== undefined) out[key] = patch[key]
  }
  if (typeof out.testedAt !== "number" || !Number.isFinite(out.testedAt) || out.testedAt <= 0) {
    const proved = patch.status === "ok" || typeof patch.rate === "number"
    if (!proved) return null
    out.testedAt = Number(patch.rateTried) || 1
  }
  return Object.keys(out).length ? out : null
}

// 画图模型记录：发现时写进 learned.json 的 sites.<id>.media，字段很少：
//   { id: "Qwen/Qwen-Image", kind: "txt2img", edit: false, rate: 2, tier: "ultra", tasks: [...] }
function normalizeDrawer(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const id = String(raw.id || "").trim()
  if (!id) return null
  const out = { id, kind: raw.kind === "img2img" ? "img2img" : "txt2img", edit: raw.edit === true }
  if (typeof raw.rate === "number" && Number.isFinite(raw.rate) && raw.rate > 0) out.rate = raw.rate
  if (typeof raw.tier === "string" && raw.tier) out.tier = raw.tier
  if (Array.isArray(raw.tasks)) {
    const tasks = raw.tasks.filter((t) => typeof t === "string" && t)
    if (tasks.length) out.tasks = tasks
  }
  return out
}

function normalizeMedia(media) {
  if (!media || typeof media !== "object" || Array.isArray(media)) return null
  if (!Array.isArray(media.drawers)) return null
  const drawers = []
  const seen = new Set()
  for (const raw of media.drawers) {
    const d = normalizeDrawer(raw)
    if (!d || seen.has(d.id)) continue
    seen.add(d.id)
    drawers.push(d)
  }
  const version = Number.isFinite(media.version) ? Number(media.version) : 0
  const scannedAt = Number.isFinite(media.scannedAt) && media.scannedAt > 0 ? Number(media.scannedAt) : 0
  if (!drawers.length && !scannedAt) return null
  return { version, scannedAt, drawers }
}

function writeLearned(file, learned) {
  if (!file) return
  try {
    const dir = path.dirname(file)
    fs.mkdirSync(dir, { recursive: true })
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(learned, null, 2)}\n`)
    fs.renameSync(tmp, file)
  } catch {
    // 缓存目录不可写（只读安装、权限不足）不该影响列模型
  }
}

export function loadLearned() {
  if (cache) return cache
  cache = { sites: {} }
  const file = learnedFile()
  if (!file) return cache
  try {
    const body = JSON.parse(fs.readFileSync(file, "utf8"))
    if (body && typeof body === "object" && body.sites && typeof body.sites === "object") {
      const sites = {}
      for (const [providerId, site] of Object.entries(body.sites)) {
        if (!site || typeof site !== "object") continue
        const entry = {}
        if (site.models && typeof site.models === "object") {
          const models = {}
          for (const [rawId, patch] of Object.entries(site.models)) {
            const normalized = normalizeStored(patch)
            if (!normalized) continue
            // 旧版本曾把带 :auto 别名的模型当成独立模型记进来。别名不是模型，
            // 把记录并回去掉后缀的原 id（原 id 自己的字段优先）。
            const id = canonicalModelId(rawId)
            if (!models[id]) models[id] = normalized
            else if (id !== rawId) models[id] = { ...normalized, ...models[id] }
            else models[id] = { ...models[id], ...normalized }
          }
          if (Object.keys(models).length) entry.models = models
        }
        const media = normalizeMedia(site.media)
        if (media) entry.media = media
        if (Object.keys(entry).length) sites[providerId] = entry
      }
      cache = { sites }
      // 老版本留下的 limited / rateTried / checked 等字段只保留在内存里不够，
      // 顺手把规范化后的结果写回文件，免得用户总看到一份过期格式的缓存。
      if (JSON.stringify(body) !== JSON.stringify(cache)) writeLearned(file, cache)
    }
  } catch {
    // 文件不存在或被改坏：当成空缓存，不挡插件启动
  }
  return cache
}

// 把学到的字段合并进 catalog。catalog 已有的字段不覆盖；之前由 learned
// 填过的字段允许刷新（__learned 记录来源）。
export function applyLearned(catalog) {
  const learned = loadLearned()
  for (const [providerId, site] of Object.entries(learned.sites)) {
    if (!site || typeof site !== "object") continue
    catalog.sites ??= {}
    catalog.sites[providerId] ??= { models: {} }
    const models = (catalog.sites[providerId].models ??= {})
    for (const [id, patch] of Object.entries(site.models ?? {})) {
      if (!patch || typeof patch !== "object") continue
      let target = models[id]
      if (!target) {
        target = models[id] = {}
      }
      const fromLearned = target.__learned instanceof Set ? target.__learned : (target.__learned = new Set())
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) continue
        if (target[key] === undefined || fromLearned.has(key)) {
          target[key] = value
          fromLearned.add(key)
        }
      }
    }
  }
  return catalog
}

export function rememberLearned(providerId, id, patch) {
  if (!patch) return
  const body = {}
  for (const [key, value] of Object.entries(patch)) {
    if (FIELDS.has(key) && value !== undefined) body[key] = value
  }
  if (!Object.keys(body).length) return

  const modelId = canonicalModelId(id)
  if (!modelId) return
  const learned = loadLearned()
  const site = (learned.sites[providerId] ??= { models: {} })
  const models = (site.models ??= {})
  models[modelId] = { ...(models[modelId] ?? {}), ...body }

  const file = learnedFile()
  if (!file) return
  writeLearned(file, learned)
}

export function learnedOf(providerId, id) {
  return loadLearned().sites?.[providerId]?.models?.[canonicalModelId(id)]
}

// 已发现的画图模型（learned.media）。没发现过返回 null，由调用方回落到
// catalog.json 里发版时的预缓存。
export function learnedMedia(providerId) {
  return loadLearned().sites?.[providerId]?.media ?? null
}

// 画图模型发现成功才调用：整份替换 + 记 scannedAt；空列表（真的一个都没
// 找到）也算一次成功发现，但不覆盖已有缓存，免得一次上游抽风把列表清空。
export function rememberDrawers(providerId, drawers, version = DRAWER_VERSION) {
  const list = []
  const seen = new Set()
  for (const raw of Array.isArray(drawers) ? drawers : []) {
    const d = normalizeDrawer(raw)
    if (!d || seen.has(d.id)) continue
    seen.add(d.id)
    list.push(d)
  }
  if (!list.length) return null
  const learned = loadLearned()
  const site = (learned.sites[providerId] ??= {})
  const media = { version: Number(version) || DRAWER_VERSION, scannedAt: Date.now(), drawers: list }
  site.media = media
  const file = learnedFile()
  if (file) writeLearned(file, learned)
  return media
}

// 一个模型是否真的测到过（拿到过明确结论）。测过永久为真，没有过期。
export function isTested(providerId, id) {
  const patch = learnedOf(providerId, id)
  return typeof patch?.testedAt === "number" && patch.testedAt > 0
}

// 「获取模型」时该不该探它：没测过，或者 learned 里是旧版探测逻辑写下的结论
// （没有 probeV 或版本低于当前）。catalog 里已有的模型不走这里。
export function needsProbe(providerId, id) {
  const patch = learnedOf(providerId, id)
  if (!patch) return true
  if (typeof patch.testedAt !== "number" || patch.testedAt <= 0) return true
  return !(typeof patch.probeV === "number" && patch.probeV >= PROBE_VERSION)
}

// 测试用：换一份缓存路径，或清掉内存缓存。
export function _setLearnedPath(next) {
  cachePath = next
  cache = undefined
}

export function _resetLearned() {
  cache = undefined
  cachePath = undefined
}