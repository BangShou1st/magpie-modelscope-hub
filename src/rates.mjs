// 从当天账单的档位差值里读「这个模型一次扣多少魔粒」。
//
// 账单只按 (天, 档位) 聚合，不告诉你是哪个模型；所以调用前后各读一次，
// 只有一个档位的 count 变大时，total_amount / count 才是这次调用的单价。
// 多个档位同时变（并发调了别的模型）就不下结论，留给下一次。

export const RATE_POLLS = 3
export const RATE_POLL_MS = 1200

export function rateFromTiers(before, after) {
  if (!before || !after) return null
  const changed = []
  for (const [tier, next] of Object.entries(after)) {
    const prev = before[tier] ?? { count: 0, amount: 0 }
    const count = Number(next?.count) - Number(prev?.count)
    const amount = Number(next?.amount) - Number(prev?.amount)
    if (count > 0) changed.push({ tier, count, amount, rate: amount / count })
  }
  // 并发时会有两个档位一起动，归因不了；不猜。
  if (changed.length !== 1) return null
  const hit = changed[0]
  if (!Number.isFinite(hit.rate) || hit.rate <= 0) return null
  return {
    tier: hit.tier,
    rate: Math.round(hit.rate * 100) / 100,
    count: hit.count,
    amount: Math.round(hit.amount * 100) / 100,
  }
}
