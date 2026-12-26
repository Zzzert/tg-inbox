-- 机器人设置（管理员 id、访客模式等）
CREATE TABLE IF NOT EXISTS bot_settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- 转发映射：管理员聊天的转发消息 id -> 原用户
CREATE TABLE IF NOT EXISTS relay_map (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_chat_id INTEGER NOT NULL,
  admin_message_id INTEGER NOT NULL,
  user_chat_id INTEGER NOT NULL,
  user_message_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_relay_admin ON relay_map (admin_chat_id, admin_message_id);
CREATE INDEX IF NOT EXISTS idx_relay_user ON relay_map (user_chat_id);

-- 群组管理
CREATE TABLE IF NOT EXISTS groups (
  chat_id INTEGER PRIMARY KEY,
  type TEXT,
  title TEXT,
  username TEXT,
  welcome TEXT DEFAULT '',          -- /start 欢迎语
  join_welcome TEXT DEFAULT '',     -- 进群欢迎
  auto_replies TEXT DEFAULT '[]',   -- [{k,r}]
  filters TEXT DEFAULT '[]',        -- 过滤词数组
  blacklist TEXT DEFAULT '[]',      -- 黑名单词数组
  commands TEXT DEFAULT '{}',       -- {命令: 回复}
  buttons TEXT DEFAULT '[]',        -- 底部按钮文字
  templates TEXT DEFAULT '{}',      -- {模板名: 内容}
  admins TEXT DEFAULT '[]',         -- 额外管理员 user_id
  cfg TEXT DEFAULT '{}'             -- {topic,silent,quote,delete_filter,welcome_enabled}
);

-- 等待管理员输入设置
CREATE TABLE IF NOT EXISTS pending (
  chat_id INTEGER,
  user_id INTEGER,
  action TEXT,
  created_at INTEGER,
  PRIMARY KEY (chat_id, user_id)
);

-- 群消息统计
CREATE TABLE IF NOT EXISTS stats (
  chat_id INTEGER,
  day TEXT,
  msgs INTEGER DEFAULT 0,
  PRIMARY KEY (chat_id, day)
);

-- 私聊用户状态（本地人机验证 / 封禁 / 关闭对话 / 待转发消息）
CREATE TABLE IF NOT EXISTS users (
  user_id INTEGER PRIMARY KEY,
  name TEXT,
  username TEXT,
  verified_at INTEGER DEFAULT 0,
  trusted INTEGER DEFAULT 0,
  banned INTEGER DEFAULT 0,
  closed INTEGER DEFAULT 0,
  verify_sent_at INTEGER DEFAULT 0,
  pending_msg_id INTEGER,
  first_seen INTEGER,
  last_seen INTEGER
);

-- 未验证用户的 /start 提醒节流
CREATE TABLE IF NOT EXISTS verify_reminders (
  user_id INTEGER PRIMARY KEY,
  last_at INTEGER
);
