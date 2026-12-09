#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""记忆索引（BM25 / FTS5 + jieba）—— 文档 + 会话，一个库一个命令

为什么要它：ops.md 35K、私人日记 109K，整本读太贵，于是"写了但用不上"。
索引把它们从 7 万 token 降到 600 token，让它们真的能被用。

用法：
    python mem-index.py build            # 增量重建（文档 + 会话）
    python mem-index.py build --docs     # 只重建文档
    python mem-index.py build --sessions # 只重建会话
    python mem-index.py recall "问题" --k 5
    python mem-index.py stats

分层与切法（对应 docs/MEMORY-PLAN.md）：
    ops.md         → 按 `##` 小节
    CHANGELOG.md   → 按 `## 日期` 下的 `###`
    MEMO.md        → 按 `##` 小节
    日记            → 按 `## 2026-MM-DD` 一天一块
    daily/*.md     → 一天一块
    docs / TOOL-RULES / AGENT-nightly → 按 `##` 小节
    sessions       → 按回合（见 session_turns）
    self/voices    → 按 `##` 小节（2026-11-07 补：这两份之前根本没进索引，等于搜不到）
    facts          → 按 `##` 小节（2026-12-09 补：原来不索引，靠 pending accept 在 decay 留一份副本当检索入口，
                     结果同一内容两处存、会漂移。现在 facts 直接进索引，副本那条路断掉）

不索引：handoff.md（<5K，整本读更划算；role.md 2026-12-09 起进索引——它被定位成「必要时才读的细节补充」，
        不索引就等于「必要时」永远不发生）
"""
import os, re, sys, json, glob, sqlite3, argparse, datetime, shutil, subprocess, gzip

# 2026-11-01：依赖装在 tools/pylibs（不是 runtime 的 site-packages）——
# runtime 被重装过一次，pip 装的东西全丢了（见 ops「运行时被重装」）。
_PYLIB = os.path.join(os.path.dirname(os.path.abspath(__file__)), "pylibs")
if os.path.isdir(_PYLIB) and _PYLIB not in sys.path:
    sys.path.insert(0, _PYLIB)

HERE = os.path.dirname(os.path.abspath(__file__))
HOME = os.path.expanduser("~")
DSH = os.path.join(HOME, ".dsh")
W = os.path.dirname(HERE)          # <DATA>（tools 的上一层）
DB = os.path.join(W, "memory", "index", "mem.db")
RAW_DIR = os.path.join(W, "memory", "raw")
ALIAS_FILE = os.path.join(HERE, "query-aliases.json")

# 2026-11-08：路径的真相在 tools/paths.mjs。能用 node 问它就别在这里写第二份解析逻辑。
# 问不到（比如没装 node）才退回上面那三行默认值 —— 那是 paths.mjs 的同一个约定。
def _paths_from_node():
    here = os.path.dirname(os.path.abspath(__file__))
    script = os.path.join(here, "paths.mjs")
    if not os.path.isfile(script):
        return None
    node = shutil.which("node")
    if not node:
        import glob
        for cand in glob.glob(os.path.join(HOME, ".dsh", "dsh-runtimes", "*", "dependencies", "node", "bin", "node.exe")):
            node = cand
            break
    if not node:
        return None
    try:
        out = subprocess.run([node, script, "--json"], capture_output=True, timeout=20)
        if out.returncode == 0:
            return json.loads(out.stdout.decode("utf-8", "replace"))
    except Exception:
        return None
    return None


_pt = _paths_from_node()
if _pt:
    HOME = _pt.get("HOME", HOME)
    DSH = _pt.get("DSH", DSH)
    W = _pt.get("DATA", W)
    DB = _pt.get("P", {}).get("index", DB)

CHUNK_MAX = 1200
CHUNK_MIN = 60

try:
    import jieba
    jieba.setLogLevel(60)
except ImportError:
    sys.exit("需要 jieba：python -m pip install jieba")

# ── 文档源：(路径, 分解正则, 层) ─────────────────────────────
DOCS = [
    (os.path.join(W, "memory", "ops.md"),            r"^##+ ",              "ops"),
    # 2026-11-01 拆分：记录层单独一份，不索引就等于「搬走了又搜不到」
    (os.path.join(W, "memory", "ops-log.md"),        r"^##+ ",              "ops-log"),
    (os.path.join(W, "CHANGELOG.md"),                r"^### ",              "changelog"),
    (os.path.join(W, "MEMO.md"),                     r"^##+ ",              "memo"),
    (os.path.join(W, "TOOL-RULES.md"),               r"^##+ ",              "rules"),
    # 2026-11-07：self / voices 之前完全不在索引里 —— 教训和原话都搜不到
    (os.path.join(W, "memory", "self", "self.md"),   r"^##+ ",              "self"),
    (os.path.join(W, "memory", "self", "voices.md"), r"^##+ ",              "voices"),
    # 2026-12-09：facts 进来。原来靠 pending accept 在 decay 留一份副本当检索入口，
    #   同一内容两处存、会漂移；现在原文直接可检索，副本那条路断掉。
    (os.path.join(W, "memory", "facts.md"),          r"^##+ ",              "facts"),
    (os.path.join(W, "AGENT-nightly.md"),            r"^##+ ",              "flow"),
    # 2026-12-09：role 进来。它被定位成「必要时才读的细节补充」，不索引 = 必要时永远不发生。
    # 手改频率低不成问题：索引每晚 22:00 全量重建，最多滞后到当晚。
    (os.path.join(W, "memory", "role.md"),           r"^##+ ",              "role"),
    (os.path.join(W, "docs", "MEMORY-PLAN.md"),      r"^##+ ",              "docs"),
]

# 2026-11-29：handoff 和 timeline 以前完全不在索引里（0 块）——
# 于是「昨天在干什么」这类问题只能靠人记得去读文件。收进来。
for _p in sorted(glob.glob(os.path.join(W, "memory", "handoff", "*.md"))):
    DOCS.append((_p, r"^##+ ", "handoff"))
for _p in sorted(glob.glob(os.path.join(W, "memory", "timeline", "*.md"))):
    DOCS.append((_p, r"^##+ ", "timeline"))

# 2026-11-29：docs/ 下别的文档以前根本没进索引 —— 跑图笔记（18KB）搜不到，
# 而热层的指针正指着它。同 11-01 拆 ops-log 那次的教训一样：搬走了又搜不到。
# 改成一个目录全收，以后往 docs/ 加文档不用再改代码。
_DOC_SEEN = {os.path.normcase(os.path.abspath(p)) for p, _, _ in DOCS}
for _p in sorted(glob.glob(os.path.join(W, "docs", "*.md"))):
    if os.path.normcase(os.path.abspath(_p)) in _DOC_SEEN:
        continue
    DOCS.append((_p, r"^##+ ", "docs"))

# 日记是可选目录：有几本索引几本，不假设文件名，也不假设一定存在。
DIARY_DIR = os.path.join(W, "memory", "diary")
if os.path.isdir(DIARY_DIR):
    for _name in sorted(os.listdir(DIARY_DIR)):
        if _name.endswith(".md"):
            DOCS.append((os.path.join(DIARY_DIR, _name), r"^## \d{4}-\d{2}-\d{2}", "diary"))

DAILY_GLOB = os.path.join(W, "memory", "daily", "*.md")

# 会话索引是可选输入：默认自动找 DSH 的 session.v4.jsonl.zstd；
# 也可以用 ANIMA_SESSIONS 指向一个目录（递归找）或单个文件。
SESSION_FILES = []
_env_sessions = os.environ.get("ANIMA_SESSIONS")
if _env_sessions:
    _p = os.path.abspath(_env_sessions)
    if os.path.isfile(_p):
        SESSION_FILES = [_p]
    elif os.path.isdir(_p):
        SESSION_FILES = sorted(
            glob.glob(os.path.join(_p, "**", "session.v4.jsonl.zstd"), recursive=True),
            key=os.path.getmtime, reverse=True)
else:
    _sessions_root = os.path.join(DSH, "sessions")
    if os.path.isdir(_sessions_root):
        SESSION_FILES = sorted(
            glob.glob(os.path.join(_sessions_root, "*", "*", "session.v4.jsonl.zstd")),
            key=os.path.getmtime, reverse=True)


def tokenize(t):
    return " ".join(x for x in jieba.cut(t or "") if x.strip())


def load_aliases():
    """查询扩展别名组。文件坏了/不存在就退回纯 BM25，不影响 recall。"""
    try:
        with open(ALIAS_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        groups = data.get("groups", []) if isinstance(data, dict) else data
        out = []
        for g in groups:
            terms = [str(t).strip() for t in g if str(t).strip()]
            if len(terms) >= 2:
                out.append(terms)
        return out
    except Exception:
        return []


# 2026-11-29：相对日期翻译。「昨天在干什么」这类问法里没有任何可检索的词，
# 而时间线文件里全是实日期——先把相对说法换成日期，词面才有得对上。
_REL_DAYS = {'大前天': 3, '前天': 2, '昨天': 1, '今天': 0, '明天': -1}


def expand_relative_dates(text, today=None):
    t = today or datetime.date.today()
    out = text
    for word, back in _REL_DAYS.items():
        if word in out:
            d = t - datetime.timedelta(days=back)
            # 直接换掉、不留原词：「昨天」这个 token 只会命中今天讨论它的对话
            # 2026-12-05：前后补空格。原来「昨天在干什么」会拼成
            # 「2026-12-04在干什么」，日期和后面的字粘在一起，分词容易切歪。
            out = out.replace(word, " " + d.isoformat() + " ")
    return " ".join(out.split()) or out


# 2026-12-05：日期必须整段走，不能交给 jieba 拆成数字。
# 11-29 的结论是「日期不是可靠的检索词，按天找该开文件」——那是被
# `2026 OR 10 OR 28` 逼出来的绕路，不是日期本身没用。现在在分词之前就把
# 日期抠出来当 FTS 短语（"2026-10-28" 在倒排里是相邻的三个 token，短语能对上）。
_DATE_YMD = re.compile(r"(?<!\d)(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?(?!\d)")
_DATE_MD = re.compile(r"(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*日(?!\d)")


def extract_dates(q, today=None):
    """把查询里的日期抠出来，归一成 YYYY-MM-DD；返回 (剩下的查询, [日期...])。

    只写「10月28日」不带年份的，补今年和去年两个候选——日记跨年也不漏。
    日期之外的词照旧交给 jieba。
    """
    if not q:
        return q, []
    found = []
    t = today or datetime.date.today()

    def _valid(y, mo, d):
        try:
            datetime.date(y, mo, d)
            return True
        except ValueError:
            return False

    def _ymd(m):
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if not _valid(y, mo, d):
            return m.group(0)
        found.append("%04d-%02d-%02d" % (y, mo, d))
        return " "

    def _md(m):
        mo, d = int(m.group(1)), int(m.group(2))
        yrs = [y for y in (t.year, t.year - 1) if _valid(y, mo, d)]
        if not yrs:
            return m.group(0)
        found.extend("%04d-%02d-%02d" % (y, mo, d) for y in yrs)
        return " "

    rest = _DATE_YMD.sub(_ymd, q)
    rest = _DATE_MD.sub(_md, rest)
    uniq = list(dict.fromkeys(found))[:3]
    return rest, uniq


def expand_query(q):
    """命中别名组任一成员时，把同组其他成员加入 OR 查询；纯本地、无 API。"""
    ql = (q or "").casefold()
    add = []
    for group in load_aliases():
        if any(t.casefold() in ql for t in group):
            for t in group:
                if t.casefold() not in ql and t not in add:
                    add.append(t)
    if not add:
        return q
    return q + " " + " ".join(add[:32])


def split_by(text, pat, label=None):
    """按正则切块；标题行归属它下面那块。

    label：可选正则（带捕获组）。某一块被切成多块时，把「归属标记」补到
    每个子块开头，避免子块看不出是哪天——日记就是这么用的（2026-11-24 修）。
    """
    lines = text.split("\n")
    rx = re.compile(pat)
    lrx = re.compile(label) if label else None
    blocks, cur = [], []
    for ln in lines:
        if rx.match(ln) and cur:
            blocks.append("\n".join(cur))
            cur = [ln]
        else:
            cur.append(ln)
    if cur:
        blocks.append("\n".join(cur))
    out = []
    for b in blocks:
        b = b.strip()
        if not b:
            continue
        heading, prefix = "", ""
        if lrx:
            m = lrx.match(b.split("\n", 1)[0])
            if m:
                heading = m.group(0)
                prefix = str(m.group(1) if m.groups() else heading) + " · "
        if len(b) <= CHUNK_MAX:
            pieces = [b]
        else:                     # 太长再按空行切
            pieces, buf = [], ""
            for para in b.split("\n"):
                if len(buf) + len(para) + 1 > CHUNK_MAX and buf:
                    pieces.append(buf); buf = para
                else:
                    buf = (buf + "\n" + para) if buf else para
            if buf:
                pieces.append(buf)
        for p in pieces:
            if prefix and heading and not p.startswith(heading):
                p = prefix + p
            out.append(p)
    return [x for x in out if len(x) >= CHUNK_MIN]


def doc_chunks():
    rows = []
    for path, pat, layer in DOCS:
        if not os.path.exists(path):
            continue
        text = open(path, encoding="utf-8", errors="replace").read()
        # 日记：一天一块但常被切，给子块补上 `YYYY-MM-DD · ` 前缀
        lab = r"^## (\d{4}-\d{2}-\d{2})" if layer == "diary" else None
        for blk in split_by(text, pat, lab):
            head = blk.split("\n", 1)[0][:80]
            rows.append(("doc", layer, os.path.relpath(path, HOME), head, blk, "", "doc"))
    for path in glob.glob(DAILY_GLOB):
        text = open(path, encoding="utf-8", errors="replace").read()
        day = os.path.basename(path)[:-3]
        for blk in split_by(text, r"^#+ "):
            rows.append(("doc", "daily", os.path.relpath(path, HOME), day, blk, "", "doc"))
    return rows


def decay_chunks():
    """衰减层的每条记忆单独一块（重要度 + 日期进正文，方便检索时判断分量）。"""
    p = os.path.join(W, "memory", "decay.jsonl")
    if not os.path.exists(p):
        return []
    rows = []
    for line in open(p, encoding="utf-8", errors="replace"):
        line = line.strip()
        if not line:
            continue
        try:
            r = json.loads(line)
        except Exception:
            continue
        # 2026-12-09：decay 行也认 noIndex —— 用于「已归位到长期文件的副本」。
        # 那些条目内容已经在 facts / self / ops 里，原文自己会进索引；副本再进一次
        # 就会抢位置（BM25 偏爱短文档，副本常常排在原文前面）。行留在文件里，可 get 到，但不进检索。
        if r.get("noIndex"):
            continue
        text = f"[imp{r.get('imp')}] {r.get('at','')[:10]} {r.get('text','')}"
        rows.append(("decay", "decay", "memory/decay.jsonl", r.get("at", "")[:10], text, "", "memory"))
    return rows


def raw_stamp(r):
    if r.get("time"):
        try:
            return datetime.datetime.fromtimestamp(float(r["time"]) / 1000).strftime("%Y-%m-%d %H:%M")
        except Exception:
            pass
    return str(r.get("at") or "")[:16]


def raw_chunks():
    """原始层：只索引 user/assistant 的 text；tool/compaction 元数据不入全文索引。"""
    raw_dir = os.path.join(W, "memory", "raw")
    if not os.path.isdir(raw_dir):
        return []
    rows = []
    for name in sorted(os.listdir(raw_dir)):
        if not (name.endswith(".jsonl") or name.endswith(".jsonl.gz")):
            continue
        path = os.path.join(raw_dir, name)
        opener = gzip.open if name.endswith(".gz") else open
        try:
            with opener(path, "rt", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    line = line.strip().lstrip("\ufeff")
                    if not line:
                        continue
                    try:
                        r = json.loads(line)
                    except Exception:
                        continue
                    kind = r.get("kind")
                    if r.get("noIndex"):
                        # 2026-11-29：带 noIndex 的行会落进 raw，但不进索引、也不进补扫（某些窗只该留档、不该被检索）——
                        # 那些内容的价值是「以后能翻回来」，不该默认出现在每次 recall 的结果里。
                        continue
                    if kind not in ("user", "assistant"):
                        continue
                    text = str(r.get("text") or "").strip()
                    if len(text) < 2:
                        continue
                    stamp = raw_stamp(r)
                    session = str(r.get("session") or "")[:8]
                    source = str(r.get("source") or "")
                    head = (kind + " · " + stamp[:16] + ((" · " + session) if session else "")).strip()
                    body = "[" + kind + ((" · " + source) if source else "") + "] " + text
                    # 从哪条通道进来，是判断可信度的第一手信息
                    _src = str(r.get("source") or "")
                    _ch = "qq" if "qq" in _src else ("desktop" if _src == "desktop" else "raw")
                    rows.append(("raw", "raw", "memory/raw/" + name, head, body,
                                 tokenize(text) if kind == "user" else "", _ch))
        except Exception:
            continue
    return rows


def session_turns(zst_path):
    import zstandard, io
    d = zstandard.ZstdDecompressor()
    NOISE = ("Current runtime context", "Time sampled while preparing", "<system-reminder>",
             "［身份］", "[身份]")
    turns, cur = [], None
    with open(zst_path, "rb") as fh:
        rd = d.stream_reader(fh)
        txt = io.TextIOWrapper(rd, encoding="utf-8", errors="replace")
        for line in txt:
            line = line.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except Exception:
                continue
            t = ev.get("type")
            data = ev.get("data") or {}
            if t == "user/message":
                if (data.get("source") or {}).get("kind") != "user":
                    continue
                text = "\n".join(b.get("text", "") for b in (data.get("content") or [])
                                 if isinstance(b, dict) and b.get("type") == "text").strip()
                if not text or any(text.startswith(p) for p in NOISE):
                    continue
                cur = {"ts": ev.get("time"), "user": text, "assistant": []}
                turns.append(cur)
            elif t == "assistant/message" and cur is not None:
                text = "\n".join(b.get("text", "") for b in ((data.get("message") or {}).get("content") or [])
                                 if isinstance(b, dict) and b.get("type") == "text").strip()
                if text:
                    cur["assistant"].append(text)
    return turns


def session_chunks():
    rows = []
    for zst_path in SESSION_FILES:
        if not os.path.exists(zst_path):
            continue
        label = "sessions/" + os.path.basename(os.path.dirname(zst_path)) + "/" + os.path.basename(zst_path)
        try:
            turns = session_turns(zst_path)
        except ImportError:
            return []          # 没装 zstandard：跳过会话，文档/衰减仍可索引
        for t in turns:
            body = "【用户】" + t["user"]
            if t["assistant"]:
                body += "\n【我】" + "\n".join(t["assistant"])
            ts = t["ts"]
            stamp = datetime.datetime.fromtimestamp(ts / 1000).strftime("%Y-%m-%d %H:%M") if ts else ""
            for blk in split_by(body, r"^【用户】"):
                rows.append(("session", "session", label, stamp, blk, tokenize(t["user"]), "session"))
    return rows


def build(do_docs=True, do_sessions=True):
    os.makedirs(os.path.dirname(DB), exist_ok=True)
    con = sqlite3.connect(DB)
    con.executescript("""
        CREATE TABLE IF NOT EXISTS chunks(user_tokens TEXT, channel TEXT,
            id INTEGER PRIMARY KEY, src TEXT, layer TEXT, path TEXT, head TEXT, body TEXT, tokens TEXT
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(tokens, user_tokens, content='chunks', content_rowid='id');
    """)
    # 2026-12-01：老库没有 channel 列（这段内容从哪条通道进来：doc / memory / session / qq / desktop / raw）
    try:
        _cols = [r[1] for r in con.execute("PRAGMA table_info(chunks)")]
        if "channel" not in _cols:
            con.execute("ALTER TABLE chunks ADD COLUMN channel TEXT")
    except sqlite3.Error:
        pass
    if do_docs:
        # 2026-11-29：FTS 与 chunks 会错位——chunks 的 id 是 INTEGER PRIMARY KEY（没有 AUTOINCREMENT），
        # 删掉末尾的行之后新插入会**复用同一个 id**。以前这里只删 doc/raw 的 FTS 行，decay 的行被删了却没删 FTS，
        # 于是新 decay 条目顶替旧 id 时，FTS 里还挂着旧内容的词表 —— 检索会返回风马牛不相及的条目
        # （实测：查「雨夜便利店」命中了一条讲人格的话）。
        con.execute("DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE src IN ('doc','decay','raw'))")
        con.execute("DELETE FROM chunks WHERE src IN ('doc','decay','raw')")
    rows = []
    if do_docs:
        rows += doc_chunks()
    if do_docs:
        rows += decay_chunks()
    if do_docs:
        rows += raw_chunks()
    if do_sessions:
        rows += session_chunks()
    # 只替换“这次确实读到的” session 文件；归档/移走的旧文件保留旧行，避免 full build 打穿索引。
    if do_sessions:
        rebuilt_labels = sorted({row[2] for row in rows if row[0] == "session"})
        for label in rebuilt_labels:
            con.execute("DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE src='session' AND path=?)", (label,))
            con.execute("DELETE FROM chunks WHERE src='session' AND path=?", (label,))
    max_id = con.execute("SELECT COALESCE(MAX(id), 0) FROM chunks").fetchone()[0]
    con.executemany(
        "INSERT INTO chunks(src,layer,path,head,body,tokens,user_tokens,channel) VALUES (?,?,?,?,?,?,?,?)",
        [(s, l, p, h, b, tokenize(b), utok, ch) for (s, l, p, h, b, utok, ch) in rows])
    # 只把这次新增的 rowid 灌进 FTS；保留下来的旧 session 行已有 FTS，不能全表重灌。
    con.execute("INSERT INTO chunks_fts(rowid, tokens, user_tokens) SELECT id, tokens, user_tokens FROM chunks WHERE id > ?", (max_id,))
    # 兜底：不论上面删得干不干净，重建一次倒排，保证 FTS 每一行都对得上 chunks 的同一条。
    # 12k 行的 rebuild 只要零点几秒，换来「检索结果不会是别人家的词」。
    con.execute("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')")
    con.commit()
    n = con.execute("SELECT COUNT(*) FROM chunks").fetchone()[0]
    con.close()
    print(json.dumps({"chunks_total": n, "added": len(rows), "db": DB}, ensure_ascii=False))
    # 2026-11-24：0 块是最常见的误判来源——库和表都建出来了，但里面什么都没有，
    # 界面搜什么都「没命中」。这里必须说清楚，不然用户以为功能坏了。
    if n == 0:
        print("警告：索引里 0 块。没有任何可索引内容——先确认 memory/raw 下有 .jsonl"
              "（插件跑起来才会产生），或 identity / facts / MEMO 里有文字，再重建。")


def index_stale():
    if not os.path.exists(DB):
        return True
    db_m = os.path.getmtime(DB)
    if not os.path.isdir(RAW_DIR):
        return False
    for name in os.listdir(RAW_DIR):
        if name.endswith(".jsonl") or name.endswith(".jsonl.gz"):
            try:
                if os.path.getmtime(os.path.join(RAW_DIR, name)) > db_m:
                    return True
            except OSError:
                continue
    return False


def raw_recent(q, k=3):
    """索引落后时，扫 raw 里比索引新的文件；只补最近命中的原话。"""
    if not os.path.isdir(RAW_DIR) or not os.path.exists(DB):
        return []
    db_m = os.path.getmtime(DB)
    qt = set(x for x in jieba.cut(expand_query(q)) if x.strip())
    if not qt:
        return []
    cands = []
    for name in sorted(os.listdir(RAW_DIR)):
        if not (name.endswith(".jsonl") or name.endswith(".jsonl.gz")):
            continue
        path = os.path.join(RAW_DIR, name)
        try:
            if os.path.getmtime(path) <= db_m:
                continue
        except OSError:
            continue
        opener = gzip.open if name.endswith(".gz") else open
        try:
            with opener(path, "rt", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    line = line.strip().lstrip("\ufeff")
                    if not line:
                        continue
                    try:
                        r = json.loads(line)
                    except Exception:
                        continue
                    kind = r.get("kind")
                    if r.get("noIndex"):
                        # 2026-11-29：带 noIndex 的行会落进 raw，但不进索引、也不进补扫（某些窗只该留档、不该被检索）——
                        # 那些内容的价值是「以后能翻回来」，不该默认出现在每次 recall 的结果里。
                        continue
                    if kind not in ("user", "assistant"):
                        continue
                    text = str(r.get("text") or "").strip()
                    if len(text) < 2:
                        continue
                    rt = set(x for x in jieba.cut(text) if x.strip())
                    hits = len(qt & rt)
                    if not hits:
                        continue
                    exact = bool(q.strip() and q.strip() in text)
                    try:
                        ts = float(r.get("time") or 0)
                    except Exception:
                        ts = 0
                    cands.append((hits, exact, ts, name, kind, r, text))
        except Exception:
            continue
    cands.sort(key=lambda x: (x[0], x[1], x[2]), reverse=True)
    exact_cands = [c for c in cands if c[1]]
    if exact_cands:
        cands = exact_cands
    out = []
    for hits, exact, ts, name, kind, r, text in cands[:max(1, min(3 if not exact_cands else 2, k))]:
        stamp = raw_stamp(r)
        session = str(r.get("session") or "")[:8]
        source = str(r.get("source") or "")
        head = (kind + " · " + stamp[:16] + ((" · " + session) if session else "")).strip()
        body = "[" + kind + ((" · " + source) if source else "") + "] " + text
        out.append({
            "src": "raw", "layer": "raw", "path": "memory/raw/" + name,
            "head": head, "score": -1.0, "score_raw": -1.0,
            "snippet": body.replace("\n", " ")[:180],
        })
    return out


def raw_today_tail(k=3):
    """索引落后 + 关键词没命中时的兜底：给今天 raw 里最后几条原话。

    为什么需要：问「今天聊了什么」这类问题，词面跟内容没有交集，
    关键词兜底永远命中不了，于是界面上就是空的 —— 而内容明明就在今天的 raw 里。
    这里按时间给，并标注来源，避免被误当成语义检索结果。
    """
    if not os.path.isdir(RAW_DIR):
        return []
    today = datetime.date.today().isoformat()
    path = os.path.join(RAW_DIR, today + ".jsonl")
    if not os.path.exists(path):
        return []
    rows = []
    try:
        with open(path, "rt", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip().lstrip("\ufeff")
                if not line:
                    continue
                try:
                    r = json.loads(line)
                except Exception:
                    continue
                if r.get("kind") not in ("user", "assistant"):
                    continue
                text = str(r.get("text") or "").strip()
                if len(text) < 2:
                    continue
                rows.append((r, text))
    except Exception:
        return []
    out = []
    for r, text in rows[-max(1, k):]:
        stamp = raw_stamp(r)
        session = str(r.get("session") or "")[:8]
        kind = str(r.get("kind"))
        head = (kind + " · " + stamp[:16] + ((" · " + session) if session else "")).strip()
        out.append({
            "src": "raw", "layer": "raw", "path": "memory/raw/" + today + ".jsonl",
            "head": head, "score": -1.0, "score_raw": -1.0,
            "note": "索引未含今天，这条按时间给（不是语义命中）",
            "snippet": text.replace("\n", " ")[:180],
        })
    return out


def recall(q, k=5):
    # 2026-11-24：三种「查不到」必须分开说，否则界面上全是「没命中」。
    #   ① 索引没建  ② 建了但 0 块  ③ 有内容但真没命中（只有这种该安静）
    # 消息走 stdout：插件把 stdout/stderr 合并后取最后一行，混着发会取到 "[]"。
    if not os.path.exists(DB):
        print("[]")
        print("索引还没建：先跑 mem-index.py build --docs")
        return
    con = sqlite3.connect(DB)
    try:
        total = con.execute("SELECT COUNT(*) FROM chunks").fetchone()[0]
    except sqlite3.Error:
        con.close()
        print("[]")
        print("索引文件在，但里面没有表：先跑 mem-index.py build --docs")
        return
    if total == 0:
        con.close()
        print("[]")
        print("索引是空的（0 块）：先确认 memory/raw 或文档里有过内容，再跑 build --docs")
        return
    qx = expand_query(expand_relative_dates(q))
    # 2026-12-05：日期先抠出来走短语，剩下的词再交给 jieba——
    # 否则 "2026-10-28" 会被拆成 2026 / - / 10 / 28 再 OR 起来，等于没过滤。
    qx, dates = extract_dates(qx)
    toks = [x for x in jieba.cut(qx) if x.strip()]
    toks = list(dict.fromkeys(toks))
    if not toks and not dates:
        print("[]")
        print("空查询", file=sys.stderr)
        return
    # 2026-11-14：jieba 会把 `"` 切成独立 token，而 FTS5 的 MATCH 语法里双引号是字符串
    # 定界符 —— 拼成 `"""` 就是「未闭合字符串」，带引号的原话直接崩（还回显 traceback）。
    # 引号对检索没有意义，直接剥掉；剥空了就跳过这个 token。
    clean = []
    for t in toks:
        t2 = t.replace('"', '').strip()
        if t2:
            clean.append(t2)
    tok_expr = " OR ".join('"' + t.replace('"', '""') + '"' for t in clean)
    date_expr = " OR ".join('"' + d + '"' for d in dates)
    if dates and clean:
        # 带了日期就先把那天圈出来（AND），别让"含这几个数字的块"混进来。
        match = "(" + date_expr + ") AND (" + tok_expr + ")"
        match_loose = "(" + date_expr + ") OR (" + tok_expr + ")"   # 圈空了才退这一步
    elif dates:
        match = match_loose = date_expr
    else:
        match = match_loose = tok_expr
    # 2026-11-07：加层权重。bm25 是负数（越负越相关），所以 ×1.3 是提权、×0.95 是压后。
    # 为什么加：日记 110 块、会话 474 块，体量大的层关键词密度高，会把 voices / self / rules
    # 这些"规范层"挤到第 2-3 位；而查"他的原话 / 我犯过的错"时，规范层才是权威。
    #
    # 2026-11-29 回滚说明：今天曾把 raw 压到 0.75、docs 提到 1.35，并加过「规范层保底一格」。
    # 那是把验收标准换成了「页面上有文档」，而这一层的本职是「找回任意会话的任意记忆」——
    # 原话（raw / session）才是证据。现在恢复原值，保底也一并去掉。
    sql = """SELECT c.id, c.src, c.layer, c.path, c.head, c.body, c.channel,
                    bm25(chunks_fts, 1.0, 3.0) AS s,
                    bm25(chunks_fts, 1.0, 3.0) * CASE c.layer
                        WHEN 'voices' THEN 1.3 WHEN 'self' THEN 1.3 WHEN 'rules' THEN 1.3
                        WHEN 'raw' THEN 0.85
                        WHEN 'diary' THEN 0.95 WHEN 'session' THEN 0.95
                        ELSE 1.0 END AS ws
             FROM chunks_fts f JOIN chunks c ON c.id=f.rowid
             WHERE chunks_fts MATCH ?
             ORDER BY ws
             LIMIT ?"""
    try:
        # 只给日期、没别的词时多取一大把：同一天里 decay 常有几十条短句，按 k 截断
        # 会先被它们占满，日记/原话整段挤不进来（实测 10-28 那天 diary 17 块，
        # 前 60 名里只进了 2 块）。
        pool = 200 if (dates and not clean) else max(k * 3, 12)
        rows = con.execute(sql, (match, pool)).fetchall()
        # 2026-12-05：日期圈得太死（那天没聊这个词）就先空着，退到宽松口径再来一次，
        # 别让加日期反而把结果清零。
        if not rows and match_loose != match:
            rows = con.execute(sql, (match_loose, pool)).fetchall()
    except sqlite3.Error as e:
        # 兜底：万一还有别的字符把语法弄坏，别把 traceback 丢给上层（那里面带本机绝对路径）
        con.close()
        print(json.dumps([], ensure_ascii=False))
        print("检索语法被拒：" + str(e), file=sys.stderr)
        return
    con.close()
    if dates and not clean and len(rows) > k:
        # 「某天」问的是那天整体，不是那天里最像某句的 5 条：每层最多 3 条再排，
        # 让日记、原话、当时的结论都有位置（不做规范层保底，只限流的偏科）。
        # 2026-12-09：**日期查询按层优先级排**——台账 → 原话 → 结论 → 其他。
        # 起因：复活回 decay 的一批短条目以日期开头，前 30 名占 22 个，把日记块挤出前 12。
        # 按日期问的是「那天发生了什么」，台账的权威性高于结论；层内仍按 bm25。
        DATE_RANK = {'diary': 0, 'daily': 0, 'timeline': 0,
                     'raw': 1, 'session': 1,
                     'decay': 2}
        rows = sorted(rows, key=lambda r: (DATE_RANK.get(r[2], 3), r[8]))
        seen_layer, kept = {}, []
        for r in rows:
            lay = r[2]
            if seen_layer.get(lay, 0) >= 3:
                continue
            seen_layer[lay] = seen_layer.get(lay, 0) + 1
            kept.append(r)
            if len(kept) >= k:
                break
        rows = kept
    # 2026-12-08：折叠——结论层在场时，原话层（raw）最多留 2 条。
    # 理由：搜常见词（「交互」「索引」这类）时，当天自己的对话命中率高，会把历史结论顶下去；
    #   实测搜「交互」5 条里 3 条是两小时前的 raw。这里不删、不改权重——换个查询照样搜得到。
    RAW_FOLD = 2
    CONCLUSION_LAYERS = {'rules', 'self', 'voices', 'facts', 'decay', 'docs',
                         'memo', 'ops', 'ops-log', 'changelog', 'handoff', 'timeline'}
    if any(r[2] in CONCLUSION_LAYERS for r in rows):
        folded, n_raw = [], 0
        for r in rows:
            if r[2] == 'raw':
                n_raw += 1
                if n_raw > RAW_FOLD:
                    continue
            folded.append(r)
        rows = folded
    # score 是加权后的有效分（跟排序一致）；score_raw 是原始 bm25，用来判断"到底像不像"
    # id 是 2026-11-29 加的：把结果和库里的行对得上，测试才能验「正文真的含查询词」。
    out = [{"id": r[0], "src": r[1], "layer": r[2], "path": r[3], "head": r[4],
            "channel": r[6] or r[2],
            "score": round(r[8], 2), "score_raw": round(r[7], 2),
            "snippet": r[5].replace("\n", " ")[:180]} for r in rows]
    # 2026-12-09：给归档条目挂「为什么不可信」。字段 archivedReason 已在 decay.jsonl 里，
    # 但索引块只存正文，所以这里现读一遍 decay.jsonl 建表（66 行，毫秒级），按正文对回 id。
    # 为什么不在入库时写：模型每改一次标记就得重建一次索引，代价比每次现读大。
    try:
        arch = {}
        arch_list = []   # 给 raw 侧的联动提示用：(正文 gram, id, reason, movedTo)
        def _tri(s, n=3):
            t = re.sub(r"[^\w\u4e00-\u9fff]+", "", s or "")
            return {t[i:i + n] for i in range(len(t) - n + 1)} if len(t) >= n else set()
        for line in open(os.path.join(W, "memory", "decay.jsonl"), encoding="utf-8"):
            if not line.strip():
                continue
            e = json.loads(line)
            arch[re.sub(r"\s+", " ", e.get("text", "")).strip()] = e
            if (e.get("state") or "active") == "archived":
                # 正文里的【已过期】前缀是历史标记，比 @ 时要去掉，否则它会稀释重合度
                _body = re.sub(r"【[^】]{0,26}】", "", e.get("text", ""))
                arch_list.append((_tri(_body), e.get("id"), e.get("archivedReason"), e.get("movedTo")))
        for x in out:
            if x.get("layer") != "decay":
                continue
            body = x.get("snippet", "")
            # 块正文的格式是 "[impN] 日期 正文"，按空格切两刀拿正文（正则的贪婪/懒惰在这会切错）
            parts = body.split(" ", 2)
            key = re.sub(r"\s+", " ", parts[2] if len(parts) > 2 else body).strip()
            e = arch.get(key)
            if not e:
                continue
            # 顺序：写错 > 被取代 > 归档原因。前两个是「四动作」里的标记，比归档原因更硬。
            if e.get("flag") == "wrong":
                x["note"] = "当时就写错了，别当依据"
                continue
            if e.get("supersededBy"):
                x["note"] = "已被 #" + str(e["supersededBy"]) + " 取代，以新的为准"
                continue
            reason = e.get("archivedReason")
            if reason == "expired":
                x["note"] = "已过期（内容不再成立，别当依据）—— 归档于 " + str(e.get("archivedAt", ""))[:10]
            elif reason == "moved":
                x["note"] = "已归位到 " + str(e.get("movedTo") or "主文件") + "，以那边为准"
            elif (e.get("state") or "active") == "archived":
                x["note"] = "归档条目，置信度低（未标原因）"
        # 2026-12-09：raw 侧联动提示（方案 B）。命中一条原话时，若它的正文与某条已归档记忆
        # 高度重合，就在这条上挂「相关记忆 #id 已归档」——警告跟着原话走，不改排序。
        # 误报是接受的代价：提示写的是「相关记忆」，人可以按 id 去翻，不会被代替判断。
        RAW_LINK = 0.5
        for x in out:
            if x.get("layer") != "raw" or x.get("note"):
                continue
            g = _tri(x.get("snippet", ""))
            if not g:
                continue
            best_s, best_e = 0.0, None
            for eg, eid, reason, moved in arch_list:
                if not eg:
                    continue
                inter = len(g & eg)
                if not inter:
                    continue
                s = inter / len(eg)     # 归档条目有多少落进了这条原话
                if s > best_s:
                    best_s, best_e = s, (eid, reason, moved)
            if best_s >= RAW_LINK and best_e:
                eid, reason, moved = best_e
                what = "已过期" if reason == "expired" else ("已归位到 " + str(moved or "主文件"))
                x["note"] = "相关记忆 #" + str(eid) + " " + what + "，这条原话可能同样不作数（memctl get " + str(eid) + "）"
    except Exception as e:  # 索引能查、只是挂不上提示，不该把整次 recall 打挂
        print("归档提示生成失败：" + str(e), file=sys.stderr)
    # 索引比 raw 旧时，补扫最近 raw；只在这种“刚说完”的窗口里生效。
    # 2026-12-05：问的是别的日子就别补扫了——补扫给的是今天的原话，
    # 而今天的原话里只要提过那串数字（比如现在正在聊 10-28），就会被算成「命中」。
    skip_fill = bool(dates) and datetime.date.today().isoformat() not in dates
    if index_stale() and not skip_fill:
        # 2026-11-29 修：补扫的「最近 raw」以前拼在最前面再截断，于是今天自己的对话
        # 把历史命中全挤掉了（查「昨天在干什么」，前三条全是刚才的元对话）。
        # 现在只填空位、最多 2 条——兜底不该抢主结果的位置。
        seen = {(r["path"], r["head"]) for r in out}
        extra = [r for r in raw_recent(q, min(2, k)) if (r["path"], r["head"]) not in seen]
        if extra:
            out = (out + extra)[:k]
        elif not out:
            # 2026-11-29：词面完全没交集（「今天聊了什么」这类），关键词兜底永远命中不了。
            # 这时按时间给今天最后几条，并标 note —— 宁可给几条带标注的原文，也别返回空。
            out = raw_today_tail(min(3, k))
    # 2026-12-08：折叠收口。上面那两处会再补 raw 进来（补扫最多 2 条），
    #   所以「结论层在场时 raw ≤ 2」必须在组装完之后再判一次，不然 2+2=4 还是半屏。
    if any(x.get("layer") in CONCLUSION_LAYERS for x in out):
        kept, n_raw = [], 0
        for x in out:
            if x.get("layer") == "raw":
                n_raw += 1
                if n_raw > RAW_FOLD:
                    continue
            kept.append(x)
        out = kept
    # 2026-12-09：上面为了「折叠能不能看见结论层」把取样放宽到 3k，这里收回 k
    out = out[:k]
    print(json.dumps(out, ensure_ascii=False, indent=1))


def stats():
    if not os.path.exists(DB):
        print("索引还没建：先跑 mem-index.py build --docs")
        return
    con = sqlite3.connect(DB)
    try:
        rows = con.execute("SELECT src, layer, COUNT(*), SUM(LENGTH(body)) FROM chunks GROUP BY src, layer ORDER BY src, layer").fetchall()
        tot = con.execute("SELECT COUNT(*), SUM(LENGTH(body)) FROM chunks").fetchone()
    except sqlite3.Error:
        con.close()
        print("索引文件在，但里面没有表：先跑 mem-index.py build --docs")
        return
    for src, layer, n, chars in rows:
        print(f"{src:8} {layer:10} {n:5} 块  {chars or 0:8} 字符")
    print(f"合计 {tot[0]} 块 / {tot[1] or 0} 字符 / {round(os.path.getsize(DB)/1048576,2)} MB")
    # 2026-11-24：新装最常见困惑——只有 raw 有块，文档层全是空模板。
    by_layer = {layer: n for _src, layer, n, _c in rows}
    raw_n = by_layer.get("raw", 0)
    doc_n = sum(n for layer, n in by_layer.items() if layer not in ("raw", "session", "decay", "diary", "daily"))
    if raw_n and not doc_n:
        print("提示：只有 raw 层有内容。检索能搜到对话原话，但文档层是空的（identity / facts / MEMO 还是模板）。")
    if tot[0] == 0:
        print("提示：索引是空的。先确认 memory/raw 或文档里有过内容，再跑 build --docs。")
    con.close()


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build")
    b.add_argument("--docs", action="store_true")
    b.add_argument("--sessions", action="store_true")
    r = sub.add_parser("recall"); r.add_argument("query"); r.add_argument("--k", type=int, default=5)
    e = sub.add_parser("expand"); e.add_argument("query")
    sub.add_parser("stats")
    a = ap.parse_args()
    if a.cmd == "build":
        only_docs = a.docs and not a.sessions
        only_sess = a.sessions and not a.docs
        build(do_docs=not only_sess, do_sessions=not only_docs)
    elif a.cmd == "recall":
        recall(a.query, a.k)
    elif a.cmd == "expand":
        print(expand_relative_dates(a.query))
    else:
        stats()


if __name__ == "__main__":
    main()
