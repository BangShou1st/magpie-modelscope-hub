// 画图请求：把 Magpie 发来的 OpenAI 形状
//   POST {base}/images/generations（JSON）
//   POST {base}/images/edits（multipart，带 image / image[] 文件）
// 翻成魔搭 API-Inference 的异步任务：
//   POST {base}/images/generations  + X-ModelScope-Async-Mode: true → task_id
//   GET  {base}/tasks/{task_id}     + X-ModelScope-Task-Type: image_generation
// 直到 SUCCEED 取 output_images / images[].url，或 FAILED 报错。
//
// 魔搭同一个账号同时只收一个图片任务（多了会回 "user queue is full" 或 429），
// 所以按「站点 + 令牌」串行排队，忙时按 3s / 8s / 15s 退避重试；轮询间隔 2s。
// 请求带几张图（n>1）就循环创建几次任务，每次只画一张 —— 魔搭的图片接口
// 不认 OpenAI 的 n 字段。
//
// 编图（图生图 / 改图）走同一个 /images/generations，多一个 image_url 数组
// （data URL），和 Magpie 内置的 drawModelScope 做法一致。

import { UA, apiBase } from "./sites.mjs"
import { drawerOf, resolveRawModel } from "./media.mjs"

const timing = {
  pollMs: 2000,
  busyWaits: [3000, 8000, 15000],
  maxTaskMs: 10 * 60 * 1000,
}

function defaultBusyWaits() {
  return [3000, 8000, 15000]
}

// 测试用：把轮询/退避时间缩短；传回默认值恢复。
export function _setImageTiming(next = {}) {
  if (typeof next.pollMs === "number" && next.pollMs >= 0) timing.pollMs = next.pollMs
  if (typeof next.maxTaskMs === "number" && next.maxTaskMs > 0) timing.maxTaskMs = next.maxTaskMs
  if (Array.isArray(next.busyWaits)) timing.busyWaits = next.busyWaits.filter((n) => Number.isFinite(n) && n >= 0)
}
export const _defaultImageTiming = { pollMs: 2000, busyWaits: defaultBusyWaits(), maxTaskMs: 10 * 60 * 1000 }

const chains = new Map()

