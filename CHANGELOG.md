# Changelog

## 0.2.14 — 2026-12-10

**Update**

- **疑似矛盾检测**：`decay-audit` 加第四类。重复是「一句话写了两遍」，矛盾是「两句相反的话一起躺在热层里」——后者更危险，因为检索按词面命中，两条都会被拉出来。
  - 判据：主体重合 ≥0.35 **且**（极性相反 / 数字不同 / 日期不同）才报；只出候选，**不给自动动作**。
  - 面板单列一块，橙色边框标出判据，下面是两边原文和处置键。
- **待审堆积提醒**：`memctl heat` 每晚写的盘点头部多一行「待审 N 条 · 最旧 X 天」，≥10 条或最旧 ≥14 天时加 ⚠。放在每天必读的位置，不指望人主动去看队列。
- **超期自动扔掉**：`pending.mjs expire [--days 30] [--dry]`——超期没处理的候选改成 `rejected`，**留档不删**；`reason` 写清「超期自动扔掉（N 天没人看）」，`decidedBy` 记 `system:expire`，动手前先备份队列。想找回随时按 id 查。

**Fix**

- 极性判断：`不用` 里含 `用`，两侧会被同时判成肯定，反义对检测不出来——改成先剥掉否定词再判肯定。

## 0.2.13 — 2026-12-09

**Update**

- **写入闸**：新增 `tools/dupcheck.mjs`。`memctl add`、`pending add`、`pending accept` 收条目时会拿正文与主文件（facts / self / voices / ops / rules / persona）逐条比对，≥75% 拒收（`--force` 可过），55–75% 只告警。防的是「同一段内容在两处各存一份」。
- **归档原因**：`memctl mark <id> --reason expired|moved [--to 文件] [--drop]`。归档条目现在带 `archivedReason` / `movedTo`，`recall` 命中时直接说「已过期，别当依据」/「已归位到 X」。`moved` 标完即退场（`--drop`），decay 里不留已归位影子。
  - 联动提示：命中的原话若与某条已归档记忆高度重合，该条原话上也会标「相关记忆 #id 已过期，这条原话可能同样不作数」——警告跟着证据走，不改排序。
- **续命改成 `memctl touch`**：`clarity` 重置 1.0、`lastUsed` 记现在，归档年龄从最后一次「真的被用」起算，每个条目每天最多一次。注入与检索都不写它。
- **审阅台**：条目可归档 / 标记错误（`flag`）/ 标记失效（`supersededBy`）/ 退场 / 复活；衰减层拆成「活跃」「归档」两张表，归档默认折叠、按需加载。
- **自检**：新增 `tools/decay-audit.mjs`，扫「条目 vs 主文件」「活跃之间撞车」「归档缺原因」三类候选，面板里给出两边原文和处置按钮；每日维护任务里按阈值触发。
- **知识库页**：记忆页新增第三个 tab。拿 `ops` / `role` / `facts` / `self` / `voices` / `docs/*.md` 与最近一次备份逐行比对，只显示差异行（滚动窗口，最多 400 行）。文件清单集中在 `index.js` 的 `KB_FILES`，加文件改一处即可，`docs/*.md` 自动带上。
- **`init.mjs`**：生成的 `rules.md` 自带六条默认纪律：不确定就说不编 / 改配置前先问 / 做项目任务前先 recall 对应 ops / ops 是参考不是权威（冲突以当前事实为准并提示更新）/ 检索只在切入时做一次、查不到就说没查到 / 项目经验默认只写进该项目。装上即生效，可删。
- **README**：首次安装新增「6. 定备份策略」——不备份 / 手动 / 挂进已有定时任务，三选一。
- **`init.mjs`**：生成 `memory/role.md`（可选的角色设定表，不进系统提示）。
- `pending add` 现在必须给 `--suggest`（建议去向），不给直接退出 1。

**Fix**

- **按日期检索**：结论层排在取样窗口外时折叠不生效。取样放宽到 3k 再折叠、最后收回 k。
- **待审卡片不显示「建议去向」和来源通道**：host 侧构造条目时字段白名单把它们丢掉了。
- **索引**：`facts.md`、`role.md` 进索引；`decay.jsonl` 支持 `noIndex` 行。
- **`check-open`**：新增两项——`role_aligned`（`role.md` 与 `persona.md` 的年龄 / 称呼 / 自称必须一致）与 `ops_paths`（`ops.md` 里写死的绝对路径逐个 stat，模板占位跳过；搬目录 / 改名 / 卸载后它会自己报警）。10 项变 12 项。
- **检索排序**：只给日期、没有其它词时，结果按「台账 → 原话 → 结论」分层，避免某类来源占满。

