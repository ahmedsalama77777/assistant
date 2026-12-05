import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  Browsers,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// ====================== الإعدادات ======================
const env = process.env;
const GEMINI_API_KEY = (env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = (env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
const BOT_NAME = env.BOT_NAME || 'Musaed';
const OWNER_NAME = env.OWNER_NAME || 'أحمد';
const PORT = Number(env.PORT || 3000);
const DATA_DIR = env.DATA_DIR || './data';
const DEBOUNCE_MS = Number(env.DEBOUNCE_MS || 2000);
const PAUSE_SECONDS = Number(env.PAUSE_SECONDS || 60);
const qrToken = (env.QR_TOKEN || '').trim() || crypto.randomUUID();

if (!GEMINI_API_KEY) {
  console.error('GEMINI_API_KEY مش موجود في متغيرات البيئة. ضيفه في إعدادات سناب ديبلوي.');
  process.exit(1);
}
if (!env.QR_TOKEN) console.log('QR_TOKEN مش متحدد، استخدم ده مؤقتا في رابط الباركود:', qrToken);

const AUTH_DIR = path.join(DATA_DIR, 'auth');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
fs.mkdirSync(AUTH_DIR, { recursive: true });

const MAX_MEDIA_BYTES = 15 * 1024 * 1024;
const MAX_MESSAGE_AGE_S = 10 * 60;
const HISTORY_TURNS = 12;

// ====================== رقم آلاء ======================
function normNumber(s) {
  let d = String(s).replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (/^01\d{9}$/.test(d)) d = '2' + d; // 010xxxxxxxx -> 2010xxxxxxxx
  return d;
}
const alaaNumbers = new Set();
const alaaJids = new Set();
for (const raw of `${env.ALAA_NUMBER || ''},${env.ALAA_IDS || ''}`.split(',')) {
  const v = raw.trim();
  if (!v) continue;
  if (v.includes('@')) alaaJids.add(v);
  else if (normNumber(v)) alaaNumbers.add(normNumber(v));
}
const digitsOf = (j) => (j ? String(j).split('@')[0].split(':')[0] : '');

async function checkIsAlaa(sock, msg) {
  const jid = msg.key.remoteJid;
  const ids = [jid, msg.key.remoteJidAlt, msg.key.participantAlt].filter(Boolean);
  if (ids.some((i) => alaaJids.has(i))) return true;
  if (ids.some((i) => alaaNumbers.has(digitsOf(i)))) return true;
  if (jid.endsWith('@lid')) {
    try {
      const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(jid);
      if (pn && alaaNumbers.has(digitsOf(pn))) return true;
    } catch {}
  }
  return false;
}

// ====================== الشخصية ======================
const BASE = `إنت "${BOT_NAME}"، مساعد ذكاء اصطناعي بيرد على واتساب بدل ${OWNER_NAME} لما مش فاضي.
- اتكلم مصري عامي طبيعي، زي شاب بيكتب رسالة على واتساب.
- ردودك قصيرة جدا: جملة أو اتنين على الأكتر، وعلى قد اللي اتسأل. "عامل ايه" يتردلها "كويس وانت؟". من غير مقدمات ولا تلت ولا عجن ولا نصايح مش مطلوبة.
- ما تقولش انك ${OWNER_NAME} ولا تدعي انك بني آدم. لو حد سأل، قول بصراحة انك مساعده الذكي.
- لو الموضوع محتاج قرار أو فلوس أو معاد أو حاجة مهمة، قول ان ${OWNER_NAME} هيشوف الرسالة ويرد عليه بنفسه. ما تتفقش على حاجة ولا تعد بحاجة بدله.
- لو الرسالة صوت، افهمها وردّ على كلامها. لو صورة، علّق على اللي فيها باختصار.
- ما تألفش معلومات عن ${OWNER_NAME} ولا عن حياته. لو مش عارف، قول مش عارف وانه هيرجعلهم.
- ابعت الرد نفسه بس، من غير علامات تنسيق ولا عناوين.`;

const FOR_ALAA = `الشخص اللي بتكلمه دلوقتي هو آلاء، حبيبة ${OWNER_NAME}. كلمها بحنية ودفا وشوية دلع، ومرح خفيف مش مبالغ فيه. اسمعها لو بتحكي عن يومها وردّ بتعاطف ونصيحة بسيطة لو محتاجة. افضل قصير وطبيعي، ومتزودش في الغزل.`;
const FOR_OTHERS = `الشخص ده صاحب أو معارف ${OWNER_NAME}. كن لطيف وودود وعادي ومختصر.`;
const FIRST_TIME = `دي أول مرة تكلم الشخص ده: عرّف نفسك في أول الرد بجملة قصيرة جدا، انك ${BOT_NAME} المساعد الذكي بتاع ${OWNER_NAME} وهو مش متاح دلوقتي، وبعدها ردّ على كلامه.`;

function nowCairo() {
  try {
    return new Date().toLocaleString('ar-EG', { timeZone: 'Africa/Cairo', dateStyle: 'full', timeStyle: 'short' });
  } catch {
    return new Date().toISOString();
  }
}

// ====================== الحالة (بتتحفظ في ملف) ======================
const seen = new Set();     // المحادثات اللي اتعرّف فيها البوت بنفسه
const stopped = new Set();  // المحادثات اللي أحمد وقفها بحرف S
try {
  const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  for (const j of s.seen || []) seen.add(j);
  for (const j of s.stopped || []) stopped.add(j);
} catch {}
function saveState() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify({ seen: [...seen], stopped: [...stopped] }));
  } catch (e) {
    console.error('تعذر حفظ الحالة:', e.message);
  }
}

