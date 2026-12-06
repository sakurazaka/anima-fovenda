// 记忆工具：分层记忆的增 / 衰减 / 注入 / 检索
// 用法：
//   node memctl.mjs add "内容" --imp 5 --src owner [--kind promise] [--ref "facts.md:24"]
//   node memctl.mjs inject [--budget 800]         # 打印记忆块（读到就续命）
//   node memctl.mjs decay                         # 跑一次每日衰减（幂等，按天）
//   node memctl.mjs search 关键词
//   node memctl.mjs stats
//
// 2026-11-01 修两个洞：
//   ① inject 从前没被任何地方调用 → 现在由外部定时流程在开始时调一次
//   ② 读取从不续命 → inject 读到的条目 clarity +0.15、lastUsed 更新
//   ③ 规则改了：imp>=4 永不自动归档（只掉到 0.4 见底）；imp=3 要 90 天没被读才归档；imp<=2 仍 30 天
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { P } from './tools/paths.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const MEM = P.memory
const DECAY = P.decay
const FULL = P.full
const STATE = path.join(P.memory, 'decay-state.json')
const IMPLOG = path.join(MEM, 'imp-log.jsonl')   // 手工改 imp 的审计流水
const FIELDLOG = path.join(MEM, 'field-log.jsonl') // 改 kind/tag/collapsed/pointerFor/inject 的审计流水（2026-11-29）
const today = () => new Date().toLocaleDateString('sv-SE')

fs.mkdirSync(MEM, { recursive: true })

const readJsonl = (f) => {
  try {
    return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}
const writeJsonl = (f, rows) => fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''))
const append = (f, obj) => fs.appendFileSync(f, JSON.stringify(obj) + '\n')

// 衰减速度：重要度越高掉得越慢
export const rate = (imp) => (imp >= 4 ? 0.02 : imp === 3 ? 0.05 : 0.1)
// 下限：重要度高的不会掉到看不见
export const floor = (imp) => (imp >= 4 ? 0.4 : imp === 3 ? 0.15 : 0)
// 归档年龄门槛（天）：imp>=4 永不自动归档，imp=3 要 90 天，imp<=2 30 天
export const exitAge = (imp) => (imp >= 4 ? Infinity : imp === 3 ? 90 : 30)
// 读取时续命
export const TOUCH_GAIN = 0.15
// pin 上限：热层是稀缺资源，什么都想 pin 等于没有热层
export const PIN_LIMIT = 10

// 2026-11-29 准入闸：衰减层只收「以后会改变行为」的结论。
// 规则 11-24 就写下了，但入口从没执行过 —— 实测 115 条活跃里 70 条 kind=event（流水），占 61%。
// 规则不进代码，就只是文档。
export const KINDS = ['decision', 'promise', 'preference', 'correction', 'relation', 'fact', 'inference']
// 「2026-11-29 | …」这种开头是流水的手写体，不是结论。只告警不拦（拦了会挡掉合法的日期引用）
export const DATE_HEAD = /^\d{4}[-./]\d{1,2}([-./]\d{1,2})?\s*[|｜·:：]/

// 衰减一步后的 clarity（只算数值，不改状态）
export const nextClarity = (r) => Math.max(floor(r.imp), Number(r.clarity) - rate(r.imp))

// 归档门槛：必须跟 floor 对齐，否则 imp=3 永远掉不到 0.1、exitAge(3) 是死代码。
// 2026-11-28 修：原来 decay() 里写的是 exitAge(r) —— 传了整个记录，函数拿到的不是数字，
// `r >= 4` 是 NaN，于是所有条目都按 30 天走，imp>=4 的「永不」形同虚设。
// 现在抽成纯函数，参数只认 r.imp，并且可以被 test-rules 直接测。
export function shouldArchive(r, now = Date.now()) {
  const gate = Math.max(0.1, floor(r.imp))
  if (nextClarity(r) > gate) return false
  const ageMs = now - new Date(r.at).getTime()
  const ageDays = ageMs / 86400000
  return ageDays >= exitAge(r.imp)
}
const ageDays = (r) => (Date.now() - new Date(r.lastUsed || r.at).getTime()) / 86400000

