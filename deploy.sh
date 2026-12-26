#!/usr/bin/env bash
# 一键部署：先 npx wrangler login，再 bash deploy.sh
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -f secrets.json ]; then
  echo "缺少 secrets.json。请先执行：cp secrets.example.json secrets.json"
  echo "然后把里面的 YOUR_ 占位符换成真实值。"
  exit 1
fi

if grep -q 'YOUR_' secrets.json; then
  echo "secrets.json 里还有 YOUR_ 占位符，请先填好："
  echo "  BOT_TOKEN / ADMIN_CODE / WEBHOOK_PATH / TG_SECRET"
  exit 1
fi

# 免浏览器验证：优先使用 API Token（环境变量或 .cloudflare-token 文件）
if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] && [ -f .cloudflare-token ]; then
  CLOUDFLARE_API_TOKEN=$(tr -d '\r\n' < .cloudflare-token)
  export CLOUDFLARE_API_TOKEN
fi

if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
  if ! npx wrangler whoami >/dev/null 2>&1; then
    echo "还没登录 Cloudflare，任选一种方式："
    echo "  1) npx wrangler login          # 浏览器授权（会出现人机验证）"
    echo "  2) 创建 Cloudflare API Token 保存到 .cloudflare-token，再运行本脚本"
    exit 1
  fi
fi

BOT=$(python3 -c "import json;print(json.load(open('secrets.json'))['BOT_TOKEN'])")
WP=$(python3 -c "import json;print(json.load(open('secrets.json'))['WEBHOOK_PATH'])")
TS=$(python3 -c "import json;print(json.load(open('secrets.json'))['TG_SECRET'])")
ADMIN=$(python3 -c "import json;print(json.load(open('secrets.json'))['ADMIN_CODE'])")

echo "1/5 检查 D1 数据库 ..."
ID=$(npx wrangler d1 list --json 2>/dev/null | python3 -c "
import sys, json
try:
    data = json.load(sys.stdin)
except Exception:
    data = []
for d in data:
    if d.get('name') == 'tg-inbox':
        print(d.get('uuid') or d.get('database_id') or '')
        break
" || true)

if [ -z "$ID" ]; then
  echo "创建 D1 数据库 tg-inbox ..."
  OUT=$(npx wrangler d1 create tg-inbox 2>&1)
  echo "$OUT"
  ID=$(printf '%s' "$OUT" | grep -oE '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}' | head -1)
fi

if [ -z "$ID" ]; then
  echo "无法自动获取 database_id，请把上面输出里的 database_id 填进 wrangler.toml 后重试。"
  exit 1
fi

if grep -q 'REPLACE_WITH_DATABASE_ID' wrangler.toml; then
  sed -i "s/REPLACE_WITH_DATABASE_ID/$ID/" wrangler.toml
elif ! grep -q '^\[\[d1_databases\]\]' wrangler.toml; then
  printf '\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "tg-inbox"\ndatabase_id = "%s"\n' "$ID" >> wrangler.toml
fi
echo "database_id = $ID"

echo "2/5 建表 ..."
npx wrangler d1 execute tg-inbox --file=schema.sql --remote

echo "3/5 上传密钥 ..."
npx wrangler secret bulk secrets.json

echo "4/5 部署 Worker ..."
OUT=$(npx wrangler deploy 2>&1)
echo "$OUT"
URL=$(printf '%s' "$OUT" | grep -oE 'https://[A-Za-z0-9._/-]+workers\.dev' | head -1)

if [ -z "$URL" ]; then
  echo "部署成功，但没解析到 workers.dev 地址。"
  echo "请手动把 https://你的域名/webhook/$WP 设到 Telegram。"
  exit 0
fi

echo "5/5 设置 Telegram Webhook ..."
curl -s "https://api.telegram.org/bot$BOT/setWebhook" \
  --data-urlencode "url=$URL/webhook/$WP" \
  --data-urlencode "secret_token=$TS" \
  --data-urlencode 'allowed_updates=["message","callback_query","my_chat_member"]'
echo
echo "部署完成：$URL"
echo "用管理员的 Telegram 账号给机器人发送：/bind $ADMIN"
