/**
 * Anima Fovenda（记忆审阅台）· Host 半边
 *
 * 做三件事：
 *   1. 读数据根里的记忆 / persona，组装成 JSON 给页面
 *   2. 收/扔时 spawn `node tools/pending.mjs accept|reject`（不直接写文件，守住单一写入口）
 *   3. 把 <数据根>/identity/rules.md 作为动态 systemPrompt section 注册进去 —— 每次组装提示时读盘，
 *      所以改纪律只要改那个文件，下一条消息就生效（不用同步、不用重启、不碰 YAML）
 *
 * 页面在 client.js，走 `main` + `sidebar.panellist` 两个槽位。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'

export const name = 'anima-fovenda'
export const inject = ['fs', 'webServer', 'systemPrompt']

// 路径的真相在 tools/paths.mjs。插件不再自己拼字符串，也不硬编码用户目录。
// 只认两个环境变量：ANIMA_PATHS（直接指到 paths.mjs）或 ANIMA_DATA（数据根）。
// 都没有就报清楚错，不静默退回某个用户目录里的副本。
const pathsCandidates = [
  process.env.ANIMA_PATHS,
  process.env.ANIMA_DATA ? path.join(process.env.ANIMA_DATA, 'tools', 'paths.mjs') : null,
].filter(Boolean)

const pathsFile = pathsCandidates.find((p) => {
  try { return fs.statSync(p).isFile() } catch { return false }
})
if (!pathsFile) {
  throw new Error(
    '找不到 tools/paths.mjs。请设置 ANIMA_PATHS=/绝对路径/tools/paths.mjs，' +
    '或 ANIMA_DATA=/数据根（其下有 tools/paths.mjs）。试过：' +
    (pathsCandidates.length ? pathsCandidates.join(' | ') : '（两个环境变量都没设）'),
  )
}

const PATHS = await import(pathToFileURL(pathsFile).href)
const P = PATHS.P
const ROOT = PATHS.DATA

const CLI = path.join(ROOT, 'tools', 'pending.mjs')
const MEMCTL = path.join(ROOT, 'memctl.mjs')
const DECAY_AUDIT = path.join(ROOT, 'tools', 'decay-audit.mjs')
const MEMO_CLI = path.join(ROOT, 'tools', 'memo.mjs')
const IMPLOG = P.impLog
const RULES = P.rules
const PERSONA = P.persona
const RULES_SECTION = 'anima-rules'
// 2026-12-09：知识库页要比对的文件清单。加新文件就往这里加一行；
// docs/*.md 会自动带上，不用登记。
const KB_FILES = ['memory/ops.md', 'memory/role.md', 'memory/facts.md', 'memory/self/self.md', 'memory/self/voices.md']
const PERSONA_SECTION = 'anima-persona'
const RULES_WARN_CHARS = 1200
const PERSONA_ENABLED = process.env.ANIMA_PERSONA_SECTION === '1'

function readPersonaText() {
  try {
    return fs.readFileSync(PERSONA, 'utf8').replace(/<!--[\s\S]*?-->/g, '').trim()
  } catch {
    return ''
  }
}

// raw 层：只追加，不改写。它保存“发生过什么”，不是“我认为什么重要”。
// 派生层（pending / decay / facts / self / voices）仍然走人审或现有 CLI。
const RAW_DIR = path.join(P.memory, 'raw')
const RAW_ENABLED = process.env.ANIMA_RAW !== '0'
const rawSeen = new Set()
let rawWarned = false

function rawDay(ts) {
  const d = ts ? new Date(ts) : new Date()
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
}

function rawFile(ts, name) {
  return path.join(RAW_DIR, name || (rawDay(ts) + '.jsonl'))
}

function rawLoadSeen() {
  if (!RAW_ENABLED) return
  try {
    fs.mkdirSync(RAW_DIR, { recursive: true })
    for (const name of fs.readdirSync(RAW_DIR)) {
      if (!name.endsWith('.jsonl')) continue
      const lines = fs.readFileSync(path.join(RAW_DIR, name), 'utf8').split('\n')
      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const r = JSON.parse(line)
          if (r.session && r.seq != null) rawSeen.add(String(r.session) + ':' + String(r.seq))
        } catch {}
      }
    }
  } catch {}
}

function rawAppend(rec, name) {
  if (!RAW_ENABLED) return
  try {
    fs.mkdirSync(RAW_DIR, { recursive: true })
    fs.appendFileSync(rawFile(rec.time, name), JSON.stringify(rec) + '\n', 'utf8')
  } catch (error) {
    if (!rawWarned) {
      rawWarned = true
      console.error('[anima-fovenda] raw write failed: ' + String((error && error.message) || error))
    }
  }
}

function rawText(data) {
  const msg = data && (data.message || data)
  const c = msg && msg.content
  if (!Array.isArray(c)) return typeof c === 'string' ? c : ''
  return c.filter(function (b) { return b && b.type === 'text' && typeof b.text === 'string' })
    .map(function (b) { return b.text }).join('\n')
}

function rawQQ(text) {
  if (!text.startsWith('【QQ 派活 · 外部输入】')) return null
  const m = /内容：([\s\S]*?)(?:\n注意：|$)/.exec(text)
  return {
    source: 'qq-bridge',
    text: m ? m[1].trim() : text,
    rawText: text,
  }
}

function rawHandle(session, event) {
  if (!RAW_ENABLED || !event || !event.type) return
  const data = event.data || {}
  const sid = session && session.id ? String(session.id) : null
  const seq = event.seq == null ? null : String(event.seq)
  if (sid && seq) {
    const key = sid + ':' + seq
    if (rawSeen.has(key)) return
    rawSeen.add(key)
  }
  const base = { v: 1, at: new Date().toISOString(), session: sid, seq: event.seq == null ? null : event.seq, time: event.time == null ? null : event.time, type: event.type }

  if (event.type === 'user/message') {
    const kind = data.source && data.source.kind ? String(data.source.kind) : ''
    if (kind !== 'user') return
    const text = rawText(data)
    if (!text.trim()) return
    const qq = rawQQ(text)
    rawAppend(Object.assign(base, {
      kind: 'user',
      source: qq ? qq.source : 'desktop',
      text: qq ? qq.text : text,
      rawText: qq ? qq.rawText : undefined,
      messageId: data.id == null ? null : data.id,
    }))
    return
  }

  if (event.type === 'assistant/message') {
    const text = rawText(data)
    if (!text.trim()) return
    rawAppend(Object.assign(base, {
      kind: 'assistant',
      role: 'assistant',
      turn: data.turn == null ? null : data.turn,
      step: data.step == null ? null : data.step,
      text,
    }))
    return
  }

  if (event.type === 'tool/call') {
    rawAppend(Object.assign(base, {
      kind: 'tool_call',
      turn: data.turn == null ? null : data.turn,
      step: data.step == null ? null : data.step,
      callId: data.callId == null ? null : data.callId,
      tool: data.name == null ? null : data.name,
    }))
    return
  }

  if (event.type === 'tool/result') {
    rawAppend(Object.assign(base, {
      kind: 'tool_result',
      turn: data.turn == null ? null : data.turn,
      step: data.step == null ? null : data.step,
      error: data.error ? { name: data.error.name || null, code: data.error.code || null } : null,
    }))
    return
  }

  if (event.type === 'compaction/start' || event.type === 'compaction/summary' || event.type === 'compaction/end') {
    const rec = Object.assign(base, {
      kind: event.type.replace('/', '_'),
      compactionId: data.compactionId == null ? null : data.compactionId,
      turn: data.turn == null ? null : data.turn,
    })
    if (event.type === 'compaction/summary') {
      rec.shadowedSeqs = Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs.length : null
      rec.shadowedRange = data.shadowedRange || null
      rec.summaryLen = Array.isArray(data.summary)
        ? data.summary.filter(function (b) { return b && b.type === 'text' }).map(function (b) { return b.text }).join('\n').length
        : 0
    }
    if (event.type === 'compaction/end') rec.error = data.error || null
    rawAppend(rec, 'compaction.jsonl')
  }
}


// 最近一次读 rules.md 的结果 —— 页面和 /api 都用它报告「这次到底注入成功没有」
let rulesState = { ok: false, chars: 0, warn: '还没读过', at: null }

function readRulesText() {
  try {
    const raw = fs.readFileSync(RULES, 'utf8')
    // 剥掉 HTML 注释块（文件头那段说明），只留正文
    const text = raw.replace(/<!--[\s\S]*?-->/g, '').trim()
    const warn = text.length > RULES_WARN_CHARS ? '纪律过长（> ' + RULES_WARN_CHARS + ' 字），每轮都在付费' : ''
    rulesState = { ok: true, chars: text.length, warn: warn, at: new Date().toISOString() }
    return text
  } catch (error) {
    rulesState = { ok: false, chars: 0, warn: '读不到 rules.md：' + String((error && error.message) || error), at: new Date().toISOString() }
    return ''
  }
}

function rulesMtime() {
  try { return fs.statSync(RULES).mtimeMs } catch { return null }
}

// 写纪律文件。规则和记忆文件不同：它不是数据（没有状态机、没有第二个写入者），
// 就是一段人写的文本，所以允许从界面直接写 —— 但仍要三步保险：
//   ① 原文没被别人改过（mtime 校验）② 写前留一份 .bak ③ 临时文件 + rename 原子替换
function saveRules(payload) {
  const next = String(payload && payload.text != null ? payload.text : '').replace(/\r\n/g, '\n').trim()
  if (next.length > 4000) return { ok: false, error: '太长（> 4000 字），拒绝写入' }

  const expect = payload && payload.mtime != null ? Number(payload.mtime) : null
  const now = rulesMtime()
  if (expect != null && now != null && Math.abs(now - expect) > 1) {
    return {
      ok: false,
      conflict: true,
      error: '文件在别处被改过了（比如我刚改了一条），先「重新加载」再保存',
      mtime: now,
      text: readRulesText(),
    }
  }

  try {
    const raw = fs.existsSync(RULES) ? fs.readFileSync(RULES, 'utf8') : ''
    const header = (raw.match(/<!--[\s\S]*?-->/) || [''])[0]   // 保留文件头那段说明
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    if (fs.existsSync(RULES)) fs.copyFileSync(RULES, RULES + '.bak-' + stamp)
    const tmp = RULES + '.tmp-' + process.pid
    fs.writeFileSync(tmp, (header ? header + '\n\n' : '') + next + '\n', 'utf8')
    fs.renameSync(tmp, RULES)
    const text = readRulesText()
    return { ok: true, chars: text.length, text: text, mtime: rulesMtime(), backup: RULES + '.bak-' + stamp }
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) }
  }
}

const FILES = {
  pending: P.pendingFacts,
  memo: P.memo,
  rules: RULES,
  facts: P.facts,
  self: P.selfMd,
  voices: P.voicesMd,
  decay: P.decay,
  snapshots: P.snapshots,
  persona: P.persona,
}

const VIEW_LINES = 200

async function readText(ctx, key) {
  const target = await ctx.fs.resolve(FILES[key])
  return ctx.fs.readText(target)
}

function parsePending(raw) {
  const rows = []
  const lines = String(raw).split('\n')
  let total = 0
  for (const line of lines) {
    if (!line.trim()) continue
    total += 1
    let rec
    try {
      rec = JSON.parse(line)
    } catch {
      continue
    }
    rows.push(rec)
  }
  return { rows, total }
}

async function buildState(ctx) {
  const paths = []
  for (const key of Object.keys(FILES)) {
    const row = { key, path: FILES[key] }
    try {
      const target = await ctx.fs.resolve(FILES[key])
      const info = await ctx.fs.stat(target)
      row.exists = Boolean(info)
      row.type = info ? info.type : null
      if (info && info.type === 'file') row.size = info.size ?? null
      if (info && info.type === 'directory') {
        try {
          row.children = (await ctx.fs.listDir(target)).length
        } catch {
          row.children = null
        }
      }
    } catch (error) {
      row.exists = false
      row.error = String((error && error.message) || error)
    }
    paths.push(row)
  }

  const missing = paths.filter((p) => !p.exists).map((p) => p.key)

  // 未启用：client 目前自己解析队列文件拿「已处理」列表，见 client.js parseQueueLines。
  const pending = []
  const counts = { pending: 0, accepted: 0, rejected: 0, lines: 0 }
  const decided = []
  let pendingError = null
  try {
    const parsed = parsePending(await readText(ctx, 'pending'))
    counts.lines = parsed.total
    for (const rec of parsed.rows) {
      const status = rec.status || 'pending'
      if (status === 'pending') {
        counts.pending += 1
        pending.push({
          id: rec.id || '',
          text: rec.text || '',
          type: rec.type || '事实',
          src: rec.src || '(无来源)',
          at: rec.at || '',
          imp: rec.imp == null ? 3 : rec.imp,
          suggestedImp: rec.suggestedImp == null ? (rec.imp == null ? 3 : rec.imp) : rec.suggestedImp,
          // 2026-12-09：以前这里只挑 7 个字段，suggest / suggestWhy / channel 全被筛掉，
          // 于是卡片上「建议去向」永远空白——前端明明写了渲染，是数据没到。
          suggest: rec.suggest || null,
          suggestWhy: rec.suggestWhy || null,
          channel: rec.channel || null,
        })
      } else if (status === 'accepted' || status === 'rejected') {
        if (status === 'accepted') counts.accepted += 1
        else counts.rejected += 1
        decided.push({
          id: rec.id || '',
          text: rec.text || '',
          type: rec.type || '事实',
          status,
          decidedAt: rec.decidedAt || '',
          reason: rec.reason || '',
        })
      }
    }
  } catch (error) {
    pendingError = String((error && error.message) || error)
  }

  // 新处理的排前面，「扔过什么、为什么」要一眼能翻到
  decided.sort((a, b) => String(b.decidedAt).localeCompare(String(a.decidedAt)))

  let persona = null
  try {
    const text = await readText(ctx, 'persona')
    persona = { chars: text.trim().length, path: FILES.persona }
  } catch {
    persona = null
  }

  const snapshots = paths.find((p) => p.key === 'snapshots')

  // 索引年龄：索引只在定时任务里重建，所以「今天但还没重建过」的内容
  // 不在任何块列表里。这里只做 stat，不跑 python，目的是让人一眼看出「索引落后几天」。
  const index = await indexAge(ctx)

  return {
    ok: missing.length === 0 && !pendingError,
    missing,
    pendingError,
    counts,
    pending,
    decided: decided.slice(0, 40),
    persona,
    snapshotCount: snapshots && typeof snapshots.children === 'number' ? snapshots.children : null,
    index,
    paths,
    root: ROOT,
  }
}

/** 索引文件与最新 raw 的时间对比：只看 mtime，代价是一条 stat。 */
async function indexAge(ctx) {
  const stat = async (rel) => {
    try {
      const target = await ctx.fs.resolve(path.join(ROOT, rel))
      const info = await ctx.fs.stat(target)
      if (!info || info.type !== 'file') return null
      const mtime = info.mtime ? new Date(info.mtime).getTime() : null
      return Number.isFinite(mtime) ? mtime : null
    } catch {
      return null
    }
  }
  const dbAt = await stat(path.join('memory', 'index', 'mem.db'))
  let rawLatestAt = null
  try {
    const rawDir = await ctx.fs.resolve(path.join(ROOT, 'memory', 'raw'))
    const entries = await ctx.fs.listDir(rawDir)
    for (const entry of entries) {
      const name = typeof entry === 'string' ? entry : entry && entry.name
      if (!name || !String(name).endsWith('.jsonl')) continue
      const at = await stat(path.join('memory', 'raw', String(name)))
      if (at && (rawLatestAt === null || at > rawLatestAt)) rawLatestAt = at
    }
  } catch {
    // 没有 raw 目录就是全新部署
  }
  if (dbAt === null) return { builtAt: null, rawLatestAt, behindMs: null, behindDays: null, stale: true }
  const behindMs = rawLatestAt && rawLatestAt > dbAt ? rawLatestAt - dbAt : 0
  return {
    builtAt: new Date(dbAt).toISOString(),
    rawLatestAt: rawLatestAt ? new Date(rawLatestAt).toISOString() : null,
    behindMs,
    behindDays: behindMs ? Math.ceil(behindMs / 86400000) : 0,
    stale: behindMs > 0,
  }
}

