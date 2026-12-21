// 档位首选网关自己的枚举：对非法的 reasoning_effort，网关会回一份合法枚举的
// 400，每个模型 schema 不同，比文档可靠；模型卡的正则只当兜底。
//
// 400 的文案各家不一样，都要认（实测）：
//   DeepSeek / Qwen  'reasoning_effort' must be one of: 'none', ... 'max', 'ultra'
//   星尘 aipaas        reasoning_effort仅支持"none"/"minimal"/.../"xhigh"
//   星尘 pydantic      Input should be 'none', 'minimal', ... or 'max'
//   MiniMax           invalid reasoning_effort: "__probe__" (allowed: low, medium, high, xhigh, max)
//
// 除了下面 HIDDEN 里的 ultra，不设白名单：网关列出什么就收什么，以后厂商加
// 新档位不用改代码。ultra 不收是因为 Magpie 网关把 ultra 当 Codex 专用档，
// 发送前一律折成 max（internal/gateway/ir.go fitEffort），列进 variants 只会
// 让用户选了 ultra 实际发出 max，比没有更糟。
//
// 模型卡只在 reasoning_effort 附近 1500 字里找 —— Qwen4 的档位列表从
// "supports ... reasoning_effort" 到 "- off" 跨了六七百字，窗口开小会漏掉
// off。文档没写的不算：猜出来的档位上游会当未知字段忽略，用户选了 high
// 实际还是默认档，比没有更糟。

export const EFFORT_ORDER = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"]
const HIDDEN = new Set(["ultra"])

function rankOf(effort) {
  const at = EFFORT_ORDER.indexOf(effort)
  return at < 0 ? EFFORT_ORDER.length : at
}

function collect(found) {
  for (const name of HIDDEN) found.delete(name)
  found.delete("reasoning_effort")
  // 已知档位按弱→强排；没见过的档位排最后，保留网关给的先后。
  return [...found].sort((a, b) => rankOf(a) - rankOf(b))
}

export function effortsFromError(text) {
  // 星尘的 400 把 message 又包了一层 JSON 字符串（\"none\"），先把转义引号还原。
  const raw = String(text || "").replace(/\\+"/g, '"').replace(/\\+'/g, "'")
  let seg = ""
  let bare = false
  let m
  if ((m = raw.match(/must be one of:?\s*([^\n}]+)/i))) {
    seg = m[1]
  } else if ((m = raw.match(/仅支持\s*((?:\s*["'`][a-z][a-z_]{0,20}["'`]\s*[/,、]?\s*)+)/))) {
    seg = m[1]
  } else if ((m = raw.match(/Input should be\s+([^\n}"]+)/i))) {
    seg = m[1]
  } else if ((m = raw.match(/\(allowed:\s*([^)]+)\)/i))) {
    seg = m[1]
    bare = true
  }
  if (!seg) return []
  const found = new Set()
  for (const hit of seg.matchAll(/['"`]([a-z][a-z_]{0,20})['"`]/g)) found.add(hit[1])
  if (bare) {
    for (const word of seg.split(/[,/|\s]+/)) {
      if (/^[a-z][a-z_]{0,20}$/.test(word) && word !== "or" && word !== "and") found.add(word)
    }
  }
  return collect(found)
}

export function effortsFrom(readme) {
  const found = new Set()
  const text = String(readme || "")
  const marks = [...text.matchAll(/reasoning_effort/gi)].map((m) => m.index)
  if (!marks.length) return []
  const quoted = new RegExp(`[\`"'](${EFFORT_ORDER.join("|")})[\`"']`, "gi")
  for (const at of marks) {
    const near = text.slice(at, at + 1500)
    for (const hit of near.matchAll(quoted)) found.add(hit[1].toLowerCase())
  }
  // 固定从弱到强排，别让文档里出现的先后决定选择器的顺序。
  return EFFORT_ORDER.filter((e) => found.has(e))
}