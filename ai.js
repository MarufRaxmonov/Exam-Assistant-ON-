// Vercel serverless funksiya: Gemini kaliti faqat shu yerda (GEMINI_API_KEY) ishlatiladi.
const crypto = require('crypto');

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const MODEL_PREFERENCE = [
  'gemini-2.5-flash',
  'gemini-2.0-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash-lite',
  'gemini-flash-latest',
  'gemini-2.5-pro'
];
const MODEL_SKIP = /embed|tts|image|imagen|veo|live|audio|aqa|robotics|computer-use|learnlm|gemma|vision-only/i;

const MAX_QUESTION_LENGTH = 3000;
const INIT_DATA_MAX_AGE_SEC = 24 * 60 * 60; // 24 soat
const HOURLY_LIMIT = 40;                    // bitta foydalanuvchiga soatiga so'rov
const TOTAL_DEADLINE_MS = 55000;

let modelCache = { list: null, at: 0 };
const modelCooldown = new Map(); // limiti tugagan model -> qachongacha o'tkazib yuboriladi (ms)

function isQuotaError(e) {
  return Number(e && e.status) === 429 || /RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(String((e && e.body) || ''));
}
function cooldownFor(e) {
  const body = String((e && e.body) || '');
  if (/PerDay|per day|daily/i.test(body)) return 30 * 60 * 1000; // kunlik limit
  const m = body.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/);
  if (m) return Math.min(Math.max(Number(m[1]) * 1000, 5000), 10 * 60 * 1000);
  return isQuotaError(e) ? 60 * 1000 : 15 * 1000;
}
const usage = new Map(); // oddiy limit (har bir server nusxasida alohida)

function sendError(res, status, message) {
  res.status(status).json({ error: { message } });
}

function verifyInitData(initData, botToken) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const dataCheckString = [...params.entries()]
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calc = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');
  const a = Buffer.from(calc, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const authDate = Number(params.get('auth_date') || 0);
  if (!authDate || Date.now() / 1000 - authDate > INIT_DATA_MAX_AGE_SEC) return null;
  try {
    return JSON.parse(params.get('user') || '{}');
  } catch (e) {
    return {};
  }
}

function checkLimit(userKey) {
  const now = Date.now();
  const list = (usage.get(userKey) || []).filter((t) => now - t < 3600 * 1000);
  if (list.length >= HOURLY_LIMIT) return false;
  list.push(now);
  usage.set(userKey, list);
  if (usage.size > 5000) usage.clear();
  return true;
}

async function loadModels(apiKey) {
  if (modelCache.list && Date.now() - modelCache.at < 3600 * 1000) return modelCache.list;
  const r = await fetch(`${API_BASE}/models?pageSize=200`, { headers: { 'x-goog-api-key': apiKey } });
  if (!r.ok) {
    const err = new Error('models ' + r.status);
    err.status = r.status;
    err.body = await r.text().catch(() => '');
    throw err;
  }
  const data = await r.json();
  const ids = (data.models || [])
    .filter((m) => m && m.name && /^models\/gemini/i.test(m.name)
      && (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''))
    .filter((id) => !MODEL_SKIP.test(id));
  const preferred = MODEL_PREFERENCE.filter((id) => ids.includes(id));
  const others = ids.filter((id) => !preferred.includes(id));
  const list = [...preferred, ...others];
  if (!list.length) throw new Error('Model topilmadi');
  modelCache = { list, at: Date.now() };
  return list;
}

