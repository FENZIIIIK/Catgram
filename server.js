// Node 20+; npm i socket.io drizzle-orm pg; set DATABASE_URL and run node server.js
const { Server } = require("socket.io");
const { sql } = require("drizzle-orm");
const crypto = require("node:crypto");
const derive = require("node:util").promisify(crypto.scrypt);
const random = () => crypto.randomBytes(32).toString("hex");
const digest = (s) => crypto.createHash("sha256").update(s).digest("hex");
async function hash(password, salt = random()) {
  return salt + ":" + (await derive(password, salt, 64)).toString("hex");
}
async function matches(password, saved) {
  const computed = await hash(password, saved?.split(":")[0]);
  return (
    !!saved && crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(saved))
  );
}
class Validation extends Error {}
function check(condition, msg = "Нет доступа") {
  if (!condition) throw new Validation(msg);
}
const str = (v) => (typeof v === "string" ? v.trim() : "");
const user = (v) => str(v).replace(/^@/, "").toLowerCase();
const valid = (v) => /^[a-z0-9_]{1,32}$/.test(v);
const json = (x) => JSON.stringify(x);
const bots = {
  cathelperbot: [
    "Cat Helper",
    "Как пользоваться CatGram? Напишите «помощь», «чаты» или «профиль».",
  ],
  catgamebot: [
    "Cat Game",
    "Угадайте число от 1 до 100. Напишите /start для новой игры.",
  ],
  botfather: [
    "BotFather",
    "Создайте бота: /newbot @usernameBot Имя бота. Чтобы изменить ответ, отправьте /reply @usernameBot Текст.",
  ],
};
const publicUser = ({ id, profile: p }) => ({
  id,
  name: p.name,
  avatar: p.avatar || "",
  bot: !!p.bot,
});
async function setup(http, db) {
  const run = async (q) => (await db.execute(q)).rows,
    one = async (q) => (await run(q))[0];
  await run(
    sql`create table if not exists cg_users(id text primary key,hash text,profile jsonb not null);create table if not exists cg_sessions(id text primary key,uid text not null,expires bigint not null);create table if not exists cg_chats(id text primary key,members text[] not null,info jsonb not null);create table if not exists cg_messages(id text primary key,chat text not null,author text not null,body jsonb not null,stamp bigint not null,expires bigint);create index if not exists cg_history on cg_messages(chat,stamp desc)`,
  );
  for (const [id, [name, reply]] of Object.entries(bots))
    await run(
      sql`insert into cg_users values(${id},null,${json({ name, reply, bot: true })}) on conflict do nothing`,
    );
  const io = new Server(http, {
    maxHttpBufferSize: 600000,
    allowRequest: (req, done) => {
      try {
        done(
          null,
          !req.headers.origin ||
            req.headers["sec-fetch-site"] === "same-origin" ||
            new URL(req.headers.origin).host === req.headers.host ||
            new URL(req.headers.origin).origin === process.env.APP_ORIGIN,
        );
      } catch {
        done(null, false);
      }
    },
  });
  const online = new Map(),
    attempts = new Map();
  async function clean() {
    await run(sql`delete from cg_messages where expires<=${Date.now()}`);
    await run(sql`delete from cg_sessions where expires<=${Date.now()}`);
    for (const [k, v] of attempts) if (v.until < Date.now()) attempts.delete(k);
  }
  setInterval(() => clean().catch(console.error), 5000).unref();
  const lookup = (id) => one(sql`select * from cg_users where id=${id}`);
  const notify = (members, chat) =>
    io.to(members.map((m) => "u:" + m)).emit("update", chat);
  const getPeople = async (ids) =>
    (
      await run(
        sql`select id,profile from cg_users where id=any(${sql.param(ids)}::text[])`,
      )
    ).map(publicUser);
  async function add(chat, author, text, ttl = 0, sticker = "") {
    const now = Date.now();
    await run(
      sql`insert into cg_messages values(${crypto.randomUUID()},${chat},${author},${json({ text, sticker, reactions: {} })},${now},${ttl ? now + ttl * 1000 : null})`,
    );
  }
  async function direct(a, b) {
    const id = [a, b].sort().join(":");
    const created = await one(
      sql`insert into cg_chats values(${id},${sql.param([a, b])},'{"type":"direct"}') on conflict do nothing returning id`,
    );
    if (created && Object.hasOwn(bots, b)) await add(id, b, bots[b][1]);
    return id;
  }
  async function answer(bot, uid, text, c) {
    const [cmd, arg, ...rest] = text.split(/\s+/),
      id = user(arg),
      value = rest.join(" ");
    if (bot === "botfather") {
      if (cmd === "/newbot") {
        if (!valid(id) || !id.endsWith("bot") || !value || value.length > 50)
          return "Формат: /newbot @usernameBot Имя бота";
        const made = await one(
          sql`insert into cg_users values(${id},null,${json({ name: value, owner: uid, bot: true, reply: "Здравствуйте! Я " + value })}) on conflict do nothing returning id`,
        );
        if (!made) return "Этот @username уже занят.";
        await direct(uid, id);
        return `Бот @${id} создан. Настройте его ответ: /reply @${id} Текст`;
      }
      if (cmd === "/reply" && value) {
        const saved = await one(
          sql`update cg_users set profile=profile||${json({ reply: value })}::jsonb where id=${id} and profile->>'owner'=${uid} returning id`,
        );
        return saved ? "Ответ сохранён." : "Бот не найден.";
      }
    }
    if (bot === "catgamebot") {
      let n = c.info.target;
      const guess = Number(text);
      if (!n || cmd === "/start" || guess === n) {
        await run(
          sql`update cg_chats set info=info||${json({ target: crypto.randomInt(1, 101) })}::jsonb where id=${c.id}`,
        );
        return (
          (guess === n ? "Верно! " : "") + "Загадано новое число от 1 до 100."
        );
      }
      return Number.isInteger(guess) && guess >= 1 && guess <= 100
        ? guess < n
          ? "Больше"
          : "Меньше"
        : "Введите число от 1 до 100.";
    }
    if (bot === "cathelperbot") {
      if (/профил/i.test(text))
        return "Откройте меню, затем «Настройки» → «Мой профиль». Там можно изменить имя, фото и почту.";
      return "Найдите собеседника по имени или @username. Кнопка с карандашом создаёт группу или секретный чат. Нажмите на сообщение для действий с ним.";
    }
    return (await lookup(bot)).profile.reply;
  }
  io.on("connection", (socket) => {
    let uid = "",
      session = "",
      unlocked = new Set(),
      busy = 0;
    function leave() {
      if (!uid) return;
      online.get(uid)?.delete(socket.id);
      if (!online.get(uid)?.size) online.delete(uid);
      socket.leave("u:" + uid);
      uid = "";
      session = "";
      unlocked.clear();
    }
    socket.on("disconnect", leave);
    async function handle(event, p) {
      const now = Date.now(),
        id = user(p.username),
        password = typeof p.password === "string" ? p.password : "",
        name = str(p.name);
      if (["auth:register", "auth:login", "auth:resume"].includes(event)) {
        let account, token;
        if (event === "auth:resume") {
          token = str(p.token);
          account = await one(
            sql`select u.* from cg_sessions s join cg_users u on s.uid=u.id where s.id=${digest(token)} and s.expires>${now}`,
          );
          check(account, "Сессия завершена");
        } else {
          const key = socket.handshake.address + ":" + id.slice(0, 32),
            rate = attempts.get(key) || { count: 0, until: now + 60000 };
          attempts.set(key, rate);
          check(++rate.count <= 20, "Попробуйте через минуту");
          if (event === "auth:register") {
            check(
              valid(id),
              "Используйте латинские буквы, цифры и _ без пробелов",
            );
            check(name && name.length <= 50, "Введите имя до 50 символов");
            check(
              password.length >= 4 && password.length <= 256,
              "Пароль: от 4 до 256 символов",
            );
            account = await one(
              sql`insert into cg_users values(${id},${await hash(password)},${json({ name, email: "", avatar: "", ghost: false })}) on conflict do nothing returning *`,
            );
            check(account, "Этот @username уже занят");
            for (const bot of Object.keys(bots)) await direct(id, bot);
          } else {
            account = await lookup(id);
            check(
              await matches(password, account?.hash),
              "Неверный @username или пароль",
            );
          }
          token = random();
          await run(
            sql`insert into cg_sessions values(${digest(token)},${account.id},${now + 90 * 86400000})`,
          );
        }
        leave();
        uid = account.id;
        session = digest(token);
        socket.join("u:" + uid);
        if (!online.has(uid)) online.set(uid, new Set());
        online.get(uid).add(socket.id);
        return { token, me: { ...account.profile, id: uid } };
      }
      const me = uid;
      check(
        me &&
          (await one(
            sql`select id from cg_sessions where id=${session} and uid=${me} and expires>${now}`,
          )),
        "Сессия завершена",
      );
      if (event === "auth:logout") {
        await run(sql`delete from cg_sessions where id=${session}`);
        leave();
        return;
      }
      if (event === "profile") {
        const email = str(p.email),
          avatar = str(p.avatar);
        check(name && name.length <= 50, "Введите имя");
        check(
          !email ||
            (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254),
          "Проверьте email",
        );
        check(
          !avatar ||
            (/^data:image\/(jpeg|png|webp);base64,[a-zA-Z0-9+/=]+$/.test(
              avatar,
            ) &&
              avatar.length < 300000),
          "Неверный формат фото",
        );
        const profile = { name, email, avatar, ghost: !!p.ghost };
        await run(
          sql`update cg_users set profile=${json(profile)} where id=${me}`,
        );
        return { me: { ...profile, id: me } };
      }
      if (event === "search") {
        const term = user(p.q);
        return {
          users: term
            ? (
                await run(
                  sql`select id,profile from cg_users where id<>${me} and (strpos(id,${term})>0 or strpos(lower(profile->>'name'),${term})>0) order by (id=${term}) desc limit 20`,
                )
              ).map(publicUser)
            : [],
        };
      }
      if (event === "list") {
        const rows = await run(
          sql`select c.*,m.body,m.stamp from cg_chats c left join lateral (select body,stamp from cg_messages where chat=c.id and (expires is null or expires>${now}) order by stamp desc limit 1)m on true where ${me}=any(c.members) order by coalesce(m.stamp,(info->>'created')::bigint,0) desc`,
        );
        const people = await getPeople([
          ...new Set(rows.flatMap((c) => c.members)),
        ]);
        return {
          chats: rows.map((c) => ({
            id: c.id,
            type: c.info.type,
            name: c.info.name,
            peer:
              c.info.type !== "group"
                ? people.find((u) => u.id === c.members.find((x) => x !== me))
                : null,
            last:
              c.info.type === "secret"
                ? "Секретный чат"
                : c.body?.sticker
                  ? "Стикер"
                  : c.body?.text,
            stamp: c.stamp,
          })),
        };
      }
      if (event === "create") {
        const members = [
          ...new Set([
            me,
            ...(Array.isArray(p.members) ? p.members : []).map(user),
          ]),
        ];
        check(
          members.length > 1 && members.length <= 100,
          "Выберите участников",
        );
        const people = await getPeople(members);
        check(people.length === members.length, "Пользователь не найден");
        if (p.type === "direct") return { id: await direct(me, members[1]) };
        const info = {
          type: p.type,
          name,
          owner: me,
          admins: [],
          created: now,
        };
        const cid = crypto.randomUUID();
        if (p.type === "secret") {
          check(
            members.length === 2 && !people.some((x) => x.bot),
            "Выберите одного собеседника, не бота",
          );
          check(
            password.length >= 4 && password.length <= 256,
            "Пароль: от 4 до 256 символов",
          );
          check([10, 30, 60, 300, 3600, 86400].includes(p.ttl));
          info.hash = await hash(password);
          info.ttl = p.ttl;
          unlocked.add(cid);
        } else
          check(
            p.type === "group" && name && name.length <= 50,
            "Введите название группы",
          );
        await run(
          sql`insert into cg_chats values(${cid},${sql.param(members)},${json(info)})`,
        );
        notify(members, cid);
        return { id: cid };
      }
      const cid = str(p.chat),
        c = await one(
          sql`select * from cg_chats where id=${cid} and ${me}=any(members)`,
        );
      check(c);
      const i = c.info,
        admin = i.owner === me || i.admins?.includes(me),
        peer = c.members.find((x) => x !== me);
      if (event === "lock") {
        unlocked.delete(cid);
        return;
      }
      if (i.type === "secret" && !unlocked.has(cid)) {
        if (!password) return { locked: true };
        check(await matches(password, i.hash), "Неверный пароль чата");
        unlocked.add(cid);
      }
      const live = sql`chat=${cid} and (expires is null or expires>${now})`;
      if (event === "open") {
        const messages = await run(
          sql`select * from cg_messages where ${live} order by stamp desc limit 250`,
        );
        if (i.pin && !messages.some((m) => m.id === i.pin)) {
          const pinned = await one(
            sql`select * from cg_messages where ${live} and id=${i.pin}`,
          );
          if (pinned) messages.push(pinned);
        }
        return {
          room: {
            id: cid,
            name: i.name,
            type: i.type,
            admins: i.admins,
            owner: i.owner,
            ttl: i.ttl,
            pin: i.pin,
            people: await getPeople(c.members),
            online:
              i.type !== "group" &&
              online.has(peer) &&
              !(await lookup(peer)).profile.ghost,
            messages: messages.reverse(),
          },
        };
      }
      if (event === "typing") {
        if (!(await lookup(me)).profile.ghost)
          socket
            .to(c.members.map((m) => "u:" + m))
            .emit("typing", { chat: cid, uid: me });
        return;
      }
      if (event === "member") {
        check(i.type === "group" && admin && id !== i.owner);
        if (p.role === "add") {
          check(
            c.members.length < 100 &&
              !c.members.includes(id) &&
              (await lookup(id)),
            "Проверьте @username",
          );
          await run(
            sql`update cg_chats set members=array_append(members,${id}) where id=${cid} and not (${id}=any(members))`,
          );
          c.members.push(id);
        } else {
          check(i.owner === me && c.members.includes(id));
          i.admins = i.admins.includes(id)
            ? i.admins.filter((x) => x !== id)
            : [...i.admins, id];
          await run(
            sql`update cg_chats set info=info||${json({ admins: i.admins })}::jsonb where id=${cid}`,
          );
        }
      } else if (event === "send") {
        const text = str(p.text),
          sticker = str(p.sticker);
        check(
          (text && text.length <= 4000) ||
            (!text &&
              [
                "heart",
                "cat",
                "star",
                "rocket",
                "moon",
                "flame",
                "coffee",
                "sun",
              ].includes(sticker)),
          "Введите сообщение",
        );
        await add(cid, me, text, i.ttl, text ? "" : sticker);
        if (i.type === "direct" && (await lookup(peer)).profile.bot)
          await add(cid, peer, await answer(peer, me, text, c));
      } else {
        const mid = str(p.id),
          m = await one(
            sql`select * from cg_messages where ${live} and id=${mid}`,
          );
        check(m, "Сообщение не найдено");
        if (event === "pin") {
          check(i.type !== "group" || admin);
          await run(
            sql`update cg_chats set info=info||${json({ pin: i.pin === mid ? null : mid })}::jsonb where id=${cid}`,
          );
        } else if (event === "delete") {
          check(m.author === me || admin);
          await run(sql`delete from cg_messages where id=${mid}`);
        } else if (event === "edit") {
          check(
            m.author === me &&
              str(p.text) &&
              str(p.text).length <= 4000 &&
              !m.body.sticker,
          );
          await run(
            sql`update cg_messages set body=body||${json({ text: str(p.text), edited: true })}::jsonb where id=${mid}`,
          );
        } else if (event === "react") {
          check(["heart", "thumbs-up", "flame", "star"].includes(p.icon));
          await run(
            sql`update cg_messages set body=jsonb_set(body,'{reactions}',case when body->'reactions'->>${me}=${p.icon} then (body->'reactions')-(${me}::text) else (body->'reactions')||${json({ [me]: p.icon })}::jsonb end) where id=${mid}`,
          );
        } else check(false);
      }
      notify(c.members, cid);
    }
    socket.onAny(async (event, p, ack) => {
      if (typeof p === "function") {
        ack = p;
        p = {};
      }
      if (typeof ack !== "function") ack = () => {};
      busy++;
      try {
        check(busy < 10, "Слишком много запросов");
        const result = { ok: true, ...(await handle(event, p || {})) };
        ack(result);
      } catch (e) {
        if (!(e instanceof Validation)) console.error(e.message);
        ack({
          ok: false,
          error: e instanceof Validation ? e.message : "Ошибка сервера",
        });
      } finally {
        busy--;
      }
    });
  });
  return io;
}
module.exports = setup;
if (require.main === module) {
  if (require("node:fs").existsSync(".env")) process.loadEnvFile?.();
  const db = require("drizzle-orm/node-postgres").drizzle(
    process.env.DATABASE_URL,
  );
  const http = require("node:http").createServer((req, res) => {
    if (!["/", "/index.html"].includes(req.url.split("?")[0])) {
      res.writeHead(404);
      return res.end();
    }
    res.setHeader("Content-Type", "text/html;charset=utf-8");
    require("node:fs")
      .createReadStream(__dirname + "/index.html")
      .pipe(res);
  });
  setup(http, db).then(() => http.listen(process.env.PORT || 3000));
}
