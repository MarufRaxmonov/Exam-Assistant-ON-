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
const INIT_DATA_MAX_AGE_SEC = 24 * 60 * 60;
const HOURLY_LIMIT = 40;
const TOTAL_DEADLINE_MS = 55000;
const MAX_MODELS_PER_KEY = 5;
const ATTEMPT_TIMEOUT_MS = 20000;

let modelCache = { list: null, at: 0 };
const modelCooldown = new Map();
const keyBad = new Map();

function pacificNow() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date());

  const g = (t) => Number(parts.find((x) => x.type === t).value);

  return {
    day: `${g('year')}-${g('month')}-${g('day')}`,
    secOfDay: g('hour') * 3600 + g('minute') * 60 + g('second')
  };
}

function msUntilPacificReset() {
  return Math.max(
    60 * 1000,
    (86400 - pacificNow().secOfDay) * 1000 + 5000
  );
}

let quotaDay = null;

function resetIfNewQuotaDay() {
  const day = pacificNow().day;

  if (quotaDay && quotaDay !== day) {
    modelCooldown.clear();
    keyBad.clear();
  }

  quotaDay = day;
}

// Kalitlar qat'iy tartibda
function getApiKeys() {
  const out = [];

  const add = (v) => String(v || '')
    .split(/[,\s]+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .forEach((k) => {
      if (!out.includes(k)) out.push(k);
    });

  add(process.env.GEMINI_API_KEY);

  for (let i = 1; i <= 20; i++) {
    add(process.env['GEMINI_API_KEY_' + i]);
  }

  add(process.env.GEMINI_API_KEYS);

  return out;
}

function isBadKeyError(e) {
  const st = Number(e && e.status);
  const body = String((e && e.body) || '');

  return st === 401 || st === 403 ||
    /API_KEY_INVALID|API key not valid|PERMISSION_DENIED|API key expired/i.test(body);
}

function isQuotaError(e) {
  return Number(e && e.status) === 429 ||
    /RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(String((e && e.body) || ''));
}

function cooldownFor(e) {
  const body = String((e && e.body) || '');

  if (/PerDay|per day|daily/i.test(body)) {
    return msUntilPacificReset();
  }

  const m = body.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/);

  if (m) {
    return Math.min(
      Math.max(Number(m[1]) * 1000, 5000),
      10 * 60 * 1000
    );
  }

  return isQuotaError(e) ? 60 * 1000 : 15 * 1000;
}

const usage = new Map();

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

  const secret = crypto
    .createHmac('sha256', 'WebAppData')
    .update(botToken)
    .digest();

  const calc = crypto
    .createHmac('sha256', secret)
    .update(dataCheckString)
    .digest('hex');

  const a = Buffer.from(calc, 'hex');
  const b = Buffer.from(hash, 'hex');

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  const authDate = Number(params.get('auth_date') || 0);

  if (!authDate || Date.now() / 1000 - authDate > INIT_DATA_MAX_AGE_SEC) {
    return null;
  }

  try {
    return JSON.parse(params.get('user') || '{}');
  } catch (e) {
    return {};
  }
}

function checkLimit(userKey) {
  const now = Date.now();

  const list = (usage.get(userKey) || [])
    .filter((t) => now - t < 3600 * 1000);

  if (list.length >= HOURLY_LIMIT) return false;

  list.push(now);
  usage.set(userKey, list);

  if (usage.size > 5000) usage.clear();

  return true;
}

async function loadModels(apiKey) {
  if (modelCache.list && Date.now() - modelCache.at < 3600 * 1000) {
    return modelCache.list;
  }

  const r = await fetch(`${API_BASE}/models?pageSize=200`, {
    headers: { 'x-goog-api-key': apiKey }
  });

  if (!r.ok) {
    const err = new Error('models ' + r.status);
    err.status = r.status;
    err.body = await r.text().catch(() => '');
    throw err;
  }

  const data = await r.json();

  const ids = (data.models || [])
    .filter((m) => m && m.name &&
      /^models\/gemini/i.test(m.name) &&
      (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''))
    .filter((id) => !MODEL_SKIP.test(id));

  const preferred = MODEL_PREFERENCE.filter((id) => ids.includes(id));
  const others = ids.filter((id) => !preferred.includes(id));

  const list = [...preferred, ...others];

  if (!list.length) throw new Error('Model topilmadi');

  modelCache = { list, at: Date.now() };

  return list;
}

