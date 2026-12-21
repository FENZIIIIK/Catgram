const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

app.use(express.static(path.join(__dirname)));

const users = new Map();
const usernameToPhone = new Map();
const socketToPhone = new Map();
const phoneToSockets = new Map();
const chats = new Map();
const userChats = new Map();
const messages = new Map();
const secretChats = new Map();
const userSecretChats = new Map();
const pendingCodes = new Map();

const BUILTIN_BOTS = [
  { id: 'bot_helper', phone: 'bot:cathelper', username: 'CatHelperBot', name: 'Cat Helper 🐾', avatar: '😺', isBot: true, bio: 'Помощник CatGram' },
  { id: 'bot_game', phone: 'bot:catgame', username: 'CatGameBot', name: 'Cat Game 🎮', avatar: '🎮', isBot: true, bio: 'Игры в чате' },
  { id: 'bot_botfather', phone: 'bot:botfather', username: 'BotFather', name: 'BotFather 🤖', avatar: '🤖', isBot: true, bio: 'Создай своего бота' }
];

BUILTIN_BOTS.forEach(bot => {
  users.set(bot.phone, { ...bot, ghostMode: false, privacyPhone: false, lastSeen: Date.now() });
  usernameToPhone.set(bot.username.toLowerCase(), bot.phone);
});

function genId() {
  return crypto.randomBytes(8).toString('hex');
}

function getUser(phone) {
  return users.get(phone);
}

function isOnline(phone) {
  const s = phoneToSockets.get(phone);
  return !!(s && s.size > 0);
}

function getUserSafe(u) {
  if (!u) return null;
  return {
    id: u.id,
    phone: u.phone,
    username: u.username,
    name: u.name,
    avatar: u.avatar,
    email: u.email || '',
    isBot: !!u.isBot,
    customBot: !!u.customBot,
    bio: u.bio || '',
    ghostMode: !!u.ghostMode,
    privacyPhone: !!u.privacyPhone,
    online: isOnline(u.phone),
    lastSeen: u.lastSeen || Date.now()
  };
}

function emitToPhone(phone, event, data) {
  const sockets = phoneToSockets.get(phone);
  if (!sockets) return;
  for (const sid of sockets) io.to(sid).emit(event, data);
}

function ensurePrivateChat(phone1, phone2) {
  for (const [cid, chat] of chats) {
    if (chat.type === 'private' && chat.members.includes(phone1) && chat.members.includes(phone2)) {
      return cid;
    }
  }
  const cid = genId();
  chats.set(cid, {
    id: cid,
    type: 'private',
    members: [phone1, phone2],
    pinnedMessages: [],
    createdAt: Date.now()
  });
  messages.set(cid, []);
  if (!userChats.has(phone1)) userChats.set(phone1, new Set());
  if (!userChats.has(phone2)) userChats.set(phone2, new Set());
  userChats.get(phone1).add(cid);
  userChats.get(phone2).add(cid);
  return cid;
}

function getUserChatsList(phone) {
  const chatIds = userChats.get(phone) || new Set();
  const result = [];
  for (const cid of chatIds) {
    const chat = chats.get(cid);
    if (!chat) continue;
    const msgs = messages.get(cid) || [];
    const last = msgs.length ? msgs[msgs.length - 1] : null;
    let name, avatar, username, online, ghost, lastSeen, isBot;
    if (chat.type === 'private') {
      const otherPhone = chat.members.find(m => m !== phone);
      const other = getUser(otherPhone);
      name = other ? other.name : 'Unknown';
      avatar = other ? other.avatar : '❓';
      username = other ? other.username : null;
      isBot = !!(other && other.isBot);
      ghost = !!(other && other.ghostMode);
      online = other && !other.ghostMode ? isOnline(other.phone) : false;
      lastSeen = other ? other.lastSeen : null;
    } else {
      name = chat.name;
      avatar = chat.avatar || '🐱';
      username = null;
      isBot = false;
      ghost = false;
      online = chat.members.some(m => m !== phone && isOnline(m));
      lastSeen = null;
    }
    result.push({
      id: cid,
      type: chat.type,
      name,
      avatar,
      username,
      isBot,
      online,
      ghost,
      lastSeen,
      isPublic: chat.isPublic || false,
      description: chat.description || '',
      members: chat.members,
      roles: chat.roles || {},
      pinnedMessages: chat.pinnedMessages || [],
      lastMessage: last
    });
  }
  result.sort((a, b) => {
    const ta = a.lastMessage ? a.lastMessage.timestamp : 0;
    const tb = b.lastMessage ? b.lastMessage.timestamp : 0;
    return tb - ta;
  });
  return result;
}