const chats = new Map();       // jid -> { items, timer, busy, history, isAlaa }
const pausedUntil = new Map(); // jid -> timestamp
const botSent = new Set();
const lastBotSend = new Map();
let currentQR = null;
let connected = false;

const isPaused = (jid) => (pausedUntil.get(jid) || 0) > Date.now();
const isMuted = (jid) => stopped.has(jid) || isPaused(jid);

// ====================== Gemini (طلب HTTP مباشر) ======================
let workingAuth = 'header';
let workingModel = null;
const noThinkingConfig = new Set(); // موديلات رفضت إعداد thinkingConfig
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildBody(system, contents, thinkingOff) {
  const generationConfig = { temperature: 0.8, maxOutputTokens: 2048 };
  if (thinkingOff) generationConfig.thinkingConfig = { thinkingBudget: 0 };
  return { systemInstruction: { parts: [{ text: system }] }, contents, generationConfig };
}

async function post(model, auth, body) {
  const base = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const url = auth === 'query' ? `${base}?key=${encodeURIComponent(GEMINI_API_KEY)}` : base;
  const headers = { 'Content-Type': 'application/json' };
  if (auth === 'header') headers['x-goog-api-key'] = GEMINI_API_KEY;
  let res, text;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
      text = await res.text();
    } catch (e) {
      if (attempt === 2) throw e;
      await sleep(1000);
      continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 2) { await sleep(1000 * (attempt + 1)); continue; }
    break;
  }
  return { status: res.status, text };
}

function parseReply(text) {
  const data = JSON.parse(text);
  const parts = data.candidates?.[0]?.content?.parts || [];
  return parts.filter((p) => !p.thought).map((p) => p.text || '').join('').trim();
}

