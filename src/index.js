// Cloudflare Worker: Telegram 私聊转发 + 群管理机器人
// 私聊：转发给已绑定的管理员 Telegram 账户（带发送人）；管理员左滑回复转发消息 -> 发回原用户
// 群组：欢迎语、自动回复、过滤、指令、黑名单、统计、多管理员、广播等

const TG = 'https://api.telegram.org';
const VERIFY_TTL_SECONDS = 300;

const json = (data, status) =>
  new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Cloudflare Turnstile 验证页与验证 API
    if (request.method === 'GET' && url.pathname === '/verify') {
      return serveVerifyPage(env);
    }
    if (request.method === 'POST' && url.pathname === '/api/turnstile') {
      return handleTurnstileVerify(request, env);
    }

    const webhookPath = env.WEBHOOK_PATH ? '/webhook/' + env.WEBHOOK_PATH : '/webhook';
    const isWebhook = request.method === 'POST' && (
      url.pathname === webhookPath || (!env.WEBHOOK_PATH && url.pathname === '/')
    );
    if (isWebhook) {
      if (env.TG_SECRET && request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.TG_SECRET) {
        return new Response('forbidden', { status: 403 });
      }
      let update = null;
      try { update = await request.json(); } catch (e) {}
      if (update) ctx.waitUntil(handleUpdate(update, env, url.origin));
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

// ---------- 全局底部按钮（私聊） ----------

function parseBottomButtons(raw) {
  const arr = parseJson(raw, []);
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    if (typeof item === 'string') {
      const s = item.trim();
      if (s) out.push({ label: s, action: s });
      continue;
    }
    if (item && typeof item.label === 'string') {
      const label = item.label.trim();
      if (!label) continue;
      const action = typeof item.action === 'string' && item.action.trim() ? item.action.trim() : label;
      out.push({ label: label, action: action });
    }
  }
  return out;
}

function parseBottomButtonInput(text) {
  if (text === '清除') return [];
  const out = [];
  for (const line of String(text || '').split(/\n+/)) {
    const s = line.trim();
    if (!s) continue;
    const i = s.indexOf('=');
    let label = s;
    let action = s;
    if (i > 0) {
      label = s.slice(0, i).trim();
      action = s.slice(i + 1).trim() || label;
    }
    if (label) out.push({ label: label, action: action });
  }
  return out;
}

function buildReplyKeyboard(buttons) {
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) {
    rows.push(buttons.slice(i, i + 2).map((b) => ({ text: b.label })));
  }
  return { keyboard: rows, resize_keyboard: true, is_persistent: true };
}

async function bottomKeyboardMarkup(env) {
  const btns = parseBottomButtons(await getSetting(env, 'bottom_buttons', '[]'));
  if (!btns.length) return undefined;
  return { reply_markup: buildReplyKeyboard(btns) };
}

async function mapBottomButton(env, text) {
  const btns = parseBottomButtons(await getSetting(env, 'bottom_buttons', '[]'));
  const hit = btns.find((b) => b.label === text);
  if (hit && hit.action && hit.action !== text) return hit.action;
  return null;
}

// ---------- 更新分发 ----------