async function readFileView(ctx, key, from) {
  if (!Object.hasOwn(FILES, key)) return { ok: false, error: 'unknown file: ' + key }
  try {
    const text = await readText(ctx, key)
    const lines = text.split('\n')
    // 末尾换行会被切成一个空行，别让它算进行数（persona 会显示 27 行其实只有 26 行）
    if (lines.length && lines[lines.length - 1] === '') lines.pop()
    const limit = from ? Math.min(lines.length, Math.max(0, from) + 400) : Math.min(VIEW_LINES, lines.length)
    return {
      ok: true,
      key,
      path: FILES[key],
      totalLines: lines.length,
      totalChars: text.length,
      lines: lines.slice(0, limit),
      shown: limit,
    }
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) }
  }
}

// ── 人格快照：列目录 + 读一份 ──────────────────────────
// 快照文件外面包着一层 markdown 说明，正文在 `## persona.md（源）` 之后到下一个 `## ` 之前。
// 所以 diff 之前必须先切出来，否则比的是一堆元信息。
async function listSnapshots(ctx) {
  try {
    const target = await ctx.fs.resolve(FILES.snapshots)
    const entries = await ctx.fs.listDir(target)
    const files = entries
      .filter((e) => e.type === 'file' && /\.md$/i.test(e.name))
      .map((e) => ({ name: e.name, size: e.size == null ? null : e.size }))
      .sort((a, b) => String(b.name).localeCompare(String(a.name)))
    return { ok: true, files: files.slice(0, 40) }
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) }
  }
}

