#!/usr/bin/env node
// init.mjs —— 在一个空目录里建出合法的数据树
//
// 用途：第三方 git clone 之后，一条命令就有个能跑的空系统；
// 或者你自己想在别处开一个干净的实验环境。
//
// 用法：
//   node tools/init.mjs <目标目录>          # 建数据树
//   node tools/init.mjs <目标目录> --force  # 目录非空也照建（不覆盖已有文件）
//
// 只创建，不删除、不覆盖任何已存在的文件。
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const target = args.find((a) => !a.startsWith('--'))
const force = args.includes('--force')

if (!target) {
  console.error('用法: node tools/init.mjs <目标目录> [--force]')
  process.exit(1)
}

const ROOT = path.resolve(target)
if (fs.existsSync(ROOT) && fs.readdirSync(ROOT).length && !force) {
  console.error('目录非空：' + ROOT + '（加 --force 才继续，仍然不覆盖已有文件）')
  process.exit(1)
}

let created = 0
let skipped = 0

function ensureDir(p) {
  if (fs.existsSync(p)) { skipped += 1; return }
  fs.mkdirSync(p, { recursive: true })
  created += 1
}

function seed(p, content) {
  if (fs.existsSync(p)) { skipped += 1; return }
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content, 'utf8')
  created += 1
}

const DIRS = [
  'identity',
  'memory',
  'memory/self',
  'memory/persona.snapshots',
  'memory/index',
  'memory/daily',
  'memory/timeline',
  'memory/handoff',
  'memory/.pre-route',
  'backup',
  'tools',
]

