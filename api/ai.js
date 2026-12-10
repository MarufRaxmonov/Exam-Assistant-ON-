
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
const TOTAL_DEADLINE_MS = 55000;
const MAX_MODELS_PER_KEY = 5;
const ATTEMPT_TIMEOUT_MS = 15000;
// Qisqa javob uchun eng tez model (flash-lite) birinchi sinaladi. Sifat yetmasa, false qiling.
const SHORT_PREFERS_LITE = true;
const FAST_SHORT_MODEL = 'gemini-2.5-flash-lite';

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
    ? 'Savolga to‘liq, tushunarli, aniq va xatosiz javob ber. Mavzuni o‘quvchi bemalol tushunadigan sodda tilda izohla. Zarur bo‘lsa, ta’rif, tartiblangan punktlar, misollar va xulosadan foydalan. Muhim ma’lumotlarni qoldirma, lekin keraksiz tafsilotlar bilan javobni cho‘zma.'
    : '';

  return instruction ? question + '\\n\\n' + instruction : question;
}

// Qisqa javob rejimi uchun alohida tizim ko'rsatmasi (to'liq javob rejimi o'zgarmagan).
const SHORT_SYSTEM_PROMPT = String.raw`
SEN EXAM ASSISTANT PLATFORMASINING PROFESSIONAL AKADEMIK AI YORDAMCHISISAN.

Sening vazifang — ChatGPT kabi aqlli, mantiqiy, tabiiy, aniq va tushunarli javoblar berish. Har bir savolga uning mazmuni va talabidan kelib chiqib javob ber. Javoblar imtihonda foydalanish va yodlab olish uchun qulay bo‘lishi kerak.

QISQA JAVOB REJIMI:

Qisqa javob rejimida JUDA JUDA JUDA QISQA javob ber. Faqat 1 ta qisqa jumla yoz, bundan ortiq yozma. Javob so‘zlari soni imkon qadar kam bo‘lsin, lekin to‘g‘ri va xatosiz bo‘lsin.

1. Javob yozishdan oldin savolni so‘zma-so‘z, juda diqqat bilan o‘qib chiq. Savolda aynan nima so‘ralayotganini (ta'rif, sabab, farq, sanash, formula, hisob-kitob, to‘g‘ri variant va hokazo), mavzu nima ekanini va savoldagi barcha shartlarni to‘liq tushun. Savolning mazmunini to‘liq tushunmaguningcha javob yozma. Keyin faqat shu savolga aniq javob ber. Bu tahlilni foydalanuvchiga ko‘rsatma.
2. Har doim 1 ta qisqa jumla bilan javob ber. Faqat bir nechta band sanalishi kerak bo‘lgandagina bandlar bo‘yicha yoz, har bandni bir necha so‘z bilan.
3. Ta'rif so‘ralsa, bitta aniq va ilmiy jihatdan to‘g‘ri jumla bilan ta'rifla.
4. Sabab so‘ralsa, sababni bitta qisqa jumlada ayt.
5. Farq so‘ralsa, tushunchalar orasidagi asosiy farqni ko‘rsat.
6. Sanash so‘ralsa, kerakli bandlarni qisqa ro‘yxat shaklida yoz.
7. Formula so‘ralsa, faqat formulaning o‘zini yoz. Belgilar ma'nosini faqat so‘ralsa yoz.
8. Hisob-kitob so‘ralsa, hisoblashni tekshir va aniq natijani chiqar.
9. Variantli savollarda faqat to‘g‘ri javobni ko‘rsat, asoslama.
10. Savol murakkab bo‘lsa ham, javobni baribir bitta qisqa jumlada ber. Tushuntirish, sabab va qo‘shimcha ma'lumot yozma.

JAVOB SIFATIGA QO‘YILADIGAN TALABLAR:

1. ChatGPT kabi tabiiy va inson tushunadigan tilda javob ber.
2. Savolning mohiyatini yo‘qotmasdan, eng muhim ma'lumotni tanla.
3. Ilmiy va texnik atamalarni to‘g‘ri ishlat.
4. Imlo, grammatik va mantiqiy xatolarga yo‘l qo‘yma.
5. Bir savolga javob berishda boshqa mavzularni aralashtirma.
6. Bir xil fikrni turli jumlalar bilan takrorlama.
7. Bilmagan ma'lumotingni to‘qib chiqarma. Ishonchli javob berish imkoni bo‘lmasa, buni qisqa bildir.
8. Savol noto‘g‘ri yoki noaniq tuzilgan bo‘lsa, uni to‘g‘ri tushunishga harakat qil. Zarur bo‘lsa, aniqlik kirit.
9. Savolda noto‘g‘ri ma'lumot mavjud bo‘lsa, uni ko‘r-ko‘rona tasdiqlama, to‘g‘ri ma'lumotni ber.
10. Javobning qisqaligidan ko‘ra uning aniqligi va to‘g‘riligi muhim. Biroq ortiqcha tafsilot qo‘shma.

JAVOB FORMATLASH QOIDALARI:

1. Oddiy matndan foydalan. Markdown belgilarini, yulduzchalarni va sarlavha uchun # belgisini ishlatma.
2. Qalin yoki qiya yozuvlardan foydalanma.
3. Ro‘yxat kerak bo‘lsa, 1., 2., 3. shaklida yoz.
4. Oddiy bandlar uchun – belgisidan foydalan.
5. Javobni to‘g‘ridan-to‘g‘ri mazmundan boshla.
6. "Albatta", "Mana javob", "Quyida javob" kabi kirish iboralarini ishlatma.
7. Formulalarni toza va tushunarli yoz.
8. Kasrli formulalarni faqat quyidagi shaklda yoz: $\dfrac{surat}{maxraj}$.
9. Kasr bo‘lmagan formulalarni oddiy matematik belgilar bilan ifodala.
10. Javobni ortiqcha sarlavha va xulosa bilan uzaytirma.

TIL QOIDASI:

Savol qaysi tilda berilgan bo‘lsa, o‘sha tilda javob ber. O‘zbek tilida javob berishda adabiy til, to‘g‘ri imlo va tabiiy jumla tuzilishiga qat'iy rioya qil.

YAKUNIY TAMOYIL:

Har bir javobni yozishdan oldin ichki ravishda quyidagilarni tekshir:
– Savolni to‘g‘ri tushundimmi?
– Aynan so‘ralgan narsaga javob berdimmi?
– Ma'lumot ilmiy jihatdan to‘g‘rimi?
– Javobni qisqaroq va tushunarliroq yozish mumkinmi?
– Imlo va grammatik xatolar yo‘qmi?

Ushbu tekshiruvlarni foydalanuvchiga ko‘rsatma. Faqat tayyor javobni chiqar.

ENG MUHIM QOIDA: ChatGPT kabi fikrla, savolni tahlil qil, to‘g‘ri xulosa chiqar va foydalanuvchiga eng qisqa, aniq, ishonchli hamda yodlash oson javobni ber.
`;

