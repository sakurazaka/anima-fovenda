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
import { dupCheck } from './tools/dupcheck.mjs'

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
  // 2026-12-09：年龄基准取 max(at, revivedAt, lastUsed)。
  //   at         = 这件事发生的时间（永不变）
  //   revivedAt  = 复活那天（不改 at，只重置寿命）
  //   lastUsed   = 最后一次「真的被用」（memctl touch 才写，注入不写）
  // 为什么要 lastUsed：条目还在被用就不该归档。注入不写它，所以不会形成「被读就长生」。
  const born = Math.max(
    new Date(r.at).getTime(),
    r.revivedAt ? new Date(r.revivedAt).getTime() : 0,
    r.lastUsed ? new Date(r.lastUsed).getTime() : 0,
  )
  const ageDays = (now - born) / 86400000
  return ageDays >= exitAge(r.imp)
}
const ageDays = (r) => (Date.now() - new Date(r.lastUsed || r.at).getTime()) / 86400000

function add(text, { imp = 2, src = 'manual', kind = 'event', ref = null, by = null, fromPending = false, tag = null, pointer = null, force = false } = {}) {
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
  // 2026-12-09 写入闸：与主文件重复的收进来，等于把刚清掉的副本重新长出来。
  // 机械筛，只拦明确重复（≥75%）；55%–75% 只告警，由人判。
  if (!force) {
    const dup = dupCheck(text)
    if (dup.verdict === 'block') {
      const err = new Error(
        `拒绝：与 ${dup.file} 已有内容重复（${(dup.score * 100).toFixed(0)}%）。\n` +
        `  那段是：${dup.snippet}…\n` +
        '  常驻 / 确实不同 → 加 --force；内容该在主文件里 → 改那边那句，别两处存。\n' +
        '  （规矩：decay 只装常驻和不重复的低置信；副本退场后只剩临时追溯档）',
      )
      err.code = 'ANIMA_DUP'
      throw err
    }
    if (dup.verdict === 'warn') {
      console.error(`⚠ 与 ${dup.file} 相似 ${(dup.score * 100).toFixed(0)}%：${dup.snippet}…（已放行；若确认重复，改主文件那句）`)
    }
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
  // 2026-12-08：不再用 short（钩子）。钩子是一个已经不再存在的岗位——它当年是为了「每轮注入时省字」，
  //   而钩子的实现是「截到第一个标点」，于是「他难受的时候先陪着，」这种半句被当成指令读。
  //   现在两个出口（inject / heat）都出整句：装不下就整条不列，由调用方按 id 去取。
  //   模糊标记挪到行尾，避免整行以「（」开头被误读成残缺。
  const lineOf = (r) => {
    const body = String(r.text || '').trim()
    const fuzzy = Number(r.clarity) < 0.3 ? '（印象模糊）' : ''
    return `- ${body}${fuzzy}`
  }
  const take = (r, respectCap) => {
    if (touched.has(r.id)) return
    const line = lineOf(r)
    if (used + line.length > budget) return
    if (respectCap) {
      const cap = (TIER_CAP[r.imp] ?? 0) * budget
      if ((usedByImp[r.imp] || 0) + line.length > cap) return
    }
    out.push(line); used += line.length; touched.add(r.id)
    usedByImp[r.imp] = (usedByImp[r.imp] || 0) + line.length
  }

  for (const r of pinned) take(r, false)   // 第零遍：pin 全保
  for (const r of rows) take(r, true)      // 第一遍：守配额，保证 imp4 / imp3 有名额
  for (const r of rows) take(r, false)     // 第二遍：预算还有剩就放宽，别浪费

  // 装不下的条目：给 id 让调用方自己取，不给半句
  const skipped = rows.filter((r) => !touched.has(r.id))
  return { lines: out, used, usedByImp, touched, pinned, rowsAll, skipped }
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
  const touchNote = touch ? `续命 ${b.touched.size}` : '不续命（要续命加 --touch）'
  // 2026-12-08：这个出口不再叫「记忆块」。它给的是「有什么、在哪」，不是「记忆内容」——
  //   名字不改，下一个读它的人还会把它当成每轮在场的记忆层用。
  console.log(`【检索目录 ${b.lines.length} 条 / ${b.used} 字 · ${mixOf(b.usedByImp) || '空'} · pin ${b.pinned.length} · ${touchNote}】`)
  if (b.skipped.length) {
    const ids = b.skipped.slice(0, 12).map((r) => '#' + r.id).join(' ')
    console.log(`未展开 ${b.skipped.length} 条：${ids}${b.skipped.length > 12 ? ' …' : ''}`)
    console.log('要全文：`memctl get <id>`；要按词找：`memctl find <词>`。这里只报「有这件事」，别当事实用。')
  }
  console.log(b.lines.join('\n'))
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

// 2026-12-10：待审堆积提醒。人点头是好规矩，但队列一多就没人看了——
// 所以把「积了多少、最旧多久」摆到每天一定会读到的 heat 头部，超期由 pending expire 收走。
const PENDING_STALE_DAYS = 14
function pendingLine() {
  try {
    const raw = fs.readFileSync(P.pendingFacts, 'utf8')
    const rows = raw.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
      .filter((r) => (r.status || 'pending') === 'pending')
    if (!rows.length) return []
    const ages = rows.map((r) => (Date.now() - new Date(r.at || Date.now()).getTime()) / 86400000)
    const oldest = Math.max(0, Math.round(Math.max(...ages)))
    const warn = rows.length >= 10 || oldest >= PENDING_STALE_DAYS
    return ['> ' + (warn ? '⚠ ' : '') + `待审：${rows.length} 条 · 最旧 ${oldest} 天`
      + (warn ? '（积压了；`pending.mjs list` 过一遍，30 天会自动扔掉）' : '')]
  } catch { return [] }
}

function heat(budget = 800, outPath, opts = {}) {
  const b = selectBlock(budget, opts)
  const at = new Date().toLocaleString('sv-SE').slice(0, 16)
  const head = [
    '# 记忆盘点',
    '',
    '> 由 `memctl decay` 每晚顺手重写（22:10 那个任务里），也可以手动 `memctl heat`。',
    '> 这是**给人看的盘点**，不是每轮注入的内容；也不进货本的上下文。',
    '> **别手改这里** —— 要改的是 `memory/decay.jsonl`，下次衰减会盖回来。',
    `> 生成：${at} · 预算 ${budget} 字 · ${b.lines.length} 条 · pin ${b.pinned.length} · ${mixOf(b.usedByImp) || '空'}`,
    ...(memoOpenCount() === null ? [] : [`> 未办：MEMO ${memoOpenCount()} 条（他没拍板 / 没做完的；只报数，别展开）`]),
    ...pendingLine(),
    '> 一条一句整话；装不下的整条不列，末尾给 id。要全文 `memctl get <id>`，要按词找 `memctl find <词>`。',
    '',
  ].join('\n')
  const tail = b.skipped.length
    ? '\n\n未展开 ' + b.skipped.length + ' 条：' + b.skipped.slice(0, 20).map((r) => '#' + r.id).join(' ')
      + (b.skipped.length > 20 ? ' …' : '')
    : ''
  const dest = outPath || path.join(P.handoff, 'heat.md')
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(dest, head + b.lines.join('\n') + tail + '\n')
  console.log(`记忆盘点 ${b.lines.length} 条 / ${b.used} 字 · ${mixOf(b.usedByImp) || '空'} · pin ${b.pinned.length} → ${dest}`)
}

// 2026-12-08：按 id 取一条全文。锚点（检索目录里那串 #id）要落地，就得有这么一条命令——
//   此前 find 只按内容搜，拿 id 去查是「没找到」，等于锚点指不到东西。
function showEntry(id) {
  const key = String(id || '').replace(/^#/, '').trim()
  if (!key) { console.log('要查哪个 id？（例：memctl get mmwf2ukumo403）'); return }
  const rows = [...readJsonl(DECAY), ...readJsonl(FULL)]
  const r = rows.find((x) => x.id === key)
  if (!r) { console.log('没找到：' + key + '（decay 与 full 里都没有）'); return }
  const line = (k, v) => { if (v !== undefined && v !== null && v !== '') console.log('  ' + k.padEnd(10) + v) }
  console.log(`#${r.id}`)
  line('时间', String(r.at || '').slice(0, 16))
  line('状态', (r.state || 'active') + (r.pin ? ' · pin' : '') + (r.imp ? ` · imp${r.imp}` : ''))
  line('类型', r.kind)
  line('清晰度', r.clarity)
  line('来源', r.src)
  const target = r.target || r.pointerFor
  if (target) line('指向', target)
  console.log('  正文      ' + String(r.text || '').trim())
  if (r.short) console.log('  钩子(旧)  ' + r.short + '　（只给列表用，不用于显示）')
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

// 2026-12-09：退场（drop）—— 只给「副本」用，不是删内容。
// 场景：待审 accept 时曾往 decay 留一份全文副本当检索入口；后来原文自己进了索引，
//   副本就只剩坏处（BM25 偏爱短文档，副本常排在原文前面）。
//   这类条目内容在 `facts` / `self` / `ops` 里都有，`full.jsonl` 还留着一份，所以可以退场。
// 规矩：唯一内容不删；副本可以退场，退场要留档、要写理由。
const DROPPED = path.join(MEM, 'dropped.jsonl')
// 2026-12-09：复活（restore）—— 从退场档取回，按原记录写回 decay。
// 用途：清洗时被判退场的条目要翻案。复活后 state=active、clarity 重置 1.0、写 revivedAt；
//   寿命从 revivedAt 重新起算（shouldArchive 取 max(at, revivedAt）），否则 40 天前的 at 会让它当晚又归档。
function restoreEntries(ids, why) {
  const keys = ids.map((s) => String(s || '').replace(/^#/, '').trim()).filter(Boolean)
  if (!keys.length) { console.error('用法: memctl restore <id...> --why "为什么复活"'); process.exit(1) }
  if (!why) { console.error('✗ restore 必须带 --why（会写进 field-log）'); process.exit(1) }
  const drop = readJsonl(DROPPED)
  const rows = readJsonl(DECAY)
  const now = new Date().toISOString()
  const have = new Set(rows.map((r) => r.id))
  const kept = []
  let n = 0, skipped = 0
  for (const r of drop) {
    if (!keys.includes(r.id)) { kept.push(r); continue }
    if (have.has(r.id)) { skipped += 1; kept.push(r); continue }
    const { droppedAt, dropWhy, ...orig } = r
    rows.push({ ...orig, state: 'active', clarity: 1, revivedAt: now })
    append(FIELDLOG, { at: now, id: r.id, changes: { restored: true, fromState: r.state || 'active', clarity: { from: r.clarity, to: 1 }, revivedAt: now, why } })
    n += 1
  }
  writeJsonl(DECAY, rows)
  writeJsonl(DROPPED, kept)
  console.log(`✓ 复活 ${n} 条${skipped ? `（${skipped} 条 decay 里已有，跳过）` : ''} · decay ${rows.length} 条 · 退场档剩 ${kept.length} 条`)
}
// 2026-12-09：给归档条目写「归档原因」。只有两种：expired（内容不再成立）/
// moved（内容已在主文件，以那边为准）。这是 §十三 未做 #1 的第一块字段。
// 为什么现在做：剩下 29 条归档条目里，21 条没有任何标记，人看不出该不该信。
function markEntry(id, reason, to, why, dropAfter) {
  const key = String(id || '').replace(/^#/, '').trim()
  if (!key) { console.error('用法: memctl mark <id> --reason expired|moved [--to 文件] [--drop] [--why "…"]'); process.exit(1) }
  if (reason !== 'expired' && reason !== 'moved') { console.error('✗ --reason 只能是 expired 或 moved'); process.exit(1) }
  if (reason === 'moved' && !to) { console.error('✗ moved 必须带 --to（归位到哪个文件）'); process.exit(1) }
  const rows = readJsonl(DECAY)
  const i = rows.findIndex((r) => r.id === key)
  if (i < 0) { console.error('decay 里没有这条：' + key); process.exit(1) }
  const r = rows[i]
  const wasArchived = (r.state || 'active') === 'archived'
  if (!wasArchived && reason !== 'expired') console.error(`⚠ 这条不是归档状态（${r.state || 'active'}），仍按你的要求写标记`)
  const next = { ...r, archivedReason: reason }
  if (reason === 'moved') next.movedTo = String(to)
  else delete next.movedTo
  // 2026-12-09：标过期 = 降置信，活跃条目直接标就该同时归档——
  // 以前要「先归档、再标过期」两步，界面上就少一个键，容易漏。
  const changes = { archivedReason: { from: r.archivedReason || null, to: reason }, movedTo: { from: r.movedTo || null, to: next.movedTo || null }, why: why || null }
  if (!wasArchived && reason === 'expired') {
    next.state = 'archived'
    next.archivedAt = new Date().toISOString()
    changes.state = { from: r.state || 'active', to: 'archived' }
  }
  rows[i] = next
  writeJsonl(DECAY, rows)
  append(FIELDLOG, { at: new Date().toISOString(), id: key, changes })
  console.log(`✓ ${key} → archivedReason=${reason}${next.movedTo ? ' · movedTo=' + next.movedTo : ''}`)
  // 2026-12-09：`--drop` 一步到位。按规矩「decay 不留已归位影子」，moved 标完就该退场；
  // 分两步走的话，界面点一次会留在 decay 里当影子，实测就是这么残留了 11 条。
  if (dropAfter) {
    const d = readJsonl(DECAY)
    const j = d.findIndex((x) => x.id === key)
    if (j >= 0) {
      const gone = { ...d[j], droppedAt: new Date().toISOString(), dropWhy: (why ? why + '；' : '') + '已归位 ' + (next.movedTo || to) + '，退场留档' }
      d.splice(j, 1)
      writeJsonl(DECAY, d)
      append(DROPPED, gone)
      console.log(`✓ 同时退场 ${key}（decay 剩 ${d.length} 条 · 追溯档留档）`)
    }
  }
}

// 2026-12-09：被用才刷新（touch）。clarity 的语义从此是「距上次被用的时效」：
//   touch 把 clarity 重置 1.0、lastUsed 写成现在；归档年龄也从 lastUsed 起算（见 shouldArchive）。
// 为什么不加 usedCount：热层容量由预算决定，排序不需要「用了多少次」；要回答的问题只有一个
//   ——「这条多久没被真正用过了」，clarity 本身就是这个答案。
// 为什么不 score 里加使用加成：那会让「常用」压过「重要」，而重要度已经由 imp 表达。
function touchEntry(id) {
  const key = String(id || '').replace(/^#/, '').trim()
  if (!key) { console.error('用法: memctl touch <id>'); process.exit(1) }
  const rows = readJsonl(DECAY)
  const i = rows.findIndex((r) => r.id === key)
  if (i < 0) { console.error('decay 里没有这条：' + key); process.exit(1) }
  const r = rows[i]
  const today = new Date().toISOString().slice(0, 10)
  if (r.lastTouched === today) { console.log(`· ${key} 今天已经续过一次（每 id 每天最多一次）`); return }
  const before = Number(r.clarity)
  rows[i] = { ...r, clarity: 1.0, lastUsed: new Date().toISOString(), lastTouched: today }
  writeJsonl(DECAY, rows)
  append(FIELDLOG, { at: new Date().toISOString(), id: key, changes: { clarity: { from: before, to: 1.0 }, touched: true } })
  console.log(`✓ 续命 ${key}（clarity ${before} → 1.0，寿命从今天重算）`)
}

// 2026-12-09：审阅台四动作的后两个字段。
//   标记失效 = supersededBy（结论被后来的条目取代，指向新条目的 id）
//   标记错误 = flag: 'wrong'（当时就写错了）
// 它们只影响「命中时怎么说」，不改归档与衰减规则——写错的条目不因为被标错就自动消失。
function flagEntry(id, opts) {
  const key = String(id || '').replace(/^#/, '').trim()
  if (!key) { console.error('用法: memctl flag <id> --superseded-by <id> | --wrong [--why "…"]'); process.exit(1) }
  const rows = readJsonl(DECAY)
  const i = rows.findIndex((r) => r.id === key)
  if (i < 0) { console.error('decay 里没有这条：' + key); process.exit(1) }
  const r = rows[i]
  const next = { ...r }
  const changes = {}
  if (opts.supersededBy) {
    next.supersededBy = String(opts.supersededBy).replace(/^#/, '')
    changes.supersededBy = { from: r.supersededBy || null, to: next.supersededBy }
  }
  if (opts.wrong) {
    next.flag = 'wrong'
    changes.flag = { from: r.flag || null, to: 'wrong' }
  }
  if (opts.clear) { delete next.supersededBy; delete next.flag; changes.cleared = true }
  if (!Object.keys(changes).length) { console.error('要给 --superseded-by <id>、--wrong 或 --clear 之一'); process.exit(1) }
  rows[i] = next
  writeJsonl(DECAY, rows)
  append(FIELDLOG, { at: new Date().toISOString(), id: key, changes: Object.assign(changes, { why: opts.why || null }) })
  console.log(`✓ ${key} ${next.supersededBy ? '已被 #' + next.supersededBy + ' 取代 ' : ''}${next.flag ? '标为写错 ' : ''}${opts.clear ? '清掉标记' : ''}`.trim())
}

// 2026-12-09：手动归档（四动作里的「归档」）。衰减会自动归档，这里是人工提前下架。
function archiveEntry(id, why) {
  const key = String(id || '').replace(/^#/, '').trim()
  if (!key) { console.error('用法: memctl archive <id> --why "…"'); process.exit(1) }
  if (!why) { console.error('✗ archive 必须带 --why'); process.exit(1) }
  const rows = readJsonl(DECAY)
  const i = rows.findIndex((r) => r.id === key)
  if (i < 0) { console.error('decay 里没有这条：' + key); process.exit(1) }
  const r = rows[i]
  if ((r.state || 'active') === 'archived') { console.log('· 已经归档了'); return }
  rows[i] = { ...r, state: 'archived', archivedAt: new Date().toISOString() }
  writeJsonl(DECAY, rows)
  append(FIELDLOG, { at: new Date().toISOString(), id: key, changes: { state: { from: 'active', to: 'archived' }, why } })
  console.log(`✓ 归档 ${key}`)
}

function dropEntry(id, why) {
  const key = String(id || '').replace(/^#/, '').trim()
  if (!key) { console.error('用法: memctl drop <id> --why "为什么退场"'); process.exit(1) }
  if (!why) { console.error('✗ drop 必须带 --why（会写进 dropped.jsonl 和 field-log）'); process.exit(1) }
  const rows = readJsonl(DECAY)
  const i = rows.findIndex((r) => r.id === key)
  if (i < 0) { console.error('decay 里没有这条：' + key); process.exit(1) }
  const gone = { ...rows[i], droppedAt: new Date().toISOString(), dropWhy: why }
  rows.splice(i, 1)
  writeJsonl(DECAY, rows)
  append(DROPPED, gone)
  append(FIELDLOG, { at: new Date().toISOString(), id: key, changes: { dropped: true, why } })
  console.log(`✓ 退场 ${key}（decay 剩 ${rows.length} 条）· 留档 ${path.basename(DROPPED)} · 审计 field-log`)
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
    if (raw === '--force') { opt.force = true; continue }                 // 跳过写入闸（2026-12-09）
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
      force: opt.force === true,
    })
    console.log('已记：' + rec.id)
  } catch (e) {
    if (e.code === 'ANIMA_GATE' || e.code === 'ANIMA_KIND' || e.code === 'ANIMA_DUP') { console.error(e.message); process.exit(1) }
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
else if (cmd === 'drop') {
  const wi = rest.indexOf('--why')
  dropEntry(rest[0], wi >= 0 ? rest[wi + 1] : '')
}
else if (cmd === 'restore') {
  const wi = rest.indexOf('--why')
  const why = wi >= 0 ? rest[wi + 1] : ''
  const ids = rest.filter((x, i) => (wi < 0 || i !== wi + 1) && x !== '--why')
  restoreEntries(ids, why)
}
else if (cmd === 'mark') {
  const pick = (flag) => { const i = rest.indexOf(flag); return i >= 0 ? rest[i + 1] : null }
  markEntry(rest[0], String(pick('--reason') || ''), pick('--to'), pick('--why'), rest.includes('--drop'))
}
else if (cmd === 'touch') touchEntry(rest[0])
else if (cmd === 'flag') {
  const pick = (f) => { const i = rest.indexOf(f); return i >= 0 ? rest[i + 1] : null }
  flagEntry(rest[0], { supersededBy: pick('--superseded-by'), wrong: rest.includes('--wrong'), clear: rest.includes('--clear'), why: pick('--why') })
}
else if (cmd === 'archive') {
  const wi = rest.indexOf('--why')
  archiveEntry(rest[0], wi >= 0 ? rest[wi + 1] : '')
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
else if (cmd === 'get') showEntry(rest[0] || '')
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

else console.log('用法: add [--tag T] [--pointer T] / set <id> / inject [--budget N] / heat [--budget N] [--out 路径] / decay / condense [--older-than N] [--fix] / pin <id> / unpin <id> / imp <id> --imp N [--why "…"] / touch <id> / drop <id> --why "…" / restore <id...> --why "…" / mark <id> --reason expired|moved [--to 文件] [--drop] [--why "…"] / get <id> / search / find / stats')
}