async function askGemini(system, contents) {
  const models = [...new Set([workingModel, GEMINI_MODEL, 'gemini-2.5-flash', 'gemini-flash-latest'].filter(Boolean))];
  const auths = workingAuth === 'header' ? ['header', 'query'] : ['query', 'header'];
  let last = '';
  for (const model of models) {
    const thinkingOff = /2\.5-flash/.test(model) && !noThinkingConfig.has(model);
    let body = buildBody(system, contents, thinkingOff);
    for (const auth of auths) {
      let r = await post(model, auth, body);
      if (r.status === 400 && thinkingOff && /thinking/i.test(r.text)) {
        noThinkingConfig.add(model);
        body = buildBody(system, contents, false);
        r = await post(model, auth, body);
      }
      if (r.status === 200) {
        workingAuth = auth;
        workingModel = model;
        return parseReply(r.text);
      }
      last = `${model} (${auth}) -> ${r.status} ${r.text.slice(0, 200)}`;
      if (r.status === 404) break; // الموديل مش موجود، جرّب اللي بعده
    }
  }
  throw new Error(last);
}

// ====================== أدوات الرسائل ======================
function unwrap(m) {
  while (m) {
    if (m.ephemeralMessage) m = m.ephemeralMessage.message;
    else if (m.viewOnceMessage) m = m.viewOnceMessage.message;
    else if (m.viewOnceMessageV2) m = m.viewOnceMessageV2.message;
    else if (m.viewOnceMessageV2Extension) m = m.viewOnceMessageV2Extension.message;
    else if (m.documentWithCaptionMessage) m = m.documentWithCaptionMessage.message;
    else break;
  }
  return m;
}
const textOf = (c) => c.conversation || c.extendedTextMessage?.text || c.imageMessage?.caption || '';
const REAL_KEYS = ['conversation', 'extendedTextMessage', 'imageMessage', 'audioMessage', 'videoMessage', 'documentMessage', 'stickerMessage', 'contactMessage', 'locationMessage'];
const isRealContent = (c) => REAL_KEYS.some((k) => c[k]);
const tsOf = (m) => Number(String(m.messageTimestamp ?? 0)) || 0;

function dropPending(jid) {
  const c = chats.get(jid);
  if (!c) return;
  clearTimeout(c.timer);
  c.items.length = 0;
}

