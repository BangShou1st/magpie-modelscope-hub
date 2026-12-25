// 端到端：起一个假的魔搭站点，把插件的两个钩子（签到、用量）和模型列表跑通。
// 不碰真令牌、不联外网：站点地址用环境变量盖到本地 127.0.0.1。

import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"

import { CN } from "../src/sites.mjs"
import { beijingDay } from "../src/net.mjs"
import { _resetLearned, _setLearnedPath, loadLearned } from "../src/learned.mjs"
import { _setCatalog } from "../src/catalog.mjs"
import { _internal } from "../index.mjs"

process.env.MAGPIE_MODELSCOPE_LEARNED = "off"

const DAY = beijingDay()
const TOKEN = "ms-testtoken-0123456789"

// 站点状态：签到前账本里没有发放行，login/info 之后才有。
// probeHits：所有 /chat/completions 请求数（统一探针，都带 reasoning_effort）。
// chatHits：其中真的扣了魔粒的（回 200 的）次数。
function makeSite() {
  const state = { checkedIn: false, balance: 238, calls: 1, probeHits: 0, chatHits: 0, modelsHits: 0 }
  const earnRow = () => ({
    type: "EARN",
    rule_key: "daily_active",
    gmt_created: DAY,
    total_amount: 200,
    expire_days: 1,
    expire_at: `${DAY} 23:59:00`,
  })
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x")
    const send = (body, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === "/api/v1/users/login/info") {
      state.checkedIn = true
      return send({ Code: 200, Success: true, Data: { NickName: "测试用户", HavanaId: "u-1" } })
    }
    if (url.pathname === "/openapi/v1/users/me") {
      return send({ code: 200, success: true, data: { username: "测试用户" } })
    }
    if (url.pathname === "/openapi/v1/magicubes/balance") {
      return send({ Code: 200, Data: { available_balance: state.balance, total_balance: state.balance } })
    }
    if (url.pathname === "/openapi/v1/magicubes/transactions") {
      const records = []
      if (state.checkedIn) records.push(earnRow())
      records.push({
        type: "SPEND_CONFIRM",
        rule_key: "api_inference",
        gmt_created: DAY,
        model_tier: "standard",
        total_amount: 2 * state.calls,
        count: state.calls,
      })
      return send({ Code: 200, Data: { records } })
    }
    if (url.pathname === "/api/v1/models/test/model-a/repo") {
      return send({ max_position_embeddings: 262144 })
    }
    if (url.pathname === "/api/v1/models/test/model-a") {
      return send({
        Code: 200,
        Data: {
          Tasks: [{ Name: "text-generation" }],
          ReadMeContent: "supports `reasoning_effort`: `low`, `high`",
        },
      })
    }
    if (url.pathname === "/api/v1/models/test/model-c") {
      return send({
        Code: 200,
        Data: {
          Tasks: [{ Name: "text-generation" }],
          ReadMeContent: "supports `reasoning_effort`: `low`, `high`",
        },
      })
    }
    if (url.pathname === "/api/v1/models/test/model-e") {
      return send({
        Code: 200,
        Data: {
          Tasks: [{ Name: "text-generation" }],
          ReadMeContent: "supports `reasoning_effort`: `low`, `high`",
        },
      })
    }
    if (url.pathname === "/chat/completions") {
      let raw = ""
      req.on("data", (chunk) => { raw += chunk })
      req.on("end", () => {
        let body = {}
        try { body = JSON.parse(raw) } catch {}
        state.probeHits++
        if (body.reasoning_effort !== "__probe__") {
          state.chatHits++
          state.calls++
          return send({ choices: [{ message: { content: "unexpected" } }] })
        }
        // 真的扣了魔粒的 200：延迟一点回，让并发探针都落在各自 before 账单快照之后，倍率归因稳定。
        const paid = (reply) => {
          state.chatHits++
          state.calls++
          setTimeout(reply, 30)
        }
        // model-a：思考模型 → 400 + 档位枚举（没走到推理，0 魔粒）
        if (body.model === "test/model-a") {
          return send({ error: { message: "reasoning_effort must be one of: 'high', 'low'" } }, 400)
        }
        // model-c：非思考模型 → 忽略 reasoning_effort 回 200；模型卡写了档位也不能画
        if (body.model === "test/model-c") {
          return paid(() => send({ choices: [{ message: { content: "ok" } }] }))
        }
        // model-d：魔搭部分新模型非流式也回 choices[0].delta 形态，reasoning_content 在 delta 里
        if (body.model === "test/model-d") {
          return paid(() => send({ choices: [{ delta: { content: "ok", reasoning_content: "think" } }] }))
        }
        // model-e：200 里看出思考（message + reasoning_tokens），档位靠模型卡兜底
        if (body.model === "test/model-e") {
          return paid(() => send({
            choices: [{ message: { content: "ok", reasoning_content: "think" } }],
            usage: { completion_tokens_details: { reasoning_tokens: 2 } },
          }))
        }
        // model-f：枚举里带 ultra —— 插件不收（Magpie 会把 ultra 折成 max）
        if (body.model === "test/model-f") {
          return send({
            error: { message: "'reasoning_effort' must be one of: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'" },
          }, 400)
        }
        return send({ error: { message: "unknown model" } }, 400)
      })
      return
    }
    if (url.pathname === "/models") {
      state.modelsHits++
      return send({
        data: [
          { id: "test/model-a", created: 1780000000 },
          { id: "test/model-c", created: 1770000000 },
          { id: "test/model-d", created: 1760000000 },
          { id: "test/model-e", created: 1750000000 },
          { id: "test/model-f", created: 1740000000 },
        ],
      })
    }
    send({ Code: 404, Message: "not found" }, 404)
  })
  return { state, server }
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  return `http://127.0.0.1:${server.address().port}`
}