async function handleUpdate(update, env, origin) {
  if (update.callback_query) return handleCallback(update.callback_query, env);
  if (update.my_chat_member) return handleMyChatMember(update.my_chat_member, env);
  if (update.message) return handleMessage(update.message, env, origin);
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

async function handleMessage(msg, env, origin) {
  const type = msg.chat && msg.chat.type;
  if (type === 'private') return handlePrivate(msg, env, origin);
  if (type === 'group' || type === 'supergroup') return handleGroup(msg, env);
  if (type === 'channel') { await upsertGroup(env, msg.chat); return; }
}

// ---------- 私聊：绑定 / 转发 / 回复 ----------

async function handlePrivate(msg, env, origin) {
  const userId = msg.from.id;
  let text = msg.text || '';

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
  if (guest === '0') return;

  const user = await ensureUser(env, msg.from);
  if (!user || user.banned || user.closed) return;

  const verifyOn = (await getSetting(env, 'verify', '1')) !== '0';
  const verified = isVerifiedUser(user);

  // 只有 /start 可以触发人机验证
  if (/^\/start(@\w+)?(\s|$)/.test(text)) {
    if (verifyOn && !verified) {
      await maybeSendVerification(msg, env, user, origin, true);
    } else {
      await send(env, msg.chat.id, '请直接发送消息，管理员会收到。');
    }
    return;
  }

  // 未验证用户发普通消息：只提醒发 /start，不转发、不触发验证
  if (verifyOn && !verified) {
    await sendVerifyReminder(msg, env, user);
    return;
  }

  if (text.startsWith('/')) {
    if (/^\/help(@\w+)?(\s|$)/.test(text)) {
      await send(env, msg.chat.id, '请直接发送消息，管理员会收到。');
    }
    return;
  }

  await forwardToAdmins(msg, env);
}

// ---------- 私聊用户状态 / 本地数学验证 ----------

async function ensureUser(env, from) {
  const now = nowSec();
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || '';
  await env.DB.prepare(
    'INSERT INTO users (user_id, name, username, first_seen, last_seen) VALUES (?,?,?,?,?) ' +
    'ON CONFLICT(user_id) DO UPDATE SET name = excluded.name, username = excluded.username, last_seen = excluded.last_seen'
  ).bind(from.id, name, from.username || '', now, now).run();
  return env.DB.prepare('SELECT * FROM users WHERE user_id = ?').bind(from.id).first();
}

function isVerifiedUser(user) {
  if (!user) return false;
  if (user.trusted) return true;
  if (!user.verified_at) return false;
  return (nowSec() - user.verified_at) < VERIFY_TTL_SECONDS;
}

function secureRandInt(min, max) {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return min + (buf[0] % (max - min + 1));
}

function shuffled(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = secureRandInt(0, i);
    const t = arr[i];
    arr[i] = arr[j];
    arr[j] = t;
  }
  return arr;
}

function makeMathQuestion(userId) {
  const a = secureRandInt(2, 9);
  const b = secureRandInt(2, 9);
  const ans = a + b;
  const exp = nowSec() + VERIFY_TTL_SECONDS;
  const opts = new Set([ans]);
  while (opts.size < 4) {
    const delta = secureRandInt(1, 6) * (secureRandInt(0, 1) ? 1 : -1);
    const v = ans + delta;
    if (v > 0) opts.add(v);
  }
  const values = shuffled(Array.from(opts));
  const buttons = [];
  for (let i = 0; i < values.length; i += 2) {
    const row = [];
    for (let j = i; j < Math.min(i + 2, values.length); j++) {
      row.push({
        text: String(values[j]),
        callback_data: 'v:' + userId + ':' + (values[j] === ans ? '1' : '0') + ':' + exp,
      });
    }
    buttons.push(row);
  }
  return { text: a + ' + ' + b + ' = ?（点选正确答案）', buttons: buttons };
}

async function maybeSendVerification(msg, env, user, origin, force) {
  const now = nowSec();
  if (force) {
    if (user.verify_sent_at && now - user.verify_sent_at < 10) return;
  } else if (user.verify_sent_at && now - user.verify_sent_at < 60) {
    return;
  }

  if (env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY && origin) {
    const challenge = await signVerifyToken(env, user.user_id);
    const url = origin.replace(/\/+$/, '') + '/verify?t=' + encodeURIComponent(challenge);
    await send(env, msg.chat.id, '🛡 为防止广告和机器人骚扰，请先完成 Cloudflare 人机验证。\n点下面的按钮，在打开的页面里完成验证。此验证链接 5 分钟内有效。', {
      reply_markup: { inline_keyboard: [[{ text: '🛡 打开 Cloudflare 验证', web_app: { url: url } }]] },
    });
  } else {
    const q = makeMathQuestion(user.user_id);
    await send(env, msg.chat.id, '🛡 为防止广告骚扰，请先完成一个简单验证（5 分钟内有效）：\n' + q.text, {
      reply_markup: { inline_keyboard: q.buttons },
    });
  }
  await env.DB.prepare('UPDATE users SET verify_sent_at = ? WHERE user_id = ?').bind(now, user.user_id).run();
}

async function sendVerifyReminder(msg, env, user) {
  const now = nowSec();
  const row = await env.DB.prepare('SELECT last_at FROM verify_reminders WHERE user_id = ?').bind(user.user_id).first();
  if (row && now - row.last_at < 60) return;
  await env.DB.prepare(
    'INSERT INTO verify_reminders (user_id,last_at) VALUES (?,?) ' +
    'ON CONFLICT(user_id) DO UPDATE SET last_at = excluded.last_at'
  ).bind(user.user_id, now).run();
  await send(env, msg.chat.id, '请先发送 /start 完成人机验证；验证通过后 5 分钟内可以发送消息。');
}

