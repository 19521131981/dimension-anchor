#!/usr/bin/env python3
"""把大厅用到的 9 个样式按原 link 顺序拼成 hall-bundle.css。
   源文件保留，其他页面仍可单独引用。改完任一源文件后执行本脚本。"""
import re, pathlib
ROOT = pathlib.Path(__file__).resolve().parent.parent
ORDER = ['hall.css','hall-motion.css','hall-scene.css','hall-portals.css',
         'hall-hidden.css','ambient.css','hall-premium.css','typography.css','auth.css']
parts = ['/* DIMENSION ANCHOR — 大厅样式合并包（由 tools/build-hall-css.py 生成，勿手改） */\n']
for name in ORDER:
    parts.append(f'\n/* ===== {name} ===== */\n')
    parts.append((ROOT / 'site/assets/css' / name).read_text())
out = ''.join(parts)
out = re.sub(r'/\*[\s\S]*?\*/', '', out)
out = re.sub(r'[ \t]+\n', '\n', out)
out = re.sub(r'\n{2,}', '\n', out)
out = '/* DIMENSION ANCHOR — 大厅样式合并包（已去注释） */\n' + out.strip() + '\n'
for p in [ROOT / 'site/assets/css/hall-bundle.css', ROOT / 'assets/css/hall-bundle.css']:
    p.write_text(out)
print('hall-bundle.css', len(out), 'bytes')
