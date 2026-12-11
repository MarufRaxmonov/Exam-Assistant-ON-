// Vercel serverless funksiya: /api/admin-message
// Admin ilovadan foydalanuvchiga Telegram bot orqali xabar yuboradi.
// Vercel'da kerakli o'zgaruvchi: TELEGRAM_BOT_TOKEN (ai.js dagi bilan bir xil).
// Ixtiyoriy: ADMIN_TELEGRAM_ID (bo'lmasa, ilovadagi admin ID ishlatiladi).

const crypto = require('crypto');

const DEFAULT_ADMIN_ID = '8768210639';
const INIT_DATA_MAX_AGE_SEC = 24 * 60 * 60;
const MAX_MESSAGE_LENGTH = 3500;

function sendJson(res, status, payload) {
  res.status(status).json(payload);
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
    return null;
  }
}

function explainTelegramError(description) {
  const text = String(description || '').toLowerCase();
  if (text.includes('blocked by the user')) return 'Foydalanuvchi botni bloklagan.';
  if (text.includes('chat not found')) return 'Foydalanuvchi botni hali ishga tushirmagan (/start bosmagan) yoki Telegram ID noto‘g‘ri.';
  if (text.includes('user is deactivated')) return 'Foydalanuvchi akkaunti o‘chirilgan.';
  if (text.includes('too many requests')) return 'Telegram vaqtincha cheklov qo‘ydi. Birozdan keyin urinib ko‘ring.';
  return 'Telegram xabarni qabul qilmadi.';
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { ok: false, reason: 'Faqat POST so‘rov qabul qilinadi.' });
  }

  const botToken = process.env.8028428097:AAEpAJapTTkTab13q4xb-mbRfcV0pImxziQ;
  if (!botToken) {
    return sendJson(res, 500, { ok: false, reason: 'Serverda TELEGRAM_BOT_TOKEN sozlanmagan.' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  body = body || {};

  // Faqat Telegram ichidan, faqat admin yubora oladi.
  const user = verifyInitData(String(body.initData || ''), botToken);
  const adminId = String(process.env.ADMIN_TELEGRAM_ID || DEFAULT_ADMIN_ID);

  if (!user || String(user.id || '') !== adminId) {
    return sendJson(res, 403, { ok: false, reason: 'Bu amal faqat admin uchun.' });
  }

  const targetId = String(body.userId || '').trim();
  const message = String(body.message || '').trim();

  if (!/^\d{3,20}$/.test(targetId)) {
    return sendJson(res, 400, { ok: false, reason: 'Foydalanuvchining Telegram ID si noto‘g‘ri.' });
  }
  if (!message) {
    return sendJson(res, 400, { ok: false, reason: 'Xabar matni bo‘sh.' });
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return sendJson(res, 400, { ok: false, reason: 'Xabar juda uzun.' });
  }

  try {
    const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: targetId,
        text: '📢 Admin xabari:\n\n' + message,
        disable_web_page_preview: true
      })
    });

    const data = await tgRes.json().catch(() => ({}));

    if (!tgRes.ok || !data.ok) {
      return sendJson(res, 200, { ok: false, reason: explainTelegramError(data.description) });
    }

    return sendJson(res, 200, { ok: true });
  } catch (e) {
    return sendJson(res, 502, { ok: false, reason: 'Telegram serveriga ulanib bo‘lmadi.' });
  }
};
