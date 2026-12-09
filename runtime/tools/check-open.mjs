#!/usr/bin/env node
// check-open.mjs —— 未结问题台账：跑一遍内置检查，自动登记 / 自动收口
//
// 为什么要有它：每晚例行报告只报「今天怎么样」，人没看就过去了；
// 而「等人删 / 等人记得」和「等人看报告」是同一个依赖。
// 这里把「报错」变成有状态的东西：检查不通过就登记，之后每次跑都重提；
// **收口由机器判定**——对应检查通过就自动结案，不靠谁动手删。
//
// 用法：
//   node tools/check-open.mjs              # 复跑全部检查，打印仍开着的（未修天数）
//   node tools/check-open.mjs --json       # 同上，输出 JSON（给定时任务用）
//   node tools/check-open.mjs list         # 只看台账
//   node tools/check-open.mjs add --key <k> --what "现象" [--expect 期望] [--how 复现]
//   node tools/check-open.mjs close <key> [--why "理由"]   # 人判定的项才需要手动关
//
// 台账：<数据根>/memory/open-issues.jsonl
// 已结案：<数据根>/memory/open-issues-closed.jsonl（留档，不再提）
import fs from 'node:fs'
import path from 'node:path'
import { P } from './paths.mjs'

const LEDGER = path.join(P.memory, 'open-issues.jsonl')
const CLOSED = path.join(P.memory, 'open-issues-closed.jsonl')
const today = () => new Date().toISOString().slice(0, 10)
const daysSince = (d) => Math.floor((Date.now() - new Date(d).getTime()) / 86400000)

const readJsonl = (p) => (fs.existsSync(p)
  ? fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  : [])
const writeJsonl = (p, rows) => fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''))