## 0.2.12 — 2026-12-06

**Update**

- 待审条目与召回结果都带 `channel`（`owner` / `agent` / `qq` / `web`）：标明这句话是谁给的。它是标签，不做过滤；旧数据没有这个字段时回落到所在层名。
- `pending.mjs add` 的输出补一句提示：只在特定场景成立的内容不进待审队列，直接写对应的项目文档。
- `SECURITY.md` 补 0.2.11 之后新增的接口表面与信任边界（`noIndex` 标记、`channel` 字段、指针 `target` 的存在性检查）。

**Fix**

- 按日期检索：查询里的日期（`2026-10-28`、`10月28日`、`2026年10月28日`）在分词前还原成日期短语参与匹配。此前日期会被拆成若干数字再用 OR 连接，返回结果与日期无关。
- 只给日期、不带其它词时，结果按来源限制条数，避免单一来源占满；查询其它日期时不再补扫当天会话。
- 相对日期替换后补空格，避免日期与后面的文字粘连。
- `test-recall.py` 增加按日期检索的断言。

## 0.2.11 — 2026-11-30

把「进不进热层」从 `kind` 里拆出来。

- **新增条目字段 `inject`**：`true` 强制进热层、`false` 强制不进、不设则按 `kind` 的默认口径（`relation` / `preference`）。`pin` 仍然始终在场。
- `memctl set <id> --inject | --no-inject | --inject-clear`。
- **为什么**：0.2.10 用 `kind` 兼作注入开关，想让一条 `decision` 常在就只能把它改成 `relation`——分类被污染，而且事后查不出谁改的。
- **新增审计**：改 `kind` / `tag` / `collapsed` / `pointerFor` / `inject` 都会写一行 `memory/field-log.jsonl`（at / id / changes）。
- `test-rules.mjs` 补 6 条断言：默认不进 / inject 覆盖 kind / inject 压过 kind / 默认进 / pin 始终在 / 审计留痕。
- **指针加了去向**：`target`（`文件#节`）+ `verifiedAt`，命令 `memctl set <id> --target … --verified`。
  `check-open` 新增 `pointer_target`：指针没写 target、或目标文件不存在（**指针漂移**）就报。
- **heat 头部报一行「未办：MEMO N 条」**：未决事项本来就住在 `MEMO.md`，这里只报数、不展开。
- `ARCHITECTURE` 补 §7.6：一条记忆要到场只有四种路——显式、隐式（recall 命中）、异常（check-open 报）、回退（全文搜→问人）。外部通道自带的要求不必再抄进每轮纪律。

**检索**

- **相对日期先翻成实日期**：「昨天 / 前天 / 今天」在查询里没有任何可检索的词，现在先换成 `YYYY-MM-DD` 再查。
- **补扫不再抢主结果位**：索引比 raw 旧时补扫的「最近 raw」以前拼在最前面再截断，结果今天的对话把历史命中全挤掉；现在只填空位、最多 2 条。
- **`handoff/` 与 `timeline/` 进索引**：此前这两类文件 0 块，等于写下来也搜不到。
- **`raw` 行支持 `noIndex: true`**：带这个标记的行会落盘、但不建索引、也不进补扫——适用于「只该留档、不该被检索」的通道。

**待审**

- **`pending.mjs add --suggest`**：投料时给出建议去向（`facts / self / voices / decay / rules / ops`）和一句理由，收的人不用再猜该去哪。
  `pending.mjs suggest <id> --to … --why …` 可以给已排队的条目补建议；审阅台卡片和 `list` 都会显示。不给仍然能入队，只会打一行提示。

## 0.2.10 — 2026-11-29

这一版改的是「热层能不能真的起作用」：入口加闸、注入按类型分流、热层改成每晚一份快照，另外修了一个会让检索结果完全错位的坏索引。

**准入闸：`add` 不再收流水**

- `kind` 只收 `decision / promise / preference / correction / relation / fact / inference`；`event` 直接拒（退出码 1），提示「过程记录写 CHANGELOG」。
- `pending accept` 的类型映射跟着改（承诺→promise、偏好→preference、事实→fact、推断→inference），并新增 `--tag` / `--pointer` 透传。
- 正文以日期开头的只告警不拦——合法的日期引用不该被挡。

**注入按 kind 分流**