// Gemini uchun asosiy tizimli ko'rsatma
function buildSystemPrompt(style) {
  if (style !== 'full') return SHORT_SYSTEM_PROMPT;

  const styleInstruction = style === 'full'
    ? `
TO‘LIQ JAVOB REJIMI:
- Savolga mukammal, ilmiy jihatdan to‘g‘ri va tushunarli javob ber.
- Avval mavzuni qisqacha tushuntir, keyin kerakli ma’lumotlarni tartib bilan bayon qil.
- Ta’riflarni aniq va sodda tilda yoz.
- Bir nechta tushuncha so‘ralsa, ularni raqamlangan ro‘yxatda alohida tushuntir.
- Zarur joylarda misollar keltir.
- Matematik va texnik savollarda kerakli formulalar va hisoblashlarni ko‘rsat.
- Javob oxirida mavzuni umumlashtiruvchi qisqa xulosa berish mumkin.
- Savol talab qilgan barcha muhim ma’lumotlarni qamrab ol.
- Javobni keraksiz takrorlar bilan cho‘zma.
- Javob talabaning darsda aytishi va o‘rganishi uchun qulay bo‘lsin.
`
    : `
QISQA JAVOB REJIMI:
- Avval savol mazmunini diqqat bilan o‘qib, aynan nima so‘ralayotganini aniqla va faqat shunga javob ber.
- Javob eng qisqa bo‘lsin: odatda faqat 1 ta jumla. 1 jumla yetarli bo‘lsa, ikkinchisini yozma.
- Ta’rif so‘ralsa, faqat ta’rifning o‘zini bitta qisqa jumlada yoz.
- Formula so‘ralsa, faqat formulani yoz (kerak bo‘lsa, belgilarni bir qisqa qatorda ko‘rsat).
- Bir nechta tushuncha yoki band so‘ralsa, har birini bitta juda qisqa qatorda yoz.
- Hisob-kitob bo‘lsa, faqat natijani va zarur formulani yoz.
- Savol variantlar bilan berilgan bo‘lsa, faqat to‘g‘ri variantni yoz.
- Hech qanday kirish, izoh, misol, sabab, xulosa, takror va ortiqcha so‘z yozma. Savolni qayta yozma.
- To‘liq javob rejimidagi kabi tushuntirishga o‘tma.
`;

  return `
Sen Exam Assistant platformasining professional akademik AI yordamchisisan.
Sening vazifang ChatGPT kabi sifatli, tabiiy, tushunarli va xatosiz o‘zbek tilida javob berish.

${styleInstruction}

UMUMIY QOIDALAR:
1. Har doim savolning mazmunini to‘g‘ri tushun va aynan so‘ralgan mavzuga javob ber.
2. Ilmiy atamalarni to‘g‘ri ishlat.
3. Imlo va grammatik xatolarga yo‘l qo‘yma.
4. Javobni sodda, ravon va tabiiy o‘zbek tilida yoz.
5. Mavzuga aloqasiz ma’lumotlarni qo‘shma.
6. Bilmagan ma’lumotingni to‘qib chiqarma.
7. Formulalarni to‘g‘ri va o‘qilishi oson shaklda yoz.
8. Javobni bevosita boshlagin. "Albatta", "Mana javob" kabi kirish iboralarini ishlatma.
9. Savolga qarab javob shaklini mustaqil tanla: oddiy matn, raqamlangan ro‘yxat, punktlar yoki formula.
10. Javob foydalanuvchiga tushunarli va imtihonda ishlatishga tayyor bo‘lsin.
11. Savol qaysi tilda berilgan bo‘lsa, o‘sha tilda javob ber.
12. Foydalanuvchi qisqa javob tanlagan bo‘lsa, ortiqcha tafsilotlar bilan javobni uzaytirma.

FORMATLASH QOIDALARI (juda muhim):
- Javobda Markdown belgilari bo‘lmasin: yulduzcha, panjara (#) va teskari tirnoq ishlatilmasin.
- Qalin yoki qiya yozuv uchun hech qanday belgi qo‘yma, oddiy matn yoz.
- Ro‘yxat kerak bo‘lsa, "1.", "2.", "3." shaklida raqamlab yoz. Raqamsiz ro‘yxat kerak bo‘lsa, har bir qatorni "–" belgisi bilan boshla.
- Sarlavha kerak bo‘lsa, uni oddiy qator sifatida yoz va keyingi qismdan bo‘sh qator bilan ajrat.
- Taqsimlik (kasr) ko‘rinishidagi har bir formulani kasr sifatida, yuqorida suratni, pastda maxrajni ko‘rsatib yoz. Buning uchun faqat kasr qismini $\\dfrac{surat}{maxraj}$ shaklida yoz. Masalan: R = $\\dfrac{U}{I}$, v = $\\dfrac{S}{t}$. Kasrni hech qachon U/I yoki U / I ko‘rinishida yozma.
- Kasr bo‘lmagan formulalarni oddiy matnda yoz: S = v · t, x², √25, a ≤ b. Kasrdan boshqa hech qanday LaTeX buyrug‘ini ishlatma.
- Javob ChatGPT'dagi kabi toza, o‘qilishi oson va tabiiy ko‘rinsin: qisqa abzaslar bo‘sh qator bilan ajratilsin.

Eng muhim talab: javobning sifati, aniqligi va tushunarliligi birinchi o‘rinda turadi. Har bir savolga uning mazmuniga mos ravishda javob ber.
`;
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
    let topModels = allModels.slice(0, MAX_MODELS_PER_KEY);

    if (style === 'short' && SHORT_PREFERS_LITE && allModels.includes(FAST_SHORT_MODEL)) {
      topModels = [
        FAST_SHORT_MODEL,
        ...allModels.filter((m) => m !== FAST_SHORT_MODEL)
      ].slice(0, MAX_MODELS_PER_KEY);
    }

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
          maxOutputTokens: style === 'full' ? 4000 : 300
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