async function verifyUserAndForward(env, userId) {
  const now = nowSec();
  const cutoff = now - VERIFY_TTL_SECONDS;
  // 原子地占用一次验证机会，避免重复点击导致重复转发
  const claim = await env.DB.prepare(
    'UPDATE users SET verified_at = ?, verify_sent_at = 0, pending_msg_id = NULL, last_seen = ? ' +
    'WHERE user_id = ? AND trusted = 0 AND (verified_at = 0 OR verified_at < ?)'
  ).bind(now, now, userId, cutoff).run();
  const changed = (claim && claim.meta && claim.meta.changes) || 0;
  if (!changed) return false;

  await send(env, userId, '✅ 验证通过，5 分钟内可以直接发送消息。过期后请再次发送 /start 重新验证。');
  return true;
}

async function handleVerifyCallback(cq, env) {
  const data = cq.data || '';
  const parts = data.split(':');
  const targetId = Number(parts[1]);
  const correct = parts[2] === '1';
  const exp = Number(parts[3] || 0);
  const clickerId = cq.from.id;

  if (!targetId || clickerId !== targetId) {
    await tgSafe(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '这不是你的验证。' });
    return;
  }

  if (!exp || exp < nowSec()) {
    await tgSafe(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '验证已过期，请再次发送 /start。' });
    return;
  }

  const user = await env.DB.prepare('SELECT * FROM users WHERE user_id = ?').bind(clickerId).first();
  if (user && isVerifiedUser(user)) {
    await tgSafe(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '已经验证过了。' });
    return;
  }

  if (!correct) {
    await tgSafe(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '❌ 答案不对，再试一次。' });
    return;
  }

  await tgSafe(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '✅ 验证通过' });
  if (cq.message) {
    await tgSafe(env, 'editMessageReplyMarkup', {
      chat_id: cq.message.chat.id,
      message_id: cq.message.message_id,
      reply_markup: { inline_keyboard: [] },
    });
  }
  await verifyUserAndForward(env, clickerId);
}

// ---------- Cloudflare Turnstile ----------

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function signVerifyToken(env, userId) {
  const exp = nowSec() + VERIFY_TTL_SECONDS;
  const msg = userId + '.' + exp;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(env.BOT_TOKEN), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(msg));
  const hex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
  return msg + '.' + hex;
}

async function verifyVerifyToken(env, token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const userId = Number(parts[0]);
  const exp = Number(parts[1]);
  const sig = parts[2];
  if (!userId || !exp || exp < nowSec()) return null;
  const msg = userId + '.' + exp;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(env.BOT_TOKEN), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const calc = await crypto.subtle.sign('HMAC', key, enc.encode(msg));
  const hex = Array.from(new Uint8Array(calc)).map((b) => b.toString(16).padStart(2, '0')).join('');
  if (!timingSafeEqualHex(hex, sig)) return null;
  return userId;
}

async function validateInitData(initData, botToken) {
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');
    const dataCheckString = Array.from(params.entries())
      .map(([k, v]) => k + '=' + v)
      .sort()
      .join('\n');
    const enc = new TextEncoder();
    const baseKey = await crypto.subtle.importKey('raw', enc.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const secretKey = await crypto.subtle.sign('HMAC', baseKey, enc.encode(botToken));
    const key = await crypto.subtle.importKey('raw', secretKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, enc.encode(dataCheckString));
    const hex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
    if (!timingSafeEqualHex(hex, hash)) return null;
    const authDate = Number(params.get('auth_date') || 0);
    if (!authDate || Math.abs(nowSec() - authDate) > 86400) return null;
    const user = JSON.parse(params.get('user') || 'null');
    if (!user || !user.id) return null;
    return user;
  } catch (e) {
    return null;
  }
}

async function verifyTurnstile(env, token, ip) {
  const form = new FormData();
  form.append('secret', env.TURNSTILE_SECRET_KEY);
  form.append('response', token);
  if (ip) form.append('remoteip', ip);
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
  return res.json().catch(() => ({ success: false }));
}