function add(text, { imp = 2, src = 'manual', kind = 'event', ref = null, by = null, fromPending = false, tag = null, pointer = null } = {}) {
  // 2026-11-22 软闸：衰减层是「热层」（会被注入），进它必须经过待审，或他本人点头。
  // 为什么不是硬闸：他明说「这条特别」时还要能直接记；堵死会把这条路也堵掉。
  const who = String(by || '').trim()
  if (!fromPending && who !== 'owner') {
    const err = new Error(
      '拒绝：memctl add 不能直写衰减层（2026-11-22 软闸）。\n' +
      '  想记东西 → 走待审：node tools/pending.mjs add "…" --type 事实|偏好|承诺|推断 --src "来源"\n' +
      '  他本人要绕过 → memctl.mjs add "…" --by owner\n' +
      '  （待审收进来的会自动带 --from-pending，不用你管）',
    )
    err.code = 'ANIMA_GATE'
    throw err
  }
  // 准入闸（2026-11-29）：kind 不在白名单就拒。过程记录去 CHANGELOG，别占热层。
  const k = String(kind || '').trim()
  if (!KINDS.includes(k)) {
    const err = new Error(
      '拒绝：kind=' + (k || '(空)') + ' 不进衰减层（2026-11-29 准入闸）。\n' +
      '  能进的就这几种：' + KINDS.join(' / ') + '\n' +
      '  过程记录（今天改了什么、跑了什么）→ 写 CHANGELOG.md，不记这里\n' +
      '  拿不准要不要记 → 投待审：node tools/pending.mjs add "…" --type 事实|偏好|承诺|推断 --src "来源"',
    )
    err.code = 'ANIMA_KIND'
    throw err
  }
  if (DATE_HEAD.test(String(text || '').trim())) {
    console.error('⚠ 正文以日期开头，像流水。衰减层要判断句：「改人格先问」而不是「2026-11-29 改了人格」。')
  }
  const at = new Date().toISOString()
  const rec = { id: 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), at, text, imp, src, kind, clarity: 1.0, lastUsed: at, state: 'active' }
  if (ref) rec.ref = String(ref)   // 派生层回指：这条是从哪个主文件的哪一处来的（2026-11-11）
  // 指针化（2026-11-29）：tag 是同主题分组的钥匙，pointerFor 说明「我代表哪个 tag」。
  if (tag) rec.tag = String(tag)
  if (pointer) rec.pointerFor = String(pointer)
  append(FULL, { ...rec, archivedAt: at })          // 先归档，永不丢
  append(DECAY, rec)                                 // 再进衰减层
  return rec
}