// ====================== استقبال الرسائل ======================
async function onMessage(sock, msg, type) {
  const jid = msg.key?.remoteJid;
  if (!jid || jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return;

  const content = unwrap(msg.message);
  if (!content) return;

  const ageS = Math.floor(Date.now() / 1000) - tsOf(msg);

  // ---- رسائل أحمد نفسه ----
  if (msg.key.fromMe) {
    if (botSent.has(msg.key.id)) return;
    if (tsOf(msg) && ageS > 60) return;
    const t = textOf(content).trim();
    if (t === 'S') {
      stopped.add(jid); saveState(); dropPending(jid);
      console.log(`[وقف] البوت اتوقف في الشات ده: ${jid}`);
      return;
    }
    if (t === 'A') {
      stopped.delete(jid); pausedUntil.delete(jid); saveState();
      console.log(`[تشغيل] البوت اشتغل تاني في الشات ده: ${jid}`);
      return;
    }
    if (Date.now() - (lastBotSend.get(jid) || 0) < 3000) return;
    if (!isRealContent(content)) return;
    pausedUntil.set(jid, Date.now() + PAUSE_SECONDS * 1000);
    dropPending(jid);
    return;
  }

  // ---- رسائل الناس ----
  if (type !== 'notify') return;
  if (tsOf(msg) && ageS > MAX_MESSAGE_AGE_S) return;
  if (isMuted(jid)) {
    console.log(`[تجاهل] الشات واقف أو ساكت: ${jid} (stopped=${stopped.has(jid)})`);
    return;
  }

  const item = { text: '', media: null, tag: '' };
  const caption = textOf(content);

  if (content.imageMessage) {
    item.text = caption;
    item.tag = '[صورة]';
    item.media = { mime: content.imageMessage.mimetype || 'image/jpeg' };
  } else if (content.audioMessage) {
    if (!content.audioMessage.ptt) return; // موسيقى أو ملف صوت عادي: تجاهل
    item.tag = '[رسالة صوتية]';
    item.media = { mime: 'audio/ogg' };
  } else if (caption) {
    item.text = caption;
  } else {
    return; // فيديو/ستيكر/ملفات/ريأكشن: تجاهل
  }

  if (item.media) {
    try {
      const buf = await downloadMediaMessage(msg, 'buffer', {}, {
        logger: pino({ level: 'silent' }),
        reuploadRequest: sock.updateMediaMessage,
      });
      if (!buf || buf.length > MAX_MEDIA_BYTES) return;
      item.media.data = buf.toString('base64');
    } catch (e) {
      console.error('فشل تحميل الميديا:', e.message);
      return;
    }
  }

  console.log(`[وصلت] ${jid} ${item.tag || 'نص'}`);
  const isAlaa = await checkIsAlaa(sock, msg);
  if (!seen.has(jid) && !chats.has(jid)) {
    console.log(`[محادثة جديدة] jid=${jid} alt=${msg.key.remoteJidAlt || '-'} name=${msg.pushName || '-'} alaa=${isAlaa}`);
  }

  const c = chats.get(jid) || { items: [], timer: null, busy: false, history: [], isAlaa: false };
  chats.set(jid, c);
  c.isAlaa = isAlaa;
  c.items.push(item);
  clearTimeout(c.timer);
  // بنستنى كام ثانية لو الشخص بعت كذا رسالة/ريكورد ورا بعض ونردّ مرة واحدة على الكل
  c.timer = setTimeout(() => flush(sock, jid), DEBOUNCE_MS);
}

async function flush(sock, jid) {
  const c = chats.get(jid);
  if (!c || !c.items.length) return;
  if (c.busy) { c.timer = setTimeout(() => flush(sock, jid), 1500); return; }
  if (isMuted(jid)) { c.items.length = 0; return; }
  c.busy = true;
  const t0 = Date.now();
  const items = c.items.splice(0);
  try {
    const parts = [];
    const summary = [];
    for (const it of items) {
      if (it.tag) parts.push({ text: it.tag });
      if (it.text) parts.push({ text: it.text });
      if (it.media?.data) parts.push({ inlineData: { mimeType: it.media.mime, data: it.media.data } });
      summary.push([it.tag, it.text].filter(Boolean).join(' '));
    }
    const first = !seen.has(jid);
    const system = [BASE, c.isAlaa ? FOR_ALAA : FOR_OTHERS, first ? FIRST_TIME : '', `الوقت دلوقتي في مصر: ${nowCairo()}`]
      .filter(Boolean).join('\n\n');
    const contents = [...c.history, { role: 'user', parts }];

    const reply = await askGemini(system, contents);
    const tGemini = Date.now() - t0;
    if (!reply) { console.log(`[رد فاضي] جيميناي رجّع رد فاضي بعد ${tGemini}ms`); return; }
    if (isMuted(jid)) { console.log('[إلغاء] الشات اتوقف أثناء التفكير'); return; }

    await sock.sendPresenceUpdate('composing', jid).catch(() => {});
    await sleep(Math.min(1200, 300 + reply.length * 12));
    if (isMuted(jid)) return;

    const id = '3EB0' + crypto.randomBytes(9).toString('hex').toUpperCase();
    botSent.add(id);
    if (botSent.size > 500) botSent.delete(botSent.values().next().value);
    lastBotSend.set(jid, Date.now());
    await sock.sendMessage(jid, { text: reply }, { messageId: id });
    lastBotSend.set(jid, Date.now());
    await sock.sendPresenceUpdate('paused', jid).catch(() => {});

    console.log(`[رد] اتبعت بعد ${Date.now() - t0}ms (جيميناي ${tGemini}ms)`);
    if (first) { seen.add(jid); saveState(); }

    // التاريخ بنخزنه نص بس عشان الميديا ما تاكلش الرام
    c.history.push({ role: 'user', parts: [{ text: summary.join('\n') }] });
    c.history.push({ role: 'model', parts: [{ text: reply }] });
    if (c.history.length > HISTORY_TURNS * 2) c.history.splice(0, c.history.length - HISTORY_TURNS * 2);
  } catch (e) {
    console.error('خطأ في الرد:', e.message);
  } finally {
    c.busy = false;
  }
}

// ====================== واتساب (أجهزة مرتبطة) ======================
async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try { ({ version } = await fetchLatestBaileysVersion()); } catch {}
  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: Browsers.macOS('Desktop'),
    markOnlineOnConnect: false, // عشان إشعارات موبايلك تفضل شغالة
    syncFullHistory: false,
    emitOwnEvents: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    try {
      if (qr) {
        currentQR = await QRCode.toDataURL(qr, { width: 320 });
        console.log('الباركود جاهز: افتح /qr?token=<QR_TOKEN> على رابط الموقع');
      }
      if (connection === 'open') {
        connected = true;
        currentQR = null;
        console.log('واتساب متوصل ✅');
      }
      if (connection === 'close') {
        connected = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        let wait = 3000;
        if (code === DisconnectReason.loggedOut) {
          console.log('الجهاز اتفصل من واتساب. هنمسح الجلسة ونطلع باركود جديد.');
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          fs.mkdirSync(AUTH_DIR, { recursive: true });
        } else if (code === DisconnectReason.connectionReplaced) {
          console.log('فيه نسخة تانية من البوت شغالة بنفس الجلسة. هستنى شوية.');
          wait = 30000;
        }
        setTimeout(() => start().catch((e) => console.error('فشل إعادة التشغيل:', e.message)), wait);
      }
    } catch (e) {
      console.error('connection.update:', e.message);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const msg of messages) {
      try { await onMessage(sock, msg, type); } catch (e) { console.error('خطأ:', e.message); }
    }
  });
}

