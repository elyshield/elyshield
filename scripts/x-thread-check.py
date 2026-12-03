#!/usr/bin/env python3
"""Measure every post in the X thread copy, so the counts in the headings are real."""
import re
import sys
from pathlib import Path

path = Path(sys.argv[1] if len(sys.argv) > 1 else 'docs/x-thread-elyshield-mcp-0.2.0.md')
text = path.read_text(encoding='utf-8')

# Each post: a "## ... " heading followed by its first fenced block.
sections = re.split(r'^## ', text, flags=re.M)[1:]
limit = 280
bad = []
for sec in sections:
    title = sec.splitlines()[0].strip()
    blocks = re.findall(r'```\n(.*?)```', sec, flags=re.S)
    if not blocks:
        continue
    body = blocks[0]
    # X counts characters, not bytes; strip the trailing newline the fence adds.
    body = body.rstrip('\n')
    n = len(body)
    claimed = re.search(r'\((\d+)\)\s*$', title)
    claimed = int(claimed.group(1)) if claimed else None
    if claimed is None:
        claimed = re.search(r'—\s*(\d+)\s*$', title)
        claimed = int(claimed.group(1)) if claimed else None
    flag = 'OK ' if n <= limit else 'OVER'
    drift = '' if claimed == n else f' | heading says {claimed}'
    print(f'{flag} {n:3d}  {title}{drift}')
    if n > limit:
        bad.append((title, n))
    if claimed is not None and claimed != n:
        bad.append((title, f'heading {claimed} != actual {n}'))

# URL policy: X charges 23 chars per link, so raw length understates nothing here
# (these posts contain no links except the last, which is short).
print()
if bad:
    for title, detail in bad:
        print(f'MISMATCH: {title} -> {detail}')
    sys.exit(1)
print(f'All posts under {limit} chars and every heading count matches.')
