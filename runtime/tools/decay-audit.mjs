// decay-audit.mjs —— decay 层的自检：只出候选，不做任何修改
//
// 2026-12-09 加。口径和写入闸（dupcheck.mjs）同一把尺子：字符三字组包含率。
// 为什么不在 UI 里算：bigram 那套和写入闸不一致，两把尺子看同一批数据只会互相打脸。
//
// 扫三类：
//   ① 活跃 / 归档条目 vs 主文件（facts / self / voices / ops / rules / docs）—— 重复候选
//   ② 活跃 vs 活跃 —— 同主题撞车（同一件事写了两条）
//   ③ 归档条目缺 archivedReason —— 字段没落地的欠账（只报数，不配对）
//
// 用法：
//   node tools/decay-audit.mjs                 # 人读
//   node tools/decay-audit.mjs --json          # 给 UI 吃
//   node tools/decay-audit.mjs --min 0.75 --json
import fs from 'node:fs'
import { P } from './paths.mjs'
import { grams, mainChunks, DUP_WARN, DUP_BLOCK } from './dupcheck.mjs'

const args = process.argv.slice(2)
const minArg = args.indexOf('--min')
const MIN = Number(minArg >= 0 ? args[minArg + 1] : DUP_WARN) || DUP_WARN
// persona / rules 是散文，同一件事换个说法字面重合就掉到 0.4 上下。
// 「称呼父亲大人、自称我」那种，persona 写「称他父亲大人」，字面只有 0.46——不降线就永远看不到。
const WEAK_FILES = new Set(['persona.md', 'rules.md'])
const MIN_WEAK = 0.4
const AS_JSON = args.includes('--json')
const CAP = 80

const contain = (a, b) => {
  if (!a.size) return 0
  let hit = 0
  for (const g of a) if (b.has(g)) hit += 1
  return hit / a.size
}
const round = (x) => Math.round(x * 1000) / 1000