function broadcastChatList(phone) {
  const sockets = phoneToSockets.get(phone);
  if (!sockets) return;
  const list = getUserChatsList(phone);
  for (const sid of sockets) io.to(sid).emit('chats:list', list);
}

function broadcastChatListForMembers(members) {
  for (const p of members) broadcastChatList(p);
}

function buildMessage({ chatId, fromPhone, text, type, stickerId, photoData, replyTo, secretId }) {
  let fromUsername = 'Unknown', fromName = 'Unknown', fromAvatar = '❓';
  if (fromPhone === 'system') {
    fromUsername = 'system';
    fromName = 'System';
    fromAvatar = '⚙️';
  } else {
    const u = getUser(fromPhone);
    if (u) {
      fromUsername = u.username;
      fromName = u.name;
      fromAvatar = u.avatar;
    }
  }
  const msg = {
    id: genId(),
    chatId,
    fromPhone,
    fromUsername,
    fromName,
    fromAvatar,
    text: text || '',
    type: type || 'text',
    stickerId: stickerId || null,
    photoData: photoData || null,
    replyTo: replyTo || null,
    secretId: secretId || null,
    timestamp: Date.now(),
    edited: false,
    deleted: false,
    pinned: false,
    reactions: {},
    readBy: []
  };
  return msg;
}

function broadcastUserStatus(phone, status) {
  const user = users.get(phone);
  if (!user) return;
  if (user.ghostMode) return;
  const chatIds = userChats.get(phone) || new Set();
  const seen = new Set();
  for (const cid of chatIds) {
    const chat = chats.get(cid);
    if (!chat) continue;
    for (const p of chat.members) {
      if (p === phone || seen.has(p)) continue;
      seen.add(p);
      emitToPhone(p, 'user:status', { phone, status, lastSeen: user.lastSeen });
    }
  }
}