test("端到端：签到 → 到账 → 用量卡 → 只有点获取模型才探测，且所有新模型一次测完", async (t) => {
  const { state, server } = makeSite()
  const site = await listen(server)
  const api = site // API-Inference 也指到这里，/models 走同一个服务
  process.env.MODELSCOPE_CN_SITE_URL = site
  process.env.MODELSCOPE_CN_API_BASE = api
  t.after(() => {
    delete process.env.MODELSCOPE_CN_SITE_URL
    delete process.env.MODELSCOPE_CN_API_BASE
    server.close()
  })

  _internal.resetLive()
  _internal.resetModelsCache()

  const written = []
  const plugin = await _internal.makePlugin(CN)({
    client: {
      auth: {
        set: async (args) => {
          written.push(args.body)
        },
      },
    },
  })
  const getAuth = async () => ({ type: "api", key: TOKEN })

  // 第一次：账本没有发放行 → 碰 login/info → 发放到账 → claimed
  const first = await plugin.auth.checkin(getAuth)
  assert.equal(first.outcome, "claimed")
  assert.equal(first.credit, 200)
  assert.equal(written.length, 1)
  assert.equal(written[0].accountId, "测试用户")
  assert.equal(written[0].key, TOKEN)

  // 第二次：账本里已有发放行 → done，不再碰 login/info
  const second = await plugin.auth.checkin(getAuth)
  assert.equal(second.outcome, "done")
  assert.equal(second.credit, 200)

  // 用量卡：余额 238，今日发放 200 / 已花 2。合计是钱包，只报余额。
  state.calls = 1 // 一次调用，2 魔粒
  const card = await plugin.auth.usage(getAuth)
  assert.equal(card.balance, "238")
  const total = card.windows.find((w) => w.name === "合计")
  assert.equal(total.balance, 238)
  assert.equal(total.used, undefined)
  const day = card.windows.find((w) => w.name === "今日发放")
  assert.equal(day.limit, 200)
  assert.equal(day.aside, true)

  // 自动列模型：只拉免费的 /v1/models，0 魔粒、不发任何 chat
  const auto = await plugin.provider.models({ models: {} }, { auth: { type: "api", key: TOKEN } })
  assert.equal(state.modelsHits, 1)
  assert.equal(state.probeHits, 0)
  assert.ok(auto["model-a"])
  assert.equal(auto["model-a"].id, "model-a")
  assert.equal(auto["model-a"].api.id, "test/model-a")
  assert.equal(auto["model-a"].providerID, "modelscope-cn")
  assert.equal(auto["model-a"].limit.context, 128000)
  assert.equal(auto["model-a"].rate, undefined)
  assert.equal(auto["model-a"].capabilities.reasoning, false)
  // 不在目录里的新模型只显示模型名，不带厂商前缀，也不触发 Magpie 补原始 id
  assert.equal(auto["model-a"].name, "model a")
  assert.equal(auto["model-a"].name.includes(" · "), false)

  // 用户点「获取模型」：5 个新模型全部并发探测，每个只发一次统一探针（带 reasoning_effort）
  const fetched = await plugin.provider.models(
    { models: {} },
    { auth: { type: "api", key: TOKEN }, refresh: true },
  )
  assert.equal(state.modelsHits, 2)
  assert.equal(state.probeHits, 5)
  // 只有非思考模型（忽略 reasoning_effort 回 200）的那 3 个真的扣了魔粒
  assert.equal(state.chatHits, 3)

  // model-a：思考模型 → 400 档位枚举，0 魔粒，枚举就是 variants；没扣费也就没有倍率
  assert.equal(fetched["model-a"].limit.context, 262144)
  assert.equal(fetched["model-a"].capabilities.reasoning, true)
  assert.deepEqual(Object.keys(fetched["model-a"].variants), ["low", "high"])
  assert.equal(fetched["model-a"].rate, undefined)

  // model-c：非思考模型 → 忽略 reasoning_effort 回 200（花 1 次）；模型卡写了档位也不能画
  assert.ok(fetched["model-c"])
  assert.equal(fetched["model-c"].capabilities.reasoning, false)
  assert.deepEqual(fetched["model-c"].variants, {})
  assert.equal(fetched["model-c"].rate, 2)

  // model-d：200 的 delta 里带 reasoning_content → 思考模型；拿不到档位枚举就留空
  assert.equal(fetched["model-d"].capabilities.reasoning, true)
  assert.deepEqual(fetched["model-d"].variants, {})
  assert.equal(fetched["model-d"].rate, 2)

  // model-e：200 里看出思考，档位用模型卡兜底
  assert.equal(fetched["model-e"].capabilities.reasoning, true)
  assert.deepEqual(Object.keys(fetched["model-e"].variants), ["low", "high"])

  // model-f：枚举里的 ultra 不收（Magpie 会把 ultra 折成 max）；其余按弱→强排
  assert.equal(fetched["model-f"].capabilities.reasoning, true)
  assert.deepEqual(
    Object.keys(fetched["model-f"].variants),
    ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  )

  // 再点一次「获取模型」：已经测过的 5 个一个都不再发探针
  const again = await plugin.provider.models(
    { models: {} },
    { auth: { type: "api", key: TOKEN }, refresh: true },
  )
  assert.equal(state.modelsHits, 3)
  assert.equal(state.probeHits, 5)
  assert.equal(state.chatHits, 3)
  assert.equal(again["model-a"].rate, undefined)

  // 自动列模型每次都现拉 /v1/models（没有 2 分钟缓存/过期），但同样不探测
  await plugin.provider.models({ models: {} }, { auth: { type: "api", key: TOKEN } })
  assert.equal(state.modelsHits, 4)
  assert.equal(state.probeHits, 5)
  assert.equal(state.chatHits, 3)
})

