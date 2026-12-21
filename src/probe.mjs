// 从 chat 响应里认「是不是思考模型」。现在见过三种写法：
//   - OpenAI 风格字段：reasoning_content / reasoning / reasoning_tokens
//   - 把思考写在 content 里的 <think>…</think>（MiniMax-M1-80k 实测）
// 魔搭部分新模型非流式也回 choices[0].delta 形态，所以 message 和 delta 都看。

export function reasoningInBody(body) {
  const choice = body?.choices?.[0]
  const message = choice?.message ?? choice?.delta
  if (typeof message?.reasoning_content === "string" && message.reasoning_content.length) return true
  if (typeof message?.reasoning === "string" && message.reasoning.length) return true
  if (typeof message?.content === "string" && /<think>/i.test(message.content)) return true
  return Number(body?.usage?.completion_tokens_details?.reasoning_tokens) > 0
}

// 普通 JSON 或 SSE 文本都能认。
export function reasoningInText(text) {
  if (!text) return false
  const trimmed = text.trim()
  if (trimmed.startsWith("{")) {
    try {
      return reasoningInBody(JSON.parse(trimmed))
    } catch {}
  }
  for (const line of text.split(/\r?\n/)) {
    const raw = line.trim()
    if (!raw.startsWith("data:")) continue
    const payload = raw.slice(5).trim()
    if (!payload || payload === "[DONE]") continue
    try {
      if (reasoningInBody(JSON.parse(payload))) return true
    } catch {}
  }
  return false
}