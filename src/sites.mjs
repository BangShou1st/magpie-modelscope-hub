// 站点常量。接口路径：/api/v1/users/login/info（签到触发）、
// /openapi/v1/magicubes/balance（余额）、/openapi/v1/magicubes/transactions
// （魔粒账单）、/models（模型目录）。
//
// 2026-12-04 起只保留国内站：国际站（modelscope.ai）的推理网关要求账号先
// 绑定阿里云，没绑的一律 403 "Please bind your Alibaba Cloud account before
// use"，而它的网页接口（余额、账单）也经常 ECONNRESET。留一个装得上、调不
// 动的 provider 只会让人以为插件坏了。要恢复的话，把这里那份 AI 常量加回来、
// index.mjs 里再导出一个实例就行 —— 其余代码本来就是按 profile 写的。
//
// 模型知识（窗口、收不收图、思考、能不能调、倍率）全在 catalog.json 里，
// 由 scripts/sync-catalog.mjs 量出来 —— 手写表在 2026-12-04 那次体检里暴露了
// 问题：40 个条目有 23 个调不动，而表里全写着 active。

export const CN = {
  id: "modelscope-cn",
  name: "魔搭 ModelScope（国内站）",
  plan: "魔搭社区",
  where: "国内站",
  site: "https://modelscope.cn",
  api: "https://api-inference.modelscope.cn/v1",
  keyLabel: "国内站 modelscope.cn 的访问令牌",
  keyHint: "ms-…（modelscope.cn 个人中心生成）",
  docs: "https://modelscope.cn/docs/model-service/API-Inference/intro",
  envApi: "MODELSCOPE_CN_API_BASE",
  envSite: "MODELSCOPE_CN_SITE_URL",
  // 令牌不是这一站的：这句会出现在 401 的报错里
  wrongSite: "令牌失效，或不是国内站 modelscope.cn 的令牌",
}

export const SITES = [CN]

// 接口路径。
export const PATHS = {
  loginInfo: "/api/v1/users/login/info",
  usersMe: "/openapi/v1/users/me",
  balance: "/openapi/v1/magicubes/balance",
  txns: "/openapi/v1/magicubes/transactions",
  models: "/models",
}

// 每日发放的规则名。这一档魔粒 24 小时过期，不累积。
export const DAILY_RULES = ["daily_active", "aliyun_bindlogin"]

// 站点地址、API 地址都可以用环境变量盖掉（测试与自建网关）。
export function apiBase(profile) {
  const v = process.env[profile.envApi]
  return (v || profile.api).replace(/\/+$/, "")
}

export function siteBase(profile) {
  const v = process.env[profile.envSite]
  return (v || profile.site).replace(/\/+$/, "")
}

// 站点自己的网页接口要求一个浏览器 UA：裸 fetch 的 UA 是被实测过
// 会拿到另一种回答的形态。这个字符串固定，指代一个浏览器版本而不是冒充。
export const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"

// 单次请求等待上限；一个不答话的上游不该把用量卡或签到卡住。
export const TIMEOUT_MS = 20_000
// 账单一页最多 50 条（服务端对 page_size 有自己的上限），读 3 页足够覆盖到
// 今天的第一条 EARN 行；忙碌的账号一天几十条 SPEND 也只排在前面。
export const LEDGER_PAGE = 50
export const LEDGER_PAGES = 3