async function readSnapshot(ctx, name) {
  const safe = String(name || '')
  if (!/^[A-Za-z0-9._-]+\.md$/i.test(safe)) return { ok: false, error: '文件名不合法：' + safe }
  try {
    const target = await ctx.fs.resolve(path.join(FILES.snapshots, safe))
    const text = await ctx.fs.readText(target)
    const lines = text.split('\n')

    let start = -1
    for (let i = 0; i < lines.length; i++) {
      if (/^##\s*persona\.md/.test(lines[i])) { start = i; break }
    }
    let body = lines
    let meta = ''
    if (start >= 0) {
      let end = lines.length
      for (let i = start + 1; i < lines.length; i++) {
        if (/^##\s/.test(lines[i])) { end = i; break }
      }
      body = lines.slice(start + 1, end)
      meta = lines.slice(0, start).filter((l) => l.trim().startsWith('>')).map((l) => l.replace(/^>\s?/, '')).join(' · ')
    }
    while (body.length && body[0].trim() === '') body.shift()
    while (body.length && body[body.length - 1].trim() === '') body.pop()
    if (!body.length) return { ok: false, error: '这份快照里没找到 persona 正文' }
    return { ok: true, name: safe, meta: meta, lines: body, totalChars: body.join('\n').trim().length }
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) }
  }
}