- `inject` / `heat` 默认**只出 `relation` / `preference`**，外加所有 `pin`；`fact` / `decision` / `promise` / `correction` 不进注入，要全量得显式 `--all` 或 `--kinds a,b`。
- 为什么：热层是「关系与偏好」这一层，操作规程本该住进 `memory/ops.md`。两者混在一起时，运维条目会把真正的记忆挤出上下文，注入变成在念手册。
- **代价要认**：`kind` 由此兼任「会不会被看见」的开关。一条重要的 `decision` 想每晚在场，只能改 `kind`（改语义）或加 `pin`（稀缺名额，上限 10）。
- 建议：操作规程写进 `ops.md`；确实需要每晚在场的少数几条用 `memctl pin`。

**热层快照：`heat`**

- 新增 `memctl heat [--budget N] [--out 路径]`；`decay` 每晚写完顺手重写 `memory/handoff/heat.md`。
- 口径是「一晚生成一份文件，会话开场读」：不每轮注入（每轮付费），也不每会话拉（成本随会话数线性复计）。
- `heat` 是给人看的一眼快照，不参与任何自动注入。
- `shortFor` 先剥掉「2026-11-01 |」这类日期前缀再截断——否则钩子的 20 字预算全花在日期上，只剩「有这么一天」。`condense --fix` 可以重算已有的坏钩子（只写 `short`，正文一个字不动）。

**指针化终于能落地**

- 新增 `memctl set <id> --kind/--tag/--collapsed/--pointer`（只动这四个字段，正文和 clarity 不给改）；`add` 支持 `--tag` / `--pointer`。
- 机制（`collapsed` 由同 tag 的 `pointerFor` 代表）此前没有任何命令能写这些字段，所以真实数据上一直是 0。现在可用：同主题的细条目折起来，热层只留一条「去哪补」的指针。
- 指针正文建议 ≤105 字：路径 / 这份文档管什么 / 什么时候去读。抄参数就变成第二份笔记。

**检索：修一个会让结果完全错位的坏索引**

- **FTS 倒排和 `chunks` 会错位。** `chunks.id` 是 `INTEGER PRIMARY KEY`（没有 AUTOINCREMENT），删掉末尾行后新插入**复用同一个 id**；而 `build()` 删 FTS 时只删了 `doc/raw`、漏了 `decay`。于是新条目顶着旧 id，倒排里挂的是**别人的词表**。
  表现是「检索一本正经地返回完全不相关的条目」，看着像排序算法差，实际是数据坏了。修法：删 FTS 时带上 `decay`，并在 build 结束前整表 `rebuild`。
- `recall` 输出多一个 `id` 字段，方便把结果和库里的行对上。
- **`docs/*.md` 全收进索引**：以前只索引 `docs/MEMORY-PLAN.md`，其余文档搜不到。

**`check-open` 加三条机械检查**

- `decay_event_ratio`：热层（`imp≥3` 的活跃条目）里 `event` 占比 > 30% 就报——`imp≤2` 只是在排队等归档，拿它算会一直红。
- `decay_date_headed`：`imp≥3` 且 `kind=event` 的条目里，正文或钩子以日期开头就报（结论类带日期是合法的，不该为变绿去改正文）。
- `tag_needs_pointer`：同 tag 活跃条目 > 6 且没有同 tag 的 `pointerFor` 指针就报。

**`client.js`：衰减层看得见钩子**

- 内容列改显示 `short`（注入时真正吃到的那一行），点一下展开全文；「距归档」下方加钩子字数列。
- 徽标：`流水`（event）、`pin`、`#tag`、`折叠`、`指针 → tag`。审阅口径和注入口径从此是同一套。

**测试**

- `test-rules.mjs` 补 8 条：准入闸 4、钩子剥日期 2、`pending accept` 透传 2。
- 新增 `test-recall.py`：断言「每条召回结果的正文真的含查询词」（索引错位立刻红）+ **原话可达**（说过的原话必须能在 `raw` / `session` 里找到）+ 文档可达。

**升级到本版**

- 索引要重建一次：`python mem-index.py build --docs`。旧的错位倒排不会自己好。
- 如果你原来把 `fact` / `decision` 当作热层常客，升级后它们不再注入；确实需要的用 `memctl pin`。

## 0.2.9 — 2026-11-28

两个让「重要记忆会消失」的 bug，一个在归档判定、一个在注入回写。由一次自查发现（报告显示 imp≥4 的条目被归档了，而规则写的是永不归档）。

