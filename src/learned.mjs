// 运行时学到的属性：新模型第一次出现在 /v1/models 时，插件现场补探的
// 窗口/模态/状态/倍率/档位。catalog.json 是随版本发布的事实来源，这里只
// 存「还没跑 sync、但已经亲眼测过」的那部分，重启后合并回去，避免每次
// 重启都重新花魔粒探一遍。
//
// 合并规则：catalog 里已有的字段优先，学到的只补空。这样 sync 的结论
// 不会被一次运行时探活覆盖；新 id 则完全由 learned 填起来。
//
// 缓存目录默认 %LOCALAPPDATA%\magpie-modelscope-hub\learned.json（Windows）
// 或 ~/.cache/magpie-modelscope-hub/learned.json；MAGPIE_MODELSCOPE_LEARNED
// 可以改路径，设成 off 就完全不落盘（测试用）。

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
  "rateTried",
  "checked",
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

export function loadLearned() {
  if (cache) return cache
  cache = { sites: {} }
  const file = learnedFile()
  if (!file) return cache
  try {
    const body = JSON.parse(fs.readFileSync(file, "utf8"))
    if (body && typeof body === "object" && body.sites && typeof body.sites === "object") {
      cache = { sites: body.sites }
    }
  } catch {
    // 文件不存在或被改坏：当成空缓存，不挡插件启动
  }
  return cache
}

// 把学到的字段合并进 catalog。catalog 已有的字段不覆盖；之前由 learned
// 填过的字段允许刷新（__learned 记录来源），否则同一个进程里重测的新倍率
// 永远进不来。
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
  const file = learnedFile()
  if (!file || !patch) return
  const body = {}
  for (const [key, value] of Object.entries(patch)) {
    if (FIELDS.has(key) && value !== undefined) body[key] = value
  }
  if (!Object.keys(body).length) return

  const learned = loadLearned()
  const site = (learned.sites[providerId] ??= { models: {} })
  const models = (site.models ??= {})
  models[id] = { ...(models[id] ?? {}), ...body }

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

// 测试用：换一份缓存路径，或清掉内存缓存。
export function _setLearnedPath(next) {
  cachePath = next
  cache = undefined
}

export function _resetLearned() {
  cache = undefined
  cachePath = undefined
}
