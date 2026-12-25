// 画图（非 chat）能力：模型发现、元数据、/images/generations 与 /images/edits
// 的请求翻译、异步任务轮询、成本写入 usage.credit。全程用假站点，不碰真令牌。

import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

process.env.MAGPIE_MODELSCOPE_LEARNED = "off"

import { CN } from "../src/sites.mjs"
import { _resetLearned, _setLearnedPath, learnedMedia, DRAWER_VERSION } from "../src/learned.mjs"
import { _setCatalog } from "../src/catalog.mjs"
import { fallbackEntries, modelEntry, modelsFor } from "../src/models.mjs"
import { discoverDrawers, drawerOf, drawersFor, isDrawerCandidate, resetMediaCache } from "../src/media.mjs"
import { _defaultImageTiming, _setImageTiming, drawRequest, isImageRequest } from "../src/images.mjs"
import { ModelScopeCnPlugin } from "../index.mjs"

const realFetch = globalThis.fetch

function resetAll(extra = {}) {
  _resetLearned()
  _setLearnedPath("")
  process.env.MAGPIE_MODELSCOPE_LEARNED = "off"
  resetMediaCache()
  _setCatalog({ updated: "2026-12-21", sites: { [CN.id]: { models: {}, ...extra } } })
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function withFetch(fn) {
  return async () => {
    const saved = globalThis.fetch
    const savedTiming = { ..._defaultImageTiming, busyWaits: [..._defaultImageTiming.busyWaits] }
    try {
      await fn()
    } finally {
      globalThis.fetch = saved
      _setImageTiming(savedTiming)
      resetAll()
    }
  }
}

function libraryRow(owner, name, tags = [], base = [], tasks = ["text-to-image-synthesis"]) {
  return {
    Path: owner,
    Name: name,
    Tags: tags,
    BaseModel: base,
    Tasks: tasks.map((Name) => ({ Name })),
  }
}

test(
  "isDrawerCandidate 只留基础模型：过滤 LoRA、Checkpoint、无标签的第三方转存",
  withFetch(async () => {
    assert.equal(isDrawerCandidate(libraryRow("Qwen", "Qwen-Image", [], [])), true)
    assert.equal(isDrawerCandidate(libraryRow("MiniMax", "MiniMax-H3-Image", ["image-editing"], ["MiniMaxAI/MiniMax-H3"])), true)
    assert.equal(isDrawerCandidate(libraryRow("someone", "Nice-LoRA", ["LoRA"], ["Qwen/Qwen-Image"])), false)
    assert.equal(isDrawerCandidate(libraryRow("someone", "TurboLoRA", [], [])), false)
    assert.equal(isDrawerCandidate(libraryRow("someone", "Krea2-Turbo-fp16", ["Checkpoint"], ["krea/Krea-2-Turbo"])), false)
    assert.equal(isDrawerCandidate(libraryRow("KookYan", "Kook_Moss_SFT", [], ["openmoss/MOSS-Image-SFT"])), false)
    assert.equal(isDrawerCandidate(libraryRow("Qwen", "Qwen3-8B", ["text-generation"], [], ["text-generation"])), false)
  }),
)

test(
  "discoverDrawers 按热度挑 12 个可用画图模型，读成本与改图能力并写入 learned",
  withFetch(async () => {
    resetAll()
    const rows = []
    rows.push(libraryRow("someone", "SkipMeLoRA", ["LoRA"], ["Qwen/Qwen-Image"]))
    rows.push(libraryRow("Qwen", "Unsupported", [], []))
    for (let i = 1; i <= 15; i++) {
      rows.push(libraryRow("Org", `Model-${i}`, i === 2 ? ["image-editing"] : [], [], i === 2 ? ["image-to-image"] : ["text-to-image-synthesis"]))
    }
    const exampleCalls = []
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(typeof input === "string" ? input : input.url)
      if (url.pathname === "/api/v1/dolphin/models") {
        const body = JSON.parse(init.body)
        return jsonResponse({ Data: { Model: { Models: body.PageNumber === 1 ? rows : [] } } })
      }
      if (url.pathname === "/api/v1/inference/list_model_providers") {
        const id = url.searchParams.get("ModelId")
        if (id === "Qwen/Unsupported") return jsonResponse({ Data: { Providers: [] } })
        const n = Number(id.split("-").pop())
        return jsonResponse({ Data: { Providers: [{ EstimatedMagicGrainCost: n === 1 ? 1 : 2, CostTier: n === 1 ? "standard" : "ultra" }] } })
      }
      if (url.pathname.includes("/api_inference_example")) {
        exampleCalls.push(decodeURIComponent(url.pathname.split("/inference/")[1].split("/api_inference_example")[0]))
        const id = decodeURIComponent(url.pathname.split("/inference/")[1].split("/api_inference_example")[0])
        const isEdit = id === "Org/Model-2"
        return jsonResponse({
          Data: {
            InferenceType: isEdit ? "img2img" : "txt2img",
            OpenAiExample: isEdit ? '"image_url": "https://x/a.png"' : '"prompt": "a cat"',
          },
        })
      }
      throw new Error("unexpected fetch " + url.href)
    }

    const list = await discoverDrawers(CN)
    assert.equal(list.length, 12)
    assert.equal(list[0].id, "Org/Model-1")
    // 第 2 个是图生图：有 image_url 示例、任务也是 image-to-image
    assert.equal(list[1].kind, "img2img")
    assert.equal(list[1].edit, true)
    // 第 13 个及之后被 12 个上限挡掉
    assert.equal(list.some((d) => d.id === "Org/Model-13"), false)
    // Qwen/Unsupported 没有 provider，被跳过，后面的补位
    assert.equal(list.some((d) => d.id === "Qwen/Unsupported"), false)
    assert.equal(list.at(-1).id, "Org/Model-12")
    assert.equal(list[0].rate, 1)
    assert.equal(list[0].tier, "standard")
    assert.equal(exampleCalls.length, 12)

    // discoverDrawers 本身不写盘；modelsFor 里的 prepareDrawers 才会 rememberDrawers
    assert.equal(learnedMedia(CN.id), null)
  }),
)

