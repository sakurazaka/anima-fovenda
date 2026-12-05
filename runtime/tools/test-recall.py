#!/usr/bin/env python
# test-recall.py —— 召回回归（2026-11-29 重写）
#
# 这个文件第一版写错了：只断言「docs / decay 能排前面」，等于把验收标准换成
# 「页面上有文档」。而这一层的本职是「找回任意会话的任意记忆」——原话才是证据。
# 所以现在两类断言并重：
#   ① 对齐不变量：每条结果的整条正文必须真的含查询词（FTS 与 chunks 错位会立刻红）
#   ② 原话可达：他真说过的话，必须能在 raw / session 里被找到
#   ③ 文件可达：知道名字的文档（如生图笔记）也要能翻到
#
# 用法：python test-recall.py        （需要先 build 过索引）
import json
import os
import datetime
import sqlite3
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get('ANIMA_DATA') or os.path.abspath(os.path.join(HERE, '..'))
DB = os.path.join(DATA, 'memory', 'index', 'mem.db')
PY = sys.executable
MI = os.path.join(HERE, 'mem-index.py')
QUOTE_LAYERS = {'raw', 'session'}

fails = []


def ok(cond, label, extra=''):
    print(('✓ ' if cond else '✗ ') + label + ('' if cond else '  ' + str(extra)))
    if not cond:
        fails.append(label)


def recall(q, k=5):
    env = dict(os.environ, ANIMA_DATA=DATA, PYTHONIOENCODING='utf-8')
    p = subprocess.run([PY, MI, 'recall', q, '--k', str(k)],
                       capture_output=True, text=True, encoding='utf-8', env=env)
    try:
        return json.loads(p.stdout)
    except Exception:
        return []


def body_of(cid):
    try:
        con = sqlite3.connect(DB)
        row = con.execute('select body from chunks where id=?', (cid,)).fetchone()
        con.close()
        return row[0] if row else ''
    except sqlite3.Error:
        return ''


CASES = ['必带段', '雨夜便利店', 'TTS 音色', '看片流程 唤醒']

# 他真正说过的句子（原话层必须找得到）
QUOTES = ['珍惜现在这份心情', '合図', '所有话题的中心']


def query_terms(q):
    """按空白切；过长又没空格的中文串再交给 jieba 细分。

    2026-12-03 修：原来只用 q.split()，遇到「雨夜便利店」这种没空格的查询就退化
    成一个整串的字面匹配，正文写成「雨夜，便利店」就被误判成错位。
    只对长中文串细分，短词（TTS / 音色）保持原样，免得把正常用例搞红。
    """
    def is_cjk(s):
        return all('\u4e00' <= ch <= '\u9fff' for ch in s)

    terms = []
    for tok in q.split():
        if len(tok) >= 4 and is_cjk(tok):
            parts = [tok]
            try:
                import jieba
                parts = [w for w in jieba.lcut(tok) if w.strip()] or [tok]
            except Exception:
                pass
            if len(parts) == 1:
                # jieba 没切开（整串在词典里），退一步用双字滑窗：
                # 判定只要求命中其中之一，够用来发现 FTS 与 chunks 串行。
                parts = [tok[i:i + 2] for i in range(len(tok) - 1)]
            terms.extend(parts)
            continue
        terms.append(tok)
    return [t for t in terms if t.strip()]