function buildSystemPrompt(style) {
  const styleInstruction = style === 'full'
    ? 'Savolga aniq, to‘liq va tushunarli javob ber.'
    : 'Savolga aniq, qisqa va tushunarli javob ber.';
  return 'Sen o‘zbek tilida javob beradigan yordamchisan. '
    + styleInstruction
    + ' Javobni faqat matn ko‘rinishida ber: kirish so‘zlari, izohlar, sarlavhalar va markdown belgilarisiz (*, #, `). '
    + ' Agar javobda formula, tenglama yoki matematik, fizik, kimyoviy ifoda bo‘lsa, uni LaTeX ko‘rinishida yoz: gap ichidagi qisqa formulani $...$ ichida (masalan $F = I \\cdot l \\cdot B \\cdot \\sin\\alpha$), alohida qatorda turishi kerak bo‘lgan asosiy formulani $$...$$ ichida yoz. Har bir formulani bitta qatorda yoz. Ko‘paytirish uchun * emas, \\cdot yoki \\times, kasr uchun \\frac{a}{b}, daraja uchun ^, indeks uchun _ ishlat. Formulada ishtirok etgan harflar, sonlar va birliklarning hammasini ham $...$ ichida yoz. Formuladan keyin har bir belgi nimani bildirishini qisqa matn bilan tushuntir. Formula bo‘lmasa, LaTeX ishlatma. '
    + 'Savol qaysi tilda bo‘lsa, shu tilda javob ber.';
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendError(res, 405, 'Faqat POST so‘rov qabul qilinadi.');
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return sendError(res, 500, 'Serverda GEMINI_API_KEY sozlanmagan.');

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  body = body || {};

  // Telegram orqali kirganini tekshirish (TELEGRAM_BOT_TOKEN sozlangan bo'lsa)
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  let userKey = req.headers['x-forwarded-for'] || 'anon';
  if (botToken) {
    const user = verifyInitData(String(body.initData || ''), botToken);
    if (!user) return sendError(res, 403, 'Faqat Telegram bot orqali ochilgan ilova foydalana oladi.');
    userKey = 'tg:' + (user.id || 'unknown');
  }

  if (!checkLimit(userKey)) {
    return sendError(res, 429, 'Soatlik limit tugadi. Bir ozdan keyin urinib ko‘ring.');
  }

  const question = String(body.question || '').trim();
  const style = body.style === 'full' ? 'full' : 'short';
  if (!question) return sendError(res, 400, 'Savol bo‘sh.');
  if (question.length > MAX_QUESTION_LENGTH) return sendError(res, 400, 'Savol juda uzun.');

  const startedAt = Date.now();
  let firstError = null;
  let sawQuota = false;
  try {
    const allModels = await loadModels(apiKey); // yoqilgan barcha modellar, tartib bilan
    const nowTs = Date.now();
    const ready = allModels.filter((m) => (modelCooldown.get(m) || 0) <= nowTs);
    // Limiti tugagan modellar keyinga suriladi; hammasi band bo'lsa ham barchasi sinab ko'riladi.
    const models = [...ready, ...allModels.filter((m) => !ready.includes(m))];
    for (const model of models) {
      if (Date.now() - startedAt > TOTAL_DEADLINE_MS) break;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 25000);
        const generationConfig = {
          temperature: 0.3,
          maxOutputTokens: style === 'full' ? 4000 : 2500
        };
        if (/gemini-2\.5-flash/i.test(model)) generationConfig.thinkingConfig = { thinkingBudget: 0 };
        let r;
        try {
          r = await fetch(`${API_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: buildSystemPrompt(style) }] },
              contents: [{ role: 'user', parts: [{ text: question }] }],
              generationConfig
            }),
            signal: controller.signal
          });
        } finally {
          clearTimeout(timer);
        }
        if (!r.ok) {
          const err = new Error('gemini ' + r.status);
          err.status = r.status;
          err.body = await r.text().catch(() => '');
          throw err;
        }
        const data = await r.json();
        const parts = (data.candidates && data.candidates[0] && data.candidates[0].content
          && data.candidates[0].content.parts) || [];
        const text = parts
          .filter((p) => p && !p.thought)
          .map((p) => String(p.text || ''))
          .join('')
          .replace(/<think>[\s\S]*?<\/think>/gi, '')
          .replace(/\*\*/g, '')
          .replace(/^#{1,6}\s+/gm, '')
          .replace(/`/g, '')
          .trim();
        if (!text) throw new Error('bo‘sh javob');
        return res.status(200).json({ text });
      } catch (e) {
        if (!firstError) firstError = e;
        if (isQuotaError(e)) sawQuota = true;
        if (e.status !== 401) modelCooldown.set(model, Date.now() + cooldownFor(e));
        // Kalit noto'g'ri bo'lsa, boshqa modelni sinash foydasiz.
        if (e.status === 401 || /API_KEY_INVALID/i.test(String(e.body || ''))) break;
      }
    }
  } catch (e) {
    firstError = firstError || e;
  }

  // Barcha modellar limitga yetgan bo'lsa: foydalanuvchiga limit haqida emas, oddiy "band" xabari.
  if (sawQuota) {
    res.setHeader('Retry-After', '20');
    return sendError(res, 429, 'AI hozir band. Birozdan keyin qayta urinib ko‘ring.');
  }
  const status = (firstError && Number(firstError.status)) || 502;
  let detail = '';
  try { detail = JSON.parse((firstError && firstError.body) || '{}').error.message || ''; } catch (e) {}
  return sendError(res, status >= 400 && status < 600 ? status : 502, detail || 'Gemini javob bermadi.');
};