// 跑任意 CLI（pending.mjs / memctl.mjs）。以前这里硬绑 pending.mjs，
// 结果是 imp-set 把参数喂给了 pending 的用法说明 —— 那种错不报错，只会打印一句"用法"。
function runNode(script, args) {
  return runExe(process.execPath, [script, ...args])
}

function runCli(args) {
  return runNode(CLI, args)
}

// 通用执行器：recall 要跑 python，不能只认 node。
function runExe(exe, args, extraEnv) {
  return new Promise((resolve) => {
    const child = spawn(exe, args, {
      cwd: ROOT,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: extraEnv ? Object.assign({}, process.env, extraEnv) : process.env,
    })
    let out = ''
    // 以前没有超时：子进程一挂（等文件锁、python import 卡住），HTTP 请求就永久悬挂，
    // 只能重启整个 harness 才能恢复。
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      resolve({ ok: false, output: '超时（10s）：' + exe, code: null, timedOut: true })
    }, 10000)
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { out += chunk })
    child.on('error', (error) => { clearTimeout(timer); resolve({ ok: false, output: String((error && error.message) || error), code: null }) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, output: out.trim(), code }) })
  })
}

// python 路径不硬编码：先问 rt.mjs（本机部署里有它，知道这台机器上 python 在哪），
// 问不到就自己探 —— rt.mjs 不进包（它硬编码了本机 ~/.dsh 路径，对别人没用），
// 所以「单点缺失 = 整个检索功能死亡」这件事不能再有。
let pythonPath = null
let pythonProbeNote = null
async function getPython() {
  if (pythonPath) return pythonPath
  try {
    const r = await runNode(path.join(ROOT, 'tools', 'rt.mjs'), [])
    const j = JSON.parse(r.output)
    const candidate = j && j.python ? String(j.python) : ''
    if (candidate && !candidate.startsWith('(') && fs.existsSync(candidate)) pythonPath = candidate
  } catch { /* rt.mjs 不存在或输出不是 JSON：走下面的降级探测 */ }
  if (pythonPath) return pythonPath

  // 降级：直接找解释器，并用 `import jieba` 确认它真能用。
  // 顺序上先试 PATH，再试 DSH 自己的运行时目录 —— DSH 的 python 通常不在 PATH 里，
  // 而 plugin 本身就跑在 DSH 下，所以这条最可能命中（mem-index.py 里也有同样的兜底）。
  const candidates = []
  if (process.platform === 'win32') candidates.push('python', 'py', 'python3')
  else candidates.push('python3', 'python')
  try {
    const home = process.env.USERPROFILE || process.env.HOME || ''
    const rtRoot = path.join(home, '.dsh', 'dsh-runtimes')
    const found = fs.readdirSync(rtRoot)
      .filter((n) => !n.endsWith('.previous'))
      .sort()
      .reverse()
      .map((n) => path.join(rtRoot, n, 'dependencies', 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3'))
      .filter((p) => fs.existsSync(p))
    candidates.push(...found)
  } catch { /* 没有 dsh-runtimes 就只试 PATH */ }

  const probeEnv = { PYTHONIOENCODING: 'utf-8', PYTHONPATH: path.join(ROOT, 'tools', 'pylibs') }
  for (const exe of candidates) {
    const probe = await runExe(exe, ['-c', 'import jieba'], probeEnv)
    if (probe.ok) {
      pythonPath = exe
      pythonProbeNote = 'rt.mjs 没探到，降级用 ' + exe
      return pythonPath
    }
  }
  pythonProbeNote = '找了一圈没有能 import jieba 的 python（试过：' + candidates.join(' / ') + '）'
  return null
}

async function recallQuery(q, k) {
  const py = await getPython()
  if (!py) return { ok: false, error: '检索需要一个能 import jieba 的 python：' + (pythonProbeNote || '') }
  const r = await runExe(py, [path.join(ROOT, 'tools', 'mem-index.py'), 'recall', q, '--k', String(k)], {
    PYTHONIOENCODING: 'utf-8',
    PYTHONPATH: path.join(ROOT, 'tools', 'pylibs'),
  })
  if (!r.ok && !r.output) return { ok: false, error: '索引查询失败（exit ' + r.code + '）' }
  try {
    const rows = JSON.parse(r.output)
    return { ok: true, q, k, rows }
  } catch (error) {
    // 别再原样回显整段输出：python traceback 里带本机绝对路径。
    // 2026-11-24：索引没建 / 0 块时，python 会打一行可执行的提示，直接原样透出来，
    // 不要裹成「没有返回 JSON」——那句话把人引向错误方向。
    const lines = String(r.output).split('\n').map((s) => s.trim()).filter(Boolean)
    const hint = lines.find((l) => /^索引(还没建|是空的|文件在)/.test(l))
    if (hint) return { ok: false, error: hint.slice(0, 200) }
    const lastLine = lines.length ? lines[lines.length - 1] : ''
    return { ok: false, error: '索引查询没有返回 JSON：' + lastLine.slice(0, 160) }
  }
}

async function handleAction(ctx, payload) {
  const action = payload && payload.action
  if (action === 'state') return { ok: true, state: await buildState(ctx) }
  // 未启用：侧栏角标现在由 client 自己解析队列文件（host 改动要重启才生效）。
  // 下次重启 harness 后想省一次请求，把 client 的 tick() 换成这个就行。
  if (action === 'summary') {
    try {
      const parsed = parsePending(await readText(ctx, 'pending'))
      let n = 0
      for (const rec of parsed.rows) if ((rec.status || 'pending') === 'pending') n += 1
      return { ok: true, pending: n }
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) }
    }
  }
  if (action === 'file') return readFileView(ctx, payload.file, Number(payload.from) || 0)
  // 检索：走 mem-index.py recall（BM25 + jieba，带层权重）
  if (action === 'recall') {
    const q = String(payload.q || '').trim()
    if (!q) return { ok: false, error: '缺查询词' }
    const k = Math.min(10, Math.max(1, Number(payload.k) || 5))
    return recallQuery(q, k)
  }
  // 备忘状态：界面只送编号和状态，写法在 tools/memo.mjs（备份 + 原子替换）
  if (action === 'memo-set') {
    const num = Number(payload.num)
    const status = String(payload.status || '✅')
    if (!Number.isInteger(num) || num <= 0) return { ok: false, error: '缺编号' }
    const args = ['set', String(num), '--status', status]
    if (payload.note) args.push('--note', String(payload.note))
    return runNode(MEMO_CLI, args)
  }
  // 2026-12-09：decay 自检（只读）。口径与写入闸同一把尺子，计算放后端，UI 只负责渲染。
  // 为什么不在 client 算：client 那套是 bigram + 0.45/0.62，和 dupcheck 的三字组不是一把尺子。
  if (action === 'decay-audit') {
    const min = Math.min(0.95, Math.max(0.3, Number(payload.min) || 0.55))
    const r = await runExe(process.execPath, [DECAY_AUDIT, '--min', String(min), '--json'], { ANIMA_DATA: ROOT })
    if (!r.ok) return { ok: false, error: String(r.output || '自检脚本没跑通').slice(0, 200) }
    try {
      return Object.assign({ ok: true }, JSON.parse(r.output))
    } catch (e) {
      return { ok: false, error: '自检输出不是 JSON：' + String(r.output).slice(0, 160) }
    }
  }
  // 2026-12-09：自检的处置键——drop / restore / 标归档原因，理由必填，写入仍走 memctl（留档 + 审计）。
  if (action === 'decay-act') {
    const act = String(payload.act || '')
    const id = String(payload.id || '').trim()
    const why = String(payload.why || '').trim()
    if (!id) return { ok: false, error: '缺 id' }
    if (act === 'drop' || act === 'restore') {
      if (!why) return { ok: false, error: '必须给理由（会记进 field-log / dropped.jsonl）' }
      return runNode(MEMCTL, [act, id, '--why', why])
    }
    if (act === 'mark-expired' || act === 'mark-moved') {
      const to = String(payload.to || '').trim()
      const args = ['mark', id, '--reason', act === 'mark-expired' ? 'expired' : 'moved']
      if (to) args.push('--to', to)
      if (why) args.push('--why', why)
      // 2026-12-09：标 moved 就是「已归位」，按规矩 decay 不留影子 —— 一步退场，
      // 否则标完还挂在 decay 里（实测残留了 11 条）。
      if (act === 'mark-moved') args.push('--drop')
      return runNode(MEMCTL, args)
    }
    if (act === 'archive') {
      if (!why) return { ok: false, error: '必须给理由' }
      return runNode(MEMCTL, ['archive', id, '--why', why])
    }
    if (act === 'flag-wrong') {
      return runNode(MEMCTL, ['flag', id, '--wrong', '--why', why || '审阅台标记写错'])
    }
    if (act === 'flag-superseded') {
      const by = String(payload.to || '').trim()
      if (!by) return { ok: false, error: '要给被谁取代（新条目 id）' }
      return runNode(MEMCTL, ['flag', id, '--superseded-by', by, '--why', why || '审阅台标记失效'])
    }
    return { ok: false, error: '只放行 drop / restore / archive / flag-wrong / flag-superseded / mark-*' }
  }
  // 2026-12-09：文件 vs 文件的重复，界面只记「留哪一边」。
  // 为什么不直接改文件：主文件（facts/self/voices/role）是长期层，改它要过审阅，
  // 这一步只落决定，真正删/合并由我按这份记录做。
  if (action === 'dup-decide') {
    const keep = payload.keep === 'b' ? 'b' : 'a'
    const a = payload.a || {}
    const b = payload.b || {}
    if (!a.file || !b.file) return { ok: false, error: '缺两边的文件与行号' }
    const file = path.join(ROOT, 'memory', 'dup-decisions.jsonl')
    const rec = { at: new Date().toISOString(), keep, a, b, score: Number(payload.score) || null }
    try {
      fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8')
      return { ok: true, output: `已记：留 ${keep === 'a' ? a.file + ':' + a.line : b.file + ':' + b.line}` }
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) }
    }
  }
  // 2026-12-09：知识库页——拿当前文件跟最近一次备份比对，只回差异行。
  // 文件清单集中在 KB_FILES，加新文件就往数组里塞一行（docs/*.md 自动带上）。
  if (action === 'kb-diff') {
    const backupRoot = path.join(ROOT, 'backup')
    let base = null
    try {
      const days = fs.readdirSync(backupRoot).filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n)).sort()
      base = days.length ? days[days.length - 1] : null
    } catch {}
    if (!base) {
      // 没有备份也把文件列出来——这一页同时是「这几个文件的查看器」，不能因为没基线就空着
      const rels0 = KB_FILES.slice()
      try {
        for (const n of fs.readdirSync(path.join(ROOT, 'docs'))) if (n.endsWith('.md')) rels0.push('docs/' + n)
      } catch {}
      const only = []
      for (const rel of rels0) {
        if (!fs.existsSync(path.join(ROOT, rel))) continue
        only.push({ path: rel, added: 0, removed: 0, lines: [], inBackup: false })
      }
      only.sort((a, b) => a.path.localeCompare(b.path))
      return { ok: true, base: null, files: only, missing: [] }
    }
    const rels = KB_FILES.slice()
    try {
      for (const n of fs.readdirSync(path.join(ROOT, 'docs'))) if (n.endsWith('.md')) rels.push('docs/' + n)
    } catch {}
    const diffLines = (aText, bText, cap) => {
      const a = aText.split('\n'), b = bText.split('\n')
      const n = a.length, m = b.length
      if (n * m > 4_000_000) {          // 太大的文件不做 LCS，直接报「太大」
        return { lines: [], added: 0, removed: 0, tooBig: true }
      }
      const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
      for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
      }
      const out = []
      let i = 0, j = 0, added = 0, removed = 0
      while (i < n && j < m) {
        if (a[i] === b[j]) { i++; j++; continue }
        if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ t: '-', s: a[i] }); removed++; i++ } else { out.push({ t: '+', s: b[j] }); added++; j++ }
        if (out.length >= cap + 1) break
      }
      while (i < n && out.length <= cap) { out.push({ t: '-', s: a[i++] }); removed++ }
      while (j < m && out.length <= cap) { out.push({ t: '+', s: b[j++] }); added++ }
      return { lines: out.slice(0, cap), added, removed, truncated: out.length > cap }
    }
    const files = []
    const missing = []
    for (const rel of rels) {
      const cur = path.join(ROOT, rel)
      const old = path.join(backupRoot, base, rel)
      if (!fs.existsSync(cur)) continue
      // 文件清单要常驻：没进备份的也列出来（只是没有差异基线），
      // 这样这一页既能看「变了什么」，也能当这几个文件的随手查看器。
      if (!fs.existsSync(old)) {
        missing.push(rel)
        files.push({ path: rel, added: 0, removed: 0, lines: [], inBackup: false })
        continue
      }
      let aText = ''
      try { aText = fs.readFileSync(old, 'utf8') } catch {}
      const bText = fs.readFileSync(cur, 'utf8')
      const d = diffLines(aText, bText, 400)
      files.push({ path: rel, inBackup: true, ...d })
    }
    files.sort((x, y) => (y.added + y.removed) - (x.added + x.removed) || x.path.localeCompare(y.path))
    return { ok: true, base, files, missing }
  }

  // 2026-12-09：知识库页的全文查看。只放行 KB_FILES 与 docs/*.md，别让它变成任意文件读取接口。
  if (action === 'kb-file') {
    const rel = String(payload.path || '').replace(/\\/g, '/')
    const allowed = KB_FILES.indexOf(rel) >= 0 ||
      (/^docs\/[A-Za-z0-9._-]+\.md$/.test(rel) && !rel.includes('..'))
    if (!allowed) return { ok: false, error: '不在知识库清单里：' + rel }
    const abs = path.join(ROOT, rel)
    try {
      const text = fs.readFileSync(abs, 'utf8')
      return { ok: true, path: rel, text: text.length > 400_000 ? text.slice(0, 400_000) + '\n…（超长截断）' : text }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) }
    }
  }
  // 手工改 imp 的审计流水（倒序，最新在前）
  if (action === 'imp-log') {
    try {
      if (!fs.existsSync(IMPLOG)) return { ok: true, rows: [] }
      const rows = fs.readFileSync(IMPLOG, 'utf8')
        .split('\n').filter((l) => l.trim())
        .slice(-40)
        .map((l) => { try { return JSON.parse(l) } catch { return null } })
        .filter(Boolean)
        .reverse()
      return { ok: true, rows }
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) }
    }
  }
  // 手工改 imp：界面只负责把 id 和值送过来，写入和审计都在 memctl 里做
  if (action === 'imp-set') {
    if (!payload.id) return { ok: false, error: '缺 id' }
    const imp = Number(payload.imp)
    if (!Number.isInteger(imp) || imp < 1 || imp > 5) return { ok: false, error: 'imp 只能是 1-5' }
    const args = ['imp', String(payload.id), '--imp', String(imp)]
    if (payload.why) args.push('--why', String(payload.why))
    const result = await runNode(MEMCTL, args)
    return Object.assign(result, { at: new Date().toISOString() })
  }
  // 纪律页：既回文件正文，也回「系统提示组装时实际拿到的正文」——后者才是真相
  if (action === 'rules') {
    const text = readRulesText()
    let assembled = null
    let assembledError = null
    try {
      const asm = await ctx.systemPrompt.assemble({})
      const hit = (asm.sections || []).filter((s) => s.name === RULES_SECTION)[0]
      assembled = hit ? hit.text : ''
    } catch (error) {
      assembledError = String((error && error.message) || error)
    }
    return {
      ok: true,
      path: RULES,
      chars: text.length,
      text: text,
      state: rulesState,
      mtime: rulesMtime(),
      assembled: assembled,
      assembledChars: assembled == null ? null : assembled.length,
      assembledError: assembledError,
    }
  }
  // 写纪律：这是「配置」不是「数据」—— 只有一个编辑器 + 我，没有别的写入者，
  // 所以允许从界面直接写；但仍要备份 + 原文校验 + 原子替换。
  if (action === 'rules-save') return saveRules(payload)
  if (action === 'snapshots') return listSnapshots(ctx)
  if (action === 'snapshot') return readSnapshot(ctx, payload.name)
  if (action === 'accept') {
    if (!payload.id) return { ok: false, error: '缺 id' }
    // --by owner：CLI 现在要求说明"谁在收"。界面上的点击 = 他本人。
    const args = ['accept', String(payload.id), '--by', 'owner']
    if (payload.imp != null) args.push('--imp', String(payload.imp))
    const result = await runCli(args)
    return Object.assign(result, { at: new Date().toISOString() })
  }
  if (action === 'reject') {
    if (!payload.id) return { ok: false, error: '缺 id' }
    const reason = String(payload.reason || '界面里扔掉').slice(0, 200)
    const result = await runCli(['reject', String(payload.id), '--reason', reason, '--by', 'owner'])
    return Object.assign(result, { at: new Date().toISOString() })
  }
  // 收进长期：插小节 + memctl 留档 + 标 accepted 全在 CLI 里做，失败会回滚文件
  if (action === 'route') {
    if (!payload.id) return { ok: false, error: '缺 id' }
    if (!payload.to) return { ok: false, error: '缺去处（facts / self / voices）' }
    const args = ['accept', String(payload.id), '--to', String(payload.to), '--by', 'owner']
    if (payload.imp != null) args.push('--imp', String(payload.imp))
    if (payload.section) args.push('--section', String(payload.section))
    if (payload.wording) args.push('--wording', String(payload.wording))
    const result = await runCli(args)
    return Object.assign(result, { at: new Date().toISOString() })
  }
  return { ok: false, error: 'unknown action: ' + String(action) }
}