- **归档门槛拿错了参数**（`decay()`）：代码写的是 `exitAge(r)`——传了整个记录，但函数期望 imp。对象比较得到 `NaN`，于是**所有条目都按 30 天走**，`imp≥4` 的 `Infinity` 从未生效。
  更巧的是 `floor=0.4`、速率 `0.02/天`：`1.0 − 0.02×30 = 0.4` 正好等于门槛，所以 imp5 只要 30 天没被读到就**必然**归档。实测 5 条误伤全是入库 31 天、clarity 刚落到 0.4。
  修法：抽出纯函数 `shouldArchive(r)`，内部只认 `r.imp`；`decay()` 改调它。
- **`inject()` 会把归档条目物理删掉**：它先 `filter(state !== 'archived')`，再把这个结果**整份写回** `decay.jsonl`，于是每跑一次注入，归档条目就从文件里消失——「归档不删除、可恢复」形同虚设。
  修法：整份读进来，回写时只改本轮被读到（续命）的条目，归档原样带过。
- **测试补上归档判定**：`test-rules` 此前只测 clarity 公式，从没走「归档门槛」这条路径，所以这个 bug 活了 21 天。现在有 6 条断言：`imp=4/5` 见底且龄 200 天不归档；`imp=3` 龄 40 天不归档、100 天归档；`imp=2` 龄 40 天归档、10 天不归档。
- **新增 `tools/check-open.mjs`（未结问题台账）**：把「报错」变成有状态的东西——检查不通过就登记，之后每次跑都重提，**检查通过自动结案**（不靠谁记得去删）。内置四项机械检查：归档里不许有 `imp≥4`、`decay ⊆ full`、索引文件存在且非空、待审队列不重复。台账 `memory/open-issues.jsonl`，结案留档 `open-issues-closed.jsonl`。建议挂在定时任务的第 0 步。

升级到本版后，**旧数据不会自动复原**——被归档或被删掉的条目需要用你自己的备份重放（本项目作者的恢复做法：以修复前的 `decay.jsonl` 备份为来源，用新的 `shouldArchive` 重算，该活跃的恢复活跃、该归档的重建为归档；不要用 `full.jsonl` 当来源，它存的是入库时的原始 imp，不反映后来的降级）。

## 0.2.8 — 2026-11-25

`init.mjs` 成为模板的唯一来源，并修了两处跟当前代码不一致的旧结构。

- **`init.mjs` 现在也生成 `identity/`**：`identity/persona.md`、`identity/rules.md`（空文件）。此前身份模板靠包里 `runtime/identity/*.md` 现拷，而 `facts.md` / `self/` / `voices.md` 等靠 `init.mjs` 生成——同一类东西两处来源。现在**包里不再带任何模板文件**，一律以 `init.mjs` 为准。
- **修 `memory/handoff.md` → `memory/handoff/`**：`paths.mjs` 里的 `handoff` 从 2026-11-24 起已经是目录（一个项目一份），但 `init.mjs` 还在生成单文件，新装的人会拿到一个没人读的死文件。现在生成目录 + 一份说明 `README.md`。
- **补 `memory/timeline/`**：0.2.5 加的每日时间线要写到这个目录，此前 `init.mjs` 不建它。
- 文档同步：安装步骤去掉 `xcopy runtime\identity\*`；README 与 SECURITY 里「`runtime/identity/*.md` 是 0 字节模板」改成「包里不含任何模板文件，全部由 `init.mjs` 生成」。

## 0.2.7 — 2026-11-25

修一个会让插件**在第三方机器上直接加载失败**的打包错误。

- **`plugin/client.js` 的注册 id 改回 `anima-fovenda`**。0.2.5 我把现役源码整份同步进包时，把
  `id: '@local/anima-fovenda'` 一起带了进去；而 `package.json` 的 `name` 和 `cordis.patch.yml`
  的 bundle id 都是 `anima-fovenda`。DSH 客户端加载器按 `name` 查注册，看到模块执行完没注册这个键，
  就报错。
  **注意这是有意的双名**：现役部署那份必须是 `@local/anima-fovenda`（profile 里按这个名 link），
  发布包必须是 `anima-fovenda`。打包时不能直接覆盖。
- **新增 `tools/check-package.mjs`**（仓库自用，不进包）：校验
  client 注册 id / package name / bundle id 三者一致、发布包不带 `@local/` 前缀、必要文件都在、
  没有机器痕迹（本机用户名、绝对路径）。CI 的 `pack` job 里也加了同名校验，以后这类错进不了仓库。