const FILES = {
  // 身份层也由 init 生成，包里不再带 0 字节模板（2026-11-25）
  // 每份模板开头几行是「这里只放什么 / 别放什么」——新装的人拿到空文件也知道怎么写（2026-11-29）
  'identity/persona.md': `<!--
  persona.md —— 我是谁、什么语气。

  只写「我是谁」：身份、说话方式、性格、一贯的边界。
  改「我怎么做 / 什么必须先问」→ 写 identity/rules.md。
  会不会每轮生效取决于部署（personaPrefix / ANIMA_PERSONA_SECTION / 只展示）；进不了系统提示也正常。
-->
`,
  'identity/rules.md': `<!--
  rules.md —— 纪律（每轮注入系统提示，和人格平级但分开）。

  只放「会改变下一步怎么做」的硬规则：什么必须先问、什么绝不做、输出什么格式。
  写得像命令，一条一行；建议 600 字以内，超过 1200 字会报「过长」——每轮都在付费。
  判据：改的是「我怎么做」→ 这里；改的是「我是谁」→ persona.md；描述性的东西 → memory/ops.md。

  下面六条是自带的默认条目（2026-12-09 起）：够通用，装上就能用；
  不认同的直接删，别留着当摆设——每轮都在付费。
-->

- 不确定就说不知道，别编。
- 改配置 / 插件 / 定时任务前，先说清改什么、等同意。
- 处理特定项目任务前，必须先主动使用 recall 检索对应的 Ops 文件。
- Ops 是参考不是权威：与 raw 原文或当前代码冲突时，以当前事实为准，并主动告诉用户哪句该更新了。
- 检索只在切入该任务时做一次，别每轮重复。查不到就说没查到，按当前事实处理——别假装查过。
- 项目经验默认只写进该项目的 ops / docs；要写进全局 ops，先问。
`,
  'memory/decay.jsonl': '',
  'memory/full.jsonl': '',
  'memory/pending-facts.jsonl': '',
  'memory/imp-log.jsonl': '',
  'memory/decay-state.json': JSON.stringify({ lastRun: null }, null, 2) + '\n',
  'memory/facts.md': [
    '# 长期记忆（facts）',
    '',
    '> 只收「能对得上账」的事件：有日期、有原话、有具体场景。',
    '> 形容词会被演成表演；事情会被当成记忆。',
    '> 不放运维细节（端口 / token / 路径 / 账号）——这份可能被别的插件直接喂给外部对话。',
    '> 不放过程记录（什么时间改了什么）——那写给 CHANGELOG。',
    '',
    '## 关于用户',
    '',
    '- ',
    '',
    '## 背景与约定',
    '',
    '- ',
    '',
  ].join('\n'),
  'memory/self/self.md': [
    '# 我学到的（self）',
    '',
    '> 写「下次遇到该怎么判断」，不写「发生过什么」——后者归 CHANGELOG。',
    '> 反复犯的同一个错是这里最该有的东西。',
    '',
    '## 一、失败模式',
    '',
    '- ',
    '',
    '## 二、我学到的',
    '',
    '- ',
    '',
  ].join('\n'),
  'memory/self/voices.md': [
    '# 他的原话（voices）',
    '',
    '> 只收原话，不做转述。重复本身是强调。',
    '> 要引用就整句搬；半句搬会走味，也会被误当成规矩。',
    '',
    '## 对我的要求',
    '',
    '| 日期 | 原话 | 情境 |',
    '|---|---|---|',
    '',
  ].join('\n'),
  // 2026-12-09：角色设定表。可选文件，不进系统提示——它只是留档的设定。
  'memory/role.md': [
    '# 角色卡（role）—— 设定表（可选）',
    '',
    '> 这是**设定**，不是人格：随时可加、可删、可改。',
    '> 它**不进系统提示**——运行时生效的是 `identity/persona.md`，这里只是设定留档。',
    '> 只写 persona 没写的细节：外貌、作息、习惯、界限、私下的偏好。',
    '> 别写经历（那是 memory/diary 或 raw）；别写规矩（那是 identity/rules.md）。',
    '',
  ].join('\n'),
  'memory/ops.md': [    '# 运维备忘（ops）',
    '',
    '> 只写本机才成立的事实：路径 / 端口 / 账号 / 权限 / 坑。',
    '> 先 grep 标题定位，只读那一节，别整本读。',
    '> 一条只讲一件事（怎么装 / 坑在哪 / 现在什么状态）；会过期的写日期，并标「动了就更新」。',
    '> 能单独装的东西，装法和坑写在它自己的 README 里，这里只留一句指向。',
    '',
  ].join('\n'),
  // 交接包是目录（2026-11-24 起，一个项目一份）；不再生成单文件 memory/handoff.md
  'memory/handoff/README.md': [
    '# 交接包（handoff）',
    '',
    '> 换新会话时，开场只读这里。',
    '> 一个项目一份：<项目名>.md，例如 anima-fovenda.md。',
    '> 只写「目标 / 现在卡在哪 / 下一步 / 相关文件」，不写过程——历史在 CHANGELOG 和 ops。',
    '',
  ].join('\n'),
  'MEMO.md': [
    '# 备忘（MEMO）',
    '',
    '> 记「还没办完 / 还没想好的事」。不是任务板。',
    '',
    '## A. 等你拍板',
    '',
    '| # | 事项 | 卡在哪 | 状态 |',
    '|---|---|---|---|',
    '',
  ].join('\n'),
  'CHANGELOG.md': [
    '# 系统级改动记录',
    '',
    '> 只收跨模块、或会静默改变每天行为的改动。',
    '> 过程写这里，不进 decay：decay 只装「以后会改变行为」的结论。',
    '',
  ].join('\n'),
}

ensureDir(ROOT)
for (const d of DIRS) ensureDir(path.join(ROOT, d))
for (const [rel, content] of Object.entries(FILES)) seed(path.join(ROOT, rel), content)

console.log('数据树：' + ROOT)
console.log('  新建 ' + created + ' 项 · 跳过 ' + skipped + ' 项（已存在）')
console.log('')
console.log('下一步：')
console.log('  1) 把 tools/ 和 memctl.mjs 复制进来（或让 ANIMA_DATA 指向这里的同时保留代码在原处）')
console.log('  2) 设环境变量让程序用这棵树：')
console.log('       ANIMA_DATA=' + ROOT)
console.log('  3) 自检：node ' + path.join(ROOT, 'tools', 'paths.mjs'))