async function handleTurnstileVerify(request, env) {
  try {
    if (!env.BOT_TOKEN) return json({ ok: false, error: '机器人未配置 BOT_TOKEN' }, 500);
    if (!env.TURNSTILE_SECRET_KEY) return json({ ok: false, error: 'Turnstile 未配置' }, 500);
    let body = {};
    try { body = await request.json(); } catch (e) {}
    const initData = String(body.initData || '');
    const token = String(body.token || '');
    if (!initData || !token) return json({ ok: false, error: '缺少验证参数' }, 400);

    const user = await validateInitData(initData, env.BOT_TOKEN);
    if (!user) return json({ ok: false, error: 'Telegram 身份校验失败，请从机器人聊天里重新打开' }, 401);
    const userId = Number(user.id);
    if (!userId) return json({ ok: false, error: '用户身份无效' }, 401);

    const challengeUserId = await verifyVerifyToken(env, String(body.challenge || ''));
    if (!challengeUserId) return json({ ok: false, error: '验证链接已过期，请回到聊天发送 /start 重新获取' }, 400);
    if (Number(challengeUserId) !== userId) return json({ ok: false, error: '验证链接与当前账号不匹配' }, 401);

    const row = await env.DB.prepare('SELECT * FROM users WHERE user_id = ?').bind(userId).first();
    if (!row) return json({ ok: false, error: '请先给机器人发一条消息，再点验证按钮' }, 400);
    if (row.banned) return json({ ok: false, error: '账号已被封禁' }, 403);
    if (isVerifiedUser(row)) return json({ ok: true, already: true });

    const ip = request.headers.get('CF-Connecting-IP') || '';
    const cf = await verifyTurnstile(env, token, ip);
    if (!cf || !cf.success) return json({ ok: false, error: 'Cloudflare 验证未通过，请重试' }, 400);

    await verifyUserAndForward(env, userId);
    return json({ ok: true });
  } catch (e) {
    return json({ ok: false, error: String((e && e.message) || e) }, 500);
  }
}