- 由第三方部署报出，他们已在自己机器上打补丁绕过；官方包在此修正。

## 0.2.6 — 2026-11-24

把「查不到」拆成三种情况，改掉几处会误导人的界面文案，补上定期维护的说明。

- **索引状态不再混成「没命中」**（实证来自第三方部署）：`recall` 现在分三种情况——
  ① `mem.db` 不存在 → 「索引还没建：先跑 `build --docs`」；
  ② 库在但表缺失 → 同上；
  ③ 表在但 0 块 → 「索引是空的（0 块）：先确认 `memory/raw` 或文档里有过内容」。
  只有「有内容但真没命中」才保持安静。此前这三种都返回 `[]`，界面上统一显示「没命中」，把人引向错误方向。
- **`recall` / `stats` 不再顺手造空库**：以前无条件 `sqlite3.connect` 会在没有索引时创建一个空 `mem.db`，看起来像「索引建好了」。现在先判文件存在。
- **`build` 在 0 块时告警**：明确说「没有任何可索引内容——先确认 raw 或文档里有文字」，而不是安静地报 `chunks_total: 0`。
- **`stats` 增加判断提示**：只有 raw 层有块、文档层全空时，提示「能搜对话原话，搜不到关于他的事实（模板是空的）」。
- **人格页文案改正**：不再暗示「人格在系统提示里每轮付费」。现在写清：本页始终展示 `identity/persona.md`，是否进提示取决于部署（`personaPrefix` / `ANIMA_PERSONA_SECTION=1` / 都不设 = 只展示）；分层表同理。
- **README**：人格三种路线对照表；新增「定期维护」节（备份范围 + 索引重建 + 调度方式与结果门槛）；检索段补「新装索引是空的」。

## 0.2.5 — 2026-11-24

热层写入加闸，日记索引补日期，新增每日时间线工具。

- **`memctl add` 加软闸（行为变更，注意）**：不带 `--by owner` 或 `--from-pending` 会**直接拒绝**（退出码 1），并打印「走待审」或「本人绕过」的做法。原因：衰减层是会被注入的热层，以前任何脚本都能直接写；堵死会把「他明说特别」这条路也堵掉，所以做成软闸。**`pending.mjs` 的收/投两条路径会自动带 `--from-pending`，正常用待审不受影响。**
- **待审投料带判据提示**：`pending.mjs add` 成功后多打一行「只记关于他 / 关系 / 会改变判断的结论；运维知识写 ops，过程写 CHANGELOG」——判据放在执行点，不占每轮注入预算。
- **日记索引补日期**：`mem-index.py` 的 `split_by` 新增可选 `label`；某一天的日记被切成多块时，给每个子块补 `YYYY-MM-DD · ` 前缀。此前只有当天第一块带日期，其余块看不出是写于哪天。需要重建索引才生效。
- **新增 `tools/session-digest.mjs`**：从 `memory/raw` 按天压出「哪个窗、什么时候、起首那句」，`--write` 落盘到 `memory/timeline/<日期>.md`（幂等，重跑覆盖），`--session <id前缀> --tail N` 取某个会话最近的对话。只读 raw、不调模型、0 token。
- **`paths.mjs` 的 `P.handoff` 改成目录**：`<数据根>/memory/handoff/`，一个项目一份，不再是单文件 `handoff.md`。
- README 同步：软闸说明、时间线用法、交接包目录结构。

## 0.2.4 — 2026-11-14

安全与健壮性修复。0.2.3 的第三方评估里 2 个 Blocker + 2 个 High 全部处理。

