# Telegram 私聊转发 + 群管理机器人

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Zzzert/tg-inbox)

**版本：0.01（固定，不随更新变化）**

一个跑在 **Cloudflare Workers + D1** 上的 Telegram 机器人：私聊转发、Cloudflare Turnstile 人机验证、管理员指令、群管理菜单，全部不需要服务器。

- 别人私聊机器人 → 消息（含媒体）转发到管理员 Telegram，带发送人。
- 管理员左滑转发消息回复 → 自动发回原用户。
- 新用户必须先发送 `/start`，完成 **Cloudflare Turnstile** 人机验证（未配置时自动回退到本地算术题），挡住广告和机器人。
- 群管理：欢迎语、进群欢迎、自动回复、指令、黑名单、过滤、广播、统计、多管理员等。

---

## ✨ 功能

### 私聊转发
- 文字、图片、视频、语音、文件、贴纸、动图等原样转发。
- 转发到已绑定的管理员账号，转发头部显示发送人。
- 管理员回复转发消息时，机器人以“引用原消息”的方式发回给用户。
- 回复以机器人身份发出，不暴露管理员账号。

### 人机验证
- 默认方式：**Cloudflare Turnstile**。新用户第一次私聊，机器人发送一个 Mini App 按钮；打开后完成 Cloudflare 验证，验证通过才转发消息。
- 只有 `/start` 能触发验证；未验证时直接发消息不会转发，只会收到“请先 /start”的提醒。
- 验证通过后 **5 分钟内**可以发消息；过期后需要再次发送 `/start` 重新验证。
- 验证按钮链接本身也 5 分钟内有效。管理员可用 `/trust` 永久信任，用 `/reset` 重置。
- 可在私聊里发送 `/menu` → **新人验证** 开启或关闭。
- 如果没配置 `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY`，会自动回退到本地算术题按钮，不依赖外部接口。

### 管理员指令
管理员在私聊里发送，或**回复一条转发消息**再发送：

| 指令 | 作用 |
| --- | --- |
| `/ban` | 封禁用户（静默忽略其消息） |
| `/unban` | 解封用户 |
| `/close` | 关闭对话，通知用户并停止转发 |
| `/open` | 重新开启对话 |
| `/trust` | 永久信任，免人机验证 |
| `/reset` | 重置该用户的验证状态 |
| `/info` | 查看用户 ID、验证、封禁、对话状态 |
| `/cleanup` | 清理 180 天前的旧转发映射 |
| `/unbind` | 解绑当前管理员；`/unbind 用户ID` 解绑指定管理员 |
| `/admins` | 查看当前管理员 ID |
| `/menu` | 打开机器人管理菜单 |
| `/broadcast` | 向所有群组和私聊用户广播 |

也可以直接带用户 ID，例如 `/ban 123456789`。

**怎么用：**
- 方式 A：先**回复一条转发消息**，再发送命令。例如回复用户消息后发送 `/ban`。
- 方式 B：不回复，直接带用户 ID。例如 `/ban 123456789`。
- 只有管理员私聊里这些命令才有效；普通回复会原样发给用户，命令本身不会发给用户。
- 发送 `/help` 可随时在机器人里查看指令用法。

### 群管理
群管理员在群里发送 `/menu` 打开菜单：

- 📌 群组话题模式
- 🎉 设置欢迎语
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
- 💼 企业账号
- 🎫 访客模式

---

## 🚀 部署教程

