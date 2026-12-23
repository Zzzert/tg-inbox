// Cloudflare Worker: Telegram 私聊转发 + 群管理机器人
// 私聊：转发给已绑定的管理员 Telegram 账户（带发送人）；管理员左滑回复转发消息 -> 发回原用户
// 群组：欢迎语、自动回复、过滤、指令、黑名单、统计、多管理员、广播等

const TG = 'https://api.telegram.org';

const json = (data, status) =>
  new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'POST' && env.WEBHOOK_PATH && url.pathname === '/webhook/' + env.WEBHOOK_PATH) {
      if (env.TG_SECRET && request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.TG_SECRET) {
        return new Response('forbidden', { status: 403 });
      }
      let update = null;
      try { update = await request.json(); } catch (e) {}
      if (update) ctx.waitUntil(handleUpdate(update, env));
      return json({ ok: true });
    }
    return new Response('tg relay bot is running', { status: 200 });
  },
};

// ---------- 基础 ----------

async function tg(env, method, payload) {
  const res = await fetch(TG + '/bot' + env.BOT_TOKEN + '/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(data.description || (method + ' failed'));
  return data.result;
}

async function tgSafe(env, method, payload) {
  try { return await tg(env, method, payload); } catch (e) { return null; }
}

const nowSec = () => Math.floor(Date.now() / 1000);

function parseJson(s, def) {
  try { const v = JSON.parse(s); return v == null ? def : v; } catch (e) { return def; }
}

async function getSetting(env, key, def) {
  const row = await env.DB.prepare('SELECT value FROM bot_settings WHERE key = ?').bind(key).first();
  return row ? row.value : def;
}

async function setSetting(env, key, value) {
  await env.DB.prepare(
    'INSERT INTO bot_settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).bind(key, value).run();
}

async function getAdminIds(env) {
  const arr = parseJson(await getSetting(env, 'admin_ids', '[]'), []);
  return Array.isArray(arr) ? arr : [];
}

async function isBotAdmin(env, userId) {
  if (env.OWNER_ID && String(env.OWNER_ID) === String(userId)) return true;
  const ids = await getAdminIds(env);
  return ids.some((x) => String(x) === String(userId));
}

// ---------- 群组 ----------

const GROUP_COLS = ['type', 'title', 'username', 'welcome', 'join_welcome', 'auto_replies', 'filters', 'blacklist', 'commands', 'buttons', 'templates', 'admins', 'cfg'];

async function getGroup(env, chatId) {
  return env.DB.prepare('SELECT * FROM groups WHERE chat_id = ?').bind(chatId).first();
}

async function setGroupCol(env, chatId, col, value) {
  if (!GROUP_COLS.includes(col)) throw new Error('bad column');
  await env.DB.prepare('UPDATE groups SET ' + col + ' = ? WHERE chat_id = ?').bind(value, chatId).run();
}

async function upsertGroup(env, chat) {
  const row = await getGroup(env, chat.id);
  if (!row) {
    await env.DB.prepare(
      'INSERT OR IGNORE INTO groups (chat_id, type, title, username) VALUES (?,?,?,?)'
    ).bind(chat.id, chat.type || 'group', chat.title || '', chat.username || '').run();
  } else if (chat.title && chat.title !== row.title) {
    await setGroupCol(env, chat.id, 'title', chat.title);
    if (chat.username) await setGroupCol(env, chat.id, 'username', chat.username);
  }
}

const CFG_DEFAULTS = { topic: 0, silent: 0, quote: 1, delete_filter: 1, welcome_enabled: 1 };

function groupCfg(group) {
  return Object.assign({}, CFG_DEFAULTS, parseJson(group && group.cfg, {}));
}

async function isGroupAdmin(env, chatId, userId) {
  if (await isBotAdmin(env, userId)) return true;
  const g = await getGroup(env, chatId);
  if (g) {
    const ids = parseJson(g.admins, []);
    if (Array.isArray(ids) && ids.some((x) => String(x) === String(userId))) return true;
  }
  try {
    const m = await tg(env, 'getChatMember', { chat_id: chatId, user_id: userId });
    return m && (m.status === 'creator' || m.status === 'administrator');
  } catch (e) {
    return false;
  }
}

// ---------- 等待输入 ----------

async function setPending(env, chatId, userId, action) {
  await env.DB.prepare(
    'INSERT INTO pending (chat_id,user_id,action,created_at) VALUES (?,?,?,?) ' +
    'ON CONFLICT(chat_id,user_id) DO UPDATE SET action = excluded.action, created_at = excluded.created_at'
  ).bind(chatId, userId, action, nowSec()).run();
}

async function takePending(env, chatId, userId) {
  const row = await env.DB.prepare('SELECT action, created_at FROM pending WHERE chat_id = ? AND user_id = ?').bind(chatId, userId).first();
  if (!row) return null;
  await env.DB.prepare('DELETE FROM pending WHERE chat_id = ? AND user_id = ?').bind(chatId, userId).run();
  if (nowSec() - row.created_at > 600) return null;
  return row.action;
}

async function clearPending(env, chatId, userId) {
  await env.DB.prepare('DELETE FROM pending WHERE chat_id = ? AND user_id = ?').bind(chatId, userId).run();
}

async function promptInput(env, chatId, userId, action, text, extraOpts) {
  await setPending(env, chatId, userId, action);
  const o = Object.assign(
    { reply_markup: { inline_keyboard: [[{ text: '取消', callback_data: 'm:cancel' }]] } },
    extraOpts || {}
  );
  await send(env, chatId, text, o);
}

async function send(env, chatId, text, extra) {
  return tgSafe(env, 'sendMessage', Object.assign({ chat_id: chatId, text: text }, extra || {}));
}

function ctxOpts(msg, cfg, extra, noQuote) {
  const o = Object.assign({}, extra || {});
  if (cfg && cfg.topic && msg && msg.is_topic_message && msg.message_thread_id) {
    o.message_thread_id = msg.message_thread_id;
  }
  if (!noQuote && cfg && cfg.quote !== 0 && msg && msg.message_id) {
    o.reply_to_message_id = msg.message_id;
  }
  return o;
}

// ---------- 更新分发 ----------

async function handleUpdate(update, env) {
  if (update.callback_query) return handleCallback(update.callback_query, env);
  if (update.my_chat_member) return handleMyChatMember(update.my_chat_member, env);
  if (update.message) return handleMessage(update.message, env);
}

async function handleMyChatMember(upd, env) {
  const chat = upd.chat;
  if (!chat) return;
  const status = upd.new_chat_member && upd.new_chat_member.status;
  if (status === 'member' || status === 'administrator') {
    if (chat.type === 'group' || chat.type === 'supergroup' || chat.type === 'channel') await upsertGroup(env, chat);
  } else if (status === 'left' || status === 'kicked') {
    await env.DB.prepare('DELETE FROM groups WHERE chat_id = ?').bind(chat.id).run();
  }
}

async function handleMessage(msg, env) {
  const type = msg.chat && msg.chat.type;
  if (type === 'private') return handlePrivate(msg, env);
  if (type === 'group' || type === 'supergroup') return handleGroup(msg, env);
  if (type === 'channel') { await upsertGroup(env, msg.chat); return; }
}

// ---------- 私聊：绑定 / 转发 / 回复 ----------

async function handlePrivate(msg, env) {
  const userId = msg.from.id;
  const text = msg.text || '';

  // 绑定管理员：/bind <ADMIN_CODE>
  const bindMatch = text.match(/^\/(?:bind|login)\s+(\S+)/);
  if (bindMatch) {
    const code = env.ADMIN_CODE || env.INBOX_TOKEN;
    if (code && bindMatch[1] === code) {
      const ids = await getAdminIds(env);
      if (!ids.some((x) => String(x) === String(userId))) {
        ids.push(userId);
        await setSetting(env, 'admin_ids', JSON.stringify(ids));
      }
      await send(env, msg.chat.id, '✅ 已绑定为管理员。\n别人私聊机器人时，我会把消息转发到你这里（带发送人）；你左滑那条转发消息回复即可发回对方。');
    } else {
      await send(env, msg.chat.id, '绑定码不正确。');
    }
    return;
  }

  if (await isBotAdmin(env, userId)) {
    await handleAdminPrivate(msg, env);
    return;
  }

  const guest = await getSetting(env, 'guest', '1');
  if (guest !== '0') await forwardToAdmins(msg, env);
}

async function forwardToAdmins(msg, env) {
  const ids = await getAdminIds(env);
  if (!ids.length) return;
  const now = nowSec();
  for (const adminId of ids) {
    if (String(adminId) === String(msg.from.id)) continue;
    try {
      const fm = await tg(env, 'forwardMessage', {
        chat_id: adminId,
        from_chat_id: msg.chat.id,
        message_id: msg.message_id,
      });
      await env.DB.prepare(
        'INSERT INTO relay_map (admin_chat_id, admin_message_id, user_chat_id, user_message_id, created_at) VALUES (?,?,?,?,?)'
      ).bind(adminId, fm.message_id, msg.chat.id, msg.message_id, now).run();
    } catch (e) {}
  }
}

async function handleAdminPrivate(msg, env) {
  const text = msg.text || '';

  // 管理员对转发消息的回复 -> 发回原用户
  if (msg.reply_to_message) {
    const handled = await handleAdminReply(msg, env);
    if (handled) return;
  }

  if (text === '取消') {
    await clearPending(env, msg.chat.id, msg.from.id);
    await send(env, msg.chat.id, '已取消。');
    return;
  }

  const pending = await takePending(env, msg.chat.id, msg.from.id);
  if (pending) { await applyPending(msg, env, pending, null); return; }

  if (/^\/(menu|admin)(@\w+)?$/.test(text)) {
    await send(env, msg.chat.id, '🛠 机器人管理', { reply_markup: mainMenu('private') });
    return;
  }

  const bc = text.match(/^\/broadcast(?:\s+([\s\S]+))?$/);
  if (bc) {
    if (bc[1]) {
      const res = await doBroadcast(env, bc[1].trim());
      await send(env, msg.chat.id, '📡 广播完成：成功 ' + res.ok + '，失败 ' + res.fail + '，目标 ' + res.total + ' 个会话。');
    } else {
      await promptInput(env, msg.chat.id, msg.from.id, 'broadcast', '📡 请发送要广播的内容（文字）。');
    }
    return;
  }

  if (/^\/(start|help)(@\w+)?$/.test(text)) {
    await send(env, msg.chat.id, '私聊转发机器人：\n• 别人私聊机器人 → 自动转发给你（带发送人）\n• 你左滑转发消息回复 → 直接发回给对方\n• 管理菜单：/menu\n• 绑定管理员：/bind 绑定码');
    return;
  }
}

async function handleAdminReply(msg, env) {
  const reply = msg.reply_to_message;
  const adminChatId = msg.chat.id;

  const row = await env.DB.prepare(
    'SELECT user_chat_id, user_message_id FROM relay_map WHERE admin_chat_id = ? AND admin_message_id = ? ORDER BY id DESC LIMIT 1'
  ).bind(adminChatId, reply.message_id).first();

  let target = row ? row.user_chat_id : null;
  let originalMsgId = row ? row.user_message_id : null;

  if (!target) {
    const fo = reply.forward_origin;
    const su = fo && fo.sender_user;
    if (su && su.id) target = su.id;
  }
  if (!target) return false;

  const base = { chat_id: target, from_chat_id: adminChatId, message_id: msg.message_id };
  try {
    if (originalMsgId) {
      await tg(env, 'copyMessage', Object.assign({}, base, { reply_parameters: { message_id: Number(originalMsgId) } }));
    } else {
      await tg(env, 'copyMessage', base);
    }
  } catch (e) {
    try {
      await tg(env, 'copyMessage', base);
    } catch (e2) {
      await send(env, adminChatId, '❌ 发送失败：' + (e2.message || ''));
      return true;
    }
  }

  await tgSafe(env, 'setMessageReaction', {
    chat_id: adminChatId,
    message_id: msg.message_id,
    reaction: [{ type: 'emoji', emoji: '✅' }],
  });
  return true;
}

// ---------- 群组 ----------

async function handleGroup(msg, env) {
  const chat = msg.chat;
  await upsertGroup(env, chat);
  await bumpStats(env, chat.id);

  const group = await getGroup(env, chat.id);
  const cfg = groupCfg(group);
  const text = msg.text || '';
  const from = msg.from || {};
  const userId = from.id;

  if (Array.isArray(msg.new_chat_members) && msg.new_chat_members.length) {
    await handleNewMembers(msg, env, group, cfg);
  }

  // 管理员等待输入
  if (text && (await isGroupAdmin(env, chat.id, userId))) {
    const pending = await takePending(env, chat.id, userId);
    if (pending) { await applyPending(msg, env, pending, group); return; }
  }

  // 管理面板 / 底部按钮
  if (/^\/(admin|settings)(@\w+)?(\s|$)/.test(text) || /^\/menu(@\w+)?(\s|$)/.test(text)) {
    const admin = await isGroupAdmin(env, chat.id, userId);
    if (!admin) return;
    if (/^\/menu/.test(text)) {
      await sendButtons(env, msg, group, cfg);
    } else {
      await send(env, chat.id, '🛠 群管理面板', ctxOpts(msg, cfg, { reply_markup: mainMenu('group') }, false));
    }
    return;
  }

  // 广播（机器人管理员）
  const bc = text.match(/^\/broadcast(?:\s+([\s\S]+))?$/);
  if (bc && (await isBotAdmin(env, userId))) {
    if (bc[1]) {
      const res = await doBroadcast(env, bc[1].trim());
      await send(env, chat.id, '📡 广播完成：成功 ' + res.ok + '，失败 ' + res.fail + '，目标 ' + res.total + ' 个会话。', ctxOpts(msg, cfg, null, false));
    } else {
      await promptInput(env, chat.id, userId, 'broadcast', '📡 请发送要广播的内容（文字）。', ctxOpts(msg, cfg, null, false));
    }
    return;
  }

  // 命令
  if (text.startsWith('/')) {
    const m = text.match(/^\/([A-Za-z0-9_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/);
    if (m) {
      const name = m[1];
      if (name === 'start') {
        if (cfg.welcome_enabled && group.welcome) {
          await send(env, chat.id, renderText(group.welcome, msg, group, msg.from), ctxOpts(msg, cfg, null, false));
        }
        return;
      }
      const cmds = parseJson(group.commands, {});
      if (cmds && typeof cmds[name] === 'string') {
        await send(env, chat.id, renderText(cmds[name], msg, group, msg.from), ctxOpts(msg, cfg, null, false));
        return;
      }
    }
    return;
  }

  const isAdmin = await isGroupAdmin(env, chat.id, userId);
  if (isAdmin) return;

  const low = text.toLowerCase();

  // 自动回复
  if (!cfg.silent) {
    const rules = parseJson(group.auto_replies, []);
    for (const r of rules) {
      if (r && r.k && low.includes(String(r.k).toLowerCase())) {
        await send(env, chat.id, renderText(r.r, msg, group, msg.from), ctxOpts(msg, cfg, null, false));
        break;
      }
    }
  }

  // 过滤 + 黑名单
  if (text) {
    const filters = parseJson(group.filters, []);
    const black = parseJson(group.blacklist, []);
    let hit = null;
    for (const w of filters) if (w && low.includes(String(w).toLowerCase())) { hit = 'filter'; break; }
    if (!hit) for (const w of black) if (w && low.includes(String(w).toLowerCase())) { hit = 'black'; break; }
    if (hit === 'filter' && cfg.delete_filter) {
      await tgSafe(env, 'deleteMessage', { chat_id: chat.id, message_id: msg.message_id });
    } else if (hit === 'black') {
      await tgSafe(env, 'deleteMessage', { chat_id: chat.id, message_id: msg.message_id });
      if (!cfg.silent) {
        await send(env, chat.id, '⚠️ 消息包含屏蔽内容，已被删除。', ctxOpts(msg, cfg, null, true));
      }
    }
  }
}

async function handleNewMembers(msg, env, group, cfg) {
  const members = (msg.new_chat_members || []).filter((m) => !m.is_bot);
  if (!members.length) return;
  const tpl = group.join_welcome || '欢迎 {name} 加入 {title} 🎉';
  for (const m of members) {
    await send(env, msg.chat.id, renderText(tpl, msg, group, m), ctxOpts(msg, cfg, null, false));
  }
}

function renderText(tpl, msg, group, member) {
  if (!tpl) return '';
  const m = member || (msg && msg.from) || {};
  const name = m.first_name || m.username || '朋友';
  const vars = {
    name: name,
    username: m.username ? '@' + m.username : '',
    title: (group && group.title) || (msg && msg.chat && msg.chat.title) || '本群',
  };
  let out = String(tpl);
  const tpls = parseJson(group && group.templates, {});
  out = out.replace(/\{tpl:([A-Za-z0-9_\-]+)\}/g, (s, k) => (tpls && tpls[k]) || '');
  out = out.replace(/\{(\w+)\}/g, (s, k) => (vars[k] != null ? vars[k] : ''));
  return out;
}

async function bumpStats(env, chatId) {
  const day = new Date().toISOString().slice(0, 10);
  await env.DB.prepare(
    'INSERT INTO stats (chat_id, day, msgs) VALUES (?,?,1) ON CONFLICT(chat_id, day) DO UPDATE SET msgs = msgs + 1'
  ).bind(chatId, day).run();
}

// ---------- 菜单 ----------

function mainMenu(scope) {
  if (scope === 'private') {
    return {
      inline_keyboard: [
        [{ text: '📡 广播', callback_data: 'm:broadcast' }, { text: '👥 我的群组/频道', callback_data: 'm:groups' }],
        [{ text: '🎫 访客模式', callback_data: 'm:guest' }, { text: '💼 企业账号', callback_data: 'm:biz' }],
        [{ text: '🔄 刷新', callback_data: 'm:back' }],
      ],
    };
  }
  return {
    inline_keyboard: [
      [{ text: '📌 群组话题模式', callback_data: 'm:topic' }, { text: '📊 统计', callback_data: 'm:stats' }],
      [{ text: '🎉 设置欢迎语', callback_data: 'm:welcome' }, { text: '🎊 设置进群欢迎', callback_data: 'm:join' }],
      [{ text: '🤖 设置自动回复', callback_data: 'm:auto' }, { text: '🕹 设置底部按钮', callback_data: 'm:buttons' }],
      [{ text: '✍️ 设置消息模板', callback_data: 'm:tpl' }, { text: '💡 设置指令', callback_data: 'm:cmd' }],
      [{ text: '❌ 黑名单', callback_data: 'm:black' }, { text: '🧹 消息过滤', callback_data: 'm:filter' }],
      [{ text: '📡 广播', callback_data: 'm:broadcast' }, { text: '⚙️ 个性化设置', callback_data: 'm:custom' }],
      [{ text: '👮 多管理员', callback_data: 'm:admins' }, { text: '👥 我的群组/频道', callback_data: 'm:groups' }],
      [{ text: '💼 企业账号', callback_data: 'm:biz' }, { text: '🎫 访客模式', callback_data: 'm:guest' }],
    ],
  };
}

function customKeyboard(cfg) {
  const mark = (b) => (b ? '✅ ' : '⬜ ');
  return {
    inline_keyboard: [
      [{ text: mark(cfg.silent) + '静默自动回复', callback_data: 'm:cfg:silent' }],
      [{ text: mark(cfg.quote) + '回复时引用原消息', callback_data: 'm:cfg:quote' }],
      [{ text: mark(cfg.topic) + '群组话题模式', callback_data: 'm:cfg:topic' }],
      [{ text: '« 返回', callback_data: 'm:back' }],
    ],
  };
}

function adminsKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '➕ 添加管理员', callback_data: 'm:admin_add' }],
      [{ text: '➖ 移除管理员', callback_data: 'm:admin_remove' }],
      [{ text: '« 返回', callback_data: 'm:back' }],
    ],
  };
}

