// 运行时学到的属性：用户主动点「获取模型」时，对 catalog 里没有的模型
// 做一次探测，测到的窗口/模态/状态/倍率/档位永久保存在这里。
//
// 规则：
//   - 只有真正拿到 HTTP 200（扣了魔粒）才写入 testedAt 和结果；超时、
//     断网、401/429/500 等不算测过，下次用户手动获取模型时可以再试。
//   - 一个模型写过 testedAt 就永远不再探测，没有任何过期/重试计时。
//   - 合并进 catalog 时 catalog 已有的字段优先，学到的只补空。
//
// 文件默认 %LOCALAPPDATA%\magpie-modelscope-hub\learned.json（Windows）
// 或 ~/.cache/magpie-modelscope-hub/learned.json；MAGPIE_MODELSCOPE_LEARNED
// 可以改路径，设成 off 就只记在进程内存里不落盘（测试用）。

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const OFF = "off"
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
        if (!site || typeof site !== "object" || !site.models || typeof site.models !== "object") continue
        const models = {}
        for (const [id, patch] of Object.entries(site.models)) {
          const normalized = normalizeStored(patch)
          if (normalized) models[id] = normalized
        }
        if (Object.keys(models).length) sites[providerId] = { models }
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

  const learned = loadLearned()
  const site = (learned.sites[providerId] ??= { models: {} })
  const models = (site.models ??= {})
  models[id] = { ...(models[id] ?? {}), ...body }

  const file = learnedFile()
  if (!file) return
  writeLearned(file, learned)
}

// 一个模型是否真的测到过（吃过一次 200）。测过永久为真，没有过期。
export function isTested(providerId, id) {
  const patch = loadLearned().sites?.[providerId]?.models?.[String(id || "")]
  return typeof patch?.testedAt === "number" && patch.testedAt > 0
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