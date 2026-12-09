// 规则回归测试：衰减规则 + 待审队列的闸
//
// 为什么：2026-11-03 一整天的事故都是「改了但没人验」。
// 这个文件就是那条验——**改坏了自己会红**。
//
// 用法：node test-rules.mjs
//
// 2026-11-14：以前直接继承当前环境跑，只要设过 ANIMA_DATA（README 要求的部署方式），
// 这脚本就会往**真实队列**里写一条「自检用」。现在强制隔离到 mkdtemp，跑完删除。
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { rate, floor, exitAge, TOUCH_GAIN, shouldArchive, shortFor, HOOK_MAX, PIN_LIMIT } from '../memctl.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const NODE = process.execPath
const REAL_DATA = process.env.ANIMA_DATA ? path.resolve(process.env.ANIMA_DATA) : path.resolve(here, '..')
const TEST_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'anima-test-'))
if (path.resolve(TEST_DATA) === path.resolve(REAL_DATA)) {
  console.error('拒绝运行：测试数据根与真实数据根相同（' + REAL_DATA + '）')
  process.exit(2)
}
const cleanup = () => { try { fs.rmSync(TEST_DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {} }
process.on('exit', cleanup)
process.on('SIGINT', () => { cleanup(); process.exit(130) })
console.log('测试数据根：' + TEST_DATA + '（真实根 ' + REAL_DATA + ' 不会被碰）')

let fail = 0
const ok = (cond, label, extra = '') => {
  console.log((cond ? '✓ ' : '✗ ') + label + (cond ? '' : '  ' + extra))
  if (!cond) fail += 1
}

// ── 一、衰减规则 ─────────────────────────────
ok(rate(5) === 0.02 && rate(4) === 0.02, 'imp≥4 每天只掉 0.02', 'got ' + rate(5))
ok(rate(3) === 0.05, 'imp=3 每天掉 0.05', 'got ' + rate(3))
ok(rate(2) === 0.1 && rate(1) === 0.1, 'imp≤2 每天掉 0.1', 'got ' + rate(2))
ok(floor(5) === 0.4 && floor(4) === 0.4, 'imp≥4 下限 0.4')
ok(floor(3) === 0.15, 'imp=3 下限 0.15')
ok(floor(2) === 0, 'imp≤2 无下限')
ok(exitAge(5) === Infinity && exitAge(4) === Infinity, 'imp≥4 永不自动出局')
ok(exitAge(3) === 90, 'imp=3 要 90 天没被读才出局')
ok(exitAge(2) === 30, 'imp≤2 30 天')
ok(TOUCH_GAIN === 0.15, '读取续命 +0.15')

// ── 钩子（2026-11-29）：老条目压成一句话，原文不动 ──────────
ok(HOOK_MAX === 20, '钩子长度 20 字')
ok(shortFor('短句。') === '短句。', '短句不截')
const longText = '架構層は一時停止していたが、十一月に再開した。理由は公式が使えないから。'
const hook = shortFor(longText)
ok(hook.length <= HOOK_MAX + 1, '长句截到 20 字左右', 'got ' + hook.length + '：' + hook)
ok(/[。．.！!？?；;、，,]$|…$/.test(hook), '截在标点或省略号上，不硬切', 'got ' + hook)
ok(shortFor('') === '', '空串安全')
ok(PIN_LIMIT === 10, 'pin 上限 10 条')

// 模拟：imp5 连续衰减 200 天，不能掉出可见范围
const decay = (imp, days) => {
  let c = 1
  for (let i = 0; i < days; i++) c = Math.max(floor(imp), c - rate(imp))
  return c
}
ok(decay(5, 200) >= 0.4, 'imp=5 衰减 200 天后仍 ≥0.4', 'got ' + decay(5, 200))
ok(decay(3, 200) >= 0.15, 'imp=3 衰减 200 天后仍 ≥0.15', 'got ' + decay(3, 200))
ok(decay(2, 30) <= 0.1, 'imp=2 30 天后确实会变淡', 'got ' + decay(2, 30))

// 2026-11-28：归档门槛曾经把整条记录传给 exitAge()，于是 imp>=4 的「永不」失效。
// 这里直接测 shouldArchive：造一条「clarity 已见底 + 龄很长」的记录。
const oldRec = (imp, days, clarity) => ({ id: 'x', imp, clarity, at: new Date(Date.now() - days * 86400000).toISOString() })
ok(shouldArchive(oldRec(5, 200, 0.4)) === false, 'imp=5 见底且龄 200 天：不归档')
ok(shouldArchive(oldRec(4, 200, 0.4)) === false, 'imp=4 见底且龄 200 天：不归档')
ok(shouldArchive(oldRec(3, 40, 0.15)) === false, 'imp=3 龄 40 天：还不够 90 天，不归档')
ok(shouldArchive(oldRec(3, 100, 0.15)) === true, 'imp=3 龄 100 天：归档')
ok(shouldArchive(oldRec(2, 40, 0.1)) === true, 'imp=2 龄 40 天：归档')
ok(shouldArchive(oldRec(2, 10, 0.1)) === false, 'imp=2 龄 10 天：太新，不归档')

// ── 二、待审队列的闸 ─────────────────────────
const pending = path.join(here, 'pending.mjs')
const run = (args) => {
  try {
    return { code: 0, out: execFileSync(NODE, [pending, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ANIMA_DATA: TEST_DATA },
    }) }
  } catch (e) {
    return { code: e.status || 1, out: String(e.stdout || '') + String(e.stderr || '') }
  }
}

const noSrc = run(['add', '没有来源的条目', '--suggest', 'facts'])
ok(noSrc.code !== 0, '没给 --src 的条目被拒', 'code=' + noSrc.code)

const badType = run(['add', '类型不对的条目', '--type', '随便', '--src', '测试', '--suggest', 'facts'])
ok(badType.code !== 0, '非法 --type 被拒', 'code=' + badType.code)

// 文本带时间戳：同一条测试不能因为上次留下的 rejected 记录被去重跳过
const stamp = new Date().toISOString()
const good = run(['add', '【测试】待审队列自检条目 ' + stamp, '--type', '事实', '--src', 'test-rules.mjs 自动写入', '--suggest', 'facts'])
ok(good.code === 0 && /已入待审/.test(good.out), '合法条目进队列', good.out.trim())

const id = (good.out.match(/p[a-z0-9]+/) || [])[0]
if (id) {
  // 11-08 起收/扔必须带 --by
  const rej = run(['reject', id, '--reason', '自检用，扔掉', '--by', 'owner'])
  ok(rej.code === 0, '可以扔掉（带理由）', rej.out.trim())
  const again = run(['reject', id, '--reason', '重复处理', '--by', 'owner'])
  ok(again.code !== 0, '同一条不能被处理两次', 'code=' + again.code)
} else {
  ok(false, '拿不到刚入队的 id')
}

// ── 三、准入闸（2026-11-29）─────────────────────
// 为什么要有这一段：那条规则（衰减层只装结论）11-24 就写下来过，
// 但入口从没执行，结果 115 条活跃里 70 条是流水。规则不进测试，就等于没写。
const memctl = path.join(here, '..', 'memctl.mjs')
// 用 spawnSync 而不是 execFileSync：告警走 stderr，成功时 execFileSync 拿不到它
const runMem = (args) => {
  const r = spawnSync(NODE, [memctl, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ANIMA_DATA: TEST_DATA },
  })
  return { code: r.status === null ? 1 : r.status, out: String(r.stdout || "") + String(r.stderr || "") }
}