function handleBotResponse(bot, chatId, fromPhone, text) {
  const lower = (text || '').toLowerCase().trim();
  const botLower = bot.username.toLowerCase();
  let response = null;

  if (botLower === 'cathelperbot') {
    if (lower.startsWith('/help') || lower === 'help') {
      response = '🐾 Доступные команды:\n/help — список команд\n/weather — погода\n/joke — анекдот';
    } else if (lower.startsWith('/weather')) {
      const t = ['☀️ +24°C, солнечно', '🌧️ +15°C, дождь', '❄️ -5°C, снег', '⛅ +18°C, облачно', '🌩️ +20°C, гроза'];
      response = '🌤 Погода сегодня: ' + t[Math.floor(Math.random() * t.length)];
    } else if (lower.startsWith('/joke')) {
      const jokes = [
        '😹 Почему коты не играют в покер? У них лапы не для блефа!',
        '🐱 — Как дела?\n— Мяу.\n— Понятно, продуктивный день!',
        '😺 Программист-кот: if (hungry) { eat(); } else { sleep(); }',
        '🙀 Что сказал кот, увидев мышь? "Мяу-то что?!"',
        '😼 Кот — это жидкость. Доказано наукой!'
      ];
      response = jokes[Math.floor(Math.random() * jokes.length)];
    } else {
      response = '😺 Привет! Я Cat Helper. Напиши /help, чтобы увидеть команды.';
    }
  } else if (botLower === 'catgamebot') {
    if (lower.startsWith('/dice')) {
      response = `🎲 Выпало: ${Math.floor(Math.random() * 6) + 1}`;
    } else if (lower.startsWith('/coin')) {
      response = Math.random() < 0.5 ? '🪙 Орёл' : '🪙 Решка';
    } else if (lower.startsWith('/magic')) {
      const a = ['🔮 Да, определенно!', '🔮 Спроси позже...', '🔮 Не рассчитывай на это 😿', '🔮 Звезды говорят "да"! ✨', '🔮 Мур-мур, сомнительно 🤔', '🔮 Точно да! 🐾'];
      response = a[Math.floor(Math.random() * a.length)];
    } else {
      response = '🎮 Команды: /dice, /coin, /magic';
    }
  } else if (botLower === 'botfather') {
    if (lower.startsWith('/newbot') || lower.includes('создать бота') || lower === 'новый бот') {
      response = '🤖 Отправь команду:\n/createbot username|Имя бота|/cmd1=ответ1;/cmd2=ответ2\n\nПример:\n/createbot MyCatBot|Мой Кот|/hi=Привет!/meow=Мяу!';
    } else if (lower.startsWith('/createbot')) {
      const rest = text.slice(text.indexOf('/createbot') + '/createbot'.length).trim();
      const parts = rest.split('|');
      if (parts.length >= 2) {
        const username = parts[0].trim().replace(/^@/, '');
        const name = parts[1].trim();
        const cmdsStr = parts[2] || '';
        const cmds = {};
        cmdsStr.split(';').forEach(c => {
          const [k, v] = c.split('=');
          if (k && v) cmds[k.trim().toLowerCase()] = v.trim();
        });
        const lowerU = username.toLowerCase();
        if (usernameToPhone.has(lowerU)) {
          response = '❌ Этот @username уже занят!';
        } else {
          const botPhone = 'bot:' + lowerU;
          const botUser = {
            id: genId(),
            phone: botPhone,
            username,
            name,
            avatar: '🐱',
            isBot: true,
            customBot: true,
            ownerPhone: fromPhone,
            commands: cmds,
            ghostMode: false,
            privacyPhone: false,
            lastSeen: Date.now()
          };
          users.set(botPhone, botUser);
          usernameToPhone.set(lowerU, botPhone);
          ensurePrivateChat(fromPhone, botPhone);
          response = `✅ Бот @${username} создан!\nКоманды: ${Object.keys(cmds).join(', ') || 'нет'}\nНайди его в списке чатов.`;
          broadcastChatList(fromPhone);
        }
      } else {
        response = '❌ Формат: /createbot username|Имя|/cmd=ответ';
      }
    } else {
      response = '🤖 Я BotFather. Напиши /newbot, чтобы создать своего бота.';
    }
  } else if (bot.customBot && bot.commands) {
    for (const [cmd, resp] of Object.entries(bot.commands)) {
      const cmdLower = cmd.toLowerCase();
      const cmdWithSlash = cmdLower.startsWith('/') ? cmdLower : '/' + cmdLower;
      if (lower === cmdLower || lower === cmdWithSlash || lower.startsWith(cmdLower + ' ') || lower.startsWith(cmdWithSlash + ' ')) {
        response = resp;
        break;
      }
    }
    if (!response) {
      const first = Object.keys(bot.commands)[0];
      response = first ? `🐾 Я бот. Попробуй ${first.startsWith('/') ? first : '/' + first}` : '🐾 Мяу!';
    }
  }

  if (response) {
    setTimeout(() => {
      const botMsg = buildMessage({
        chatId,
        fromPhone: bot.phone,
        text: response,
        type: 'text'
      });
      const arr = messages.get(chatId) || [];
      arr.push(botMsg);
      messages.set(chatId, arr);
      const chat = chats.get(chatId);
      if (chat) {
        chat.members.forEach(p => emitToPhone(p, 'message:new', botMsg));
        broadcastChatListForMembers(chat.members);
      }
    }, 400);
  }
}

