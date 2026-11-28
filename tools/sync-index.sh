#!/bin/sh
# 根地址直接返回大厅整页：index.html 是 hall-motion.html 的副本。
# 改完 hall-motion.html 后执行本脚本，两份保持同步。
set -e
cd "$(dirname "$0")/.."
python3 - <<'PY'
import pathlib
hall = pathlib.Path('site/hall-motion.html').read_text()
out = hall.replace('content="https://www.dimanchor.xyz/hall-motion.html"',
                   'content="https://www.dimanchor.xyz/"')
banner = ('<!-- 注意：本文件是 hall-motion.html 的同步副本。根地址直接返回整页，\n'
          '     省掉原来 index.html 再跳一次的往返。改动请改 hall-motion.html，\n'
          '     然后运行 tools/sync-index.sh 同步本文件。 -->\n')
marker = '<!DOCTYPE html>\n'
if marker in out:
    out = out.replace(marker, marker + banner, 1)
else:
    out = banner + out
pathlib.Path('site/index.html').write_text(out)
pathlib.Path('index.html').write_text(out)
print('synced index.html')
PY