test(
  "discoverDrawers 把 catalog 里已知是 image 模态的模型也当成种子查成本（不占 12 个热度名额）",
  withFetch(async () => {
    resetAll({ models: { "Old/Edit-Model": { modality: "image" } } })
    const rows = Array.from({ length: 12 }, (_, i) => libraryRow("Org", `Model-${i + 1}`))
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(typeof input === "string" ? input : input.url)
      if (url.pathname === "/api/v1/dolphin/models") {
        const body = JSON.parse(init.body)
        return jsonResponse({ Data: { Model: { Models: body.PageNumber === 1 ? rows : [] } } })
      }
      if (url.pathname === "/api/v1/inference/list_model_providers") {
        const id = url.searchParams.get("ModelId")
        return jsonResponse({ Data: { Providers: [{ EstimatedMagicGrainCost: id === "Old/Edit-Model" ? 3 : 1, CostTier: "ultra" }] } })
      }
      if (url.pathname.includes("/api_inference_example")) {
        const id = decodeURIComponent(url.pathname.split("/inference/")[1].split("/api_inference_example")[0])
        const isEdit = id === "Old/Edit-Model"
        return jsonResponse({ Data: { InferenceType: isEdit ? "img2img" : "txt2img", OpenAiExample: isEdit ? '"image_url": "x"' : "" } })
      }
      throw new Error("unexpected fetch " + url.href)
    }
    const list = await discoverDrawers(CN)
    assert.equal(list.length, 13)
    const seed = list.find((d) => d.id === "Old/Edit-Model")
    assert.ok(seed)
    assert.equal(seed.kind, "img2img")
    assert.equal(seed.edit, true)
    assert.equal(seed.rate, 3)
    assert.equal(list.filter((d) => d.id !== "Old/Edit-Model").length, 12)
  }),
)