async function sendButtons(env, msg, group, cfg) {
  const labels = parseJson(group.buttons, []);
  if (!labels.length) {
    await send(env, msg.chat.id, '还没有设置底部按钮，先到管理面板里设置。');
    return;
  }
  const rows = [];
  for (let i = 0; i < labels.length; i += 2) {
    rows.push(labels.slice(i, i + 2).map((l) => ({ text: String(l) })));
  }
  await send(env, msg.chat.id, '👇 请选择：', Object.assign({
    reply_markup: { keyboard: rows, resize_keyboard: true },
  }, ctxOpts(msg, cfg, null, false)));
}

async function buildStats(env, chatId) {
  const day = new Date().toISOString().slice(0, 10);
  const row = await env.DB.prepare('SELECT msgs FROM stats WHERE chat_id = ? AND day = ?').bind(chatId, day).first();
  let count = 0;
  try { count = await tg(env, 'getChatMemberCount', { chat_id: chatId }); } catch (e) {}
  return '📊 统计\n今日消息：' + ((row && row.msgs) || 0) + '\n成员数：' + (count || '未知') + '\n日期(UTC)：' + day;
}

async function buildGroupsList(env) {
  const { results } = await env.DB.prepare('SELECT chat_id, title, username, type FROM groups ORDER BY chat_id LIMIT 80').all();
  if (!results.length) return '还没有群组。把机器人拉进群并设为管理员即可。';
  const lines = results.map((g, i) => (i + 1) + '. ' + (g.title || '未命名') + (g.username ? ' @' + g.username : ''));
  return '👥 我的群组/频道：\n' + lines.join('\n');
}