ok(!/^\d{4}-/.test(shortFor('2026-11-01 | 称呼统一：叫他「父亲大人」，不再用「主人」')), '钩子不再以日期开头')
ok(shortFor('2026-11-01 | 称呼统一：叫他「父亲大人」').startsWith('称呼统一'), '钩子从正文开始截')

const ev = runMem(['add', '今天把某个脚本改了', '--by', 'owner', '--kind', 'event'])
ok(ev.code !== 0 && /准入闸/.test(ev.out), 'kind=event 被拒', ev.out.trim().slice(0, 80))

const noKind = runMem(['add', '没写 kind 的条目', '--by', 'owner'])
ok(noKind.code !== 0, '不写 kind 被拒（默认 event）', 'code=' + noKind.code)

const goodKind = runMem(['add', '【测试】判断句一条', '--by', 'owner', '--kind', 'decision', '--imp', '3'])
ok(goodKind.code === 0 && /已记/.test(goodKind.out), 'kind=decision 收下', goodKind.out.trim())

const dated = runMem(['add', '2026-11-29 | 【测试】日期开头的结论', '--by', 'owner', '--kind', 'decision'])
ok(dated.code === 0 && /像流水/.test(dated.out), '日期开头只告警、不拒', dated.out.trim().slice(0, 80))

