// 端到端：起一个假的魔搭站点，把插件的两个钩子（签到、用量）和模型列表跑通。
// 不碰真令牌、不联外网：站点地址用环境变量盖到本地 127.0.0.1。

import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"

import { CN } from "../src/sites.mjs"
import { beijingDay } from "../src/net.mjs"
import { _internal } from "../index.mjs"

process.env.MAGPIE_MODELSCOPE_LEARNED = "off"

const DAY = beijingDay()
const TOKEN = "ms-testtoken-0123456789"

// 站点状态：签到前账本里没有发放行，login/info 之后才有。
function makeSite() {
  const state = { checkedIn: false, balance: 238, calls: 1, chatHits: 0, modelsHits: 0 }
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
    if (url.pathname === "/chat/completions") {
      let raw = ""
      req.on("data", (chunk) => { raw += chunk })
      req.on("end", () => {
        let body = {}
        try { body = JSON.parse(raw) } catch {}
        if (body.reasoning_effort === "__probe__") {
          return send({ error: { message: "reasoning_effort must be one of: 'low', 'high'" } }, 400)
        }
        state.chatHits++
        state.calls++
        // 让并发的探活都落在各自 before 账单快照之后，倍率归因稳定。
        setTimeout(() => {
          // model-c 的模型卡写了档位，但探活没有 reasoning_content：不该画档位
          if (body.model === "test/model-c") {
            return send({ choices: [{ message: { content: "ok" } }] })
          }
          // 魔搭部分新模型非流式也回 choices[0].delta 形态
          if (body.model === "test/model-d") {
            return send({ choices: [{ delta: { content: "ok", reasoning_content: "think" } }] })
          }
          return send({
            choices: [{ message: { content: "ok", reasoning_content: "think" } }],
            usage: { completion_tokens_details: { reasoning_tokens: 2 } },
          })
        }, 30)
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
  assert.equal(state.chatHits, 0)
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

  // 用户点「获取模型」：5 个新模型全部并发探测，不受 3 个上限限制
  const fetched = await plugin.provider.models(
    { models: {} },
    { auth: { type: "api", key: TOKEN }, refresh: true },
  )
  assert.equal(state.modelsHits, 2)
  assert.equal(state.chatHits, 5)
  assert.equal(fetched["model-a"].limit.context, 262144)
  assert.equal(fetched["model-a"].rate, 2)
  assert.equal(fetched["model-a"].capabilities.reasoning, true)
  assert.deepEqual(Object.keys(fetched["model-a"].variants), ["low", "high"])
  // 模型卡写了档位、但探活没有 reasoning_content：不能画档位
  assert.ok(fetched["model-c"])
  assert.equal(fetched["model-c"].capabilities.reasoning, false)
  assert.deepEqual(fetched["model-c"].variants, {})
  for (const id of ["model-d", "model-e", "model-f"]) {
    assert.equal(fetched[id].capabilities.reasoning, true)
    assert.deepEqual(Object.keys(fetched[id].variants), ["low", "high"])
  }

  // 再点一次「获取模型」：已经测过的 5 个一个都不再发 chat
  const again = await plugin.provider.models(
    { models: {} },
    { auth: { type: "api", key: TOKEN }, refresh: true },
  )
  assert.equal(state.modelsHits, 3)
  assert.equal(state.chatHits, 5)
  assert.equal(again["model-a"].rate, 2)

  // 自动列模型每次都现拉 /v1/models（没有 2 分钟缓存/过期），但同样不探测
  await plugin.provider.models({ models: {} }, { auth: { type: "api", key: TOKEN } })
  assert.equal(state.modelsHits, 4)
  assert.equal(state.chatHits, 5)
})

test("端到端：只有 200 才算测过；500 不写标记，下次手动获取会再试", async (t) => {
  const state = { chatHits: 0, modelsHits: 0, succeed: false }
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
        if (body.reasoning_effort === "__probe__") {
          return send({ error: { message: "reasoning_effort must be one of: 'low', 'high'" } }, 400)
        }
        state.chatHits++
        if (!state.succeed) return send({ error: { message: "upstream boom" } }, 500)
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

  // 第一次手动获取：chat 500，不算测过，属性保持默认
  const first = await plugin.provider.models({ models: {} }, { ...auth, refresh: true })
  assert.equal(state.chatHits, 1)
  assert.equal(first["new"].api.id, "flaky/new")
  assert.equal(first["new"].capabilities.reasoning, false)
  assert.deepEqual(first["new"].variants, {})

  // 第二次手动获取：再试一次，这次 200 → 记为测过并拿到档位
  state.succeed = true
  const second = await plugin.provider.models({ models: {} }, { ...auth, refresh: true })
  assert.equal(state.chatHits, 2)
  assert.equal(second["new"].capabilities.reasoning, true)
  assert.deepEqual(Object.keys(second["new"].variants), ["low", "high"])

  // 第三次：测过了，永久不再发 chat
  await plugin.provider.models({ models: {} }, { ...auth, refresh: true })
  assert.equal(state.chatHits, 2)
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