// ---------- 回调 ----------

async function handleCallback(cq, env) {
  const data = cq.data || '';
  const msg = cq.message;
  if (!msg || !msg.chat) { await tgSafe(env, 'answerCallbackQuery', { callback_query_id: cq.id }); return; }
  const chat = msg.chat;
  const userId = cq.from.id;
  const scope = chat.type === 'private' ? 'private' : 'group';
  const authorized = scope === 'private' ? await isBotAdmin(env, userId) : await isGroupAdmin(env, chat.id, userId);
  if (!authorized) {
    await tgSafe(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '无权限' });
    return;
  }
  await tgSafe(env, 'answerCallbackQuery', { callback_query_id: cq.id });

  const parts = data.split(':');
  const action = parts[1] || '';
  const arg = parts[2] || '';
  const group = scope === 'group' ? await getGroup(env, chat.id) : null;
  const cfg = groupCfg(group);
  const hdrOpts = ctxOpts(msg, cfg, null, false);

  const edit = async (text, markup) => {
    try {
      await tg(env, 'editMessageText', { chat_id: chat.id, message_id: msg.message_id, text: text, reply_markup: markup });
    } catch (e) {
      await send(env, chat.id, text, Object.assign({}, hdrOpts, markup ? { reply_markup: markup } : {}));
    }
  };

  if (action === 'cancel') { await clearPending(env, chat.id, userId); await edit('已取消。', mainMenu(scope)); return; }
  if (action === 'back') { await edit(scope === 'private' ? '🛠 机器人管理' : '🛠 群管理面板', mainMenu(scope)); return; }
  if (action === 'topic') {
    if (!group) { await send(env, chat.id, '该功能只能在群组里使用。'); return; }
    const c = groupCfg(group); c.topic = c.topic ? 0 : 1;
    await setGroupCol(env, group.chat_id, 'cfg', JSON.stringify(c));
    await edit('📌 群组话题模式：' + (c.topic ? '已开启' : '已关闭'), mainMenu(scope));
    return;
  }
  if (action === 'stats') {
    if (scope !== 'group') { await send(env, chat.id, '请在群组里使用统计。'); return; }
    await send(env, chat.id, await buildStats(env, chat.id), hdrOpts); return;
  }
  if (action === 'welcome') { if (!group) { await send(env, chat.id, '群组专用功能。'); return; } await promptInput(env, chat.id, userId, 'welcome', '请发送群欢迎语。\n可用变量：{name} {username} {title} {tpl:模板名}', hdrOpts); return; }
  if (action === 'join') { if (!group) { await send(env, chat.id, '群组专用功能。'); return; } await promptInput(env, chat.id, userId, 'join', '请发送进群欢迎语。\n可用变量：{name} {username} {title} {tpl:模板名}', hdrOpts); return; }
  if (action === 'auto') { if (!group) { await send(env, chat.id, '群组专用功能。'); return; } await promptInput(env, chat.id, userId, 'auto', '请发送自动回复规则，每行一条：\n关键词=回复内容\n可发送「清除」清空。', hdrOpts); return; }
  if (action === 'buttons') { if (!group) { await send(env, chat.id, '群组专用功能。'); return; } await promptInput(env, chat.id, userId, 'buttons', '请发送底部按钮文字，用逗号或换行分隔（会覆盖现有按钮）。', hdrOpts); return; }
  if (action === 'tpl') { if (!group) { await send(env, chat.id, '群组专用功能。'); return; } await promptInput(env, chat.id, userId, 'tpl', '请发送消息模板，每行一条：\n名称=内容\n可用 {tpl:名称} 引用。', hdrOpts); return; }
  if (action === 'cmd') { if (!group) { await send(env, chat.id, '群组专用功能。'); return; } await promptInput(env, chat.id, userId, 'cmd', '请发送自定义指令，每行一条：\n命令=回复内容\n例如：hello=你好呀', hdrOpts); return; }
  if (action === 'black') { if (!group) { await send(env, chat.id, '群组专用功能。'); return; } await promptInput(env, chat.id, userId, 'black', '请发送黑名单词，多个用逗号或换行分隔。可发送「清除」清空。', hdrOpts); return; }
  if (action === 'filter') { if (!group) { await send(env, chat.id, '群组专用功能。'); return; } await promptInput(env, chat.id, userId, 'filter', '请发送过滤词，多个用逗号或换行分隔。可发送「清除」清空。', hdrOpts); return; }
  if (action === 'broadcast') {
    if (!(await isBotAdmin(env, userId))) { await send(env, chat.id, '仅机器人管理员可用。'); return; }
    await promptInput(env, chat.id, userId, 'broadcast', '📡 请发送要广播的内容（文字）。', hdrOpts); return;
  }
  if (action === 'custom') { if (!group) { await send(env, chat.id, '请在群组里使用个性化设置。'); return; } await edit('⚙️ 个性化设置', customKeyboard(groupCfg(group))); return; }
  if (action === 'cfg') {
    if (!group) return;
    const c = groupCfg(group);
    if (['silent', 'quote', 'topic'].includes(arg)) { c[arg] = c[arg] ? 0 : 1; await setGroupCol(env, group.chat_id, 'cfg', JSON.stringify(c)); }
    await edit('⚙️ 个性化设置', customKeyboard(c)); return;
  }
  if (action === 'admins') {
    if (!group) { await send(env, chat.id, '群组专用功能。'); return; }
    const ids = parseJson(group.admins, []);
    await edit('👮 多管理员\n当前：' + (ids.length ? ids.join(', ') : '无') + '\n\n这些用户可以管理本群的机器人设置。', adminsKeyboard()); return;
  }
  if (action === 'admin_add') { if (!group) return; await promptInput(env, chat.id, userId, 'admin_add', '请发送要添加的用户 ID（数字），多个用逗号分隔。', hdrOpts); return; }
  if (action === 'admin_remove') { if (!group) return; await promptInput(env, chat.id, userId, 'admin_remove', '请发送要移除的用户 ID，多个用逗号分隔。', hdrOpts); return; }
  if (action === 'groups') {
    if (!(await isBotAdmin(env, userId))) { await send(env, chat.id, '仅机器人管理员可用。'); return; }
    await send(env, chat.id, await buildGroupsList(env), hdrOpts); return;
  }
  if (action === 'biz') {
    const cur = await getSetting(env, 'business', '0'); const nv = cur === '1' ? '0' : '1';
    await setSetting(env, 'business', nv);
    await edit('💼 企业账号模式：' + (nv === '1' ? '已开启' : '已关闭'), mainMenu(scope)); return;
  }
  if (action === 'guest') {
    const cur = await getSetting(env, 'guest', '1'); const nv = cur === '1' ? '0' : '1';
    await setSetting(env, 'guest', nv);
    await edit('🎫 访客模式：' + (nv === '1' ? '已开启（陌生人私聊会转发给管理员）' : '已关闭（忽略陌生人私聊）'), mainMenu(scope)); return;
  }
}