// accept 透传 tag / pointer（2026-11-29）：指针条目要能照规矩走待审，不再只能 --by owner 手建。
// 需要 memctl 与 paths 也在测试根里，pending accept 会在 DATA 下找它们。
fs.mkdirSync(path.join(TEST_DATA, 'tools'), { recursive: true })
fs.copyFileSync(path.join(here, 'paths.mjs'), path.join(TEST_DATA, 'tools', 'paths.mjs'))
// 2026-12-09：memctl 现在 import ./tools/dupcheck.mjs（写入闸），测试根也得带上它，
// 否则临时副本里 import 解析不到，accept 直接崩。
fs.copyFileSync(path.join(here, 'dupcheck.mjs'), path.join(TEST_DATA, 'tools', 'dupcheck.mjs'))
fs.copyFileSync(path.join(here, '..', 'memctl.mjs'), path.join(TEST_DATA, 'memctl.mjs'))
const queued = run(['add', '【测试】带指针字段那条 ' + stamp, '--type', '事实', '--src', 'test-rules.mjs', '--suggest', 'decay'])
const qid = (queued.out.match(/p[a-z0-9]+/) || [])[0]
const acc = qid ? run(['accept', qid, '--by', 'owner', '--imp', '4', '--tag', 'draw', '--pointer', 'draw']) : { code: 1, out: '' }
ok(acc.code === 0, '待审收下能带 --tag / --pointer', String(acc.out).trim().slice(0, 80))
let got = null
try {
  const rows = fs.readFileSync(path.join(TEST_DATA, 'memory', 'decay.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  got = rows.filter((r) => r.tag === 'draw')[0] || null
} catch (e) { got = null }
ok(got && got.pointerFor === 'draw' && got.kind === 'fact', '两个字段真的落到 decay 记录上', JSON.stringify(got && { tag: got.tag, pointerFor: got.pointerFor, kind: got.kind }))

const heatOut = runMem(['heat', '--budget', '400', '--out', path.join(TEST_DATA, 'heat-test.md')])
ok(heatOut.code === 0 && fs.existsSync(path.join(TEST_DATA, 'heat-test.md')), 'heat 能写出快照文件', heatOut.out.trim())

// ── 四、inject 字段：进不进热层不再靠改 kind（2026-11-29）────
// 背景：早先「热层只出 relation / preference」是靠 kind 判断的，于是想让一条 decision 常在，
// 只能把它改成 relation —— 分类被污染，而且没有审计。现在有独立字段。
const nowIso = new Date().toISOString()
const mk = (id, kind, extra, tag) => ({ id, at: nowIso, text: tag, imp: 4, kind, clarity: 1, lastUsed: nowIso, state: 'active', ...extra })
fs.writeFileSync(path.join(TEST_DATA, 'memory', 'decay.jsonl'), [
  mk('t1', 'decision', {}, '【A】decision 默认不进'),
  mk('t2', 'decision', { inject: true }, '【B】decision 但 inject:true 要进'),
  mk('t3', 'relation', { inject: false }, '【C】relation 但 inject:false 不进'),
  mk('t4', 'relation', {}, '【D】relation 默认进'),
  mk('t5', 'decision', { pin: true }, '【E】decision 但 pin 要进'),
].map((r) => JSON.stringify(r)).join('\n') + '\n')

const heatFile = path.join(TEST_DATA, 'heat-inject.md')
const h = runMem(['heat', '--out', heatFile])
ok(h.code === 0, 'heat 能跑', h.out.slice(0, 80))
const heatText = fs.readFileSync(heatFile, 'utf8')
ok(!heatText.includes('【A】'), 'decision 默认不进热层')
ok(heatText.includes('【B】'), 'inject:true 能覆盖 kind（decision 也进）')
ok(!heatText.includes('【C】'), 'inject:false 能压过 kind（relation 也不进）')
ok(heatText.includes('【D】'), 'relation 默认进热层')
ok(heatText.includes('【E】'), 'pin 始终在场（decision 也进）')

// set -> inject 改动要留审计
runMem(['set', 't1', '--inject'])
const fieldLog = fs.readFileSync(path.join(TEST_DATA, 'memory', 'field-log.jsonl'), 'utf8')
ok(fieldLog.includes('"inject"') && fieldLog.includes('t1'), 'set --inject 写了 field-log')

// ── 四·五、显示层不许给半句（2026-12-08）────────────────────
// 背景：钩子（short）原来被 inject / heat 直接渲染，而它「截到第一个标点」，
//   于是「他难受的时候先陪着，」这种半句被当成完整指令读。现在两个出口只出整句：
//   装不下就整条不列、末尾给 id。这个测试盯的就是「不许再出现半句」。
const HALF_TAIL = /[，、；：,]$/
const halfLine = (line) => {
  const body = line.replace(/^-\s*/, '').trim()
  return HALF_TAIL.test(body) || body.startsWith('（')
}
{
  const longText = '【长条】他难受的时候先陪着，别先列方案。2026-11-13 他说「事務的だな」——那时他要的是被接住，不是职业建议'
  const halfShort = '他难受的时候先陪着，'
  fs.writeFileSync(path.join(TEST_DATA, 'memory', 'decay.jsonl'),
    [
      { id: 'h1', at: nowIso, text: longText, short: halfShort, imp: 4, kind: 'preference', clarity: 1, lastUsed: nowIso, state: 'active', pin: true },
      { id: 'h2', at: nowIso, text: '【短条】一条完整的话。', short: '【短条】一条完整的话。', imp: 3, kind: 'preference', clarity: 1, lastUsed: nowIso, state: 'active' },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n')

  const inj = runMem(['inject'])
  const injLines = String(inj.out || '').split('\n').filter((l) => l.startsWith('- '))
  ok(injLines.length > 0, 'inject 有内容', String(inj.out || '').slice(0, 80))
  ok(!injLines.some(halfLine), 'inject 里没有半句（不以，、；：结尾、不以（开头）', injLines.filter(halfLine).slice(0, 2))
  ok(injLines.some((l) => l.includes('别先列方案')), 'inject 出的是整条正文，不是 short 钩子', injLines.slice(0, 2))

  const hf = path.join(TEST_DATA, 'heat-half.md')
  runMem(['heat', '--out', hf])
  const heatLines = fs.readFileSync(hf, 'utf8').split('\n').filter((l) => l.startsWith('- '))
  ok(!heatLines.some(halfLine), 'heat 里没有半句', heatLines.filter(halfLine).slice(0, 2))
  ok(heatLines.some((l) => l.includes('别先列方案')), 'heat 出的是整条正文', heatLines.slice(0, 2))

  // 锚点必须能落地：get <id> 打得开那条
  const g = runMem(['get', 'h1'])
  ok(g.code === 0 && String(g.out).includes('别先列方案'), 'memctl get <id> 能按 id 取全文', String(g.out || '').slice(0, 80))
}

// ── 五、指针漂移（2026-11-29）────────────────────
// 指针指到不存在的文件，等于没有指针。check-open 要能抓。
const CO = path.join(here, 'check-open.mjs')
const runCheck = () => spawnSync(NODE, [CO, '--json'], { encoding: 'utf8', env: { ...process.env, ANIMA_DATA: TEST_DATA } })
const baseRow = (id, extra) => ({ id, at: nowIso, text: '【指针测试】' + id, imp: 4, kind: 'fact', clarity: 1, lastUsed: nowIso, state: 'active', ...extra })

fs.writeFileSync(path.join(TEST_DATA, 'memory', 'decay.jsonl'),
  JSON.stringify(baseRow('p1', { pointerFor: 'x', target: 'memory/decay.jsonl' })) + '\n')
let r = runCheck()
let j = JSON.parse(r.stdout || '{}')
let hit = (j.open || []).find((o) => o.key === 'pointer_target')
ok(!hit, '指针目标存在时不报', JSON.stringify(hit || {}))

fs.writeFileSync(path.join(TEST_DATA, 'memory', 'decay.jsonl'),
  JSON.stringify(baseRow('p2', { pointerFor: 'x', target: 'memory/不存在.md' })) + '\n')
r = runCheck()
j = JSON.parse(r.stdout || '{}')
hit = (j.open || []).find((o) => o.key === 'pointer_target')
ok(!!hit, '目标文件不存在时抓得到（指针漂移）', JSON.stringify(hit || {}))

fs.writeFileSync(path.join(TEST_DATA, 'memory', 'decay.jsonl'),
  JSON.stringify(baseRow('p3', { pointerFor: 'x' })) + '\n')
r = runCheck()
j = JSON.parse(r.stdout || '{}')
hit = (j.open || []).find((o) => o.key === 'pointer_target')
ok(!!hit, '指针没写 target 也报', JSON.stringify(hit || {}))

console.log(fail ? `\n有 ${fail} 条失败` : '\n全部通过')
process.exit(fail ? 1 : 0)
