# Telegram 私聊转发 + 群管理机器人

一个跑在 **Cloudflare Workers + D1** 上的个人 Telegram 机器人，不需要服务器，也不需要网页。

## 功能

### 私聊转发
- 别人私聊机器人 → 消息原样转发到已绑定的管理员 Telegram 账号（保留发送人）。
- 管理员左滑那条转发消息 → 回复 → 机器人把回复（文字或媒体）发回原用户。
- 支持文字、图片、视频、语音、文件、贴纸、动图等。
- 回复以机器人身份发出，不暴露管理员账号。

### 群管理
在群里发送 `/menu`（群管理员）会打开管理菜单：

- 📌 群组话题模式
- 🎉 设置欢迎语（`/start`）
- 🎊 设置进群欢迎
- 🤖 设置自动回复
- 🕹 设置底部按钮
- ✍️ 设置消息模板
- 💡 设置指令
- ❌ 黑名单
- 🧹 消息过滤
- 📡 广播
- ⚙️ 个性化设置
- 📊 统计
- 👮 多管理员
- 👥 我的群组/频道
- 💼 企业账号（状态开关）
- 🎫 访客模式

## 部署

### 前置
- 一个 Telegram bot token（找 @BotFather 创建）
- Cloudflare 账号
- Node.js 18+（自带 npm / npx）

### 步骤

```bash
git clone <你的仓库地址>
cd tg-inbox
npm install
npx wrangler login
cp secrets.example.json secrets.json
```

编辑 `secrets.json`，填入四个值：

```json
{
  "BOT_TOKEN": "从 @BotFather 拿到的 token",
  "ADMIN_CODE": "自己设一个管理员绑定码",
  "WEBHOOK_PATH": "随机串，用来做 webhook 路径",
  "TG_SECRET": "随机串，用来校验 Telegram 推送"
}
```

随机串可以这样生成：

```bash
openssl rand -hex 16
```

然后一键部署：

```bash
bash deploy.sh
```

脚本会自动：创建/复用 D1 数据库 → 建表 → 上传密钥 → 部署 Worker → 设置 Telegram Webhook。

部署完成后，脚本会打印一个地址，以及类似下面的提示：

```
用管理员的 Telegram 账号给机器人发送：/bind 你的ADMIN_CODE
```

### 免浏览器人机验证：Cloudflare API Token

Cloudflare 登录页的人机验证无法通过代码关闭。如果不想每次部署都走浏览器授权，可以创建一个 API Token：

1. Cloudflare 控制台 → **My Profile** → **API Tokens** → **Create Token**
2. 用 **Edit Cloudflare Workers** 模板；如果脚本要建 D1，请确认有 D1 编辑权限
3. 复制 token，保存到项目根目录的 `.cloudflare-token` 文件（只放一行 token）
4. 以后直接运行 `bash deploy.sh`，脚本会自动读取它，不再弹出浏览器验证

`.cloudflare-token` 已在 `.gitignore` 中，不会被提交。也可以在运行时用环境变量：

```bash
CLOUDFLARE_API_TOKEN=你的token bash deploy.sh
```

### 绑定管理员

1. 用**管理员自己的 Telegram 账号**打开与机器人的私聊。
2. 发送：`/bind 你的ADMIN_CODE`
3. 看到“已绑定为管理员”即可。

> Telegram 机器人无法仅凭 @用户名 发消息，必须先由该账号给机器人发消息。绑定命令会记下这个账号的数字 ID。

可以重复绑定多个管理员账号。也可以在 Cloudflare 变量里设置 `OWNER_ID`（纯数字 user id）额外指定管理员。

### 手动部署（不用脚本）

```bash
npx wrangler d1 create tg-inbox
# 把输出的 database_id 填进 wrangler.toml

npx wrangler d1 execute tg-inbox --file=schema.sql --remote
npx wrangler secret bulk secrets.json
npx wrangler deploy
```

然后把 webhook 指向 Worker：

```bash
BOT='你的 BOT_TOKEN'
URL='https://你的域名.workers.dev'
WP='你的 WEBHOOK_PATH'
SECRET='你的 TG_SECRET'

curl -s "https://api.telegram.org/bot$BOT/setWebhook" \
  --data-urlencode "url=$URL/webhook/$WP" \
  --data-urlencode "secret_token=$SECRET" \
  --data-urlencode 'allowed_updates=["message","callback_query","my_chat_member"]'
```

## 使用说明

### 私聊转发
- 其他人私聊机器人，消息会转发到管理员账号，转发头部显示发送人。
- 管理员在 Telegram 里**左滑**那条转发消息，点“回复”，输入内容发送。
- 机器人会把这条回复发回给原用户，并引用原消息。
- 管理员在私聊里发送 `/menu` 可打开机器人管理菜单（广播、群组列表、访客模式、企业账号）。

### 群管理
1. 把机器人拉进群，设为群管理员。
2. 群管理员发送 `/menu`。
3. 按菜单提示操作。

为了自动回复、过滤和黑名单能读取群消息，建议在 @BotFather 里执行：
`/setprivacy` → 选择机器人 → `Disable`。

### 设置格式

| 项目 | 格式 |
| --- | --- |
| 自动回复 | 每行一条：`关键词=回复内容` |
| 消息模板 | 每行一条：`名称=内容`，用 `{tpl:名称}` 引用 |
| 自定义指令 | 每行一条：`命令=回复内容`（如 `hello=你好`） |
| 黑名单 / 过滤词 | 多个词用逗号或换行分隔 |
| 底部按钮 | 多个按钮用逗号或换行分隔 |
| 多管理员 | 数字 user id，多个用逗号分隔 |
| 清空列表 | 发送 `清除` |

欢迎语里可用变量：`{name}`、`{username}`、`{title}`。

## 配置项

| 环境变量 | 必填 | 说明 |
| --- | --- | --- |
| `BOT_TOKEN` | 是 | Telegram bot token |
| `ADMIN_CODE` | 是 | 绑定管理员用的口令 |
| `WEBHOOK_PATH` | 是 | webhook 路径中的随机串 |
| `TG_SECRET` | 是 | Telegram `secret_token` 校验 |
| `OWNER_ID` | 否 | 额外指定管理员数字 ID |

## 安全注意

- **不要提交 `secrets.json`、`.dev.vars`**，仓库已通过 `.gitignore` 忽略。公开仓库里只保留 `secrets.example.json`。
- 不要把机器人 token、绑定码发到公开地方；token 泄露后可在 @BotFather 用 `/revoke` 重新生成。
- 管理员只能通过 `/bind` 口令绑定，源码和 README 中不写任何个人账号。
- 绑定码等同于管理员口令，请设置得足够随机。

## 已知限制

- 媒体通过 Telegram 转发；超过 Bot API 限制的大文件可能失败。
- 机器人需要是群管理员才能删除消息、欢迎新成员、获取成员数。
- 广播会发送给所有已知群组和私聊过机器人的用户，发送有间隔，避免触发频率限制。
- “企业账号”目前只保存开关状态，完整的 Telegram Business 能力需要另外接入。
- 统计按 UTC 日期记录。

## 目录

```
tg-inbox/
├─ wrangler.toml
├─ schema.sql
├─ package.json
├─ deploy.sh
├─ secrets.example.json
├─ .dev.vars.example
├─ .gitignore
├─ src/index.js
└─ README.md
```