// ---------- 输入落地 ----------

async function applyPending(msg, env, action, group) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const text = (msg.text || '').trim();
  const scope = msg.chat.type === 'private' ? 'private' : 'group';
  const cfg = groupCfg(group);
  const base = group ? ctxOpts(msg, cfg, null, false) : {};

  if (!text) {
    await send(env, chatId, '请发送文字内容。', base);
    await setPending(env, chatId, userId, action);
    return;
  }
  if (text === '取消' || text.toLowerCase() === 'cancel') {
    await send(env, chatId, '已取消。', base);
    return;
  }

  if (action === 'broadcast') {
    if (!(await isBotAdmin(env, userId))) { await send(env, chatId, '仅机器人管理员可用。', base); return; }
    const res = await doBroadcast(env, text);
    await send(env, chatId, '📡 广播完成：成功 ' + res.ok + '，失败 ' + res.fail + '，目标 ' + res.total + ' 个会话。', base);
    return;
  }

  if (!group || scope === 'private') {
    await send(env, chatId, '该设置只能在群组里操作。', base);
    return;
  }

  if (action === 'welcome') { await setGroupCol(env, group.chat_id, 'welcome', text); await send(env, chatId, '✅ 欢迎语已设置。', base); return; }
  if (action === 'join') { await setGroupCol(env, group.chat_id, 'join_welcome', text); await send(env, chatId, '✅ 进群欢迎语已设置。', base); return; }
  if (action === 'auto') {
    if (text === '清除') { await setGroupCol(env, group.chat_id, 'auto_replies', '[]'); await send(env, chatId, '✅ 已清空自动回复。', base); return; }
    const rules = parseJson(group.auto_replies, []);
    for (const line of text.split(/\n+/)) {
      const i = line.indexOf('=');
      if (i > 0) {
        const k = line.slice(0, i).trim(); const r = line.slice(i + 1).trim();
        if (!k) continue;
        const idx = rules.findIndex((x) => x && x.k === k);
        if (idx >= 0) rules[idx] = { k: k, r: r }; else rules.push({ k: k, r: r });
      }
    }
    await setGroupCol(env, group.chat_id, 'auto_replies', JSON.stringify(rules));
    await send(env, chatId, '✅ 自动回复已保存（共 ' + rules.length + ' 条）。', base);
    return;
  }
  if (action === 'buttons') {
    const labels = text === '清除' ? [] : text.split(/[\n,，]+/).map((s) => s.trim()).filter(Boolean);
    await setGroupCol(env, group.chat_id, 'buttons', JSON.stringify(labels));
    await send(env, chatId, '✅ 底部按钮已保存（' + labels.length + ' 个）。发送 /menu 显示。', base);
    if (labels.length) {
      const rows = [];
      for (let i = 0; i < labels.length; i += 2) rows.push(labels.slice(i, i + 2).map((l) => ({ text: l })));
      await send(env, chatId, '👇 底部按钮已更新：', Object.assign({ reply_markup: { keyboard: rows, resize_keyboard: true } }, base));
    }
    return;
  }
  if (action === 'tpl' || action === 'cmd') {
    const col = action === 'tpl' ? 'templates' : 'commands';
    if (text === '清除') { await setGroupCol(env, group.chat_id, col, '{}'); await send(env, chatId, '✅ 已清空。', base); return; }
    const cur = parseJson(group[col], {});
    let count = 0;
    for (const line of text.split(/\n+/)) {
      const i = line.indexOf('=');
      if (i > 0) {
        let k = line.slice(0, i).trim();
        if (action === 'cmd') k = k.replace(/^\//, '');
        const v = line.slice(i + 1).trim();
        if (k) { cur[k] = v; count++; }
      }
    }
    await setGroupCol(env, group.chat_id, col, JSON.stringify(cur));
    await send(env, chatId, '✅ 已保存 ' + count + ' 条' + (action === 'tpl' ? '模板' : '指令') + '。', base);
    return;
  }
  if (action === 'black' || action === 'filter') {
    const col = action === 'black' ? 'blacklist' : 'filters';
    if (text === '清除') { await setGroupCol(env, group.chat_id, col, '[]'); await send(env, chatId, '✅ 已清空。', base); return; }
    const words = parseJson(group[col], []);
    let added = 0;
    for (const w of text.split(/[\n,，]+/).map((s) => s.trim()).filter(Boolean)) {
      if (!words.includes(w)) { words.push(w); added++; }
    }
    await setGroupCol(env, group.chat_id, col, JSON.stringify(words));
    await send(env, chatId, '✅ 已保存 ' + added + ' 个词，共 ' + words.length + ' 个。', base);
    return;
  }
  if (action === 'admin_add' || action === 'admin_remove') {
    const ids = parseJson(group.admins, []);
    const nums = text.split(/[\n,，\s]+/).map((s) => s.trim()).filter((s) => /^-?\d+$/.test(s)).map(Number);
    let changed = 0;
    if (action === 'admin_add') {
      for (const n of nums) if (!ids.includes(n)) { ids.push(n); changed++; }
    } else {
      for (const n of nums) { const i = ids.indexOf(n); if (i >= 0) { ids.splice(i, 1); changed++; } }
    }
    await setGroupCol(env, group.chat_id, 'admins', JSON.stringify(ids));
    await send(env, chatId, '✅ 已更新，当前管理员：' + (ids.length ? ids.join(', ') : '无'), base);
    return;
  }
}

// ---------- 广播 ----------

async function doBroadcast(env, text) {
  const { results: gs } = await env.DB.prepare('SELECT chat_id FROM groups').all();
  const { results: us } = await env.DB.prepare('SELECT DISTINCT user_chat_id FROM relay_map').all();
  const seen = new Set();
  const targets = [];
  for (const x of gs.concat(us.map((u) => ({ chat_id: u.user_chat_id })))) {
    if (!seen.has(x.chat_id)) { seen.add(x.chat_id); targets.push(x.chat_id); }
  }
  const pieces = splitText(text, 4096);
  let ok = 0, fail = 0;
  for (const id of targets) {
    try {
      for (const p of pieces) await tg(env, 'sendMessage', { chat_id: id, text: p });
      ok++;
    } catch (e) {
      fail++;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  return { ok: ok, fail: fail, total: targets.length };
}

function splitText(text, max) {
  const out = [];
  let t = text;
  while (t.length > max) { out.push(t.slice(0, max)); t = t.slice(max); }
  out.push(t);
  return out;
}
