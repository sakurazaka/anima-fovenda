// check-package.mjs —— 发布包自洽检查（仓库自用，不进包）
//
// 为什么要有它：0.2.6 把 client.js 的注册 id 写成了 `@local/anima-fovenda`，
// 而 package name 和 bundle id 都是 `anima-fovenda`；客户端加载器按 name 查注册，
// 查不到就报错。本地看不出问题（现役部署本来就该用 @local），只有第三方装上去才会炸。
//
// 用法：node tools/check-package.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const REQUIRED = [
  'package.json',
  'plugin/index.js',
  'plugin/client.js',
  'plugin/cordis.patch.yml',
  'runtime/memctl.mjs',
  'runtime/tools/pending.mjs',
  'runtime/tools/paths.mjs',
  'runtime/tools/mem-index.py',
  'unit-test.mjs',
  'README.md',
  'README.zh-CN.md',
  'CHANGELOG.md',
  'LICENSE',
  'SECURITY.md',
]

// 发布包不该夹带真实数据、机器痕迹或部署方自己的流程。
// 注意：@local/ 不在此列——文档和注释里会拿它举例；真正要防的是「client 注册 id 带 @local」，下面单独判。
//
// 2026-12-06：从两条正则扩成词表，每条带一句 reason。命中时把 reason 一起打出来——
// 否则下一个人只知道「撞了规则」，不知道该不该改、还是该往词表里加。
// 教训：这类内容一旦先进了公开历史，再想清就只能改写历史；所以拦在一次提交之前。
const WORDLIST = [
  [/\bVIRIDIA\b/i, '本机用户名'],
  [/C:\\Users\\/i, '本机绝对路径'],
  [/Documents\\Anima|[A-Z]:\\Anima-Fovenda-(Backup|Video)/i, '部署方的本机目录结构'],
  [/父亲大人|椎緒音/, '私人称呼 / 角色名'],
  [/看片|弹幕|番剧/, '部署方的站内流程'],
  [/\bbili\b|B站/i, '部署方的站内流程'],
  [/inject\s*流程/, '部署方自己的自动化流程'],
  [/母本|发布副本/, '部署方的双副本约定'],
  [/\b(22:00|20:00|23:00)\b/, '部署方的定时任务时刻'],
  [/#\d+\s*(召回|收口|本体|验收)/, '内部台账编号'],
]
const FORBIDDEN = WORDLIST.map(([rx]) => rx)
const TEXT_EXT = new Set(['.md', '.js', '.mjs', '.json', '.yml', '.yaml', '.html', '.svg'])

let fail = 0
const ok = (cond, label, extra = '') => {
  console.log((cond ? '✓ ' : '✗ ') + label + (cond ? '' : '  ← ' + extra))
  if (!cond) fail += 1
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const pluginPkg = JSON.parse(fs.readFileSync(path.join(root, 'plugin/package.json'), 'utf8'))
const client = fs.readFileSync(path.join(root, 'plugin/client.js'), 'utf8')
const patch = fs.readFileSync(path.join(root, 'plugin/cordis.patch.yml'), 'utf8')

const clientId = (client.match(/__ModuleLoader__\.load\(\{[\s\S]{0,300}?id:\s*'([^']+)'/) || [])[1]
const bundleId = (patch.match(/-\s*id:\s*(\S+)/) || [])[1]

ok(pkg.name && !pkg.name.startsWith('@local/'), '包名不带 @local/ 前缀', pkg.name)
ok(pkg.name === pluginPkg.name, '两个 package.json 的 name 一致', `${pkg.name} / ${pluginPkg.name}`)
ok(clientId === pkg.name, 'client.js 注册 id == package name', `client=${clientId} name=${pkg.name}`)
ok(bundleId === pkg.name, 'cordis bundle id == package name', `bundle=${bundleId} name=${pkg.name}`)
ok(!String(clientId || '').startsWith('@local/'), '发布客户端不能用 @local/ 前缀', String(clientId))

for (const f of REQUIRED) ok(fs.existsSync(path.join(root, f)), '存在：' + f)

// 机器痕迹扫描（跳过仓库自用的 tools/、.github/、.git/）
const skip = new Set(['.git', '.github', 'node_modules', 'tools'])
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
  const p = path.join(dir, d.name)
  if (d.isDirectory()) return skip.has(d.name) ? [] : walk(p)
  return [p]
})
const files = walk(root)
let hits = 0
for (const f of files) {
  if (!TEXT_EXT.has(path.extname(f).toLowerCase())) continue
  if (path.basename(f) === 'LICENSE') continue        // 许可证正文有 LIABILITY 之类的词，不扫
  const lines = fs.readFileSync(f, 'utf8').split('\n')
  lines.forEach((line, i) => {
    for (const [rx, why] of WORDLIST) {
      if (!rx.test(line)) continue
      hits += 1
      if (hits <= 12) {
        ok(false, path.relative(root, f) + ':' + (i + 1) + ' 命中「' + why + '」', line.trim().slice(0, 80))
      }
    }
  })
}
if (!hits) ok(true, '无本机痕迹 / 内部流程描述（扫描 ' + files.length + ' 个文件，' + WORDLIST.length + ' 条词表）')
else if (hits > 12) ok(false, '还有 ' + (hits - 12) + ' 处命中未列出')

// 打包时不该带上的东西
for (const dir of ['node_modules', 'data', 'memory']) {
  ok(!fs.existsSync(path.join(root, dir)), '不应存在：' + dir)
}

console.log(fail ? `\n${fail} 项失败` : '\n全部通过')
process.exit(fail ? 1 : 0)