test("端到端：/v1/models 里的 :auto 别名被忽略，不算新模型、不重复、不探测", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-e2e-auto-"))
  const file = path.join(dir, "learned.json")
  const state = { probeHits: 0, probedModels: [], metaHits: [] }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x")
    const send = (body, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === "/models") {
      return send({
        data: [
          { id: "test/plain", created: 1780000000 },
          { id: "test/plain:auto", created: 1780000000 },
          { id: "test/only:auto", created: 1770000000 },
        ],
      })
    }
    if (url.pathname === "/api/v1/dolphin/models") {
      return send({ Data: { Model: { Models: [] } } })
    }
    if (url.pathname.startsWith("/api/v1/models/")) {
      state.metaHits.push(url.pathname)
      if (url.pathname === "/api/v1/models/test/plain/repo") {
        return send({ max_position_embeddings: 262144 })
      }
      if (url.pathname === "/api/v1/models/test/plain") {
        return send({
          Code: 200,
          Data: { Tasks: [{ Name: "text-generation" }], ReadMeContent: "supports `reasoning_effort`: `low`, `high`" },
        })
      }
      return send({ Code: 404, Message: "not found" }, 404)
    }
    if (url.pathname === "/chat/completions") {
      let raw = ""
      req.on("data", (chunk) => { raw += chunk })
      req.on("end", () => {
        let body = {}
        try { body = JSON.parse(raw) } catch {}
        state.probeHits++
        state.probedModels.push(body.model)
        if (body.model === "test/plain") {
          return send({ error: { message: "reasoning_effort must be one of: 'low', 'high'" } }, 400)
        }
        return send({ error: { message: "unexpected model " + body.model } }, 400)
      })
      return
    }
    send({ Code: 404, Message: "not found" }, 404)
  })
  const site = await listen(server)
  process.env.MODELSCOPE_CN_SITE_URL = site
  process.env.MODELSCOPE_CN_API_BASE = site
  t.after(() => {
    delete process.env.MODELSCOPE_CN_SITE_URL
    delete process.env.MODELSCOPE_CN_API_BASE
    _resetLearned()
    _setCatalog(undefined)
    server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  _setLearnedPath(file)
  _setCatalog({ updated: "2026-12-21", sites: { "modelscope-cn": { models: {} } } })
  _internal.resetLive()
  _internal.resetModelsCache()
  const plugin = await _internal.makePlugin(CN)({})
  const auth = { auth: { type: "api", key: TOKEN } }

  // 自动列模型：只有原 id 一个模型，:auto 既不重复显示也不单独显示
  const listed = await plugin.provider.models({ models: {} }, auth)
  assert.deepEqual(Object.keys(listed), ["plain"])
  assert.equal(listed.plain.id, "plain")
  assert.equal(listed.plain.api.id, "test/plain")
  assert.equal(listed.plain.name, "plain")
  assert.equal(state.probeHits, 0)

  // 点获取模型：只探原 id，不探 test/plain:auto 和只存在 :auto 的模型
  const fetched = await plugin.provider.models({ models: {} }, { ...auth, refresh: true })
  assert.deepEqual(Object.keys(fetched), ["plain"])
  assert.deepEqual(state.probedModels, ["test/plain"])
  assert.equal(state.probeHits, 1)
  assert.equal(fetched.plain.limit.context, 262144)
  assert.equal(fetched.plain.capabilities.reasoning, true)
  assert.deepEqual(Object.keys(fetched.plain.variants), ["low", "high"])
  // 模型页/配置请求也只用去掉后缀的原 id
  assert.ok(state.metaHits.includes("/api/v1/models/test/plain"))
  assert.equal(state.metaHits.some((p) => p.includes(":auto")), false)
  // learned 里只按原 id 存，不出现 :auto 或只有 :auto 的模型
  const saved = loadLearned().sites["modelscope-cn"].models
  assert.deepEqual(Object.keys(saved), ["test/plain"])
})