def main():
    print('— 对齐不变量 & 有结果 —')
    for q in CASES:
        rows = recall(q, 5)
        ok(len(rows) > 0, f'「{q}」有结果', rows)
        terms = query_terms(q)
        bad = []
        for r in rows:
            cid = r.get('id')
            if not cid:
                continue
            body = body_of(cid)
            # 判定放宽成「命中任意一个词」：验证的本意是「FTS 与 chunks 没串行」，
            # 不是「正文逐字包含整句查询」。查得到任何一个实时词就说明没串。
            if body and not any(t in body for t in terms):
                bad.append((r.get('layer'), (r.get('head') or '')[:16]))
        ok(not bad, f'「{q}」每条结果的正文都真的含查询词（错位检测）', bad[:3])

    print('— 原话可达（这一层的本职）—')
    for q in QUOTES:
        rows = recall(q, 5)
        hit = [r for r in rows if r.get('layer') in QUOTE_LAYERS]
        ok(bool(hit), f'「{q}」在 raw / session 里找得到', [r.get('layer') for r in rows])

    print('— 文件可达 —')
    # 2026-11-29 放宽：这条原来要求「docs 层进前 5」，但 docs 只有 34 块、
    # raw 有 9000+ 块，权重又按设计回滚成了「原话优先」——那条断言和设计互相矛盾，
    # 永远红。这里只验证「文档能被检索到、且命中的正文真的含词」，不赌排序。
    rows = recall('必带段', 20)
    docs_hit = [r for r in rows if r.get('layer') == 'docs']
    ok(bool(docs_hit), '「必带段」docs 层能被搜到（前 20）', [r.get('layer') for r in rows][:8])
    # 用整条正文判，不看 snippet（snippet 只截前 180 字，词可能在后半段）
    bad_docs = [r for r in docs_hit if not any(t in (body_of(r.get('id')) or '') for t in ['必带段'])]
    ok(bool(docs_hit) and not bad_docs,
       '「必带段」docs 命中里正文真的含该词（错位检测）',
       [(r.get('head') or '')[:16] for r in bad_docs][:3])

    print('— 按时间找（相对日期 + 补扫不抢位）—')
    # 2026-11-29 加：昨天/前天这类问法里没有可检索的词，要先翻成日期
    exp = subprocess.run([PY, MI, 'expand', '昨天 在干什么'], capture_output=True, text=True, encoding='utf-8',
                         env=dict(os.environ, ANIMA_DATA=DATA, PYTHONIOENCODING='utf-8'))
    ymd = (datetime.date.today() - datetime.timedelta(days=1)).isoformat()
    ok(ymd in (exp.stdout or ''), f'「昨天」翻成 {ymd}', (exp.stdout or '').strip())

    # 2026-11-29 的旧结论：日期不是可靠的检索词——jieba 会把 "2026-11-28" 拆成
    # 2026 / - / 11 / - / 28，于是任何含 "2026" 的块都能命中，排名被今天的会话淹没。
    # 2026-12-05 改成「日期在分词前抠出来、当 FTS 短语用」之后，这条不再成立，
    # 下面改成直接验 recall 能按天取（#71 的验收面）。开文件那条契约继续留着——
    # 它最快、且不依赖索引状态，两条路不冲突。
    rows = recall('2026-10-28', 12)
    dated = [r for r in rows if r.get('id') and '2026-10-28' in (body_of(r.get('id')) or '')]
    ok(len(dated) >= 6, '按日期 recall 有结果（≥6 条那天）', len(dated))
    ok(any(r.get('layer') == 'diary' for r in dated),
       '按日期 recall 能取到那天的日记块（#71 本体）', [r.get('layer') for r in rows])
    stray = [r.get('layer') for r in rows if not r.get('note') and r not in dated]
    ok(not stray, '按日期 recall：结果没有串到别的日子', stray[:3])
    ok(any('2026-10-28' in (body_of(r.get('id')) or '') for r in recall('10月28日', 12) if r.get('id')),
       '不带年份的「10月28日」也能补上年份对上', '')
    ok(bool(recall('2026-10-28 量子纠缠', 5)),
       '日期圈空了会退宽松口径，不会直接把结果清零', '')

    raw_dir = os.path.join(DATA, 'memory', 'raw')
    day_file = os.path.join(raw_dir, '2026-11-28.jsonl')
    ok(os.path.exists(day_file) and os.path.getsize(day_file) > 1000,
       '按天找走文件：raw/2026-11-28.jsonl 在且非空',
       day_file)

    rows = recall('增量索引 跨会话', 10)
    ok(any('2026-11-28' in (r.get('head') or '') for r in rows),
       '补扫不再抢位：历史命中仍在前 10（11-28 的 daily）', [r.get('head') for r in rows])

    print('\n全部通过' if not fails else f'\n有 {len(fails)} 条失败')
    return 1 if fails else 0


if __name__ == '__main__':
    sys.exit(main())