const rows = fs.readFileSync(P.decay, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
const live = rows.map((r) => ({ r, set: grams(r.text) }))
const chunks = mainChunks()

const shape = (r) => ({
  id: r.id, state: r.state || 'active', imp: r.imp, pin: !!r.pin, kind: r.kind,
  at: String(r.at || '').slice(0, 10), text: String(r.text || '').trim(),
  archivedReason: r.archivedReason || null, movedTo: r.movedTo || null,
})

// ① 对主文件
const vsMain = []
const vsWeak = []
for (const { r, set } of live) {
  let best = { score: 0, file: null, text: '' }
  for (const c of chunks) {
    const s = contain(set, c.set)
    if (s > best.score) best = { score: s, file: c.file, text: c.text }
  }
  if (best.score >= MIN) {
    vsMain.push({ score: round(best.score), same: false, a: shape(r), b: { file: best.file, text: best.text } })
    continue
  }
  // 散文层放宽：只在 persona / rules 里找，命中标 weak，UI 用「疑似」区分
  let weak = { score: 0, file: null, text: '' }
  for (const c of chunks) {
    if (!WEAK_FILES.has(c.file)) continue
    const s = contain(set, c.set)
    if (s > weak.score) weak = { score: s, file: c.file, text: c.text }
  }
  if (weak.score >= MIN_WEAK) {
    vsWeak.push({ score: round(weak.score), same: false, weak: true, a: shape(r), b: { file: weak.file, text: weak.text } })
  }
}

// ② 活跃 vs 活跃（含归档 vs 活跃？归档和活跃是两件事，不混：只比两边都非归档的）
const active = live.filter((x) => (x.r.state || 'active') !== 'archived')
const vsSelf = []
for (let i = 0; i < active.length; i += 1) {
  for (let j = i + 1; j < active.length; j += 1) {
    const s = Math.max(contain(active[i].set, active[j].set), contain(active[j].set, active[i].set))
    if (s >= MIN) {
      vsSelf.push({ score: round(s), same: true, a: shape(active[i].r), b: shape(active[j].r) })
    }
  }
}

vsMain.sort((x, y) => y.score - x.score)
vsWeak.sort((x, y) => y.score - x.score)
vsSelf.sort((x, y) => y.score - x.score)

// ④ 疑似矛盾（2026-12-10 加）：字面像，但方向相反。
// 为什么单独一类：重复是「一句话写了两遍」，矛盾是「两句相反的话一起躺着」——
// 后者更危险，因为检索按词面命中，两条都会被拉出来，模型挑哪条全看运气。
// 只出候选，不给自动动作：反过来把「不用 X」判成「要用 X」的代价太高。
const CONFLICT_MIN = 0.35          // 比重复线低：反义改写后字面重合会掉一截
const NEGS = ['不要', '不用', '不必', '不需要', '不该', '不能', '不准', '不允许', '禁止', '别再', '别', '勿', '取消', '停用', '关闭', '删掉', '删除', '已废弃', '作废']
const POS = ['要', '必须', '需要', '应该', '可以', '允许', '启用', '开启', '保留', '继续', '用']
const numOf = (t) => (String(t).match(/\d+(?:\.\d+)?/g) || []).filter((x) => x.length > 1)
const dateOf = (t) => (String(t).match(/\d{4}-\d{2}-\d{2}|\d{1,2}-\d{1,2}/g) || [])
const hasNeg = (t) => NEGS.some((w) => String(t).includes(w))
// 「不用」里也含「用」——先剥掉否定词再判肯定，否则两边都被判成肯定，极性差异就看不出来
const stripNeg = (t) => NEGS.reduce((s, w) => s.split(w).join(''), String(t))
const hasPos = (t) => POS.some((w) => stripNeg(t).includes(w))
const conflictWhy = (a, b) => {
  const ta = String(a.text || ''), tb = String(b.text || '')
  const [na, nb] = [numOf(ta), numOf(tb)]
  if (na.length && nb.length && na.join(',') !== nb.join(',')) {
    const overlapN = na.filter((x) => nb.includes(x)).length
    if (!overlapN) return '数字不同：' + na.join('/') + ' vs ' + nb.join('/')
  }
  const [da, db] = [dateOf(ta), dateOf(tb)]
  if (da.length && db.length && da.join(',') !== db.join(',') && !da.some((x) => db.includes(x))) {
    return '日期不同：' + da.join('/') + ' vs ' + db.join('/')
  }
  // 极性：一边只有肯定说法、另一边只有否定说法
  if (hasNeg(ta) !== hasNeg(tb) && hasPos(ta) !== hasPos(tb)) return '极性相反'
  return null
}

const conflicts = []
const noteConflict = (aRow, bText, bObj, s) => {
  const why = conflictWhy({ text: aRow.text }, { text: bText })
  if (!why) return
  conflicts.push({ score: round(s), why, a: shape(aRow), b: bObj.file ? bObj : shape(bObj.r) })
}
// 活跃互相
for (let i = 0; i < active.length; i += 1) {
  for (let j = i + 1; j < active.length; j += 1) {
    const s = Math.max(contain(active[i].set, active[j].set), contain(active[j].set, active[i].set))
    if (s >= CONFLICT_MIN) noteConflict(active[i].r, active[j].r.text, active[j], s)
  }
}
// 活跃 vs 主文件
for (const { r, set } of active) {
  for (const c of chunks) {
    const s = contain(set, c.set)
    if (s >= CONFLICT_MIN) noteConflict(r, c.text, c, s)
  }
}
conflicts.sort((x, y) => y.score - x.score)

const archived = rows.filter((r) => (r.state || 'active') === 'archived')
const missingReason = archived.filter((r) => !r.archivedReason).map((r) => r.id)
// 2026-12-09：光有「相似对」不够——归档条目多数相似度低于 0.4，压根不出卡片，
// 人就没地方一条条过。这里把「归档且没标原因」的整条列出来，UI 直接渲染成卡片。
const unmarked = archived.filter((r) => !r.archivedReason).map((r) => shape(r))
// 已经标过的也带上（界面显示状态，避免重复点）
const marked = archived.filter((r) => r.archivedReason).map((r) => shape(r))
const out = {
  generatedAt: new Date().toISOString(),
  thresholds: { warn: MIN, block: DUP_BLOCK, weak: MIN_WEAK },
  counts: {
    decay: rows.length,
    active: rows.length - archived.length,
    archived: archived.length,
    chunks: chunks.length,
    vsMain: vsMain.length,
    vsWeak: vsWeak.length,
    vsSelf: vsSelf.length,
    conflicts: conflicts.length,
    missingReason: missingReason.length,
    marked: marked.length,
  },
  vsMain: vsMain.slice(0, CAP),
  vsWeak: vsWeak.slice(0, CAP),
  vsSelf: vsSelf.slice(0, CAP),
  conflicts: conflicts.slice(0, CAP),
  missingReasonIds: missingReason.slice(0, CAP),
  unmarked: unmarked.slice(0, 200),
  marked: marked.slice(0, 200),
}

if (AS_JSON) {
  process.stdout.write(JSON.stringify(out))
} else {
  console.log(`decay ${out.counts.decay} 条（活跃 ${out.counts.active} · 归档 ${out.counts.archived}）· 主文件段 ${out.counts.chunks}`)
  console.log(`阈值 ≥${MIN}（≥${DUP_BLOCK} 视为明确重复）`)
  console.log(`① 对主文件：${out.counts.vsMain} 对   ①' 疑似（persona/rules）：${out.counts.vsWeak} 对   ② 活跃互相撞：${out.counts.vsSelf} 对   ③ 归档缺原因：${out.counts.missingReason} 条   ④ 疑似矛盾：${out.counts.conflicts} 对`)
  const show = (label, list) => {
    if (!list.length) return
    console.log('\n' + label)
    for (const p of list.slice(0, 10)) {
      const left = String(p.a.text).slice(0, 46)
      const right = p.b.file ? `${p.b.file}: ${String(p.b.text).slice(0, 40)}` : `${p.b.id}: ${String(p.b.text).slice(0, 40)}`
      console.log(`  ${p.score.toFixed(2)}  ${p.a.id}${p.a.state === 'archived' ? '(归档)' : ''}  ${left}`)
      console.log(`        ⇄ ${right}`)
    }
  }
  show('① 与主文件重复', out.vsMain)
  show('①\' 疑似（persona / rules，措辞不同）', out.vsWeak)
  show('② 活跃之间撞车', out.vsSelf)
  if (out.conflicts.length) {
    console.log('\n④ 疑似矛盾（方向相反，不是重复）')
    for (const p of out.conflicts.slice(0, 10)) {
      console.log(`  ${p.score.toFixed(2)}  ${p.a.id}  ${String(p.a.text).slice(0, 42)}`)
      console.log(`        ⇄ ${p.why} · ${p.b.file || p.b.id}: ${String(p.b.text).slice(0, 38)}`)
    }
  }
  if (missingReason.length) console.log(`\n③ 归档缺 archivedReason：${missingReason.slice(0, 12).join(' ')}${missingReason.length > 12 ? ' …' : ''}`)
}