// AI javobini tozalash
function cleanText(t) {
  return String(t || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/\*\*/g, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/`/g, '');
}

function safePrefix(raw) {
  let end = raw.length;

  while (end > 0 && /[*#`<]/.test(raw[end - 1])) {
    end--;
  }

  const open = raw.lastIndexOf('<think>');

  if (open !== -1 && raw.indexOf('</think>', open) === -1) {
    end = Math.min(end, open);
  }

  return raw.slice(0, end);
}

// Foydalanuvchi tanlagan javob turiga mos ko'rsatma
function buildUserMessage(question, style) {
  const instruction = style === 'full'
    ? 'Savolga to‘liq, aniq, tushunarli va mavzuga mos javob ber. Muhim ma’lumotlarni qoldirma, lekin mavzuga aloqasiz gaplarni qo‘shma.'
    : 'Savolga juda qisqa, sodda va aniq javob ber. Odatda 1–2 jumla yetarli. Faqat savolga bevosita javob ber; ortiqcha izoh, misol, kirish yoki xulosa qo‘shma. Formula so‘ralgan yoki javob uchun zarur bo‘lsa, faqat kerakli formulani keltir.';

  return question + '\n\n' + instruction;
}

// Gemini uchun asosiy tizimli ko'rsatma
function buildSystemPrompt(style) {
  const styleInstruction = style === 'full'
    ? 'TO‘LIQ JAVOB REJIMI: savolga yetarli darajada to‘liq javob ber. Ta’rif, asosiy xususiyatlar va zarur formulalarni qamrab ol. Murakkab mavzuda qisqa bo‘limlar yoki punktlardan foydalanish mumkin. Biroq takroriy fikrlar, mavzuga aloqasiz ma’lumotlar va sun’iy ravishda cho‘zilgan izohlarni qo‘shma.'
    : 'QISQA JAVOB REJIMI: javobni imkon qadar ixcham yoz. Ta’rif so‘ralsa, odatda bitta sodda va aniq jumla bilan ta’rifla. Formula so‘ralsa, kerakli formulani va zarur bo‘lsa belgilar ma’nosini juda qisqa ko‘rsat. Faqat savolga javob ber; misol, qo‘shimcha ma’lumot, kirish so‘zi, xulosa yoki keraksiz sarlavha qo‘shma. Javobni to‘liq rejimdagidek kengaytirib yuborma.';

  return 'Sen Exam Assistant platformasining o‘zbek tilida javob beruvchi akademik yordamchisisan. '
    + styleInstruction
    + ' Javob savol mazmuniga mos, ilmiy jihatdan to‘g‘ri, imloviy xatosiz va oson yodlanadigan bo‘lsin. Savolda so‘ralmagan narsani taxmin qilib qo‘shma. Savol noaniq bo‘lsa, mavjud ma’lumot doirasida eng to‘g‘ri javobni ber. '
    + ' Javobni bevosita boshlagin: “Albatta”, “Mana javob” kabi kirish iboralarini ishlatma. '
    + ' Formulalarni oddiy, o‘qilishi oson matematik yozuvda ber. Formula kerak bo‘lmasa, formula qo‘shma. Formuladan keyin faqat tushunish uchun zarur bo‘lgan belgilarni izohla; har bir belgini ortiqcha takrorlab tushuntirma. '
    + ' Savol qaysi tilda bo‘lsa, shu tilda javob ber.';
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendError(res, 405, 'Faqat POST so‘rov qabul qilinadi.');
  }

  const apiKeys = getApiKeys();

  if (!apiKeys.length) {
    return sendError(res, 500, 'Serverda GEMINI_API_KEY sozlanmagan.');
  }

  let body = req.body;

  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch (e) {
      body = {};
    }
  }

  body = body || {};

  // Telegram orqali kirganini tekshirish
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  let userKey = req.headers['x-forwarded-for'] || 'anon';

  if (botToken) {
    const user = verifyInitData(String(body.initData || ''), botToken);

    if (!user) {
      return sendError(res, 403, 'Faqat Telegram bot orqali ochilgan ilova foydalana oladi.');
    }

    userKey = 'tg:' + (user.id || 'unknown');
  }

  if (!checkLimit(userKey)) {
    return sendError(res, 429, 'Soatlik limit tugadi. Bir ozdan keyin urinib ko‘ring.');
  }

  const question = String(body.question || '').trim();
  const style = body.style === 'full' ? 'full' : 'short';
  const wantStream = body.stream === true;

  if (!question) return sendError(res, 400, 'Savol bo‘sh.');

  if (question.length > MAX_QUESTION_LENGTH) {
    return sendError(res, 400, 'Savol juda uzun.');
  }

  const startedAt = Date.now();

  let firstError = null;
  let sawQuota = false;
  let sawBadKey = false;

  try {
    // Modellar ro'yxati
    let allModels = null;

    for (const k of apiKeys) {
      try {
        allModels = await loadModels(k);
        break;
      } catch (e) {
        if (!firstError) firstError = e;
      }
    }

    if (!allModels) {
      throw firstError || new Error('Model topilmadi');
    }

    resetIfNewQuotaDay();

    // Kalitlar va modellarni tartib bilan sinash
    const pairs = [];
    const topModels = allModels.slice(0, MAX_MODELS_PER_KEY);

    for (let ki = 0; ki < apiKeys.length; ki++) {
      for (const model of topModels) {
        pairs.push({ model, ki });
      }
    }

    const quotaHits = {};
    const nowTs = Date.now();

    const isReady = (x) =>
      (keyBad.get(apiKeys[x.ki]) || 0) <= nowTs &&
      (modelCooldown.get(x.ki + '#|' + x.model) || 0) <= nowTs;

    const attempts = [
      ...pairs.filter(isReady),
      ...pairs.filter((x) => !isReady(x))
    ];

    for (const { model, ki } of attempts) {
      const apiKey = apiKeys[ki];

      if ((quotaHits[ki] || 0) >= 2 && !isReady({ model, ki })) {
        continue;
      }

      if (Date.now() - startedAt > TOTAL_DEADLINE_MS) break;

      try {
        const controller = new AbortController();

        let timer = setTimeout(
          () => controller.abort(),
          ATTEMPT_TIMEOUT_MS
        );

        if (wantStream) {
          res.on('close', () => controller.abort());
        }

        const generationConfig = {
          temperature: 0.3,
          maxOutputTokens: style === 'full' ? 4000 : 2500
        };

        if (/gemini-2\.5-flash/i.test(model)) {
          generationConfig.thinkingConfig = { thinkingBudget: 0 };
        }

        let r;

        try {
          r = await fetch(
            `${API_BASE}/models/${encodeURIComponent(model)}:${wantStream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': apiKey
              },
              body: JSON.stringify({
                systemInstruction: {
                  parts: [{ text: buildSystemPrompt(style) }]
                },
                contents: [{
                  role: 'user',
                  parts: [{ text: buildUserMessage(question, style) }]
                }],
                generationConfig
              }),
              signal: controller.signal
            }
          );
        } finally {
          if (!wantStream) clearTimeout(timer);
        }

        if (!r.ok) {
          clearTimeout(timer);

          const err = new Error('gemini ' + r.status);
          err.status = r.status;
          err.body = await r.text().catch(() => '');

          throw err;
        }

        if (wantStream) {
          // Javobni bo'lak-bo'lak yuborish
          const reader = r.body.getReader();
          const decoder = new TextDecoder();

          let buf = '';
          let raw = '';
          let sent = 0;
          let started = false;

          const emit = (final) => {
            let c = cleanText(
              final ? raw : safePrefix(raw)
            ).replace(/^\s+/, '');

            if (final) c = c.replace(/\s+$/, '');

            if (c.length <= sent) return;

            const delta = c.slice(sent);
            sent = c.length;

            if (!started) {
              res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-transform',
                'X-Accel-Buffering': 'no'
              });

              started = true;
            }

            res.write(
              'data: ' + JSON.stringify({ d: delta }) + '\n\n'
            );
          };

          try {
            for (;;) {
              const { value, done } = await reader.read();

              clearTimeout(timer);

              if (done) break;

              timer = setTimeout(
                () => controller.abort(),
                ATTEMPT_TIMEOUT_MS
              );

              buf += decoder.decode(value, { stream: true });

              const events = buf.split(/\r?\n\r?\n/);
              buf = events.pop();

              for (const ev of events) {
                const line = ev
                  .split(/\r?\n/)
                  .find((l) => l.startsWith('data:'));

                if (!line) continue;

                let obj = null;

                try {
                  obj = JSON.parse(line.slice(5).trim());
                } catch (e) {
                  continue;
                }

                const parts =
                  (obj.candidates &&
                    obj.candidates[0] &&
                    obj.candidates[0].content &&
                    obj.candidates[0].content.parts) || [];

                raw += parts
                  .filter((x) => x && !x.thought)
                  .map((x) => String(x.text || ''))
                  .join('');
              }

              emit(false);
            }
          } finally {
            clearTimeout(timer);
          }

          emit(true);

          if (!started) throw new Error('bo‘sh javob');

          res.write(
            'data: ' + JSON.stringify({ done: true }) + '\n\n'
          );

          return res.end();
        }

        const data = await r.json();

        const parts =
          (data.candidates &&
            data.candidates[0] &&
            data.candidates[0].content &&
            data.candidates[0].content.parts) || [];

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
        if (res.headersSent) {
          try {
            res.write(
              'data: ' +
              JSON.stringify({
                error: { message: 'AI javobi uzildi.' }
              }) +
              '\n\n'
            );

            res.end();
          } catch (x) {}

          return;
        }

        if (!firstError) firstError = e;

        if (isQuotaError(e)) sawQuota = true;

        if (isBadKeyError(e)) {
          keyBad.set(
            apiKey,
            Date.now() + Math.min(
              30 * 60 * 1000,
              msUntilPacificReset()
            )
          );

          sawBadKey = true;

        } else {
          modelCooldown.set(
            ki + '#|' + model,
            Date.now() + cooldownFor(e)
          );

          if (isQuotaError(e)) {
            quotaHits[ki] = (quotaHits[ki] || 0) + 1;

            if (quotaHits[ki] === 2) {
              const until = Date.now() + cooldownFor(e);

              topModels.forEach((m) => {
                modelCooldown.set(ki + '#|' + m, until);
              });
            }
          }
        }
      }
    }

  } catch (e) {
    firstError = firstError || e;
  }

  if (sawQuota) {
    res.setHeader('Retry-After', '20');

    return sendError(
      res,
      429,
      'AI hozir band. Birozdan keyin qayta urinib ko‘ring.'
    );
  }

  if (sawBadKey) {
    return sendError(
      res,
      503,
      'AI xizmati vaqtincha ishlamayapti. Administratorga xabar bering.'
    );
  }

  const status = (firstError && Number(firstError.status)) || 502;

  let detail = '';

  try {
    detail = JSON.parse(
      (firstError && firstError.body) || '{}'
    ).error.message || '';
  } catch (e) {}

  return sendError(
    res,
    status >= 400 && status < 600 ? status : 502,
    detail || 'Gemini javob bermadi.'
  );
};
