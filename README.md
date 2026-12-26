# rico-lite 🪻

مكتبة خفيفة فوق Baileys لبناء بوتات واتساب، تشتغل على الاستضافات المجانية.

## التشغيل السريع

```bash
npm install
npm run example
```

أول مرة لازم تربط الحساب: شغّل بـ `PAIR_NUMBER=249xxxxxxxxx npm run example` (رقم البوت مع رمز الدولة)، والبوت بيطبع كود ربط تدخله في واتساب ← الأجهزة المرتبطة ← ربط جهاز ← اربط برقم الهاتف. بعد الربط الجلسة بتتحفظ في مجلد `session` ومالك حاجة تاني تكتبها.

## إنشاء بوت

```js
import { RicoLite } from "rico-lite";

const bot = new RicoLite({
  prefix: [".", "!"],          // البادئات
  owners: ["249926041710"],    // أرقام المالكين مع رمز الدولة
  sessionDir: "./session",
  useButtons: false,           // true لتجربة الأزرار الحقيقية
});

bot.command(["مرحبا", "hi"], async (ctx) => {
  await ctx.reply("أهلاً");
});

await bot.start();
bot.listen(process.env.PORT || 3000); // لـRender
```

## الأوامر

```js
bot.command(["اسم", "alias"], handler, { owner: true, cooldown: 5 });
```

- `owner: true`: للمالكين بس.
- `cooldown`: ثواني بين كل استخدامين لنفس الشخص.

## الـctx

| الخاصية | الوصف |
|---|---|
| `ctx.text` | نص الرسالة |
| `ctx.args` | الكلمات بعد الأمر |
| `ctx.jid` / `ctx.sender` | المحادثة والمرسل |
| `ctx.isGroup` / `ctx.isOwner` | هل هي جروب، وهل المرسل مالك |
| `ctx.reply(text)` | رد على الرسالة |
| `ctx.edit(key, text)` | تعديل رسالة أرسلها البوت |
| `ctx.delete(key)` | حذف رسالة أرسلها البوت |
| `ctx.react(emoji)` | تفاعل بإيموجي |
| `ctx.buttons(text, footer, [{id, text}])` | أزرار، أو قائمة مرقمة لو الأزرار مقفولة |

## الميدلوير

```js
bot.use(async (ctx, next) => {
  if (!ctx.isGroup && !ctx.isOwner) return; // ما تستدعي next = الأمر ما يتنفذ
  await next();
});
```

## الـplugins

أي ملف `.js` داخل مجلد تحمّله بـ `bot.loadPlugins(dir)` لازم يصدّر دالة تستقبل البوت:

```js
export default function (bot) {
  bot.command(["ping"], (ctx) => ctx.reply("pong"));
}
```

## الأحداث

```js
bot.on("ready", (user) => {});     // اتصل
bot.on("edit", ({ ctx, text }) => {}); // أحد عدّل رسالة
bot.on("revoke", ({ key }) => {}); // أحد حذف رسالة
bot.on("loggedOut", () => {});     // اتفصل الحساب، امسح session
bot.on("giveUp", () => {});        // وقفت محاولات إعادة الاتصال
```

## الإيقاف

```js
await bot.stop();
```

## ملاحظات

- الأزرار الحقيقية في واتساب ما بتظهر دائماً، ولذلك الافتراضي قائمة مرقمة. الرد بالرقم بينفذ الزر المقابل خلال 5 دقائق.
- المكتبة ما فيها sub-bots ولا قاعدة بيانات.
