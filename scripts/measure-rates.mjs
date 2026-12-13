#!/usr/bin/env node
// 批量测「调一次扣多少魔粒」，写回 catalog.json 的 rate。
//
// 官方只给三档价（轻量 0.5、主流 1、旗舰 2），没有「哪个模型属于哪档」的
// 接口；只能对每个模型打一次最小请求，再读当天账单 SPEND_CONFIRM 里哪个
// model_tier 的 count 加了 1，total_amount / count 就是单价。
//
//   npm run rate                 # 国内站：只测 status=ok 且没有 rate 的模型
//   npm run rate -- --all        # 国内站全部重测（换账号/怀疑旧值时用）
//   npm run rate -- --only "Qwen/Qwen4-35B-A3B,deepseek-ai/DeepSeek-V4.1-Flash-1017"
//   node scripts/measure-rates.mjs --ai   # 国际站，其余参数相同
//
// 和运行时 enrich 的区别：这里是一个独占的批处理窗口，可以连续测很多个；
// 运行时只在「新模型出现」时顺手测 1–3 个。两者写的是同一份 catalog 字段。

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { AI, CN, apiBase } from "../src/sites.mjs"
import { beijingDay, ledgerTiers } from "../src/net.mjs"
import { rateFromTiers } from "../src/rates.mjs"

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const args = process.argv.slice(2)
const has = (flag) => args.includes(flag)
const valueOf = (flag, fallback) => {
  const at = args.indexOf(flag)
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback
}

const ONLY = (() => {
  const at = args.indexOf("--only")
  if (at < 0) return null
  const raw = args[at + 1]
  return raw ? new Set(raw.split(",").map((s) => s.trim()).filter(Boolean)) : null
})()
const ALL = has("--all")
const PROFILE = has("--ai") ? AI : CN
const AUTH = path.resolve(process.env.MAGPIE_PLUGIN_AUTH || valueOf("--auth", "D:/Magpie/data/plugin-auth.json"))
const OUT = path.resolve(valueOf("--catalog", path.join(ROOT, "catalog.json")))
const today = beijingDay()

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"))
}

function writeCatalog(catalog) {
  catalog.ratesUpdated = today
  fs.writeFileSync(OUT, `${JSON.stringify(catalog, null, 2)}\n`)
}

const auth = readJson(AUTH)
const token = auth?.[PROFILE.id]?.key
if (!token) {
  console.error(`没有找到 ${PROFILE.id} 的令牌：${AUTH}`)
  process.exit(1)
}
const catalog = readJson(OUT)
const entries = catalog.sites?.[PROFILE.id]?.models ?? {}

let ids
if (ONLY) {
  ids = [...ONLY]
} else {
  ids = Object.entries(entries)
    .filter(([, m]) => m?.status === "ok" && m?.modality !== "image" && (ALL || typeof m?.rate !== "number"))
    .map(([id]) => id)
}
if (!ids.length) {
  console.log("没有需要测的模型（都已有 rate；要重测用 --all）")
  process.exit(0)
}

console.log(`测 ${ids.length} 个模型的倍率（${PROFILE.id}）；账单日 ${today}，目录 ${OUT}`)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function chat(id) {
  try {
    const res = await fetch(`${apiBase(PROFILE)}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "magpie-modelscope-hub-rates",
      },
      body: JSON.stringify({
        model: id,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: Number(process.env.MAXTOK || 1),
        stream: false,
      }),
      signal: AbortSignal.timeout(90_000),
    })
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 220)
      console.log(`  ${id}\thttp ${res.status}\t${text}`)
      return false
    }
    return true
  } catch (err) {
    console.log(`  ${id}\t请求异常\t${String(err?.message || err).slice(0, 220)}`)
    return false
  }
}

for (const id of ids) {
  try {
    const entry = entries[id]
    if (!entry) {
      console.log(`  ${id}\t目录里没有，先跑 npm run sync`)
      continue
    }
    if (entry.status !== "ok" || entry.modality === "image") {
      console.log(`  ${id}\t跳过（status=${entry.status}, modality=${entry.modality}）`)
      continue
    }

    const before = await ledgerTiers(PROFILE, token)
    if (!before) {
      console.log(`  ${id}\t账单读不到，跳过`)
      continue
    }
    const started = Date.now()
    if (!(await chat(id))) continue

    let hit = null
    for (let i = 0; i < 6 && !hit; i++) {
      await sleep(1200)
      const after = await ledgerTiers(PROFILE, token).catch(() => null)
      if (after) hit = rateFromTiers(before, after)
    }
    if (!hit) {
      console.log(`  ${id}\t账单没有变化（${((Date.now() - started) / 1000).toFixed(1)}s），下次再测`)
      continue
    }

    entry.rate = hit.rate
    entry.rateTier = hit.tier
    entry.rateChecked = today
    writeCatalog(catalog)
    console.log(
      `  ${id}\t${hit.tier}\t${hit.rate}×\t(${((Date.now() - started) / 1000).toFixed(1)}s)`,
    )
  } catch (err) {
    console.log(`  ${id}\t失败\t${String(err?.message || err).slice(0, 220)}`)
  }
}

writeCatalog(catalog)
console.log(`写出 ${OUT}`)
