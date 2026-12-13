// 档位首选网关自己的枚举：对非法的 reasoning_effort，网关会回一份
// `must be one of: ...` 的 400，每个模型 schema 不同，比文档可靠；模型卡
// 的正则只当兜底。
//
// 模型卡只在 reasoning_effort 附近 1500 字里找 —— Qwen4 的档位列表从
// "supports ... reasoning_effort" 到 "- off" 跨了六七百字，窗口开小会漏掉
// off。文档没写的不算：猜出来的档位上游会当未知字段忽略，用户选了 high
// 实际还是默认档，比没有更糟。

export const EFFORT_ORDER = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"]

export function effortsFromError(text) {
  const seg = String(text || "").match(/must be one of:([^"]+)/)
  if (!seg) return []
  const found = new Set()
  for (const hit of seg[1].matchAll(/['"]([a-z]+)['"]/g)) found.add(hit[1])
  return EFFORT_ORDER.filter((e) => found.has(e))
}


export function effortsFrom(readme) {
  const found = new Set()
  const text = String(readme || "")
  const marks = [...text.matchAll(/reasoning_effort/gi)].map((m) => m.index)
  if (!marks.length) return []
  for (const at of marks) {
    const near = text.slice(at, at + 1500)
    for (const hit of near.matchAll(/[`"'](off|none|minimal|low|medium|high|xhigh|max)[`"']/gi)) {
      found.add(hit[1].toLowerCase())
    }
  }
  // 固定从弱到强排，别让文档里出现的先后决定选择器的顺序。
  return EFFORT_ORDER.filter((e) => found.has(e))
}
