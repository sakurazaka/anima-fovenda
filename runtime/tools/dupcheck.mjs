// dupcheck.mjs —— 写入闸的等价检查：一句话和主文件里已有内容有多像
//
// 2026-12-09 加。为什么要有它：decay 的规矩是「只装常驻 + 不重复的低置信」，
//   但 `memctl add` 和 `pending accept` 之前都没有闸——收一条已经在 facts / ops 里的内容，
//   就等于把刚清掉的副本重新长出来，而且检索层看不出来。
//
// 只做机械筛，不做决定：命中后由人判（规矩是「该不该记，判断权在他不在我」）。
// 口径与 2026-12-09 的复判一致：字符三字组的**包含率**（这条有多少落进了主文件里），
//   不用 Jaccard——主文件整节几百字，Jaccard 会被长度稀释成假阴性。
import fs from 'node:fs'
import path from 'node:path'
import { P, DATA } from './paths.mjs'

// 收不收，两条线：≥BLOCK 默认拒（要收加 --force）；≥WARN 只告警
export const DUP_BLOCK = 0.75
export const DUP_WARN = 0.55

const MAIN = () => ([
  ['facts.md', P.facts],
  ['self.md', P.selfMd],
  ['voices.md', P.voicesMd],
  ['ops.md', P.ops],
  ['rules.md', P.rules],
  ['persona.md', P.persona],   // 2026-12-09：人格也是主文件，重复同样会打架
  ['role.md', P.role],         // 2026-12-09：角色卡虽是「给人看的说明书」，但它照样会被当成定论引用
  ['docs/EXTERNAL-FACTS.md', path.join(DATA, 'docs', 'EXTERNAL-FACTS.md')],
])

const norm = (s) => String(s || '')
  .replace(/【[^】]{0,26}】/g, '')
  .replace(/\d{4}[-./]\d{1,2}([-./]\d{1,2})?/g, '')
  .replace(/[^\p{L}\p{N}]+/gu, '')

export function grams(s, n = 3) {
  const t = norm(s)
  const out = new Set()
  for (let i = 0; i + n <= t.length; i += 1) out.add(t.slice(i, i + n))
  return out
}

const contain = (a, b) => {
  if (!a.size) return 0
  let hit = 0
  for (const g of a) if (b.has(g)) hit += 1
  return hit / a.size
}

// 主文件切条目后逐条比，取最像的一条
function chunks(text) {
  return items(text)
}

export function dupCheck(text, { files = null } = {}) {
  const g = grams(text)
  if (g.size < 8) return { score: 0, file: null, snippet: '', verdict: 'skip' } // 太短，比不出东西
  let best = { score: 0, file: null, snippet: '' }
  const list = files ? MAIN().filter(([name]) => files.includes(name)) : MAIN()
  for (const [name, file] of list) {
    let raw
    try { raw = fs.readFileSync(file, 'utf8') } catch { continue }
    for (const c of chunks(raw)) {
      const s = contain(g, grams(c))
      if (s > best.score) best = { score: s, file: name, snippet: c.replace(/\s+/g, ' ').slice(0, 80) }
      if (best.score === 1) break
    }
  }
  best.score = Math.round(best.score * 1000) / 1000
  best.verdict = best.score >= DUP_BLOCK ? 'block' : best.score >= DUP_WARN ? 'warn' : 'ok'
  return best
}

// 主文件切成「行条目」（2026-12-09）：原先按段切，一段里几十条 bullet 会被当成一个整体，
// 于是显示出来的「对手那段」根本看不出是哪一句（实测 1.00 的配对里，对手是整节「找工作 / 决策风格」）。
// 行级才是人眼判的单位，也和审阅台列表一致：一条 bullet = 一条。
function items(text) {
  const out = []
  const push = (t) => {
    const s = t.replace(/^[-*>\s]+/, '').replace(/\*\*/g, '').trim()
    if (s.length < 12) return
    if (/^#{1,4}\s/.test(s)) return
    if (/^[|\s:-]+$/.test(s)) return
    out.push(s)
  }
  for (const line of text.split('\n')) {
    push(line)
    // 2026-12-09：长句再按句读拆一遍。persona 是散文，一整段装十几件事；
    // 拿 30 字的条目去比整段，「称呼父亲大人」这类只有 0.46，看着像没重复。
    // 只拆长句（>60 字），短 bullet 不拆——拆了反而把一条拆成半句。
    const bare = line.replace(/^[-*>\s]+/, '').trim()
    if (bare.length > 60) {
      for (const part of bare.split(/[。；;！!？?]/)) push(part)
    }
  }
  return out
}

// 主文件条目切成行供调用方自己比（自检要展示「对手是哪一句」，所以把原文也带出来）
export function mainChunks() {
  const out = []
  for (const [name, file] of MAIN()) {
    let raw
    try { raw = fs.readFileSync(file, 'utf8') } catch { continue }
    for (const c of items(raw)) out.push({ file: name, text: c, set: grams(c) })
  }
  return out
}

// 自检：node tools/dupcheck.mjs "一句话"
if (process.argv[1] && process.argv[1].endsWith('dupcheck.mjs')) {
  const t = process.argv.slice(2).join(' ')
  if (!t) { console.log('用法: node tools/dupcheck.mjs "一句话"'); process.exit(0) }
  const r = dupCheck(t)
  console.log(`${(r.score * 100).toFixed(0)}%  ${r.verdict}  ${r.file || '-'}`)
  if (r.snippet) console.log('  ' + r.snippet)
}