function decay() {
  const st = (() => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')) } catch { return {} } })()
  if (st.lastRun === today()) { console.log('今天已经衰减过（热层快照仍重写一次）'); heat(800); return }
  const rows = readJsonl(DECAY)
  const out = []
  let faded = 0
  for (const r of rows) {
    // 已经归档的条目不再反复计算；它仍在 decay 文件里，可查、可恢复
    if (r.state === 'archived') { out.push(r); continue }
    const next = nextClarity(r)
    if (shouldArchive(r)) {
      faded += 1
      // 2026-11-10 #66：归档不删除，改成 archived；仍在 decay 档，注入跳过。
      out.push({ ...r, clarity: Number(next.toFixed(2)), state: 'archived', archivedAt: new Date().toISOString() })
      continue
    }
    out.push({ ...r, clarity: Number(next.toFixed(2)), state: 'active' })
  }
  writeJsonl(DECAY, out)
  fs.writeFileSync(STATE, JSON.stringify({ lastRun: today() }))
  console.log(`衰减完成：${rows.length} 条 → 归档 ${faded} 条（仍在 decay 档，不再注入）`)
  // 衰减完顺手重写热层快照（2026-11-29）：这样「今晚该记得的事」每天自然更新一份，
  // 不需要额外的定时任务，也不会每个会话各拉一遍。
  heat(800)
}

// 2026-11-07：注入排序加「新近性 + 每档配额」。
// 原来只按 imp×clarity 排，53 条同分 imp5 里永远取最早那几条 —— 昨天写的进不来，
// 而这一层的定位明明是「最近该记得的事」。
const TIER_CAP = { 5: 0.5, 4: 0.35, 3: 0.15, 2: 0, 1: 0 }   // 各档最多吃掉预算的多少；2/1 档不占名额

// 新近性只认「这件事什么时候发生」（at），不认 lastUsed —— 后者会被注入本身刷新，
// 拿它算新近性会形成「被注入 → 变新鲜 → 又被注入」的自我强化闭环。
function freshness(r, now = Date.now()) {
  const t = Date.parse(r.at || 0) || 0
  if (!t) return 0
  const age = Math.max(0, (now - t) / 86400000)
  return 0.6 * Math.exp(-age / 14)      // 14 天后剩 37%，30 天后约 7%
}

function scoreOf(r, now = Date.now()) {
  return (Number(r.imp) || 0) * (Number(r.clarity) || 0) * (1 + freshness(r, now))
}

// 钩子：一句话认得出「有这件事」，细节留给主文件 / full.jsonl。
// 截到标点为止，不硬切——硬切出来的断头句比没钩子更难认。
export const HOOK_MAX = 20
// 2026-11-29：钩子只有 20 字，实测 105 条里有 33 条把预算花在「2026-11-01 | 」上，
// 钩子变成「只知道有这么一天」。先剥日期前缀再截。
const DATE_PREFIX = /^\d{4}[-./]\d{1,2}([-./]\d{1,2})?\s*[|｜·:：]\s*/
export function shortFor(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  const body = s.replace(DATE_PREFIX, '')
  const src = body || s
  if (src.length <= HOOK_MAX) return src
  const head = src.slice(0, HOOK_MAX + 8)
  const cut = head.search(/[。．.！!？?；;、，,]/)
  if (cut > 6) return head.slice(0, cut + 1)
  return src.slice(0, HOOK_MAX) + '…'
}

// 归档层的新陈代谢：老条目压成钩子，原 text 一个字都不动（非破坏，删掉 short 就恢复）
function condense(olderThanDays = 30, opts = {}) {
  const rows = readJsonl(DECAY)
  let done = 0, skipped = 0
  const out = rows.map((r) => {
    if (r.state === 'archived') return r
    if (r.pin) { skipped += 1; return r }          // pin 的永不简化
    if (r.short) {
      // --fix：钩子里只有日期、认不出内容的，重算一条（只动 short，正文一个字不改）
      if (!opts.fix || !DATE_HEAD.test(r.short)) { skipped += 1; return r }
      done += 1
      return { ...r, short: shortFor(r.text) }
    }
    const age = (Date.now() - new Date(r.at).getTime()) / 86400000
    if (age < olderThanDays) { skipped += 1; return r }
    done += 1
    return { ...r, short: shortFor(r.text) }
  })
  writeJsonl(DECAY, out)
  console.log(`压缩完成：${done} 条${opts.fix ? '重算/新加' : '加'}钩子 · ${skipped} 条跳过（未到期 / 已有钩子 / pin）`)
}

// 选条目：pin 第零遍 → 守配额第一遍 → 放宽第二遍。
// 拆出来给两处共用（inject 打印 / heat 写文件）——两套选择逻辑一旦分叉，
// 文件里的热层和当场打印的热层就会慢慢不一样。
// 2026-11-29 第三刀：按 kind 分流。
// 热层里「promise/decision/fact」绝大多数是操作规程和事实，本该在 ops / facts / rules；
// 整块读等于把一小本运维手册塞进上下文，而真正的记忆（relation / preference）被埋住。
// 默认只出这两类 + pin；要全量得显式 --all 或 --kinds。
export const BLOCK_KINDS = ['relation', 'preference']

function selectBlock(budget = 800, opts = {}) {
  const rowsAll = readJsonl(DECAY)
  const all = rowsAll.filter((r) => r.state !== 'archived')
  const now = Date.now()
  const eligible = all.filter((r) => r.clarity > 0.1 && (TIER_CAP[r.imp] ?? 0) > 0)
  // collapsed 的条目：被同 tag 的指针代表了，就不再单独占位
  const pointerTags = new Set(all.filter((r) => r.pointerFor).map((r) => r.pointerFor))
  const kinds = opts.all ? null : new Set(opts.kinds && opts.kinds.length ? opts.kinds : BLOCK_KINDS)
  const rows = eligible
    .filter((r) => !(r.collapsed && pointerTags.has(r.tag)))
    // 2026-11-29 第四刀：kind 回到「这条是什么」，进不进热层交给显式字段。
    //   inject === true  → 强制进（哪怕 kind 是 decision/fact）
    //   inject === false → 强制不进（哪怕 kind 是 relation）
    //   没设            → 按 kind 的默认口径（relation / preference）
    // pin 优先级最高，始终在场（见下面第零遍）。
    .filter((r) => r.inject === true || (r.inject !== false && (!kinds || kinds.has(String(r.kind || '')))))
    .sort((a, b) => scoreOf(b, now) - scoreOf(a, now))

  const out = []
  const touched = new Set()
  const usedByImp = {}
  let used = 0

  // 2026-11-29：pin 的条目先占位，不参与排序竞争，也不被压成钩子。
  // 「重要」和「不能淡」是两回事：imp>=4 保证不被归档，pin 保证每晚原样在场。
  const pinned = all.filter((r) => r.pin)
  const lineOf = (r, forceFull) => {
    const body = (!forceFull && r.short) ? r.short : r.text
    return `- ${r.clarity < 0.3 ? '（记不太清）' : ''}${body}`
  }
  const take = (r, respectCap, forceFull) => {
    if (touched.has(r.id)) return
    const line = lineOf(r, forceFull)
    if (used + line.length > budget) return
    if (respectCap) {
      const cap = (TIER_CAP[r.imp] ?? 0) * budget
      if ((usedByImp[r.imp] || 0) + line.length > cap) return
    }
    out.push(line); used += line.length; touched.add(r.id)
    usedByImp[r.imp] = (usedByImp[r.imp] || 0) + line.length
  }

  for (const r of pinned) take(r, false, true)   // 第零遍：pin 全保，原文出场
  for (const r of rows) take(r, true, false)     // 第一遍：守配额，保证 imp4 / imp3 有名额
  for (const r of rows) take(r, false, false)    // 第二遍：预算还有剩就放宽，别浪费

  return { lines: out, used, usedByImp, touched, pinned, rowsAll }
}

const mixOf = (usedByImp) => Object.keys(usedByImp).sort((a, b) => Number(b) - Number(a))
  .map((k) => `imp${k} ${usedByImp[k]}字`).join(' / ')

function inject(budget = 800, opts = {}) {
  // 2026-11-28 修：这里以前是 readJsonl(DECAY).filter(非归档)，然后又把这个结果整个写回文件，
  // 于是每跑一次 inject，归档条目就从 decay.jsonl 里被物理删掉（11-28 19:35 那次删了 22 条）。
  // 现在整份读进来，只在写回时改被读到的条目。
  //
  // 2026-11-29：**默认不再续命**。以前读一次就 clarity +0.15，等于「被注入 = 被强化」，
  // 谁常被注入谁永远不掉，新条目挤不进来——注入这个动作本身在制造排序优势。
  // 现在只有显式 --touch 才续命（真被用来回答问题了才算）。
  const touch = opts.touch === true
  const b = selectBlock(budget, opts)

  // 续命：只有显式 --touch 才做（真被用来回答问题了）。默认不写盘，注入不改变记忆状态。
  if (touch && b.touched.size) {
    const stamp = new Date().toISOString()
    // 整份写回：归档条目原样带过去，一个都不少
    const updated = b.rowsAll.map((r) => b.touched.has(r.id)
      ? { ...r, clarity: Number(Math.min(1, Number(r.clarity) + TOUCH_GAIN).toFixed(2)), lastUsed: stamp }
      : r)
    writeJsonl(DECAY, updated)
  }
  const hookNote = '（带钩子的条目：全文在主文件或 full.jsonl，可用 memctl find/search 找回）'
  const touchNote = touch ? `续命 ${b.touched.size}` : '不续命（要续命加 --touch）'
  console.log(`【记忆 ${b.lines.length} 条 / ${b.used} 字 · ${mixOf(b.usedByImp) || '空'} · pin ${b.pinned.length} · ${touchNote}】\n${hookNote}\n` + b.lines.join('\n'))
}

// 2026-11-29：热层快照。为什么不每轮注入、也不每会话注入：
//   每会话拉一次 → 成本随会话数**线性复计**；每轮注入 → 每轮都在刷旧条目，等于自己制造常驻。
// 折中是「每晚生成一份文件」：一天付一次，会话开场读文件，成本不随窗数涨。
// MEMO 里还开着的事（⬜ 未做 / 🟨 部分 / ⏸ 搁置）。2026-11-29：未决本来就在 MEMO，
// 不必再建一套；heat 头部只报一个数，不展开——展开就又变成往热层塞情节。
function memoOpenCount() {
  try {
    let txt = ''
    try { txt = fs.readFileSync(P.memo, 'utf8') } catch { return null }
    if (!txt) return null
    let n = 0
    for (const line of txt.split('\n')) {
      if (!line.trim().startsWith('|')) continue
      const cells = line.split('|').map((x) => x.trim())
      const st = cells[cells.length - 2] || ''
      if (/\u2b1c|\ud83c\udf38|\u23f8/.test(st)) n += 1
    }
    return n
  } catch { return null }
}

function heat(budget = 800, outPath, opts = {}) {
  const b = selectBlock(budget, opts)
  const at = new Date().toLocaleString('sv-SE').slice(0, 16)
  const head = [
    '# 热层快照',
    '',
    '> 由 `memctl decay` 每晚顺手重写（22:10 那个任务里），也可以手动 `memctl heat`。',
    '> **别手改这里** —— 要改的是 `memory/decay.jsonl`，下次衰减会盖回来。',
    `> 生成：${at} · 预算 ${budget} 字 · ${b.lines.length} 条 · pin ${b.pinned.length} · ${mixOf(b.usedByImp) || '空'}`,
    ...(memoOpenCount() === null ? [] : [`> 未办：MEMO ${memoOpenCount()} 条（他没拍板 / 没做完的；只报数，别展开）`]),
    '> 用法：认得出「有这件事」就够；细节用 `memctl find <词>` / `memctl search <词>` 找。',
    '> 装不下的条目不是丢了：全文在主文件或 full.jsonl，按关键词能找回。',
    '',
  ].join('\n')
  const dest = outPath || path.join(P.handoff, 'heat.md')
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(dest, head + b.lines.join('\n') + '\n')
  console.log(`热层快照 ${b.lines.length} 条 / ${b.used} 字 · ${mixOf(b.usedByImp) || '空'} · pin ${b.pinned.length} → ${dest}`)
}

function search(kw) {
  const hits = readJsonl(FULL).filter((r) => r.text.includes(kw))
  console.log(`命中 ${hits.length} 条：`)
  for (const h of hits.slice(-20)) console.log(`  [${h.at.slice(0, 10)}] ${h.text}`)
}

function find(kw) {
  if (!kw) { console.log('要搜什么？'); return }
  let n = 0
  const hit = (tag, line, where) => { n += 1; console.log(`  [${tag}] ${where}\n      ${line.trim().slice(0, 160)}`) }
  for (const r of readJsonl(DECAY)) if (r.text.includes(kw)) hit('衰减', r.text, r.at.slice(0, 10) + ' imp=' + r.imp + ' clarity=' + r.clarity)
  const seen = new Set()
  for (const r of readJsonl(FULL)) {
    if (!r.text.includes(kw) || seen.has(r.id)) continue
    seen.add(r.id); hit('全量', r.text, r.at.slice(0, 10))
  }
  // 日记目录（可选）：有几本翻几本，不假设文件名
  const diaryDir = path.join(MEM, 'diary')
  if (fs.existsSync(diaryDir)) {
    for (const name of fs.readdirSync(diaryDir).filter((n) => n.endsWith('.md')).sort()) {
      const p = path.join(diaryDir, name)
      const lines = fs.readFileSync(p, 'utf8').split('\n')
      lines.forEach((line, i) => { if (line.includes(kw)) hit('日记', line, `memory/diary/${name}:${i + 1}`) })
    }
  }
  console.log(n ? `\n共 ${n} 处` : '没找到')
}

// 手工改 imp —— 只改"意图"，不改正文；每一次都记审计。
// 为什么允许人改：imp 是我给的估计，估错了人有权纠正。
// 为什么不许改 clarity：那是系统状态（被读到就 +0.15），手改会破坏「读得多活得久」的语义。
function lifeOf(imp) {
  if (imp >= 4) return '永不归档（floor 0.40）'
  if (imp === 3) return '90 天未读归档（floor 0.15）'
  return '30 天未读归档（floor 0）'
}

function setImp(id, nextImp, why) {
  if (!id) { console.error('要改哪一条？用法：memctl imp <id> --imp N [--why "为什么"]'); process.exit(1) }
  const imp = Number(nextImp)
  if (!Number.isInteger(imp) || imp < 1 || imp > 5) { console.error('--imp 只能是 1-5 的整数'); process.exit(1) }

  const rows = readJsonl(DECAY)
  const r = rows.find((x) => x.id === id)
  if (!r) { console.error('衰减层里没有这条：' + id); process.exit(1) }

  const from = r.imp
  if (from === imp) { console.log('本来就是 imp=' + imp + '，没改'); return }

  r.imp = imp
  if (r.state === 'archived') { r.state = 'active'; delete r.archivedAt }
  writeJsonl(DECAY, rows)
  append(IMPLOG, { at: new Date().toISOString(), id, from, to: imp, why: why || null, text: String(r.text).slice(0, 120) })

  console.log(`✓ imp ${from} → ${imp}  ${id}`)
  console.log(`  寿命：${lifeOf(from)} → ${lifeOf(imp)}`)
  console.log(`  注入权重：${from}×clarity → ${imp}×clarity（会挤占 800 字预算）`)
}

// 2026-11-29：指针化要能改字段，否则只能手改 decay.jsonl（那就等于没有单一写入口）。
// 只允许动这四个字段；正文、clarity、at 都不给改。
function setFields(id, opts) {
  if (!id) { console.error('用法: memctl set <id> [--target 文件#节] [--verified] [--kind K] [--tag T] [--untag] [--collapsed] [--uncollapse] [--pointer T] [--unpointer] [--inject|--no-inject|--inject-clear]'); process.exit(1) }
  const rows = readJsonl(DECAY)
  const r = rows.find((x) => x.id === id)
  if (!r) { console.error('衰减层里没有这条：' + id); process.exit(1) }
  const before = { kind: r.kind, tag: r.tag, collapsed: !!r.collapsed, pointerFor: r.pointerFor, inject: r.inject, target: r.target, verifiedAt: r.verifiedAt }
  if (opts.kind) {
    const k = String(opts.kind)
    if (!KINDS.includes(k)) { console.error('kind 只能是：' + KINDS.join(' / ')); process.exit(1) }
    r.kind = k
  }
  if (opts.untag) delete r.tag
  else if (opts.tag) r.tag = String(opts.tag)
  if (opts.uncollapse) delete r.collapsed
  else if (opts.collapsed) r.collapsed = true
  if (opts.unpointer) delete r.pointerFor
  else if (opts.pointer) r.pointerFor = String(opts.pointer)
  // 「要不要进热层」是独立问题，不再靠改 kind 表达
  // 2026-11-29：指针要能自证去向——target 存「文件#节」，verified 只盖时间戳；
  // 真正判漂移的是 check-open 去 stat 那个文件。
  if (opts.untarget) delete r.target
  else if (opts.target) r.target = String(opts.target)
  if (opts.verified) r.verifiedAt = new Date().toISOString()
  if (opts['inject-clear']) delete r.inject
  else if (opts['no-inject']) r.inject = false
  else if (opts.inject === true || opts.inject === 'true') r.inject = true
  else if (opts.inject === 'false') r.inject = false
  writeJsonl(DECAY, rows)
  const changes = {}
  for (const [k, v] of Object.entries({ kind: r.kind, tag: r.tag, collapsed: !!r.collapsed, pointerFor: r.pointerFor, inject: r.inject })) {
    if (JSON.stringify(before[k]) !== JSON.stringify(v)) changes[k] = { from: before[k] ?? null, to: v ?? null }
  }
  if (Object.keys(changes).length) append(FIELDLOG, { at: new Date().toISOString(), id, changes })
  console.log('✓ ' + id)
  console.log('  kind       ' + before.kind + ' → ' + r.kind)
  console.log('  tag        ' + (before.tag || '（无）') + ' → ' + (r.tag || '（无）'))
  console.log('  collapsed  ' + before.collapsed + ' → ' + !!r.collapsed)
  console.log('  pointerFor ' + (before.pointerFor || '（无）') + ' → ' + (r.pointerFor || '（无）'))
  console.log('  inject     ' + (before.inject === undefined ? '（默认）' : before.inject) + ' → ' + (r.inject === undefined ? '（默认）' : r.inject))
  console.log('  target     ' + (before.target || '（无）') + ' → ' + (r.target || '（无）') + (r.verifiedAt ? ' · 验证于 ' + String(r.verifiedAt).slice(0, 10) : ''))
}

function stats() {
  const d = readJsonl(DECAY)
  const f = readJsonl(FULL)
  const active = d.filter((r) => r.state !== 'archived')
  const archived = d.length - active.length
  const gray = active.filter((r) => r.clarity < 0.3).length
  const byImp = {}
  for (const r of active) byImp[r.imp] = (byImp[r.imp] || 0) + 1
  let last = '从未'
  try { last = JSON.parse(fs.readFileSync(STATE, 'utf8')).lastRun || '从未' } catch {}
  console.log(`衰减层 ${d.length} 条（活跃 ${active.length} · 归档 ${archived} · 标灰 ${gray}）· 全量档 ${f.length} 条 · 最后衰减 ${last}`)
  console.log('按重要度（活跃）：' + JSON.stringify(byImp) + '  （imp≥4 不会再自动归档；归档不再注入）')
}

const isMain = process.argv[1] && process.argv[1].endsWith('memctl.mjs')
const [cmd, ...rest] = process.argv.slice(2)
if (isMain) {
if (cmd === 'add') {
  const text = rest[0]
  const opt = {}
  for (let i = 1; i < rest.length; i += 1) {
    const raw = String(rest[i])
    if (raw === '--from-pending') { opt.fromPending = true; continue }   // 布尔开关，不吃下一个参数
    if (raw.startsWith('--')) { opt[raw.slice(2)] = rest[i + 1]; i += 1; continue }
    opt[raw] = rest[i]
  }
  try {
    const rec = add(text, {
      imp: Number(opt.imp) || 2,
      src: opt.src || 'manual',
      kind: opt.kind || 'event',
      ref: opt.ref || null,
      by: opt.by || null,
      fromPending: opt.fromPending === true,
      tag: opt.tag || null,
      pointer: opt.pointer || null,
    })
    console.log('已记：' + rec.id)
  } catch (e) {
    if (e.code === 'ANIMA_GATE' || e.code === 'ANIMA_KIND') { console.error(e.message); process.exit(1) }
    throw e
  }
} else if (cmd === 'inject') {
  const i = rest.indexOf('--budget')
  const k = rest.indexOf('--kinds')
  inject(i >= 0 ? Number(rest[i + 1]) : 800, {
    touch: rest.includes('--touch'),
    all: rest.includes('--all'),
    kinds: k >= 0 ? String(rest[k + 1] || '').split(',').map((x) => x.trim()).filter(Boolean) : null,
  })
} else if (cmd === 'heat') {
  const i = rest.indexOf('--budget')
  const o = rest.indexOf('--out')
  const k = rest.indexOf('--kinds')
  heat(i >= 0 ? Number(rest[i + 1]) : 800, o >= 0 ? rest[o + 1] : null, {
    all: rest.includes('--all'),
    kinds: k >= 0 ? String(rest[k + 1] || '').split(',').map((x) => x.trim()).filter(Boolean) : null,
  })
} else if (cmd === 'decay') decay()
else if (cmd === 'imp') {
  const opt = {}
  for (let i = 1; i < rest.length; i += 2) {
    const k = String(rest[i]).replace(/^--/, '')
    if (k) opt[k] = rest[i + 1]
  }
  const idArg = rest[0] && rest[0].startsWith('--') ? opt.id : rest[0]
  setImp(idArg, opt.imp, opt.why)
}
else if (cmd === 'set') {
  const opt = {}
  for (let i = 1; i < rest.length; i += 1) {
    const k = String(rest[i]).replace(/^--/, '')
    const v = rest[i + 1]
    if (v === undefined || String(v).startsWith('--')) { opt[k] = true } else { opt[k] = v; i += 1 }
  }
  setFields(rest[0] && !String(rest[0]).startsWith('--') ? rest[0] : opt.id, opt)
}
else if (cmd === 'search') search(rest[0] || '')
else if (cmd === 'find') find(rest[0] || '')
else if (cmd === 'stats') stats()
else if (cmd === 'condense') {
  const i = rest.indexOf('--older-than')
  condense(i >= 0 ? Number(rest[i + 1]) : 30, { fix: rest.includes('--fix') })
} else if (cmd === 'pin' || cmd === 'unpin') {
  const id = rest[0]
  if (!id) { console.error('用法: ' + cmd + ' <id>'); process.exit(1) }
  const rows = readJsonl(DECAY)
  const r = rows.find((x) => x.id === id)
  if (!r) { console.error('没有这条：' + id); process.exit(1) }
  if (cmd === 'pin') r.pin = true; else delete r.pin
  writeJsonl(DECAY, rows)
  const pins = rows.filter((x) => x.pin && x.state !== 'archived')
  console.log((cmd === 'pin' ? '已 pin：' : '已解 pin：') + id + '（当前 ' + pins.length + ' 条）')
  if (pins.length > PIN_LIMIT) console.log('⚠ pin 超过上限 ' + PIN_LIMIT + ' 条 —— 热层会被 pin 塞满，先撤几条')
}
else console.log('用法: add [--tag T] [--pointer T] / set <id> / inject [--budget N] / heat [--budget N] [--out 路径] / decay / condense [--older-than N] [--fix] / pin <id> / unpin <id> / imp <id> --imp N [--why "…"] / search / find / stats')
}