test(
  "prepareDrawers/modelsFor 把画图模型并进模型列表，且只在需要时重新发现",
  withFetch(async () => {
    resetAll({ models: { "test/model-chat": { status: "ok" } } })
    let libraryHits = 0
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(typeof input === "string" ? input : input.url)
      if (url.pathname === "/v1/models") return jsonResponse({ data: [{ id: "test/model-chat", created: 1700000000 }] })
      if (url.pathname === "/api/v1/dolphin/models") {
        const body = JSON.parse(init.body || "{}")
        if (body.PageNumber === 1) libraryHits++
        return jsonResponse({
          Data: {
            Model: {
              Models: body.PageNumber !== 1 ? [] : [
                libraryRow("Qwen", "Qwen-Image", [], []),
                libraryRow("Qwen", "Qwen-Image-Edit", [], [], ["image-to-image"]),
              ],
            },
          },
        })
      }
      if (url.pathname === "/api/v1/inference/list_model_providers") {
        return jsonResponse({ Data: { Providers: [{ EstimatedMagicGrainCost: 2, CostTier: "ultra" }] } })
      }
      if (url.pathname.includes("/api_inference_example")) {
        const id = decodeURIComponent(url.pathname.split("/inference/")[1].split("/api_inference_example")[0])
        const edit = id.endsWith("Edit")
        return jsonResponse({ Data: { InferenceType: edit ? "img2img" : "txt2img", OpenAiExample: edit ? '"image_url": "x"' : "" } })
      }
      throw new Error("unexpected fetch " + url.href)
    }

    const listed = await modelsFor(CN, undefined, { type: "api", key: "ms-test" }, undefined, {})
    assert.equal(libraryHits, 1)
    assert.ok(listed["model-chat"])
    assert.ok(listed["Qwen-Image"])
    assert.ok(listed["Qwen-Image-Edit"])
    const img = listed["Qwen-Image"]
    assert.equal(img.api.id, "Qwen/Qwen-Image")
    assert.equal(img.capabilities.output.image, true)
    assert.equal(img.capabilities.output.text, false)
    assert.deepEqual(img.capabilities.input, { text: true })
    assert.equal(img.capabilities.attachment, false)
    assert.equal(img.rate, 2)
    assert.equal(img.tag, "文生图")
    const edit = listed["Qwen-Image-Edit"]
    assert.deepEqual(edit.capabilities.input, { text: true, image: true })
    assert.equal(edit.capabilities.attachment, true)
    assert.equal(edit.tag, "图生图/改图")
    assert.equal(learnedMedia(CN.id).version, DRAWER_VERSION)
    assert.equal(drawerOf(CN.id, "Qwen-Image").id, "Qwen/Qwen-Image")
    assert.equal(drawerOf(CN.id, "Qwen/Qwen-Image-Edit:auto").id, "Qwen/Qwen-Image-Edit")

    // 没有 refresh：learned.media 已是最新版本，不该再打模型库
    const again = await modelsFor(CN, undefined, { type: "api", key: "ms-test" }, undefined, {})
    assert.equal(libraryHits, 1)
    assert.ok(again["Qwen-Image"])

    // 点「重新获取模型」：重新发现一次
    await modelsFor(CN, undefined, { type: "api", key: "ms-test" }, undefined, { refresh: true })
    assert.equal(libraryHits, 2)
  }),
)

test(
  "兜底与 catalog 预缓存：未登录也能列出画图模型",
  withFetch(async () => {
    resetAll({ drawers: [{ id: "Qwen/Qwen-Image", kind: "txt2img", edit: false, rate: 2, tier: "ultra" }] })
    assert.equal(drawersFor(CN.id).length, 1)
    const pages = fallbackEntries(CN)
    assert.ok(pages["Qwen-Image"])
    assert.equal(pages["Qwen-Image"].capabilities.output.image, true)
    assert.equal(pages["Qwen-Image"].rate, 2)
    assert.equal(modelEntry(CN, "Qwen/Qwen-Image").api.id, "Qwen/Qwen-Image")
  }),
)

test(
  "drawRequest：文生图走异步任务，忽略启动响应的假 SUCCEED，轮询到 output_images 并按次写 usage.credit",
  withFetch(async () => {
    resetAll({ drawers: [{ id: "Qwen/Qwen-Image", kind: "txt2img", edit: false, rate: 2 }] })
    _setImageTiming({ pollMs: 1, busyWaits: [], maxTaskMs: 5000 })
    const calls = []
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(typeof input === "string" ? input : input.url)
      calls.push({ url: url.href, method: init.method, headers: new Headers(init.headers), body: init.body })
      if (url.pathname === "/v1/images/generations") {
        return jsonResponse({ task_status: "SUCCEED", task_id: "task-1" })
      }
      if (url.pathname === "/v1/tasks/task-1") {
        // 第一次还在跑
        if (calls.filter((c) => c.url.endsWith("/tasks/task-1")).length === 1) {
          return jsonResponse({ task_id: "task-1", task_status: "RUNNING", outputs: {} })
        }
        return jsonResponse({ task_id: "task-1", task_status: "SUCCEED", output_images: ["https://img.example/1.png"] })
      }
      throw new Error("unexpected " + url.href)
    }

    const res = await drawRequest(CN, "ms-key", "https://api-inference.modelscope.cn/v1/images/generations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "Qwen-Image", prompt: "a cat", size: "1024x1024", n: 1 }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body.data, [{ url: "https://img.example/1.png" }])
    assert.equal(body.usage.credit, 2)

    const start = calls[0]
    assert.equal(start.headers.get("authorization"), "Bearer ms-key")
    assert.equal(start.headers.get("x-modelscope-async-mode"), "true")
    assert.deepEqual(JSON.parse(start.body), { model: "Qwen/Qwen-Image", prompt: "a cat", size: "1024x1024" })
    const poll = calls[1]
    assert.equal(poll.method, "GET")
    assert.equal(poll.headers.get("x-modelscope-task-type"), "image_generation")
  }),
)