### 前置准备
- 一个 Telegram bot token：找 [@BotFather](https://t.me/BotFather) `/newbot` 获取。
- 一个 Cloudflare 账号（免费即可）。
- 可选：一个 Telegram 群，把机器人拉进去设为管理员；发送 `/menu` 管理群功能。
- 为了自动回复/过滤能读到群消息，在 BotFather 执行 `/setprivacy` → 选择机器人 → `Disable`。
- 只有第三种方法需要 Node.js 18+。

### 方法一：Cloudflare 网页部署（推荐，不用 wrangler）

1. 点本页顶部的 **Deploy to Cloudflare Workers** 按钮。
2. 按提示授权 GitHub，Cloudflare 会创建一个 Worker。
3. 在 Cloudflare 左侧 **Storage & Databases → D1** 创建数据库 `tg-inbox`。
4. 回到 Worker → **Settings → Bindings → Add → D1 database**：
   - Variable name 填 `DB`
   - 选择刚创建的 `tg-inbox` 数据库
5. 在 D1 数据库的 **Console** 里执行 `schema.sql` 的内容（直接复制粘贴整个文件）。
6. 在 Worker → **Settings → Variables and Secrets** 添加：

   | 名称 | 必填 | 说明 |
   | --- | --- | --- |
   | `BOT_TOKEN` | 是 | BotFather 给的 token |
   | `ADMIN_CODE` | 是 | 管理员绑定口令，自己设一个随机串 |
   | `WEBHOOK_PATH` | 否 | 随机串；不填时 webhook 路径用 `/webhook` |
   | `TG_SECRET` | 否 | Telegram 推送校验；不填时不做这个校验 |
   | `TURNSTILE_SITE_KEY` | 否 | Cloudflare Turnstile 站点 key |
   | `TURNSTILE_SECRET_KEY` | 否 | Cloudflare Turnstile secret key |
   | `OWNER_ID` | 否 | 直接指定管理员数字 ID，可代替 `/bind` |

7. 点击 **Deploy** 或 **Retry deployment**，让绑定和变量生效。
8. 按下面「最后一步：激活 Webhook」设置 webhook。
9. 用管理员 Telegram 账号给机器人发送 `/bind 你的ADMIN_CODE`。

### 方法二：手动复制代码（不用 GitHub）

1. 登录 Cloudflare → **Workers & Pages → Create → Create Worker**。
2. 命名（例如 `tg-inbox`）→ **Deploy**。
3. 点 **Edit code**，用 `src/index.js` 的全部内容覆盖默认代码 → **Deploy**。
4. 按方法一的第 3～7 步添加 D1、执行 `schema.sql`、添加变量。
5. 按下面「最后一步：激活 Webhook」设置 webhook。
6. 用管理员账号给机器人发送 `/bind 你的ADMIN_CODE`。

### 方法三：wrangler CLI 一键部署

```bash
git clone https://github.com/Zzzert/tg-inbox.git
cd tg-inbox
npm install
npx wrangler login
cp secrets.example.json secrets.json
```

编辑 `secrets.json`：

```json
{
  "BOT_TOKEN": "你的机器人 token",
  "ADMIN_CODE": "管理员绑定口令",
  "WEBHOOK_PATH": "随机串",
  "TG_SECRET": "随机串"
}
```

随机串可以用 `openssl rand -hex 16` 生成。然后：

```bash
bash deploy.sh
```

脚本会自动：创建/复用 D1 数据库 → 建表 → 上传密钥 → 部署 Worker → 设置 Telegram Webhook。

脚本还会打印 Worker 地址和绑定命令。然后：

```bash
# 用管理员 Telegram 账号给机器人发送：
/bind 你的ADMIN_CODE
```

> 如果不想走 `wrangler login` 的浏览器人机验证，可以创建 Cloudflare API Token，保存到项目根目录 `.cloudflare-token`，脚本会自动使用：
>
> ```bash
> echo '你的 Cloudflare API Token' > .cloudflare-token
> bash deploy.sh
> ```
>
> `.cloudflare-token` 已在 `.gitignore` 中，不会提交。

### 配置 Cloudflare Turnstile 人机验证

想在机器人里用 Cloudflare 验证，按下面做：

1. Cloudflare Dashboard → **Turnstile** → **Add widget**。
2. Hostname 填你的 Worker 域名（例如 `tg-inbox.你的子域.workers.dev`），模式选 **Managed**。
3. 创建后复制 **Site Key** 和 **Secret Key**。
4. 在 Worker 的 Variables/Secrets（或 `secrets.json`）里设置：
   - `TURNSTILE_SITE_KEY`
   - `TURNSTILE_SECRET_KEY`
5. 重新部署。

验证页面由 Worker 自己提供：`https://<你的 Worker 域名>/verify`。机器人会在用户发送 `/start` 时给出打开页面的按钮；验证链接和验证后的授权都只有 5 分钟有效。

> 不设置这两个值时会自动回退到本地算术题验证。使用 Turnstile 时，组件 Hostname 必须包含你的 Worker 域名。

### 最后一步：激活 Webhook（至关重要）

方法一和方法二需要手动设置 webhook；`deploy.sh` 会自动设置。

**没有设置 `WEBHOOK_PATH` 时：**

```
https://api.telegram.org/bot<你的 BOT_TOKEN>/setWebhook?url=https://<你的 Worker 域名>/webhook
```

**设置了 `WEBHOOK_PATH` 时：**

```
https://api.telegram.org/bot<你的 BOT_TOKEN>/setWebhook?url=https://<你的 Worker 域名>/webhook/<WEBHOOK_PATH>&secret_token=<你的 TG_SECRET>
```

把 `<...>` 替换成实际值，在浏览器打开即可。返回 `{"ok":true,"result":true,"description":"Webhook was set"}` 就成功了。

> 不设置 `TG_SECRET` 时不需要 `secret_token` 参数；设置后两边必须一致。

### 绑定管理员

1. 用**管理员自己的 Telegram 账号**打开与机器人的私聊。
2. 发送：`/bind 你的ADMIN_CODE`
3. 看到“已绑定为管理员”即可。

也可以重复执行 `/bind` 绑定多个管理员。

### 解绑管理员

- `/admins`：查看当前所有管理员 ID。
- `/unbind`：用当前管理员账号发送，解绑自己。
- `/unbind 123456789`：解绑指定用户 ID 的管理员。
- 解绑最后一个管理员后，机器人不会再转发消息给任何人；用管理员账号发送 `/bind 你的ADMIN_CODE` 可以重新绑定。
- 解绑不会改变 `/bind` 的绑定码。要作废旧绑定码，到 Cloudflare Worker 的 Secrets 里修改 `ADMIN_CODE`；旧码立即失效。

> 建议先让新管理员账号 `/bind`，再解绑旧管理员，避免出现没有管理员的空档。

---

## 📖 使用说明

### 私聊转发 + 验证
1. 新用户先发送 `/start`，机器人发送验证按钮；打开并完成 Cloudflare Turnstile 后，5 分钟内可以直接发消息给管理员。（未配置 Turnstile 时是算术题按钮。）
2. 之后用户直接发消息即可。
3. 管理员在 Telegram 里**左滑**转发消息 → 回复 → 机器人把回复发回给用户。
4. 管理员回复 `/ban`、`/close` 等指令时，指令不会发给用户，而是对这条转发消息对应的用户生效。

### 群管理
1. 把机器人拉进群，设为群管理员。
2. 群管理员发送 `/menu`。
3. 按菜单提示操作。

### 自定义底部按钮（仅管理员）
私聊管理员发送 `/menu` → **🕹 底部按钮**，设置的是管理员快捷指令按钮。**这些按钮只显示在管理员自己的私聊底部，普通用户不会看到。**

每行一个，格式：

```
显示文字=命令
```

例如：

```
菜单=/menu
广播=/broadcast
开始=/start
```

也可以只写命令，例如 `/menu`。点按钮后会按命令执行。

- 发送「清除」清空并移除底部键盘。
- 管理员发送 `/start` 或 `/help` 时会重新显示这组按钮。
- 群里的底部按钮仍在群管理菜单 → “🕹 设置底部按钮”，只作用于该群。

### 设置格式

| 项目 | 格式 |
| --- | --- |
| 自动回复 | 每行一条：`关键词=回复内容` |
| 消息模板 | 每行一条：`名称=内容`，用 `{tpl:名称}` 引用 |
| 自定义指令 | 每行一条：`命令=回复内容`（如 `hello=你好`） |
| 黑名单 / 过滤词 | 多个词用逗号或换行分隔 |
| 群底部按钮 | 多个按钮用逗号或换行分隔 |
| 管理员底部按钮 | 每行一个：`显示文字=命令`（仅管理员可见） |
| 多管理员 | 数字 user id，多个用逗号分隔 |
| 清空列表 | 发送 `清除` |

欢迎语可用变量：`{name}`、`{username}`、`{title}`。

### 配置项

| 环境变量 | 必填 | 说明 |
| --- | --- | --- |
| `BOT_TOKEN` | 是 | Telegram bot token |
| `ADMIN_CODE` | 是 | 绑定管理员用的口令（如果设置了 `OWNER_ID` 可不用） |
| `WEBHOOK_PATH` | 否 | webhook 路径中的随机串；不填时用 `/webhook` |
| `TG_SECRET` | 否 | Telegram `secret_token` 校验 |
| `OWNER_ID` | 否 | 直接指定管理员数字 ID |
| `TURNSTILE_SITE_KEY` | 否* | Cloudflare Turnstile 站点 key |
| `TURNSTILE_SECRET_KEY` | 否* | Cloudflare Turnstile secret |

\* 不填会自动回退到本地算术题验证；要用 Cloudflare 验证就填这两项。

---

## ❓ 常见问题（FAQ）

**Q1：机器人不回复、收不到消息？**
检查 webhook 是否设置成功、`BOT_TOKEN` 是否正确、D1 的 `DB` 绑定是否存在并执行过 `schema.sql`。

**Q2：验证按钮点了没反应 / 一直转圈？**
检查：① `TURNSTILE_SITE_KEY`、`TURNSTILE_SECRET_KEY` 是否正确；② Turnstile 组件的域名是否包含你的 Worker 域名；③ webhook 是否包含 `callback_query` 更新；④ Worker 日志里是否有报错。

**Q3：群功能不生效？**
确认：① 群 ID 正确；② 机器人是群管理员；③ BotFather 里已关闭 Group Privacy；④ 发送 `/menu` 的人本身是群管理员。

**Q4：新用户一直不转发？**
默认开启了“新人验证”。让用户先发 `/start` 再点按钮完成 Cloudflare Turnstile（没配置 Turnstile 时是算术题）；或者管理员在私聊 `/menu` → **新人验证** 关闭；或者回复转发消息发 `/trust` 永久信任。

**Q5：截图里的 hCaptcha 人机验证还在？**
那是旧机器人留在聊天记录里的按钮，不是这个项目生成的。在 Telegram 里清空与机器人的旧聊天记录即可。

**Q6：媒体太大转发失败？**
Telegram Bot API 有文件大小限制；超过限制的文件无法转发。

**Q7：换机器人 token 怎么做？**
在 BotFather 用 `/revoke` 重新生成，然后在 Cloudflare 更新 `BOT_TOKEN` 并重新部署，webhook 不需要改。

**Q8：Cloudflare 登录页人机验证太难？**
那是 Cloudflare 登录本身的验证，代码关不掉；可以用 API Token 或已经登录的 wrangler 来避开重复验证。

---

## 🔒 安全注意

- **不要提交 `secrets.json`、`.dev.vars`、`.cloudflare-token`**，仓库已通过 `.gitignore` 忽略。
- 不要把机器人 token、管理员绑定码发到公开地方；token 泄露后在 BotFather `/revoke`。
- 管理员只能通过 `/bind` 口令绑定；绑定码请设置随机串。
- 公开仓库不包含任何个人账号或密钥。

## 已知限制

- 媒体通过 Telegram 转发；超过 Bot API 限制的大文件可能失败。
- 机器人需要是群管理员才能删除消息、欢迎新成员、获取成员数。
- 广播会发送给所有已知群组和私聊过机器人的用户，发送有间隔，避免触发频率限制。
- “企业账号”目前只保存开关状态，完整的 Telegram Business 能力需要另外接入。
- 统计按 UTC 日期记录。
- 验证授权 5 分钟有效；到期后需要再次发送 `/start` 重新验证，管理员 `/trust` 可永久免验证。
- 普通消息不会触发验证；必须由用户先发送 `/start`。
- 使用 Cloudflare Turnstile 时，Turnstile 组件的域名必须包含你的 Worker 域名，否则页面会提示验证失败。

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
├─ VERSION
└─ README.md
```
