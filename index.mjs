// magpie-modelscope-hub —— 一个插件包，两块魔搭站点，各自「能调用 + 能签到」。
//
// 为什么是「一个包、两个 provider」而不是「一个 provider 通吃两站」：
// magpie host.js 的 info() 列出 provider 的模型时，只用 accountsOf(readAuth(),
// id)[0] —— 也就是**第一个账号** —— 的身份去问一次 provider.models 钩子。
// 一个 provider 里混装国内站和国际站的令牌，模型列表就只会反映第一个账号那
// 个站，另一个站的账号一调用就是 401。分两个 provider 各有自己的模型目录、
// 用量卡和签到，互不串味，而安装、卸载、升级仍然是一个插件。

import { AI, CN } from "./src/sites.mjs"
import { apiBase } from "./src/sites.mjs"
import { fallbackEntries, modelsFor, needsCallLearning, noteSuccessfulCall } from "./src/models.mjs"
import { ledgerTiers } from "./src/net.mjs"
import { checkinFor } from "./src/checkin.mjs"
import { dropLive, noteCall, resetLive, usageFor } from "./src/usage.mjs"
import { resetModelsCache } from "./src/models.mjs"
import { rateOf } from "./src/catalog.mjs"
import { requestModel, withCredit, withUsageOption } from "./src/credit.mjs"
import { drawerOf } from "./src/media.mjs"
import { drawRequest, isImageRequest } from "./src/images.mjs"

// 魔搭的方块标（models.dev 那份），内联成 data URI：不联网也能画出来。
const ICON =
  "data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMjQiIGhlaWdodD0iMjQiIHZpZXdCb3g9IjAgMCA0MCA0MCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj4KPHBhdGggZD0iTTYuNzc4MjUgMTAuNDk5OUgxNC4zMzMzVjE0LjI3ODJIMTAuNTU1MVYxOC4wNTVINi43NzgyNVYxNC45ODY1SDMuNzA4MzNWMTguMDU1SDYuNzc4MjVWMjEuODMzM0gzVjE0LjI3ODJINi43NzgyNVYxMC40OTk5Wk02Ljc3ODI1IDIxLjgzMzNIMTAuNTU1MVYyNS42MTE1SDE0LjMzMzNWMjkuMzg4NEg2Ljc3ODI1VjIxLjgzMzNaTTE0LjMzMzMgMTguMDU1SDE4LjExMTZWMjEuODMzM0gxNC4zMzMzVjE4LjA1NVpNMjEuODg4NCAyMS44MzMzVjI1LjYxMTVIMTguMTExNlYyMS44MzMzSDIxLjg4ODRaTTIxLjg4ODQgMjEuODMzM1YxOC4wNTVIMjUuNjY2N1YyMS44MzMzSDIxLjg4ODRaIiBmaWxsPSJjdXJyZW50Q29sb3IiLz4KPHBhdGggZD0iTTMzLjIyMTggMjEuODMzM1YxOC4wNTVIMjkuNDQ1VjE0LjI3ODJIMjUuNjY2N1YxMC40OTk5SDMzLjIyMThWMTQuMjc4MkgzNy4wMDAxVjIxLjgzMzNIMzMuMjIxOFpNMzMuMjIxOCAxOC4wNTVIMzYuMjkxOFYxNC45ODY1SDMzLjIyMThWMTguMDU1WiIgZmlsbD0iY3VycmVudENvbG9yIi8+CjxwYXRoIGQ9Ik0zMy4yMjE4IDIxLjgzMzNWMjkuMzg4NEgyNS42NjY3VjI1LjYxMTZIMjkuNDQ1VjIxLjgzMzNIMzMuMjIxOFoiIGZpbGw9ImN1cnJlbnRDb2xvciIvPgo8L3N2Zz4K"