test(
  "drawRequest：/images/edits 的 multipart 图片转成 data URL 交给 image_url，同步响应也能读",
  withFetch(async () => {
    resetAll({ drawers: [{ id: "Qwen/Qwen-Image-Edit-2511", kind: "img2img", edit: true, rate: 2 }] })
    _setImageTiming({ pollMs: 1, busyWaits: [], maxTaskMs: 5000 })
    let sent = null
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(typeof input === "string" ? input : input.url)
      sent = JSON.parse(init.body)
      return jsonResponse({ images: [{ url: "https://img.example/edited.png" }] })
    }
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    const form = new FormData()
    form.append("model", "Qwen-Image-Edit-2511")
    form.append("prompt", "把头发变成蓝色")
    form.append("n", "1")
    form.append("size", "1024x1024")
    form.append("image", new File([png], "in.png", { type: "image/png" }))
    const req = new Request("http://local/edits", { method: "POST", body: form })
    const headers = Object.fromEntries(req.headers)
    const body = Buffer.from(await req.arrayBuffer())

    const res = await drawRequest(CN, "ms-key", "https://api-inference.modelscope.cn/v1/images/edits", { method: "POST", headers, body })
    assert.equal(res.status, 200)
    const out = await res.json()
    assert.deepEqual(out.data, [{ url: "https://img.example/edited.png" }])
    assert.equal(out.usage.credit, 2)
    assert.equal(sent.model, "Qwen/Qwen-Image-Edit-2511")
    assert.equal(sent.prompt, "把头发变成蓝色")
    assert.equal(sent.image_url.length, 1)
    assert.ok(sent.image_url[0].startsWith("data:image/png;base64,"))
  }),
)

test(
  "loader.fetch 认得出画图请求：不跑聊天学习逻辑，失败的任务返回可读错误",
  withFetch(async () => {
    resetAll({ drawers: [{ id: "Qwen/Qwen-Image", kind: "txt2img", edit: false, rate: 2 }] })
    _setImageTiming({ pollMs: 1, busyWaits: [], maxTaskMs: 5000 })
    const calls = []
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(typeof input === "string" ? input : input.url)
      calls.push(url.href)
      if (url.pathname === "/v1/images/generations") return jsonResponse({ task_id: "task-2" })
      if (url.pathname === "/v1/tasks/task-2") {
        return jsonResponse({ task_id: "task-2", task_status: "FAILED", errors: { message: "content blocked" } })
      }
      throw new Error("unexpected " + url.href)
    }
    const plugin = await ModelScopeCnPlugin({})
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "ms-key" }))
    const res = await loader.fetch("https://api-inference.modelscope.cn/v1/images/generations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "Qwen-Image", prompt: "x", n: 1 }),
    })
    assert.equal(isImageRequest("https://api-inference.modelscope.cn/v1/images/generations"), true)
    assert.equal(isImageRequest("https://api-inference.modelscope.cn/v1/chat/completions"), false)
    assert.equal(res.status, 502)
    const body = await res.json()
    assert.match(body.error.message, /content blocked/)
    assert.equal(calls.some((u) => u.includes("/chat/completions")), false)
  }),
)

test(
  "画图发现缓存会落盘到 learned.json 并在重启后保留",
  withFetch(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-media-"))
    const file = path.join(dir, "learned.json")
    _setLearnedPath(file)
    globalThis.fetch = async (input) => {
      const url = new URL(typeof input === "string" ? input : input.url)
      if (url.pathname === "/api/v1/dolphin/models") {
        return jsonResponse({ Data: { Model: { Models: [libraryRow("Qwen", "Qwen-Image", [], [])] } } })
      }
      if (url.pathname === "/api/v1/inference/list_model_providers") {
        return jsonResponse({ Data: { Providers: [{ EstimatedMagicGrainCost: 2, CostTier: "ultra" }] } })
      }
      if (url.pathname.includes("/api_inference_example")) {
        return jsonResponse({ Data: { InferenceType: "txt2img", OpenAiExample: "" } })
      }
      throw new Error("unexpected " + url.href)
    }
    const list = await discoverDrawers(CN)
    const { rememberDrawers } = await import("../src/learned.mjs")
    rememberDrawers(CN.id, list, DRAWER_VERSION)
    const disk = JSON.parse(fs.readFileSync(file, "utf8"))
    assert.equal(disk.sites[CN.id].media.drawers[0].id, "Qwen/Qwen-Image")
    assert.equal(disk.sites[CN.id].media.drawers[0].rate, 2)
    _resetLearned()
    _setLearnedPath(file)
    const { learnedMedia: reloadedMedia } = await import("../src/learned.mjs")
    assert.equal(reloadedMedia(CN.id).drawers[0].id, "Qwen/Qwen-Image")
  }),
)