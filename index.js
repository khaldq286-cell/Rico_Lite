// rico-lite: مكتبة بسيطة فوق Baileys، خفيفة للاستضافات المجانية
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { EventEmitter } from "node:events";
import { pathToFileURL } from "node:url";
import pino from "pino";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
} from "@whiskeysockets/baileys";

const EDIT_TYPE = 14; // ProtocolMessage.Type.MESSAGE_EDIT
const REVOKE_TYPE = 0; // ProtocolMessage.Type.REVOKE (حذف)
const jidNum = (j) => String(j || "").split("@")[0].split(":")[0].replace(/\D/g, "");

export class RicoLite extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.prefixes = opts.prefix || [".", "!"];
    this.owners = (opts.owners || []).map((x) => String(x).replace(/\D/g, ""));
    this.sessionDir = opts.sessionDir || "./session";
    this.pairingNumber = String(opts.pairingNumber || "").replace(/\D/g, "") || null;
    // الأزرار الحقيقية في واتساب ما بتظهر دائماً؛ الافتراضي قائمة مرقمة مضمونة
    this.useButtons = opts.useButtons === true;
    this.maxRetries = opts.maxRetries ?? 10; // عدد محاولات إعادة الاتصال قبل ما يقف
    this.logger = opts.logger || pino({ level: opts.logLevel || "silent" });
    this.commands = new Map(); // الاسم -> { handler, owner, cooldown }
    this.middlewares = []; // دوال (ctx, next) تنفذ قبل كل أمر
    this.cooldowns = new Map(); // "أمر:مرسل" -> وقت آخر استخدام
    this.menus = new Map(); // "محادثة|مرسل" -> آخر قائمة مرقمة أُرسلت (للرد بالرقم)
    this.sock = null;
    this.retries = 0;
    this.stopped = false;
    this.server = null;
  }

  // تسجيل أمر: bot.command("مرحبا", async (ctx) => ctx.reply("أهلاً"), { owner: false })
  // opts.owner: للمالك بس | opts.cooldown: ثواني بين كل استخدامين لنفس الشخص
  command(names, handler, opts = {}) {
    for (const n of [].concat(names)) {
      this.commands.set(String(n).toLowerCase(), {
        handler,
        owner: !!opts.owner,
        cooldown: Number(opts.cooldown) || 0,
      });
    }
    return this;
  }

  // ميدلوير: bot.use(async (ctx, next) => { ...; await next(); })
  // لو ما استدعى next() الأمر ما بيتنفذ (مفيد للحماية والفلترة)
  use(fn) {
    this.middlewares.push(fn);
    return this;
  }

  // ترجع true لو سلسلة الميدلوير وصلت للنهاية (يعني يجوز تنفيذ الأمر)
  async runMiddlewares(ctx) {
    let reached = false;
    const run = async (idx) => {
      const fn = this.middlewares[idx];
      if (!fn) {
        reached = true;
        return;
      }
      await fn(ctx, () => run(idx + 1));
    };
    await run(0);
    return reached;
  }

  // تحميل كل ملفات .js في مجلد: كل ملف يصدّر دالة (bot) => تسجّل أوامره
  async loadPlugins(dir) {
    const full = path.resolve(dir);
    if (!fs.existsSync(full)) return this;
    for (const f of fs.readdirSync(full)) {
      if (!f.endsWith(".js")) continue;
      const mod = await import(pathToFileURL(path.join(full, f)).href);
      if (typeof mod.default === "function") mod.default(this);
    }
    return this;
  }

  // إرسال أزرار، ولو الأزرار مقفولة أو فشلت يرسل قائمة مرقمة
  async sendButtons(jid, { text, footer = "", buttons = [], sender }) {
    if (this.useButtons) {
      try {
        return await this.sock.sendMessage(jid, {
          text,
          footer,
          buttons: buttons.map((b) => ({ buttonId: b.id, buttonText: { displayText: b.text }, type: 1 })),
          headerType: 1,
        });
      } catch (e) {
        this.logger.warn({ err: e?.message }, "buttons failed, fallback to text");
      }
    }
    const list = buttons.map((b, i) => `${i + 1}- ${b.text}`).join("\n");
    // نحفظ القائمة عشان الرد بالرقم يشتغل
    if (sender && buttons.length) {
      if (this.menus.size > 5000) this.menus.clear();
      this.menus.set(`${jid}|${sender}`, { buttons, at: Date.now() });
    }
    return this.sock.sendMessage(jid, { text: `${text}\n\n${list}\n\n${footer}`.trim() });
  }

  isOwner(sender) {
    return this.owners.includes(jidNum(sender));
  }

  async dispatch(ctx) {
    let body = ctx.text.trim();
    // رد بالرقم على قائمة مرقمة أُرسلت قبل دقائق = تنفيذ الزر المقابل
    if (/^\d+$/.test(body)) {
      const key = `${ctx.jid}|${ctx.sender}`;
      const menu = this.menus.get(key);
      if (menu && Date.now() - menu.at < 5 * 60 * 1000) {
        this.menus.delete(key);
        const pick = menu.buttons[Number(body) - 1];
        if (pick) body = pick.id;
      }
    }
    const prefix = this.prefixes.find((p) => body.startsWith(p));
    if (!prefix) return false;
    const [name, ...args] = body.slice(prefix.length).trim().split(/\s+/);
    const cmd = this.commands.get(String(name || "").toLowerCase());
    if (!cmd) return false;
    if (cmd.owner && !ctx.isOwner) {
      await ctx.reply("🪻: الأمر ده للمالك بس");
      return true;
    }
    ctx.args = args;
    if (!(await this.runMiddlewares(ctx))) return true;

    if (cmd.cooldown) {
      const k = `${name.toLowerCase()}:${ctx.sender}`;
      const last = this.cooldowns.get(k) || 0;
      const left = cmd.cooldown * 1000 - (Date.now() - last);
      if (left > 0) {
        await ctx.reply(`⏳ استنى ${Math.ceil(left / 1000)} ثانية وبعدين جرب تاني`);
        return true;
      }
      this.cooldowns.set(k, Date.now());
      if (this.cooldowns.size > 5000) this.cooldowns.clear(); // ما نكبر الرام
    }

    await cmd.handler(ctx);
    return true;
  }

  // بناء ctx موحد لأي رسالة (جديدة أو معدّلة)
  makeCtx(raw, text) {
    const jid = jidNormalizedUser(raw.key.remoteJid);
    const sender = raw.key.participant || raw.key.remoteJid;
    return {
      bot: this,
      sock: this.sock,
      raw,
      key: raw.key,
      jid,
      sender,
      isGroup: jid.endsWith("@g.us"),
      isOwner: this.isOwner(sender),
      text,
      args: [],
      reply: (t) => this.sock.sendMessage(jid, { text: t }, { quoted: raw }),
      // تعديل رسالة سبق إرسالها: ctx.edit(sentMsgKey, "النص الجديد")
      edit: (key, t) => this.sock.sendMessage(jid, { text: t, edit: key }),
      // حذف رسالة: ctx.delete(key)
      delete: (key) => this.sock.sendMessage(jid, { delete: key }),
      buttons: (t, footer, list) => this.sendButtons(jid, { text: t, footer, buttons: list, sender }),
      react: (e) => this.sock.sendMessage(jid, { react: { text: e, key: raw.key } }),
    };
  }

  // سيرفر صحة صغير: Render المجاني لازم يلاقي بورت مفتوح
  listen(port = process.env.PORT || 3000) {
    this.server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, connected: !!this.sock?.user }));
    });
    this.server.listen(port);
    return this;
  }

  async start() {
    this.stopped = false;
    fs.mkdirSync(this.sessionDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(this.sessionDir);
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

    this.sock = makeWASocket({
      version,
      auth: state,
      logger: this.logger,
      printQRInTerminal: false,
      markOnlineOnConnect: false, // أقل حركة على الاتصال
      syncFullHistory: false,      // ما نحمّل تاريخ الرسائل (يوفر رام)
    });

    this.sock.ev.on("creds.update", saveCreds);

    // أول تشغيل: كود ربط بدل الـQR (لازم PAIR_NUMBER = رقمك مع رمز الدولة بدون +)
    if (this.pairingNumber && !state.creds.registered) {
      setTimeout(async () => {
        try {
          const code = await this.sock.requestPairingCode(this.pairingNumber);
          console.log(`كود الربط: ${code}`);
          console.log("ادخل واتساب ← الأجهزة المرتبطة ← ربط جهاز ← اربط برقم الهاتف، واكتب الكود");
        } catch (e) {
          console.log("ما قدرت أجيب كود الربط:", e?.message);
        }
      }, 3000);
    }

    this.sock.ev.on("connection.update", (u) => {
      const { connection, lastDisconnect } = u;
      if (connection === "open") {
        this.retries = 0;
        this.emit("ready", this.sock.user);
      }
      if (connection === "close" && !this.stopped) {
        const code = lastDisconnect?.error?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          this.emit("loggedOut");
          return;
        }
        if (this.retries >= this.maxRetries) {
          this.emit("giveUp");
          return;
        }
        // تأخير متزايد قبل إعادة الاتصال
        const wait = Math.min(30000, 2000 * 2 ** this.retries++);
        setTimeout(() => this.start().catch((e) => this.logger.error({ err: e?.message }, "restart failed")), wait);
      }
    });

    this.sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;
      for (const raw of messages) {
        if (!raw.message) continue;
        const pm = raw.message.protocolMessage;

        // رسالة معدّلة
        if (pm?.type === EDIT_TYPE && pm.editedMessage) {
          const newText =
            pm.editedMessage.conversation || pm.editedMessage.extendedTextMessage?.text || "";
          const ctx = this.makeCtx(raw, newText);
          this.emit("edit", { ctx, key: pm.key, text: newText });
          continue;
        }
        // رسالة محذوفة
        if (pm?.type === REVOKE_TYPE) {
          this.emit("revoke", { key: pm.key, raw });
          continue;
        }

        if (raw.key.fromMe) continue;
        const text =
          raw.message.conversation ||
          raw.message.extendedTextMessage?.text ||
          raw.message.buttonsResponseMessage?.selectedButtonId ||
          "";
        const ctx = this.makeCtx(raw, text);
        try {
          await this.dispatch(ctx);
        } catch (e) {
          this.logger.error({ err: e?.message }, "command error");
          await ctx.reply("🪻: حصل خطأ أثناء تنفيذ الأمر").catch(() => {});
        }
      }
    });

    return this.sock;
  }

  // إيقاف نظيف: يقفل الاتصال والسيرفر
  async stop() {
    this.stopped = true;
    try { this.sock?.end?.(undefined); } catch {}
    if (this.server) await new Promise((r) => this.server.close(r));
    this.removeAllListeners();
  }
}

export default RicoLite;