test("端到端：只有明确结论（200 或 400 档位枚举）才算测过；500 不写标记，下次手动获取会再试", async (t) => {
  const state = { probeHits: 0, modelsHits: 0, succeed: false }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x")
    const send = (body, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === "/models") {
      state.modelsHits++
      return send({ data: [{ id: "flaky/new", created: 1780000000 }] })
    }
    if (url.pathname === "/chat/completions") {
      let raw = ""
      req.on("data", (chunk) => { raw += chunk })
      req.on("end", () => {
        let body = {}
        try { body = JSON.parse(raw) } catch {}
        state.probeHits++
        if (!state.succeed) return send({ error: { message: "upstream boom" } }, 500)
        if (body.reasoning_effort === "__probe__") {
          return send({ error: { message: "reasoning_effort must be one of: 'low', 'high'" } }, 400)
        }
        return send({ choices: [{ message: { content: "ok", reasoning_content: "think" } }] })
      })
      return
    }
    send({ Code: 404, Message: "not found" }, 404)
  })
  const site = await listen(server)
  process.env.MODELSCOPE_CN_SITE_URL = site
  process.env.MODELSCOPE_CN_API_BASE = site
  t.after(() => {
    delete process.env.MODELSCOPE_CN_SITE_URL
    delete process.env.MODELSCOPE_CN_API_BASE
    server.close()
  })

  _internal.resetLive()
  _internal.resetModelsCache()
  const plugin = await _internal.makePlugin(CN)({})
  const auth = { auth: { type: "api", key: TOKEN } }

  // 第一次手动获取：探针 500，不算测过，属性保持默认
  const first = await plugin.provider.models({ models: {} }, { ...auth, refresh: true })
  assert.equal(state.probeHits, 1)
  assert.equal(first["new"].api.id, "flaky/new")
  assert.equal(first["new"].capabilities.reasoning, false)
  assert.deepEqual(first["new"].variants, {})

  // 第二次手动获取：再试一次，这次网关回 400 + 档位枚举 → 记为测过（0 魔粒）
  state.succeed = true
  const second = await plugin.provider.models({ models: {} }, { ...auth, refresh: true })
  assert.equal(state.probeHits, 2)
  assert.equal(second["new"].capabilities.reasoning, true)
  assert.deepEqual(Object.keys(second["new"].variants), ["low", "high"])

  // 第三次：测过了，永久不再发探针
  await plugin.provider.models({ models: {} }, { ...auth, refresh: true })
  assert.equal(state.probeHits, 2)
})