function abortError() {
  const err = new Error("aborted")
  err.name = "AbortError"
  return err
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    let timer
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function serialize(key, fn, signal) {
  const prev = chains.get(key) || Promise.resolve()
  const run = prev.catch(() => {}).then(() => {
    if (signal?.aborted) throw abortError()
    return fn()
  })
  const tail = run.catch(() => {})
  chains.set(key, tail)
  tail.finally(() => {
    if (chains.get(key) === tail) chains.delete(key)
  })
  return run
}

function pathOf(input) {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url
  try {
    return new URL(String(raw)).pathname
  } catch {
    return String(raw || "").split("?")[0]
  }
}

export function isImageRequest(input) {
  const path = pathOf(input)
  return /\/images\/(generations|edits)\/?$/.test(path)
}

function isEdits(input) {
  return /\/images\/edits\/?$/.test(pathOf(input))
}

function responseJson(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

function errorResponse(status, message) {
  return responseJson(status, { error: { message: String(message || `HTTP ${status}`) } })
}

function rawResponse(status, text) {
  return new Response(text || JSON.stringify({ error: { message: `HTTP ${status}` } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

function bytesOf(body) {
  if (body == null) return null
  if (typeof body === "string") return Buffer.from(body, "utf8")
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  return null
}

async function readJsonBody(body) {
  if (body == null) return {}
  if (typeof body === "string") {
    try {
      return JSON.parse(body)
    } catch {
      return {}
    }
  }
  const bytes = bytesOf(body)
  if (bytes) {
    try {
      return JSON.parse(bytes.toString("utf8"))
    } catch {
      return {}
    }
  }
  if (typeof body?.text === "function") {
    try {
      return JSON.parse(await body.text())
    } catch {
      return {}
    }
  }
  return {}
}

function mimeOfName(name) {
  const ext = String(name || "").toLowerCase().split(".").pop()
  switch (ext) {
    case "jpg":
    case "jpeg":
      return "image/jpeg"
    case "webp":
      return "image/webp"
    case "gif":
      return "image/gif"
    default:
      return "image/png"
  }
}

async function blobDataUrl(blob) {
  const type = blob?.type || mimeOfName(blob?.name)
  const buf = Buffer.from(await blob.arrayBuffer())
  return `data:${type};base64,${buf.toString("base64")}`
}

function fieldText(value) {
  return typeof value === "string" ? value : ""
}

function countOf(value) {
  const n = Number.parseInt(String(value ?? ""), 10)
  return Number.isFinite(n) && n > 0 ? Math.min(n, 4) : 1
}

async function parseRequest(input, init) {
  const headers = new Headers(init?.headers)
  const ct = String(headers.get("content-type") || "").toLowerCase()
  const edits = isEdits(input)
  let model = ""
  let prompt = ""
  let size = ""
  let n = 1
  const images = []

  if (ct.includes("multipart/form-data") || (edits && bytesOf(init?.body) && !ct.includes("application/json"))) {
    const bytes = bytesOf(init?.body) ?? Buffer.alloc(0)
    const form = await new Request("http://plugin.local/images/edits", {
      method: "POST",
      headers: { "content-type": headers.get("content-type") || "multipart/form-data" },
      body: bytes,
    }).formData()
    model = fieldText(form.get("model")).trim()
    prompt = fieldText(form.get("prompt"))
    size = fieldText(form.get("size")).trim()
    n = countOf(form.get("n"))
    for (const [key, value] of form.entries()) {
      if (typeof value === "string") continue
      if (!/^images?(\[\])?$/i.test(key)) continue
      images.push(await blobDataUrl(value))
    }
  } else {
    const json = await readJsonBody(init?.body)
    model = fieldText(json?.model).trim()
    prompt = fieldText(json?.prompt)
    size = fieldText(json?.size).trim()
    n = countOf(json?.n)
    if (typeof json?.image_url === "string" && json.image_url) images.push(json.image_url)
    else if (Array.isArray(json?.image_url)) images.push(...json.image_url.filter((u) => typeof u === "string" && u))
    if (Array.isArray(json?.images)) {
      for (const item of json.images) {
        if (typeof item === "string" && item) images.push(item)
        else if (typeof item?.image_url === "string" && item.image_url) images.push(item.image_url)
      }
    }
  }
  return { model, prompt, size, n, images }
}

function urlsOf(json) {
  const out = []
  const add = (u) => {
    if (typeof u === "string" && u && !out.includes(u)) out.push(u)
  }
  for (const u of Array.isArray(json?.output_images) ? json.output_images : []) {
    if (typeof u === "string") add(u)
    else if (typeof u?.url === "string") add(u.url)
  }
  for (const im of Array.isArray(json?.images) ? json.images : []) {
    if (typeof im === "string") add(im)
    else if (typeof im?.url === "string") add(im.url)
  }
  return out
}

function errorMessage(json, fallback) {
  const m =
    json?.errors?.message ||
    json?.error?.message ||
    json?.message ||
    json?.errors?.error?.message ||
    json?.errors
  if (typeof m === "string" && m) return m
  if (m && typeof m === "object") {
    try {
      return JSON.stringify(m)
    } catch {}
  }
  return String(fallback || "未知错误").slice(0, 500)
}

function isBusy(status, text) {
  return status === 429 || status === 503 || /user queue is full|queue is full|too many requests/i.test(String(text || ""))
}

async function runTask(profile, token, body, signal) {
  const base = apiBase(profile)
  const authHeaders = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "user-agent": UA,
  }
  const deadline = Date.now() + timing.maxTaskMs

  let res
  let text = ""
  for (let attempt = 0; ; attempt++) {
    res = await fetch(`${base}/images/generations`, {
      method: "POST",
      headers: { ...authHeaders, "X-ModelScope-Async-Mode": "true" },
      body: JSON.stringify(body),
      signal,
    })
    text = await res.text()
    if (res.ok) break
    if (isBusy(res.status, text) && attempt < timing.busyWaits.length) {
      await sleep(timing.busyWaits[attempt], signal)
      continue
    }
    return { error: rawResponse(res.status, text) }
  }

  let started
  try {
    started = JSON.parse(text)
  } catch {
    return { error: errorResponse(502, `魔搭图片接口返回的不是 JSON：${text.slice(0, 200)}`) }
  }
  let urls = urlsOf(started)
  if (urls.length) return { urls }
  const taskId = typeof started?.task_id === "string" ? started.task_id : ""
  if (!taskId) {
    return { error: errorResponse(502, `魔搭没有返回图片任务 id：${errorMessage(started, text)}`) }
  }

  let busy = 0
  let wait = timing.pollMs
  for (;;) {
    if (Date.now() > deadline) return { error: errorResponse(504, "魔搭图片任务超时") }
    await sleep(wait, signal)
    const poll = await fetch(`${base}/tasks/${encodeURIComponent(taskId)}`, {
      method: "GET",
      headers: { ...authHeaders, "X-ModelScope-Task-Type": "image_generation" },
      signal,
    })
    const pollText = await poll.text()
    if (!poll.ok) {
      if ((poll.status === 429 || poll.status === 503) && busy < timing.busyWaits.length) {
        wait = Math.max(timing.pollMs, timing.busyWaits[busy++] ?? timing.pollMs)
        continue
      }
      return { error: rawResponse(poll.status, pollText) }
    }
    let json
    try {
      json = JSON.parse(pollText)
    } catch {
      return { error: errorResponse(502, `魔搭任务查询返回的不是 JSON：${pollText.slice(0, 200)}`) }
    }
    const status = String(json?.task_status || "").toUpperCase()
    if (status === "SUCCEED" || status === "SUCCEEDED" || status === "SUCCESS") {
      urls = urlsOf(json)
      if (urls.length) return { urls }
      return { error: errorResponse(502, `魔搭图片任务完成但没有图片：${errorMessage(json, pollText)}`) }
    }
    if (status === "FAILED" || status === "FAILURE" || status === "CANCELED" || status === "CANCELLED") {
      return { error: errorResponse(502, `魔搭图片任务失败：${errorMessage(json, pollText)}`) }
    }
    wait = timing.pollMs
    busy = 0
  }
}

// 处理一次发往 /images/generations 或 /images/edits 的请求，返回 OpenAI 形状的
// { data: [{ url }], usage?: { credit } }。上游 401/402/403/429 等非 2xx 原样
// 带回 status 与正文，交给 loader.fetch 统一标 sign-in 状态。
export async function drawRequest(profile, token, input, init = {}) {
  try {
    const req = await parseRequest(input, init)
    if (!req.model) return errorResponse(400, "缺少 model")
    if (!req.prompt) return errorResponse(400, "缺少 prompt")

    const rawModel = resolveRawModel(profile.id, req.model)
    const drawer = drawerOf(profile.id, rawModel) ?? drawerOf(profile.id, req.model)
    const cost = typeof drawer?.rate === "number" && drawer.rate > 0 ? drawer.rate : undefined

    const body = { model: rawModel, prompt: req.prompt }
    if (req.size && req.size !== "auto") body.size = req.size
    if (req.images.length) body.image_url = req.images

    const signal = init?.signal
    const key = `${profile.id}\u0000${token}`
    const urls = []
    for (let i = 0; i < req.n; i++) {
      const out = await serialize(key, () => runTask(profile, token, body, signal), signal)
      if (out?.error) {
        if (urls.length) break
        return out.error
      }
      urls.push(...out.urls)
    }
    if (!urls.length) return errorResponse(502, "魔搭没有返回图片")
    const payload = {
      created: Math.floor(Date.now() / 1000),
      data: urls.map((url) => ({ url })),
    }
    if (cost !== undefined) payload.usage = { credit: cost * urls.length }
    return responseJson(200, payload)
  } catch (err) {
    if (err?.name === "AbortError") return errorResponse(504, "魔搭图片任务超时或已取消")
    return errorResponse(502, `请求魔搭图片接口失败：${err?.message ?? err}`)
  }
}