// ── 内置检查：全部是机械判定，返回值 {pass, detail} ─────────────
const CHECKS = {
  // 2026-12-09：ops.md 里写死的绝对路径，逐个 stat。文档腐烂最典型的一种是
  // 「路径已经没了，但文档还写着」——搬目录、改名、卸载之后它不会自己报警。
  // 只查绝对路径；语义层面的「这句话还准不准」机器判断不了，靠按节人工核。
  ops_paths: () => {
    let text = ''
    try { text = fs.readFileSync(P.ops, 'utf8') } catch { return { pass: false, detail: '读不到 ops.md', how: '检查 ANIMA_DATA/memory/ops.md' } }
    const seen = new Set()
    for (const m of text.matchAll(/[A-Za-z]:\\[^`"\n，。；]+/g)) {
      let p = m[0].trim().replace(/[.,;）)]+$/, '')
      if (!p) continue
      if (/[<>*?]/.test(p)) continue          // 模板占位与通配，不查
      seen.add(p)
    }
    const missing = [...seen].filter((p) => { try { return !fs.existsSync(p) } catch { return true } })
    return {
      pass: missing.length === 0,
      detail: missing.length ? `${missing.length} 个路径不存在：` + missing.slice(0, 3).join(' · ') : `ok（查了 ${seen.size} 个绝对路径）`,
      how: '改 ops.md 里那几行，或把文件挪回去；确认是模板占位就写成 <占位> 让检查跳过',
    }
  },

  // 2026-12-09：role 与 persona 的硬事实必须一致（年龄 / 称呼 / 自称）。
  // 为什么只查这三项：会变、两边都写死、且已经漂过两次（17→18、无业↔天才少女）。
  // 其余内容允许措辞不同——role 是展开和补充，不是第二份全文。
  role_aligned: () => {
    const ZH = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
    const parseAge = (v) => {
      if (/^\d+$/.test(v)) return Number(v)
      if (v.length === 1) return ZH[v] ?? null
      if (v[0] === '十') return 10 + (ZH[v[1]] ?? 0)          // 十八 / 十七
      if (v[1] === '十') return (ZH[v[0]] ?? 0) * 10 + (v[2] ? (ZH[v[2]] ?? 0) : 0)   // 二十 / 二十三
      return null
    }
    const ageOf = (text) => {
      const m = text.match(/(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*岁/)
      return m ? parseAge(m[1]) : null
    }
    let persona = ''
    let role = ''
    try { persona = fs.readFileSync(P.persona, 'utf8') } catch { return { pass: false, detail: '读不到 persona.md', how: '检查 ANIMA_IDENTITY / identity/persona.md' } }
    try { role = fs.readFileSync(P.role, 'utf8') } catch { return { pass: false, detail: '读不到 role.md', how: '检查 memory/role.md 是否存在' } }
    const diff = []
    const pa = ageOf(persona)
    const ra = ageOf(role)
    if (pa != null && ra != null && pa !== ra) diff.push(`年龄 persona=${pa} role=${ra}`)
    for (const [label, re] of [['称呼', /父亲大人/], ['自称', /自称[:：]?\s*我/]]) {
      const inP = re.test(persona)
      const inR = re.test(role)
      if (inP !== inR) diff.push(`${label} persona=${inP} role=${inR}`)
    }
    return {
      pass: diff.length === 0,
      detail: diff.length ? diff.join('；') : 'ok',
      how: '改 role.md 对齐 persona；只允许措辞不同，这三项必须一致',
    }
  },

  // 归档层里不许出现重要条目：规则是 imp>=4 永不自动归档
  imp_ge4_archived: () => {
    const rows = readJsonl(P.decay)
    const bad = rows.filter((r) => r.state === 'archived' && Number(r.imp) >= 4)
    return {
      pass: bad.length === 0,
      detail: bad.length ? `${bad.length} 条 imp>=4 被归档：` + bad.slice(0, 3).map((r) => r.id).join(', ') : 'ok',
      how: 'node memctl.mjs stats 看归档分布；用备份把条目放回活跃，见 tools/restore-archived.mjs',
    }
  },

  // decay 里的每条都应该能在 full 里找到（full 是只增的全量档）
  decay_subset_full: () => {
    const decay = readJsonl(P.decay)
    const fullIds = new Set(readJsonl(P.full).map((r) => r.id))
    const missing = decay.filter((r) => !fullIds.has(r.id))
    return {
      pass: missing.length === 0,
      detail: missing.length ? `${missing.length} 条在 full 里找不到：` + missing.slice(0, 3).map((r) => r.id).join(', ') : 'ok',
      how: 'node tools/audit.mjs 的 B 段会逐条列出来',
    }
  },

  // 索引文件必须在（空索引会让检索永远「没命中」，最难自查的一类故障）
  index_present: () => {
    const p = path.join(P.memory, 'index', 'mem.db')
    if (!fs.existsSync(p)) return { pass: false, detail: '索引文件不存在', how: 'python tools/mem-index.py build --docs' }
    const size = fs.statSync(p).size
    return { pass: size > 8192, detail: size > 8192 ? `ok (${size} 字节)` : `索引只有 ${size} 字节，几乎肯定是空的`, how: 'python tools/mem-index.py stats' }
  },

  // 待审队列里同一段文本不该重复堆积
  pending_dup: () => {
    const rows = readJsonl(P.pendingFacts)
    const seen = new Map()
    for (const r of rows) {
      const t = String(r.text || '').trim()
      if (!t) continue
      seen.set(t, (seen.get(t) || 0) + 1)
    }
    const dup = [...seen.entries()].filter(([, n]) => n > 1)
    return {
      pass: dup.length === 0,
      detail: dup.length ? `${dup.length} 段文本重复入队（共 ${rows.length} 条）` : `ok (${rows.length} 条)`,
      how: 'node tools/pending.mjs list；重复的扔一条，理由写「重复」',
    }
  },
  // 2026-11-29：衰减层只装结论，不装流水。实测曾到 61%（70/115 活跃是 kind=event）。
  decay_event_ratio: () => {
    // 热层视角（2026-11-29）：只算 imp≥3 的活跃条目——imp≤2 不进注入，只是排队等归档，
    // 拿它们算比例会一直红，逼人去动本来无害的东西。
    const rows = readJsonl(P.decay).filter((r) => r.state !== 'archived' && Number(r.imp) >= 3)
    const ev = rows.filter((r) => r.kind === 'event')
    const pct = rows.length ? Math.round((ev.length / rows.length) * 100) : 0
    return {
      pass: pct <= 30,
      detail: `热层（imp≥3）${rows.length} 条里 event ${ev.length} 条（${pct}%，门槛 30%）`,
      how: '能改变行为的改写成判断句（去掉日期头 + 换 kind）；其余 memctl imp <id> --imp 2 或等归档；过程记录写 CHANGELOG.md',
    }
  },

  // 正文或钩子以日期开头 = 流水的手写体。钩子尤其糟：20 字预算全花在「2026-11-01 | 」上。
  decay_date_headed: () => {
    // 同样只看热层：imp≤2 拿着日期开头的旧条目是在等归档，不该天天报。
    // 只盯「流水混进热层」：imp≥3 且 kind=event 又带日期前缀的。结论类条目带日期是合法的，
    // 不该为了让检查变绿去改正文（2026-11-29：清洗后 9 条 imp≥3 带日期条目全是 fact/decision）。
    const rows = readJsonl(P.decay).filter((r) => r.state !== 'archived' && Number(r.imp) >= 3 && r.kind === 'event')
    const D = /^\d{4}[-./]\d{1,2}([-./]\d{1,2})?\s*[|｜·:：]/
    const bad = rows.filter((r) => D.test(String(r.text || '').trim()) || (r.short && D.test(r.short)))
    return {
      pass: bad.length <= 3,
      detail: bad.length ? `${bad.length} 条正文或钩子以日期开头：` + bad.slice(0, 3).map((r) => r.id).join(', ') : 'ok',
      how: '正文改写成判断句；钩子用 memctl condense --older-than 99999 --fix 重算',
    }
  },

  // 指针漂移：pointerFor 指的目标文件不见了（2026-11-29，三方评审的头号风险）
  pointer_target: () => {
    const rows = readJsonl(P.decay).filter((r) => r.state !== 'archived' && r.pointerFor)
    if (!rows.length) return { pass: true, detail: 'ok（没有指针条目）', how: null }
    const root = path.dirname(P.memory)          // 指针的 target 是相对 <DATA> 写的，别改成上一层
    const bad = []
    for (const r of rows) {
      if (!r.target) { bad.push(r.id + ' 没写 target'); continue }
      const file = String(r.target).split('#')[0].trim()
      const abs = path.isAbsolute(file) ? file : path.join(root, file)
      if (!fs.existsSync(abs)) bad.push(r.id + ' → ' + file + ' 不存在')
    }
    return {
      pass: bad.length === 0,
      detail: bad.length ? bad.slice(0, 3).join('；') : 'ok（' + rows.length + ' 条指针目标都在）',
      how: '文件挪了就更新：memctl set <id> --target "相对路径#节" --verified；指针指到旧位置等于没有指针',
    }
  },

  // 开发布局的两项一致性：发布包里包名不带 @local/，所以只在开发副本里跑。
  // 判据是「开发标记文件」在不在（它不随发布包走），而不是包名本身——
  // 否则包名一旦被覆盖，检查会跟着一起失效。
  plugin_dev_intact: () => {
    const root = path.dirname(path.dirname(P.memory))          // <DATA> 的上一层
    if (!fs.existsSync(path.join(root, 'plugin', 'LOCAL-MOTHER.md'))) {
      return { pass: true, detail: '跳过（发布布局）', how: null }
    }
    const pkg = path.join(root, 'plugin', 'package.json')
    const client = path.join(root, 'plugin', 'client.js')
    const bad = []
    try {
      const j = JSON.parse(fs.readFileSync(pkg, 'utf8'))
      if (!String(j.name || '').startsWith('@local/')) bad.push('package.json 的 name 缺 @local/ 前缀：' + j.name)
    } catch { bad.push('plugin/package.json 读不出来') }
    try {
      const src = fs.readFileSync(client, 'utf8')
      if (!src.includes("id: '@local/")) bad.push('client.js 的注册 id 缺 @local/ 前缀（像是发布版的写法）')
    } catch { bad.push('plugin/client.js 读不出来') }
    return {
      pass: bad.length === 0,
      detail: bad.length ? bad.join('；') : 'ok（开发记号都在）',
      how: '开发副本里包名与注册 id 都必须带 @local/ 前缀；发布副本是去掉前缀的产物，不能反向覆盖',
    }
  },

  // 数据目录根下不许长出走配置的项目（实验、片子、临时工程）——它们该放别的盘。
  af_root_clean: () => {
    const root = path.dirname(path.dirname(P.memory))
    if (!fs.existsSync(path.join(root, 'plugin', 'LOCAL-MOTHER.md'))) {
      return { pass: true, detail: '跳过（发布布局）', how: null }
    }
    const ALLOW = new Set(['data', 'plugin', 'dist', 'preview', 'probe', 'archive', 'backup'])
    let dirs = []
    try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) } catch { }
    const stray = dirs.filter((d) => !ALLOW.has(d))
    return {
      pass: stray.length === 0,
      detail: stray.length ? '根下多出目录：' + stray.join('、') : 'ok（' + dirs.length + ' 个目录都在白名单里）',
      how: '独立项目放数据目录之外；确实该常驻的，往这里的 ALLOW 里加',
    }
  },

  // 同一个 tag 超过 6 条，就该折成一条指针条目（2026-11-29 定），否则热层被同主题细条目吃满。
  tag_needs_pointer: () => {
    const rows = readJsonl(P.decay).filter((r) => r.state !== 'archived')
    const byTag = new Map()
    const ptr = new Set(rows.filter((r) => r.pointerFor).map((r) => r.pointerFor))
    for (const r of rows) {
      if (!r.tag || r.collapsed) continue
      if (!byTag.has(r.tag)) byTag.set(r.tag, [])
      byTag.get(r.tag).push(r)
    }
    const fat = [...byTag.entries()].filter(([t, list]) => list.length > 6 && !ptr.has(t))
    return {
      pass: fat.length === 0,
      detail: fat.length ? fat.map(([t, l]) => `${t} ${l.length} 条`).join(' / ') + '（没有同 tag 的指针条目）' : 'ok',
      how: '细条目标 collapsed + tag，指针条目用 pointerFor 指回该 tag（指针走待审，不直接 memctl add）',
    }
  },
}

// ── 子命令 ──────────────────────────────────────────────
const argv = process.argv.slice(2)
const cmd = argv[0] || 'run'
const flag = (name) => {
  const i = argv.indexOf('--' + name)
  return i >= 0 ? argv[i + 1] : null
}

if (cmd === 'add') {
  const key = flag('key')
  const what = flag('what')
  if (!key || !what) { console.error('用法: add --key <k> --what "现象" [--expect …] [--how …]'); process.exit(1) }
  const rows = readJsonl(LEDGER)
  if (rows.some((r) => r.key === key)) { console.log('已存在同名条目，未重复登记：' + key); process.exit(0) }
  rows.push({ key, since: today(), what, expect: flag('expect') || null, how: flag('how') || null, fails: 1, lastFail: today(), source: 'manual' })
  writeJsonl(LEDGER, rows)
  console.log('已登记：' + key)
  process.exit(0)
}

if (cmd === 'close') {
  const key = argv[1]
  const rows = readJsonl(LEDGER)
  const hit = rows.filter((r) => r.key === key)
  if (!hit.length) { console.log('没有这条：' + key); process.exit(0) }
  const rest = rows.filter((r) => r.key !== key)
  const closed = readJsonl(CLOSED)
  for (const r of hit) closed.push({ ...r, closedAt: new Date().toISOString(), why: flag('why') || 'manual' })
  writeJsonl(LEDGER, rest)
  writeJsonl(CLOSED, closed)
  console.log('已结案：' + key)
  process.exit(0)
}

if (cmd === 'list') {
  const rows = readJsonl(LEDGER)
  if (!rows.length) { console.log('台账是空的'); process.exit(0) }
  for (const r of rows) console.log(`${String(daysSince(r.since)).padStart(3)} 天  ${r.key}  ${r.what}`)
  process.exit(0)
}

// ── run：复跑全部检查，自动登记 / 自动收口 ─────────────────
const rows = readJsonl(LEDGER)
const byKey = new Map(rows.map((r) => [r.key, r]))
const results = []
const closedNow = []

for (const [key, fn] of Object.entries(CHECKS)) {
  let res
  try { res = fn() } catch (e) { res = { pass: false, detail: '检查本身报错：' + String(e.message).slice(0, 120), how: null } }
  const existing = byKey.get(key)

  if (res.pass) {
    if (existing) { closedNow.push(existing); byKey.delete(key) }
    results.push({ key, status: 'ok', detail: res.detail })
  } else {
    if (existing) {
      existing.fails = (existing.fails || 0) + 1
      existing.lastFail = today()
      existing.detail = res.detail
    } else {
      byKey.set(key, { key, since: today(), what: res.detail, expect: '检查通过', how: res.how, fails: 1, lastFail: today(), source: 'auto' })
    }
    results.push({ key, status: 'fail', detail: res.detail, how: res.how })
  }
}

// 台账里没有对应自动检查的（人情判断类），原样保留
const stillOpen = [...byKey.values()].sort((a, b) => daysSince(b.since) - daysSince(a.since))

writeJsonl(LEDGER, stillOpen)
if (closedNow.length) {
  const closed = readJsonl(CLOSED)
  for (const r of closedNow) closed.push({ ...r, closedAt: new Date().toISOString(), why: 'auto: 检查通过' })
  writeJsonl(CLOSED, closed)
}

if (argv.includes('--json')) {
  console.log(JSON.stringify({
    checked: results.length,
    failed: results.filter((r) => r.status === 'fail').length,
    closed: closedNow.map((r) => r.key),
    open: stillOpen.map((r) => ({ key: r.key, days: daysSince(r.since), what: r.what, fails: r.fails, how: r.how })),
  }, null, 2))
  process.exit(0)
}

console.log(`检查 ${results.length} 项 · 未通过 ${results.filter((r) => r.status === 'fail').length} 项 · 本次结案 ${closedNow.length} 项\n`)
for (const r of results) {
  console.log((r.status === 'ok' ? '  ✓ ' : '  ✗ ') + r.key + ' — ' + r.detail)
  if (r.status === 'fail' && r.how) console.log('      怎么修：' + r.how)
}

if (stillOpen.length) {
  console.log(`\n未结问题（${stillOpen.length}）——每次跑都会重提，检查通过即自动结案：`)
  for (const r of stillOpen) {
    const d = daysSince(r.since)
    const flag = d >= 3 ? ' 🔴' : ''
    console.log(`  [${d} 天 / 第 ${r.fails} 次]${flag} ${r.key}：${r.what}`)
  }
} else {
  console.log('\n台账是空的。')
}