test("端到端：模型旁「测试」或正常对话拿到 200 也算测过，之后不再重复探测", async (t) => {
  let chatHits = 0
  let calls = 0
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x")
    const send = (body, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === "/api/v1/models/test/manual") {
      return send({
        Code: 200,
        Data: {
          Tasks: [{ Name: "image-text-to-text" }],
          ReadMeContent: "supports `reasoning_effort`: `low`, `high`",
        },
      })
    }
    if (url.pathname === "/api/v1/models/test/manual/repo") {
      return send({ max_position_embeddings: 1048576 })
    }
    if (url.pathname === "/openapi/v1/magicubes/transactions") {
      const records = calls > 0
        ? [{
            type: "SPEND_CONFIRM",
            rule_key: "api_inference",
            gmt_created: DAY,
            model_tier: "standard",
            total_amount: 2 * calls,
            count: calls,
          }]
        : []
      return send({ Code: 200, Data: { records } })
    }
    if (url.pathname === "/models") {
      return send({ data: [{ id: "test/manual", created: 1780000000 }] })
    }
    if (url.pathname === "/chat/completions") {
      let raw = ""
      req.on("data", (chunk) => { raw += chunk })
      req.on("end", () => {
        let body = {}
        try { body = JSON.parse(raw) } catch {}
        if (body.reasoning_effort === "__probe__") {
          return send({ error: { message: "reasoning_effort must be one of: 'low', 'high'" } }, 400)
        }
        chatHits++
        calls++
        return send({
          choices: [{ message: { content: "ok", reasoning_content: "think" } }],
          usage: { completion_tokens_details: { reasoning_tokens: 2 } },
        })
      })
      return
    }
    send({ Code: 404, Message: "not found" }, 404)
  })
  const site = await listen(server)
  process.env.MODELSCOPE_CN_SITE_URL = site
  process.env.MODELSCOPE_CN_API_BASE = site
  t.after(() => {
    delete process.env.MODELSCOPE_CN_SITE_URL
    delete process.env.MODELSCOPE_CN_API_BASE
    server.close()
  })

  _internal.resetLive()
  _internal.resetModelsCache()
  const plugin = await _internal.makePlugin(CN)({})
  const auth = { type: "api", key: TOKEN }
  const loader = await plugin.auth.loader(async () => auth)
  const res = await loader.fetch(`${site}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "test/manual", messages: [{ role: "user", content: "ok" }] }),
  })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).choices[0].message.content, "ok")
  assert.equal(chatHits, 1)

  // 刚测过立刻点「获取模型」：不再对 test/manual 发 chat
  const fetched = await plugin.provider.models({ models: {} }, { auth, refresh: true })
  assert.ok(fetched.manual)
  assert.equal(chatHits, 1)

  // 等后台免费补全（模型页、config、档位 400、账单倍率）写完
  let entry
  for (let i = 0; i < 40; i++) {
    const listed = await plugin.provider.models({ models: {} }, { auth })
    entry = listed.manual
    if (entry?.limit.context === 1000000 && entry.rate === 2 && Object.keys(entry.variants).length) break
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  assert.equal(entry.limit.context, 1000000)
  assert.equal(entry.capabilities.reasoning, true)
  assert.equal(entry.capabilities.attachment, true)
  assert.deepEqual(Object.keys(entry.variants), ["low", "high"])
  assert.equal(entry.rate, 2)
  assert.equal(chatHits, 1)
})

test("端到端：旧版 learned 记录（有 testedAt、没 probeV）升级后点获取模型会按新探针重测一次", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-e2e-legacy-"))
  const file = path.join(dir, "learned.json")
  // 旧版探测逻辑写下的结论：说 test/legacy 不是思考模型，也没有 probeV。
  fs.writeFileSync(file, JSON.stringify({
    sites: {
      "modelscope-cn": {
        models: {
          "test/legacy": { status: "ok", reasoning: false, modality: "text", testedAt: 1700000000 },
        },
      },
    },
  }))

  let probeHits = 0
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x")
    const send = (body, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === "/models") {
      return send({ data: [{ id: "test/legacy", created: 1780000000 }] })
    }
    if (url.pathname === "/chat/completions") {
      let raw = ""
      req.on("data", (chunk) => { raw += chunk })
      req.on("end", () => {
        probeHits++
        return send({ error: { message: "reasoning_effort must be one of: 'low', 'high'" } }, 400)
      })
      return
    }
    send({ Code: 404, Message: "not found" }, 404)
  })
  const site = await listen(server)
  process.env.MODELSCOPE_CN_SITE_URL = site
  process.env.MODELSCOPE_CN_API_BASE = site
  t.after(() => {
    delete process.env.MODELSCOPE_CN_SITE_URL
    delete process.env.MODELSCOPE_CN_API_BASE
    _resetLearned()
    server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  _setLearnedPath(file)
  _internal.resetLive()
  _internal.resetModelsCache()
  const plugin = await _internal.makePlugin(CN)({})
  const auth = { auth: { type: "api", key: TOKEN } }

  // 升级后自动列模型不花魔粒：还没重测前照旧显示旧结论
  const before = await plugin.provider.models({ models: {} }, auth)
  assert.equal(probeHits, 0)
  assert.equal(before.legacy.capabilities.reasoning, false)

  // 老用户升级后第一次点「获取模型」：没有 probeV 的旧记录按新探针重测一次（400 枚举，0 魔粒）
  const after = await plugin.provider.models({ models: {} }, { ...auth, refresh: true })
  assert.equal(probeHits, 1)
  assert.equal(after.legacy.capabilities.reasoning, true)
  assert.deepEqual(Object.keys(after.legacy.variants), ["low", "high"])
  const saved = loadLearned().sites["modelscope-cn"].models["test/legacy"]
  assert.equal(saved.probeV, 2)
  assert.equal(saved.reasoning, true)

  // 有了当前版本 probeV：再点也不探了
  await plugin.provider.models({ models: {} }, { ...auth, refresh: true })
  assert.equal(probeHits, 1)
})

test("端到端：令牌被拒时，签到和用量都把账号标成需要重新登录", async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(401, { "content-type": "application/json" })
    res.end(JSON.stringify({ Code: 401, Message: "unauthorized" }))
  })
  const site = await listen(server)
  process.env.MODELSCOPE_CN_SITE_URL = site
  process.env.MODELSCOPE_CN_API_BASE = site
  t.after(() => {
    delete process.env.MODELSCOPE_CN_SITE_URL
    delete process.env.MODELSCOPE_CN_API_BASE
    server.close()
  })

  _internal.resetLive()
  const plugin = await _internal.makePlugin(CN)({})
  const getAuth = async () => ({ type: "api", key: TOKEN })

  await assert.rejects(() => plugin.auth.checkin(getAuth), (err) => err.signIn === "expired")

  const card = await plugin.auth.usage(getAuth)
  assert.equal(card.signIn, "expired")
  assert.equal(card.windows.length, 0)
})