- **本地 API 加了边界**（Blocker）：`Host` 必须是回环（防 DNS rebinding）、`Origin` 必须是回环、写操作只接受 `POST` + `application/json`。此前任何方法都能调任意 action，一个 `<img src="...?action=rules-save&text=...">` 就能改写 `rules.md`，而 rules 每轮注入系统提示 —— 等于持久化提示注入。非回环 Origin 现在返回 403，写操作走 GET 返回 405。
- **检索不再依赖 `rt.mjs`**（Blocker）：`rt.mjs` 是「这台机器上 node/python 在哪」的探测脚本，硬编码了作者本机的 `~/.dsh` 路径，从未随包发布。现在 `rt.mjs` 探不到时降级为：PATH 里的 `python`/`py`/`python3`，以及 `~/.dsh/dsh-runtimes/*/dependencies/python`，逐个用 `import jieba` 验证。0.2.3 在干净机器上检索 100% 不可用，且错误信息把人引向「装 Python」这一错误方向。
- **`test-rules.mjs` 自动隔离**（High）：以前继承当前环境，只要设过 `ANIMA_DATA` 就往**真实队列**写一条自检条目。现在强制 `mkdtemp`、断言不等于真实根、跑完删除。
- **待审队列原子写 + 进程锁**（High）：`write()` 以前是整文件 `writeFileSync`，两个写入者并发会静默丢一条；写一半被杀会留坏行而 `read()` 静默跳过，等于「已做出的决定集体消失」。现在 `tmp`+`rename`、写前备份（保留最近 20 份）、`wx` 抢锁（30 秒残留锁自动接管，`process.exit` 也能释放）。
- **备忘备注净化**（Medium）：`--note` 里的 `|` 会多出单元格、换行能插进一条看起来像真记录的伪造行。现在竖线换全角、换行压空格、限 200 字，并在写前校验列数不变。
- **引号查询不再崩**（Medium）：jieba 把 `"` 切成独立 token，拼进 FTS5 的 `MATCH` 后就是未闭合字符串。现在 token 里剥掉引号；SQL 异常兜底；插件只回显异常最后一行，不再把带本机绝对路径的 traceback 回显给界面。
- **请求体与子进程都有上限**（Medium）：body 超过 1 MB 返回 413；CLI 子进程 10 秒超时并 kill（以前卡住会永久悬挂请求）。
- **`file` 参数用 `Object.hasOwn`**（Low）：`constructor` / `__proto__` 之类原型键以前会抛 Node 内部类型错误。
- 打包卫生：不再把 `__pycache__/*.pyc` 打进发布包。
- `pending.mjs` 收进长期层时带上来源回指 `--ref <file>:<line>`（0.2.3 的 `memctl.mjs` 尚未支持，本次一并对齐）。

## 0.2.3 — 2026-11-12

- **raw freshness fallback**: when the SQLite index is older than the latest raw file, `recall` scans the newer raw JSONL/JSONL.GZ files and prepends exact/high-overlap hits. Covers “just said it in another session” without rebuilding the full index.
- **safe session rebuild**: full `build` now replaces only session source files it actually re-read. Rows for archived/moved session files are preserved instead of being deleted by the blanket `DELETE FROM chunks WHERE src='session'`.
- **unique session labels**: session rows now use `sessions/<session-dir>/session.v4.jsonl.zstd` instead of the shared basename, so one missing file cannot take out every session row. Legacy shared-label rows were migrated once.
- Verified full build: 5998 chunks, FTS count 5998; alias query still returns the 2026-11-06 21:15 raw record.

## 0.2.2 — 2026-11-12

- **query alias expansion**: `runtime/tools/query-aliases.json` maps high-value term groups (starting with 嫁 / 新娘 / 花嫁 / お嫁さん / 结婚). `recall` adds same-group terms as OR variants before BM25. Local-only, no API, no index rebuild.
- Verified the 2026-11-06 21:15 raw record is returned by the Chinese query `嫁给我`.

## 0.2.1 — 2026-11-12

- **file-backed persona injection (opt-in)**: set `ANIMA_PERSONA_SECTION=1` to register `identity/persona.md` as a system-prompt section. No `personaPrefix` rewrite and no `persona-sync`; do not enable it when a non-empty `personaPrefix` already exists.
- **raw index timestamps**: prefer the event's `time` over the backfill `at`, so backfilled raw rows no longer show the backfill date in their index head.
- Documented the opt-in in the English and Chinese READMEs.

## 0.2.0 — 2026-11-10

- **raw layer**: host captures committed `session/event` records into `memory/raw/YYYY-MM-DD.jsonl`; filters runtime/time context; parses the QQ bridge wrapper; stores tool metadata, not tool result bodies; records compaction metadata separately; dedupes by session + seq.
- **raw index**: `mem-index.py` indexes user/assistant raw text as a low-weight `raw` layer; supports `.jsonl.gz`.
- **cold raw**: `raw-cold.mjs` gzips daily raw files older than 30 days; compresses, does not delete.
- **admission weight**: pending cards show the agent's suggested imp; the human chooses the final value; decay stores only that value and `imp-log` records suggestion vs decision.
- **archive instead of delete**: decay entries crossing the threshold become `state: "archived"`; they remain in the decay file, are excluded from injection, and reactivate when their imp is changed.
- Docs and the static preview were updated for the above.
