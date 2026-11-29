#!/usr/bin/env python
# test-recall.py —— 召回回归（2026-11-29）
#
# 为什么要有它：今天查「雨夜便利店」时，返回的第一条在讲人格 ④「干活不附和」，
# 风马牛不相及。根因不是排序算法，是 FTS 倒排和 chunks 错位——chunks 的 id 会复用，
# 旧内容的词表挂在了新行上。这种错「看起来像排序差」，实际是数据坏了，最难看出来。
#
# 两类断言：
#   ① 对齐不变量：**每条结果的整条正文必须真的含查询词之一**（错位立刻红）
#   ② 目标可达：已知的几处内容必须出现在前几名（排序退化会红）
#
# 用法：python test-recall.py        （需要先 build 过索引）
import json
import os
import sqlite3
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get('ANIMA_DATA') or os.path.abspath(os.path.join(HERE, '..'))
DB = os.path.join(DATA, 'memory', 'index', 'mem.db')
PY = sys.executable
MI = os.path.join(HERE, 'mem-index.py')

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


CASES = [
    ('雨夜便利店', {'docs': 3, 'decay': 1}),
    ('必带段', {'docs': 1}),
    ('图生图', {'docs': 3}),
]


def main():
    for q, expect in CASES:
        rows = recall(q, 5)
        ok(len(rows) > 0, f'「{q}」有结果', rows)
        terms = [t for t in q.split() if t]
        bad = []
        for r in rows:
            cid = r.get('id')
            if not cid:
                continue  # 兜底条目（最近 raw 补扫）没有 id
            body = body_of(cid)
            if body and not any(t in body for t in terms):
                bad.append((r.get('layer'), (r.get('head') or '')[:16]))
        ok(not bad, f'「{q}」每条结果的正文都真的含查询词（错位检测）', bad[:3])
        for layer, topn in expect.items():
            idx = next((i + 1 for i, r in enumerate(rows) if r.get('layer') == layer), None)
            ok(idx is not None and idx <= topn, f'「{q}」{layer} 层进前 {topn}（实际 {idx}）', idx)

    print('\n全部通过' if not fails else f'\n有 {len(fails)} 条失败')
    return 1 if fails else 0


if __name__ == '__main__':
    sys.exit(main())