// 一个站点的插件实例：config / auth（含 loader、usage、checkin）/ provider。
function makePlugin(profile) {
  return async function plugin(input = {}) {
    const client = input?.client
    return {
      // 先声明 provider 与兜底模型：登录之前、/models 拉不到时，选择器里也有东西。
      // 这份来自 catalog 里确认可调的那些，不再是一份写死的名单。
      config: async (cfg) => {
        cfg.provider ??= {}
        cfg.provider[profile.id] ??= {
          name: profile.name,
          npm: "@ai-sdk/openai-compatible",
          api: apiBase(profile),
          models: fallbackEntries(profile),
        }
      },

      auth: {
        provider: profile.id,
        icon: ICON,
        methods: [{ type: "api", label: profile.keyLabel, placeholder: profile.keyHint }],

        // 推理请求：按账号令牌转发到该站的 API-Inference。
        // 答案本身原样交回，只额外说清它对「登录」意味着什么：
        //   401 令牌被拒（expired）
        //   402 魔粒用完（kept，同时丢弃用量缓存，下一张卡立刻停用）
        //   403 模型无权限 / 429 网关限流（kept，都不是登录问题）
        async loader(getAuth) {
          const auth = await getAuth()
          if (auth?.type !== "api") return {}
          return {
            baseURL: apiBase(profile),
            async fetch(input, init) {
              const headers = new Headers(init?.headers)
              headers.set("authorization", `Bearer ${auth.key}`)
              if (isImageRequest(input)) {
                const res = await drawRequest(profile, auth.key, input, { ...init, headers })
                if (res.status === 200) {
                  noteCall(profile, auth.key)
                  return res
                }
                if (res.status === 401) return withSignIn(res, "expired")
                if (res.status === 403) return withSignIn(res, "kept")
                if (res.status === 402) {
                  dropLive(profile, auth.key)
                  return withSignIn(res, "kept")
                }
                if (res.status === 429) return withSignIn(res, "kept")
                return res
              }
              const prepared = withUsageOption(input, init)
              const model = requestModel(prepared)
              const drawerRate = drawerOf(profile.id, model)?.rate
              const rate = rateOf(profile, model) ?? (typeof drawerRate === "number" && drawerRate > 0 ? drawerRate : undefined)
              // 新模型第一次真实推理可能来自「测试」按钮或正常对话，不一定是
              // 「获取模型」。这次 200 已经花了魔粒：顺便买前读一次免费账单，
              // 成功后立刻记为已测，并补窗口/模态/思考/倍率/档位。
              const learn = Boolean(model) && needsCallLearning(profile.id, model)
              const beforePromise = learn
                ? ledgerTiers(profile, auth.key, AbortSignal.timeout(3000)).catch(() => null)
                : null
              const res = await fetch(input, { ...prepared, headers })
              if (res.status === 200) {
                noteCall(profile, auth.key)
                const hint = learn ? res.clone() : null
                // 按次计费、单价已知：把这一笔的魔粒写进 usage.credit，
                // magpie 的用量页就能逐条显示（WorkBuddy 的 credit 同一个字段）。
                const result = rate !== undefined ? withCredit(res, rate) : res
                if (learn) noteSuccessfulCall(profile, model, auth.key, hint, beforePromise)
                return result
              }
              if (res.status === 401) return withSignIn(res, "expired")
              if (res.status === 403) return withSignIn(res, "kept")
              if (res.status === 402) {
                dropLive(profile, auth.key)
                return withSignIn(res, "kept")
              }
              if (res.status === 429) return withSignIn(res, "kept")
              return res
            },
          }
        },

        usage: (getAuth) => getAuth().then((auth) => usageFor(profile, auth)),
        checkin: (getAuth) => getAuth().then((auth) => checkinFor(profile, auth, client)),
      },

      provider: {
        id: profile.id,
        models: (given, { auth, signal, refresh } = {}) =>
          modelsFor(profile, given?.models, auth, signal, { refresh: refresh === true }),
      },
    }
  }
}

function withSignIn(res, state) {
  const headers = new Headers(res.headers)
  headers.set("x-magpie-sign-in", state)
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

export const ModelScopeCnPlugin = makePlugin(CN)
export const ModelScopeAiPlugin = makePlugin(AI)

// magpie 会把入口模块里每个导出函数都当成一个插件实例调用，所以测试用的
// 工具只能挂在这个对象上，不能单独导出成函数。
export const _internal = {
  CN,
  AI,
  makePlugin,
  resetLive,
  resetModelsCache,
  withSignIn,
  withCredit,
  requestModel,
  withUsageOption,
}