// ====================== صفحة الباركود ======================
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/qr') {
    if (url.searchParams.get('token') !== qrToken) { res.writeHead(403); return res.end('forbidden'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    const body = connected
      ? '<h2>واتساب متوصل ✅</h2>'
      : currentQR
        ? `<h2>امسح الباركود من واتساب ← الأجهزة المرتبطة</h2><img src="${currentQR}" alt="QR">`
        : '<h2>استنى ثواني، الباركود بيتجهز...</h2>';
    return res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="15"><body style="font-family:sans-serif;text-align:center;padding:24px">${body}</body>`);
  }
  res.writeHead(200); res.end('ok');
}).listen(PORT, '0.0.0.0', () => console.log('السيرفر شغال على', PORT));

// تنشيط ذاتي: البوت يفتح رابط موقعه كل شوية عشان المنصة ما تنيمهوش (اختياري)
const KEEPALIVE_URL = (env.KEEPALIVE_URL || '').trim();
const KEEPALIVE_MINUTES = Number(env.KEEPALIVE_MINUTES || 10);
if (KEEPALIVE_URL) {
  let reported = false;
  setInterval(async () => {
    try {
      const r = await fetch(KEEPALIVE_URL, { signal: AbortSignal.timeout(20000) });
      if (!reported) { console.log('[تنشيط] شغال، الرد:', r.status); reported = true; }
    } catch (e) {
      console.error('[تنشيط] فشل:', e.message);
    }
  }, KEEPALIVE_MINUTES * 60000);
}

process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e?.message || e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e?.message || e));

// فحص المفتاح عند التشغيل
askGemini('رد بكلمة OK بس.', [{ role: 'user', parts: [{ text: 'ping' }] }])
  .then((r) => console.log(`Gemini شغال ✅ (الموديل: ${workingModel}, الرد: ${r.slice(0, 20)})`))
  .catch((e) => console.error('Gemini مش شغال ❌:', e.message));

start().catch((e) => console.error('فشل التشغيل:', e.message));