io.on('connection', (socket) => {
  console.log('🔌 Connected:', socket.id);

  socket.on('auth:check', (data, cb) => {
    const { phone, username } = data || {};
    const phoneTaken = users.has(phone);
    const usernameTaken = username ? usernameToPhone.has(String(username).toLowerCase().replace(/^@/, '')) : false;
    cb && cb({ ok: true, phoneTaken, usernameTaken });
  });

  socket.on('auth:request-code', (data, cb) => {
    const { phone } = data || {};
    if (users.has(phone)) return cb && cb({ ok: false, error: 'Phone already registered' });
    const code = String(Math.floor(10000 + Math.random() * 90000));
    pendingCodes.set(phone, code);
    cb && cb({ ok: true, code });
  });

  socket.on('auth:register', (data, cb) => {
    const { phone, username, name, avatar, email, password, code } = data || {};
    const stored = pendingCodes.get(phone);
    if (!stored || stored !== code) return cb && cb({ ok: false, error: 'Неверный код' });
    if (users.has(phone)) return cb && cb({ ok: false, error: 'Номер занят' });
    const cleanUsername = String(username || '').replace(/^@/, '').trim();
    if (!cleanUsername) return cb && cb({ ok: false, error: 'Введите @username' });
    if (usernameToPhone.has(cleanUsername.toLowerCase())) return cb && cb({ ok: false, error: 'Username занят' });

    const user = {
      id: genId(),
      phone,
      username: cleanUsername,
      name: name || 'User',
      avatar: avatar || '🐱',
      email: email || '',
      password: password || '',
      ghostMode: false,
      privacyPhone: false,
      isBot: false,
      lastSeen: Date.now(),
      createdAt: Date.now()
    };
    users.set(phone, user);
    usernameToPhone.set(cleanUsername.toLowerCase(), phone);
    userChats.set(phone, new Set());
    pendingCodes.delete(phone);

    BUILTIN_BOTS.forEach(bot => ensurePrivateChat(phone, bot.phone));

    socketToPhone.set(socket.id, phone);
    if (!phoneToSockets.has(phone)) phoneToSockets.set(phone, new Set());
    phoneToSockets.get(phone).add(socket.id);
    socket.join(phone);

    cb && cb({ ok: true, user: getUserSafe(user) });
    broadcastChatList(phone);
    broadcastUserStatus(phone, 'online');
  });

  socket.on('auth:login', (data, cb) => {
    const { phone } = data || {};
    const user = users.get(phone);
    if (!user) return cb && cb({ ok: false, error: 'Пользователь не найден' });
    socketToPhone.set(socket.id, phone);
    if (!phoneToSockets.has(phone)) phoneToSockets.set(phone, new Set());
    phoneToSockets.get(phone).add(socket.id);
    socket.join(phone);
    user.lastSeen = Date.now();
    cb && cb({ ok: true, user: getUserSafe(user) });
    broadcastChatList(phone);
    broadcastUserStatus(phone, 'online');
  });

  socket.on('user:update', (data, cb) => {
    const { phone, updates } = data || {};
    const user = users.get(phone);
    if (!user) return cb && cb({ ok: false });
    if (updates) {
      if (typeof updates.ghostMode === 'boolean') user.ghostMode = updates.ghostMode;
      if (typeof updates.privacyPhone === 'boolean') user.privacyPhone = updates.privacyPhone;
      if (typeof updates.name === 'string' && updates.name.trim()) user.name = updates.name.trim();
      if (typeof updates.avatar === 'string') user.avatar = updates.avatar;
      if (typeof updates.email === 'string') user.email = updates.email;
      if (typeof updates.username === 'string' && updates.username.trim()) {
        const newU = updates.username.trim().replace(/^@/, '');
        if (newU.toLowerCase() !== user.username.toLowerCase()) {
          if (usernameToPhone.has(newU.toLowerCase())) return cb && cb({ ok: false, error: 'Username занят' });
          usernameToPhone.delete(user.username.toLowerCase());
          user.username = newU;
          usernameToPhone.set(newU.toLowerCase(), phone);
        }
      }
    }
    cb && cb({ ok: true, user: getUserSafe(user) });
    broadcastChatList(phone);
  });

  socket.on('search:users', (data, cb) => {
    const { query, fromPhone } = data || {};
    const q = String(query || '').toLowerCase().trim().replace(/^@/, '');
    const results = [];
    if (!q) return cb && cb({ ok: true, results: [] });
    for (const [phone, user] of users) {
      if (user.isBot) continue;
      if (phone === fromPhone) continue;
      if (
        phone.toLowerCase().replace(/\D/g, '').includes(q.replace(/\D/g, '') || '___') ||
        user.username.toLowerCase().includes(q) ||
        user.name.toLowerCase().includes(q)
      ) {
        results.push(getUserSafe(user));
        if (results.length >= 30) break;
      }
    }
    cb && cb({ ok: true, results });
  });

  socket.on('chat:open', (data, cb) => {
    const { fromPhone, toPhone } = data || {};
    if (!getUser(toPhone)) return cb && cb({ ok: false, error: 'Пользователь не найден' });
    const cid = ensurePrivateChat(fromPhone, toPhone);
    cb && cb({ ok: true, chatId: cid });
    broadcastChatList(fromPhone);
    broadcastChatList(toPhone);
  });

  socket.on('group:create', (data, cb) => {
    const { creatorPhone, name, description, avatar, isPublic, members } = data || {};
    if (!creatorPhone || !name) return cb && cb({ ok: false, error: 'Не хватает данных' });
    const cid = genId();
    const memberPhones = new Set([creatorPhone]);
    (members || []).forEach(m => {
      if (typeof m === 'string' && getUser(m)) memberPhones.add(m);
    });
    const chat = {
      id: cid,
      type: 'group',
      name: name.trim(),
      description: description || '',
      avatar: avatar || '🐱',
      isPublic: !!isPublic,
      creator: creatorPhone,
      members: Array.from(memberPhones),
      roles: { [creatorPhone]: 'creator' },
      pinnedMessages: [],
      createdAt: Date.now()
    };
    memberPhones.forEach(p => chat.roles[p] = chat.roles[p] || 'member');
    chats.set(cid, chat);
    messages.set(cid, []);
    memberPhones.forEach(p => {
      if (!userChats.has(p)) userChats.set(p, new Set());
      userChats.get(p).add(cid);
    });
    const sysMsg = buildMessage({
      chatId: cid,
      fromPhone: 'system',
      text: `Группа «${name}» создана`,
      type: 'system'
    });
    messages.get(cid).push(sysMsg);
    memberPhones.forEach(p => emitToPhone(p, 'message:new', sysMsg));
    cb && cb({ ok: true, chatId: cid });
    broadcastChatListForMembers(chat.members);
  });

  socket.on('group:add-member', (data, cb) => {
    const { chatId, byPhone, newMember } = data || {};
    const chat = chats.get(chatId);
    if (!chat || chat.type !== 'group') return cb && cb({ ok: false, error: 'Не группа' });
    if (chat.roles[byPhone] !== 'creator') return cb && cb({ ok: false, error: 'Нет прав' });
    if (!getUser(newMember)) return cb && cb({ ok: false, error: 'Пользователь не найден' });
    if (chat.members.includes(newMember)) return cb && cb({ ok: false, error: 'Уже в группе' });
    chat.members.push(newMember);
    chat.roles[newMember] = 'member';
    if (!userChats.has(newMember)) userChats.set(newMember, new Set());
    userChats.get(newMember).add(chatId);
    const sysMsg = buildMessage({
      chatId,
      fromPhone: 'system',
      text: `Добавлен участник @${getUser(newMember).username}`,
      type: 'system'
    });
    messages.get(chatId).push(sysMsg);
    chat.members.forEach(p => emitToPhone(p, 'message:new', sysMsg));
    cb && cb({ ok: true });
    broadcastChatListForMembers(chat.members);
  });

  socket.on('message:send', (data, cb) => {
    const { chatId, fromPhone, text, type, stickerId, photoData, replyTo } = data || {};
    const chat = chats.get(chatId);
    if (!chat) return cb && cb({ ok: false, error: 'Чат не найден' });
    const msg = buildMessage({ chatId, fromPhone, text, type, stickerId, photoData, replyTo });
    const arr = messages.get(chatId) || [];
    arr.push(msg);
    messages.set(chatId, arr);
    chat.members.forEach(p => emitToPhone(p, 'message:new', msg));
    broadcastChatListForMembers(chat.members);
    if (chat.type === 'private') {
      const other = chat.members.find(m => m !== fromPhone);
      const otherU = getUser(other);
      if (otherU && otherU.isBot) {
        handleBotResponse(otherU, chatId, fromPhone, text || '');
      }
    }
    cb && cb({ ok: true, msg });
  });

  socket.on('message:edit', (data, cb) => {
    const { chatId, messageId, newText, fromPhone } = data || {};
    const arr = messages.get(chatId) || [];
    const m = arr.find(x => x.id === messageId);
    if (!m || m.fromPhone !== fromPhone) return cb && cb({ ok: false });
    m.text = newText;
    m.edited = true;
    const chat = chats.get(chatId);
    if (chat) chat.members.forEach(p => emitToPhone(p, 'message:updated', m));
    cb && cb({ ok: true });
  });

  socket.on('message:delete', (data, cb) => {
    const { chatId, messageId, fromPhone } = data || {};
    const arr = messages.get(chatId) || [];
    const idx = arr.findIndex(x => x.id === messageId);
    if (idx < 0) return cb && cb({ ok: false });
    const m = arr[idx];
    if (m.fromPhone !== fromPhone) return cb && cb({ ok: false });
    m.deleted = true;
    m.text = '';
    const chat = chats.get(chatId);
    if (chat) chat.members.forEach(p => emitToPhone(p, 'message:updated', m));
    cb && cb({ ok: true });
    broadcastChatListForMembers(chat ? chat.members : []);
  });

  socket.on('message:pin', (data, cb) => {
    const { chatId, messageId, fromPhone } = data || {};
    const chat = chats.get(chatId);
    if (!chat) return cb && cb({ ok: false });
    const arr = messages.get(chatId) || [];
    const m = arr.find(x => x.id === messageId);
    if (!m) return cb && cb({ ok: false });
    m.pinned = !m.pinned;
    if (m.pinned) {
      if (!chat.pinnedMessages) chat.pinnedMessages = [];
      if (!chat.pinnedMessages.includes(messageId)) chat.pinnedMessages.push(messageId);
    } else {
      chat.pinnedMessages = (chat.pinnedMessages || []).filter(id => id !== messageId);
    }
    chat.members.forEach(p => emitToPhone(p, 'message:updated', m));
    cb && cb({ ok: true });
  });

  socket.on('message:react', (data, cb) => {
    const { chatId, messageId, emoji, fromPhone } = data || {};
    const arr = messages.get(chatId) || [];
    const m = arr.find(x => x.id === messageId);
    if (!m) return cb && cb({ ok: false });
    if (!m.reactions) m.reactions = {};
    if (!m.reactions[emoji]) m.reactions[emoji] = [];
    const idx = m.reactions[emoji].indexOf(fromPhone);
    if (idx >= 0) m.reactions[emoji].splice(idx, 1);
    else m.reactions[emoji].push(fromPhone);
    if (m.reactions[emoji].length === 0) delete m.reactions[emoji];
    const chat = chats.get(chatId);
    if (chat) chat.members.forEach(p => emitToPhone(p, 'message:updated', m));
    cb && cb({ ok: true });
  });

  socket.on('message:read', (data) => {
    const { chatId, phone } = data || {};
    const user = getUser(phone);
    if (user && user.ghostMode) return;
    const arr = messages.get(chatId) || [];
    const chat = chats.get(chatId);
    if (!chat) return;
    arr.forEach(m => {
      if (m.fromPhone === phone) return;
      if (!m.readBy) m.readBy = [];
      if (!m.readBy.includes(phone)) {
        m.readBy.push(phone);
        emitToPhone(m.fromPhone, 'message:updated', m);
      }
    });
  });

  socket.on('typing:start', (data) => {
    const { chatId, phone } = data || {};
    const user = getUser(phone);
    if (!user || user.ghostMode) return;
    const chat = chats.get(chatId);
    if (!chat) return;
    chat.members.forEach(p => {
      if (p !== phone) emitToPhone(p, 'typing:start', { chatId, phone });
    });
  });

  socket.on('typing:stop', (data) => {
    const { chatId, phone } = data || {};
    const chat = chats.get(chatId);
    if (!chat) return;
    chat.members.forEach(p => {
      if (p !== phone) emitToPhone(p, 'typing:stop', { chatId, phone });
    });
  });

  socket.on('secret:create', (data, cb) => {
    const { phone1, phone2, password, timer } = data || {};
    const sid = genId();
    const sc = { id: sid, members: [phone1, phone2], password, timer: timer || 30, createdAt: Date.now() };
    secretChats.set(sid, sc);
    if (!userSecretChats.has(phone1)) userSecretChats.set(phone1, new Set());
    if (!userSecretChats.has(phone2)) userSecretChats.set(phone2, new Set());
    userSecretChats.get(phone1).add(sid);
    userSecretChats.get(phone2).add(sid);
    cb && cb({ ok: true, id: sid });
    emitToPhone(phone2, 'secret:new', { id: sid, from: phone1 });
  });

  socket.on('secret:send', (data, cb) => {
    const { secretId, fromPhone, text, timer } = data || {};
    const sc = secretChats.get(secretId);
    if (!sc) return cb && cb({ ok: false, error: 'Не найден' });
    const msg = {
      id: genId(),
      fromPhone,
      text,
      timestamp: Date.now(),
      destructAt: Date.now() + (timer || sc.timer) * 1000
    };
    sc.members.forEach(p => emitToPhone(p, 'secret:message', { secretId, msg }));
    cb && cb({ ok: true, msg });
  });

  socket.on('secret:set-timer', (data, cb) => {
    const { secretId, timer } = data || {};
    const sc = secretChats.get(secretId);
    if (!sc) return cb && cb({ ok: false });
    sc.timer = timer;
    sc.members.forEach(p => emitToPhone(p, 'secret:timer', { secretId, timer }));
    cb && cb({ ok: true });
  });

  socket.on('disconnect', () => {
    const phone = socketToPhone.get(socket.id);
    if (phone) {
      const s = phoneToSockets.get(phone);
      if (s) {
        s.delete(socket.id);
        if (s.size === 0) {
          const user = users.get(phone);
          if (user) user.lastSeen = Date.now();
          broadcastUserStatus(phone, 'offline');
        }
      }
      socketToPhone.delete(socket.id);
    }
  });
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🐱 CatGram Server запущен на порту ${PORT}`);
});