function serveVerifyPage(env) {
  const siteKey = String(env.TURNSTILE_SITE_KEY || '');
  if (!siteKey) {
    return new Response('<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;padding:24px">Cloudflare Turnstile 未配置：请在 Worker 变量里设置 TURNSTILE_SITE_KEY 和 TURNSTILE_SECRET_KEY。</body>', {
      status: 500,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }
  const siteKeyJson = JSON.stringify(siteKey);
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>人机验证</title>
<style>
  *{box-sizing:border-box}
  html,body{margin:0;min-height:100%;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;background:#f3f6fb;color:#111827}
  .wrap{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}
  .card{width:100%;max-width:390px;background:#fff;border-radius:20px;padding:26px 22px 22px;box-shadow:0 12px 40px rgba(15,23,42,.12);text-align:center}
  .icon{width:64px;height:64px;border-radius:50%;background:#e0f2fe;display:flex;align-items:center;justify-content:center;margin:0 auto 14px;font-size:30px}
  h1{font-size:22px;margin:0 0 8px}
  p{font-size:14px;line-height:1.6;color:#4b5563;margin:0 0 16px}
  #cf{display:flex;justify-content:center;margin:10px 0 14px;min-height:65px}
  button{width:100%;border:0;border-radius:12px;padding:14px;font-size:15px;font-weight:700;color:#fff;background:#2563eb;cursor:pointer}
  button:disabled{opacity:.45;cursor:default}
  #msg{min-height:22px;margin-top:12px;font-size:13px;color:#b91c1c}
  #msg.ok{color:#15803d}
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <div class="icon">🛡</div>
    <h1>人机验证</h1>
    <p>为防止广告和机器人骚扰，请先完成一次 Cloudflare 验证。验证通过后会自动返回聊天。</p>
    <div id="cf"></div>
    <button id="go" disabled>验证并继续</button>
    <div id="msg"></div>
  </div>
</div>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<script>
  var siteKey = ${siteKeyJson};
  var challenge = new URLSearchParams(location.search).get('t') || '';
  var cfToken = '';
  var msgEl = document.getElementById('msg');
  var goEl = document.getElementById('go');
  function show(t, ok) { msgEl.textContent = t || ''; msgEl.className = ok ? 'ok' : ''; }
  if (!challenge) show('请回到机器人聊天，发送 /start 获取验证按钮。');
  function initTurnstile() {
    if (!window.turnstile) { show('Cloudflare 验证组件加载失败，请刷新重试。'); return; }
    turnstile.render('#cf', {
      sitekey: siteKey,
      callback: function (token) { cfToken = token; goEl.disabled = false; show(''); },
      'expired-callback': function () { cfToken = ''; goEl.disabled = true; show('验证已过期，请重新完成。'); },
      'error-callback': function () { show('验证组件出错，请刷新重试。'); }
    });
  }
  try {
    if (window.Telegram && Telegram.WebApp) Telegram.WebApp.ready();
  } catch (e) {}
  goEl.addEventListener('click', function () {
    var initData = '';
    try { initData = (window.Telegram && Telegram.WebApp && Telegram.WebApp.initData) || ''; } catch (e) {}
    if (!initData) { show('请在 Telegram 中打开本页面。'); return; }
    if (!challenge) { show('验证链接无效，请回到机器人聊天发送 /start。'); return; }
    if (!cfToken) { show('请先完成上面的验证。'); return; }
    goEl.disabled = true;
    show('正在验证...');
    fetch('/api/turnstile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ initData: initData, token: cfToken, challenge: challenge })
    }).then(function (r) { return r.json().catch(function () { return {}; }); }).then(function (data) {
      if (data && data.ok) {
        show('✅ 验证通过，请返回 Telegram。', true);
        setTimeout(function () { try { if (window.Telegram && Telegram.WebApp) Telegram.WebApp.close(); } catch (e) {} }, 1200);
      } else {
        show('❌ ' + ((data && data.error) || '验证失败，请重试'));
        goEl.disabled = false;
        if (window.turnstile) { try { turnstile.reset(); } catch (e) {} }
      }
    }).catch(function () {
      show('网络错误，请重试。');
      goEl.disabled = false;
    });
  });
</script>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" async defer onload="initTurnstile()"></script>
</body>
</html>`;
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

async function forwardToAdmins(msg, env) {
  return forwardToAdminsRaw(env, msg.chat.id, msg.message_id, msg.from.id);
}

async function forwardToAdminsRaw(env, fromChatId, messageId, fromUserId) {
  const ids = await getAdminIds(env);
  if (!ids.length) return 0;
  const now = nowSec();
  let ok = 0;
  for (const adminId of ids) {
    if (String(adminId) === String(fromUserId)) continue;
    try {
      const fm = await tg(env, 'forwardMessage', {
        chat_id: adminId,
        from_chat_id: fromChatId,
        message_id: messageId,
      });
      await env.DB.prepare(
        'INSERT INTO relay_map (admin_chat_id, admin_message_id, user_chat_id, user_message_id, created_at) VALUES (?,?,?,?,?)'
      ).bind(adminId, fm.message_id, fromChatId, messageId, now).run();
      ok++;
    } catch (e) {}
  }
  return ok;
}

async function handleAdminPrivate(msg, env) {
  let text = msg.text || '';
  const mappedBottom = await mapBottomButton(env, text);
  if (mappedBottom) text = mappedBottom;

  if (text === '取消') {
    await clearPending(env, msg.chat.id, msg.from.id);
    await send(env, msg.chat.id, '已取消。');
    return;
  }

  const pending = await takePending(env, msg.chat.id, msg.from.id);
  if (pending) { await applyPending(msg, env, pending, null); return; }

  const unbindMatch = text.match(/^\/unbind(?:@\w+)?(?:\s+(-?\d+))?$/i);
  if (unbindMatch) {
    await handleAdminUnbind(msg, env, unbindMatch[1]);
    return;
  }
  if (/^\/admins(?:@\w+)?$/i.test(text)) {
    await handleListAdmins(msg, env);
    return;
  }

  const cmd = parseAdminCommand(text);
  if (cmd) {
    await handleAdminUserCommand(msg, env, cmd.cmd, cmd.arg);
    return;
  }

  // 管理员对转发消息的回复 -> 发回原用户
  if (msg.reply_to_message) {
    const handled = await handleAdminReply(msg, env);
    if (handled) return;
  }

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
    await send(env, msg.chat.id, '私聊转发机器人：\n• 别人私聊机器人 → 自动转发给你（带发送人）\n• 你左滑转发消息回复 → 直接发回给对方\n\n管理员指令（私聊机器人发送，或先回复转发消息再发送）：\n/ban — 封禁：回复转发消息，或 /ban 用户ID\n/unban — 解封：/unban 用户ID\n/close — 结束对话（回复转发消息）\n/open — 重新开启对话\n/trust — 永久免验证\n/reset — 重置验证\n/info — 查看用户信息\n/cleanup — 清理 180 天前的转发映射\n/unbind — 解绑当前管理员（或 /unbind 用户ID）\n/admins — 查看当前管理员\n\n普通回复会直接发回给用户；/menu 打开管理菜单。', await bottomKeyboardMarkup(env));
    return;
  }
}

async function handleListAdmins(msg, env) {
  const ids = await getAdminIds(env);
  await send(env, msg.chat.id, '当前管理员：\n' + (ids.length ? ids.map((id) => '• ' + id).join('\n') : '无'));
}

async function handleAdminUnbind(msg, env, arg) {
  const ids = await getAdminIds(env);
  const sender = msg.from.id;
  const target = arg ? Number(arg) : sender;
  if (!ids.some((x) => String(x) === String(target))) {
    await send(env, msg.chat.id, '用户 ' + target + ' 不是管理员。\n当前管理员：' + (ids.length ? ids.join(', ') : '无'));
    return;
  }
  const rest = ids.filter((x) => String(x) !== String(target));
  await setSetting(env, 'admin_ids', JSON.stringify(rest));
  const extra = { reply_markup: { remove_keyboard: true } };
  if (String(target) === String(sender)) {
    const msgText = '✅ 已解绑管理员 ' + target + '。' + (rest.length ? '\n剩余管理员：' + rest.join(', ') : '\n现在没有管理员了；用管理员账号发送 /bind 你的 ADMIN_CODE 可以重新绑定。');
    await send(env, msg.chat.id, msgText, extra);
  } else {
    await send(env, msg.chat.id, '✅ 已解绑管理员 ' + target + '。' + (rest.length ? '\n剩余管理员：' + rest.join(', ') : '\n现在没有管理员了。'), extra);
    await send(env, target, 'ℹ️ 你已被解除管理员绑定。', extra);
  }
}

function parseAdminCommand(text) {
  const m = String(text || '').match(/^\/(ban|unban|close|open|trust|reset|info|cleanup)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
  return m ? { cmd: m[1].toLowerCase(), arg: (m[2] || '').trim() } : null;
}

async function resolveAdminTarget(msg, arg, env) {
  if (msg.reply_to_message) {
    const row = await env.DB.prepare(
      'SELECT user_chat_id FROM relay_map WHERE admin_chat_id = ? AND admin_message_id = ? ORDER BY id DESC LIMIT 1'
    ).bind(msg.chat.id, msg.reply_to_message.message_id).first();
    if (row) return row.user_chat_id;
  }
  const m = String(arg || '').match(/(-?\d+)/);
  return m ? Number(m[1]) : null;
}

async function handleAdminUserCommand(msg, env, cmd, arg) {
  if (cmd === 'cleanup') {
    const cutoff = nowSec() - 180 * 86400;
    const res = await env.DB.prepare('DELETE FROM relay_map WHERE created_at < ?').bind(cutoff).run();
    const n = (res && res.meta && res.meta.changes) || 0;
    await send(env, msg.chat.id, '🧹 已清理 ' + n + ' 条超过 180 天的转发映射。');
    return;
  }

  const target = await resolveAdminTarget(msg, arg, env);
  if (!target) {
    await send(env, msg.chat.id, '请回复一条转发消息，或带上用户 ID。例如：/' + cmd + ' 123456789');
    return;
  }

  const now = nowSec();
  await env.DB.prepare('INSERT OR IGNORE INTO users (user_id, first_seen, last_seen) VALUES (?,?,?)').bind(target, now, now).run();
  const user = await env.DB.prepare('SELECT * FROM users WHERE user_id = ?').bind(target).first();

  if (cmd === 'ban') {
    await env.DB.prepare('UPDATE users SET banned = 1, last_seen = ? WHERE user_id = ?').bind(now, target).run();
    await send(env, msg.chat.id, '🚫 已封禁用户 ' + target + '。');
    return;
  }
  if (cmd === 'unban') {
    await env.DB.prepare('UPDATE users SET banned = 0, last_seen = ? WHERE user_id = ?').bind(now, target).run();
    await send(env, msg.chat.id, '✅ 已解封用户 ' + target + '。');
    return;
  }
  if (cmd === 'close') {
    await env.DB.prepare('UPDATE users SET closed = 1 WHERE user_id = ?').bind(target).run();
    await send(env, target, '本次对话已结束，如需继续请联系管理员。');
    await send(env, msg.chat.id, '✅ 已关闭与用户 ' + target + ' 的对话。');
    return;
  }
  if (cmd === 'open') {
    await env.DB.prepare('UPDATE users SET closed = 0 WHERE user_id = ?').bind(target).run();
    await send(env, target, '管理员已重新开启对话。');
    await send(env, msg.chat.id, '✅ 已重新开启与用户 ' + target + ' 的对话。');
    return;
  }
  if (cmd === 'trust') {
    await env.DB.prepare('UPDATE users SET trusted = 1, verified_at = ? WHERE user_id = ?').bind(now, target).run();
    await send(env, msg.chat.id, '🌟 已永久信任用户 ' + target + '（免验证）。');
    return;
  }
  if (cmd === 'reset') {
    await env.DB.prepare('UPDATE users SET verified_at = 0, trusted = 0, verify_sent_at = 0, pending_msg_id = NULL WHERE user_id = ?').bind(target).run();
    await send(env, msg.chat.id, '🔄 已重置用户 ' + target + ' 的验证状态。');
    return;
  }
  if (cmd === 'info') {
    const verified = isVerifiedUser(user);
    const lines = [
      '👤 用户信息',
      'ID: ' + target,
      '名称: ' + ((user && user.name) || '未知'),
      user && user.username ? '用户名: @' + user.username : null,
      '验证: ' + (user && user.trusted ? '🌟 永久信任' : (verified ? '✅ 已验证' : '❌ 未验证')),
      '封禁: ' + (user && user.banned ? '🚫 已封禁' : '✅ 正常'),
      '对话: ' + (user && user.closed ? '🔒 已关闭' : '✅ 开启'),
      '链接: tg://user?id=' + target,
    ].filter(Boolean);
    await send(env, msg.chat.id, lines.join('\n'));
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
        [{ text: '🛡 新人验证', callback_data: 'm:verify' }, { text: '🎫 访客模式', callback_data: 'm:guest' }],
        [{ text: '🕹 底部按钮', callback_data: 'm:bottom_buttons' }, { text: '💼 企业账号', callback_data: 'm:biz' }],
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
  if (data.startsWith('v:')) { await handleVerifyCallback(cq, env); return; }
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
  if (action === 'bottom_buttons') {
    if (scope !== 'private') { await send(env, chat.id, '群组底部按钮请在群管理菜单里设置。'); return; }
    await promptInput(env, chat.id, userId, 'bottom_buttons', '请发送管理员快捷指令按钮，每行一个。\n格式：显示文字=命令\n例如：\n菜单=/menu\n广播=/broadcast\n也可以只写命令，例如 /menu。\n这组按钮只会显示在管理员私聊底部。发送「清除」清空。', hdrOpts);
    return;
  }
  if (action === 'verify') {
    if (scope !== 'private' || !(await isBotAdmin(env, userId))) { await send(env, chat.id, '仅机器人管理员可用。'); return; }
    const cur = await getSetting(env, 'verify', '1'); const nv = cur === '1' ? '0' : '1';
    await setSetting(env, 'verify', nv);
    await edit('🛡 新人验证：' + (nv === '1' ? '已开启（新用户点选数学题答案）' : '已关闭（新用户直接转发）'), mainMenu(scope)); return;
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

  if (action === 'bottom_buttons') {
    if (!(await isBotAdmin(env, userId))) { await send(env, chatId, '仅机器人管理员可用。', base); return; }
    const btns = parseBottomButtonInput(text);
    await setSetting(env, 'bottom_buttons', JSON.stringify(btns));
    await send(env, chatId, '✅ 底部按钮已保存（' + btns.length + ' 个）。', base);
    if (btns.length) {
      await send(env, chatId, '👇 底部按钮已更新：', { reply_markup: buildReplyKeyboard(btns) });
    } else {
      await send(env, chatId, '已清除底部按钮。', { reply_markup: { remove_keyboard: true } });
    }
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