// 请求体上限 1 MB。以前是无限累积字符串，同机任意进程发 20 MB 就能把宿主进程内存顶高。
const MAX_BODY = 1024 * 1024
function readBody(req) {
  return new Promise((resolve) => {
    let data = ''
    let aborted = false
    req.on('data', (chunk) => {
      if (aborted) return
      data += chunk
      if (data.length > MAX_BODY) {
        aborted = true
        try { req.destroy() } catch {}
        resolve({ __tooLarge: true })
      }
    })
    req.on('end', () => {
      if (aborted) return
      try {
        resolve(data ? JSON.parse(data) : {})
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

// ── 本地 API 的边界 ───────────────────────────────────────
// 2026-11-14：以前任何方法都能调任意 action，且不校验 Origin/Host。
// CORS 只挡「读响应」，不挡「请求发出」——一个 <img src="http://127.0.0.1:PORT/...?action=rules-save">
// 就能改写 rules.md，而 rules 每轮注入系统提示，等于持久化提示注入。
// 现在三道闸：Host 必须是回环（防 DNS rebinding）、Origin 必须是回环、写操作只收 POST+JSON。
const READ_ACTIONS = new Set(['state', 'summary', 'file', 'recall', 'rules', 'snapshots', 'snapshot', 'imp-log'])
const EXTRA_ORIGINS = String(process.env.ANIMA_TRUSTED_ORIGINS || '')
  .split(',').map((s) => s.trim()).filter(Boolean)

function hostIsLoopback(value) {
  if (!value) return null
  try {
    const h = new URL('http://' + value).hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return h === '127.0.0.1' || h === 'localhost' || h === '::1'
  } catch {
    return false
  }
}

function originAllowed(origin) {
  if (!origin) return true            // 同源 GET 不带 Origin；浏览器跨源请求一定带
  if (EXTRA_ORIGINS.includes(origin)) return true
  try {
    const u = new URL(origin)
    const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return h === '127.0.0.1' || h === 'localhost' || h === '::1'
  } catch {
    return false
  }
}

export function apply(ctx) {
  // raw 捕获：session 事件提交后立即追加；不依赖上下文压缩。
  if (RAW_ENABLED) {
    rawLoadSeen()
    ctx.on('session/event', rawHandle)
  }

  // 人格 section 是 opt-in：默认关，避免和本机已有 personaPrefix 重复。
  // 关掉时 persona.md 只用于「人格」页展示；打开后文件驱动，不改系统提示配置。
  if (PERSONA_ENABLED) {
    ctx.effect(
      () => ctx.systemPrompt.section({
        name: PERSONA_SECTION,
        order: 100,
        text: () => readPersonaText(),
      }),
      'anima-fovenda: persona section',
    )
  }

  // 纪律块：注册成系统提示里的一段，正文是函数 → 每次组装都重新读盘。
  // 这就是「改 rules.md 下一条消息就生效」的实现方式；空文件时返回空字符串（不占位）。
  ctx.effect(
    () => ctx.systemPrompt.section({
      name: RULES_SECTION,
      order: 900,
      text: () => readRulesText(),
    }),
    'anima-fovenda: rules section',
  )

  // 情节块：**不做**（2026-11-29 定）。
  // 试过「按场次/按轮次注入 decay」，但那笔成本会随会话数**线性复计**——开 10 个会话就付 10 份。
  // 而且每注入一次就把旧条目刷成「常驻」，正是要防的污染。
  // 所以 decay 只在需要时由 agent 主动拉（`memctl inject --budget 1600`），或按需 recall。
  // 早先的实现留在 CHANGELOG 0.2.9 里作为记录；这里不再注册 section。

  ctx.inject(['webServer'], (child) => {
    child.effect(
      () => child.webServer.register({
        kind: 'exact',
        path: '/anima-fovenda/api',
        handler: async (req, res) => {
          const sendJson = (obj, status) => {
            res.writeHead(status || 200, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            })
            res.end(JSON.stringify(obj))
          }
          try {
            const headers = req.headers || {}
            if (headers.host && hostIsLoopback(headers.host) === false) {
              sendJson({ ok: false, error: '拒绝：Host 不是本机回环（防 DNS rebinding）' }, 403)
              return
            }
            if (!originAllowed(headers.origin)) {
              sendJson({ ok: false, error: '拒绝：Origin 不是本机回环' }, 403)
              return
            }

            const isPost = req.method === 'POST'
            let payload
            if (isPost) {
              // 跨源 <form> 发不出 application/json（会先触发预检，而这里不给 CORS 头）。
              // 所以「必须是 JSON」这一条本身就挡住了一整类 CSRF，不只是格式校验。
              const ct = String(headers['content-type'] || '').toLowerCase()
              if (!ct.includes('application/json')) {
                sendJson({ ok: false, error: '写接口只接受 application/json' }, 415)
                return
              }
              payload = await readBody(req)
              if (payload && payload.__tooLarge) {
                sendJson({ ok: false, error: '请求体超过 1 MB' }, 413)
                return
              }
            } else {
              const url = new URL(req.url || '/api', 'http://localhost')
              payload = Object.fromEntries(url.searchParams.entries())
            }

            const action = String((payload && payload.action) || '')
            // 写操作一律要求 POST：GET 带副作用意味着 <img>/<link> 就能触发
            if (!isPost && !READ_ACTIONS.has(action)) {
              sendJson({
                ok: false,
                error: '写操作只接受 POST；GET 仅限 ' + [...READ_ACTIONS].join(' / '),
              }, 405)
              return
            }

            sendJson(await handleAction(ctx, payload))
          } catch (error) {
            sendJson({ ok: false, error: String((error && error.message) || error) })
          }
        },
      }),
      'anima-fovenda: http api',
    )
  })
}
