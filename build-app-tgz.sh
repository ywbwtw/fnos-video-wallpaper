#!/bin/bash
# 生成 fpk 内嵌的 app.tgz（仅打包 app/ 目录）。
# 注意：META-INF/ 签名、checksums.json 与 manifest 的 checksum 字段需用飞牛官方
# 打包/签名工具重新生成，本脚本不处理。
set -euo pipefail
cd "$(dirname "$0")"

rm -f app.tgz
tar -czf app.tgz -C app .

echo "app.tgz 已生成：$(du -h app.tgz | cut -f1)，条目 $(tar -tzf app.tgz | wc -l) 个"
