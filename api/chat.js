// Vercel Serverless Function: POST /api/chat
// Проксирует вопросы помощника в Gemini / Gemma (Google AI Studio) без раскрытия API-ключа.
// Переменная GEMINI_API_KEY задаётся в Vercel → Settings → Environment Variables.

const SUPABASE_URL = 'https://xklrlbhtwztdajugkjya.supabase.co';
const SUPABASE_KEY = 'sb_publishable_SIu2sD7Zm3njo4pF46GzZQ_HwfLBz7z';
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_MODELS = ['gemini-3.1-flash-lite', 'gemma-4-26b-a4b-it', 'gemma-4-31b-it'];

function sendJson(res, body, status = 200) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(body);
}

async function sbRpc(fn, body) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_KEY,
      Authorization: 'Bearer ' + SUPABASE_KEY
    },
    body: JSON.stringify(body || {})
  });
  if (!res.ok) return null;
  return res.json();
}

function fmtDur(mins) {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h && m) return `${h} ч ${m} мин`;
  if (h) return `${h} ч`;
  return `${m} мин`;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function getTzParts(date, tz) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23'
  });
  const p = {};
  for (const part of dtf.formatToParts(date)) p[part.type] = part.value;
  return {
    year: Number(p.year), month: Number(p.month), day: Number(p.day),
    hour: Number(p.hour), minute: Number(p.minute), second: Number(p.second)
  };
}

function localToUtcMs(y, m, d, h, min, tz) {
  const guess = Date.UTC(y, m - 1, d, h, min || 0, 0);
  const p1 = getTzParts(new Date(guess), tz);
  const off1 = Date.UTC(p1.year, p1.month - 1, p1.day, p1.hour, p1.minute, p1.second) - guess;
  const u1 = guess - off1;
  const p2 = getTzParts(new Date(u1), tz);
  const off2 = Date.UTC(p2.year, p2.month - 1, p2.day, p2.hour, p2.minute, p2.second) - u1;
  return guess - off2;
}

const MON_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

function findNextSlotsText(cfg, tz, busy) {
  const nowP = getTzParts(new Date(), tz);
  const days = [];
  for (let offset = 0; days.length < 10 && offset < 25; offset++) {
    const ref = new Date(Date.UTC(nowP.year, nowP.month - 1, nowP.day + offset, 12, 0, 0));
    if (ref.getUTCDay() !== 0) {
      days.push({ y: ref.getUTCFullYear(), m: ref.getUTCMonth() + 1, d: ref.getUTCDate() });
    }
  }
  const open = Number(cfg.open ?? 10);
  const close = Number(cfg.close ?? 20);
  const boxes = Math.max(1, Number(cfg.boxes ?? 1));
  const lines = [];

  for (const sv of (cfg.sv || []).slice(0, 12)) {
    const dur = Number(sv.m || 60);
    const buf = Number(sv.b || 0);
    let found = null;
    for (const day of days) {
      for (let h = open; h < close; h++) {
        if (h * 60 + dur > close * 60) continue;
        const sMs = localToUtcMs(day.y, day.m, day.d, h, 0, tz);
        if (sMs <= Date.now()) continue;
        const eMs = sMs + (dur + buf) * 60000;
        for (let box = 1; box <= boxes; box++) {
          const clash = busy.some((b) => b.box === box && b.s < eMs && b.e > sMs);
          if (!clash) { found = `${day.d} ${MON_GEN[day.m - 1]}, ${pad2(h)}:00`; break; }
        }
        if (found) break;
      }
      if (found) break;
    }
    lines.push(`- ${sv.n}: ${sv.p} ₽, ${fmtDur(dur)}. Ближайшее окно: ${found || 'нет свободных окон в ближайшие 10 рабочих дней'}.`);
  }
  return lines.join('\n');
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendJson(res, { error: 'method_not_allowed' }, 405);
  }

  const apiKey = process.env.GEMINI_API_KEY || process.env.gemini;
  if (!apiKey) {
    return sendJson(res, { error: 'no_api_key', fallback: true }, 503);
  }

  let payload = req.body || {};
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload || '{}');
    } catch (_) {
      return sendJson(res, { error: 'bad_json' }, 400);
    }
  }

  const slug = String((payload && payload.slug) || 'graphite').toLowerCase().trim();
  const message = String((payload && payload.message) || '').trim().slice(0, 500);
  const history = Array.isArray(payload && payload.history) ? payload.history.slice(-6) : [];

  if (!/^[a-z0-9-]+$/.test(slug) || !message) {
    return sendJson(res, { error: 'bad_request' }, 400);
  }

  const tenant = await sbRpc('get_tenant', { p_slug: slug });
  if (!tenant || !tenant.config) {
    return sendJson(res, { error: 'no_tenant' }, 404);
  }

  const tz = tenant.tz || 'Europe/Moscow';
  const cfg = tenant.config;
  const now = new Date();
  const to = new Date(now.getTime() + 14 * 86400000);
  const busyRows = await sbRpc('get_busy', {
    p_slug: slug,
    p_from: now.toISOString(),
    p_to: to.toISOString()
  });
  const busy = Array.isArray(busyRows)
    ? busyRows.map((r) => ({ box: Number(r.box), s: Date.parse(r.s), e: Date.parse(r.e) }))
    : [];

  const svText = findNextSlotsText(cfg, tz, busy);
  const cardsText = Array.isArray(cfg.cards) && cfg.cards.length
    ? cfg.cards.map((c) => `- ${c}`).join('\n')
    : '- Нет';

  const systemPrompt = [
    `Ты вежливый, лаконичный онлайн-ассистент студии «${cfg.name || 'Детейлинг'}».`,
    `Отвечай только на русском, коротко и по делу (2–4 предложения, без лишней воды и без markdown-заголовков).`,
    `Не выдумывай цены, скидки или свободные окна — используй ТОЛЬКО данные ниже:`,
    `Адрес: ${cfg.addr || 'не указан'}`,
    `Телефон: ${cfg.phone || 'не указан'}`,
    `График: Пн–Сб, ${pad2(cfg.open ?? 10)}:00–${pad2(cfg.close ?? 20)}:00 (воскресенье выходной)`,
    `Количество боксов: ${cfg.boxes ?? 1}`,
    `Преимущества:\n${cardsText}`,
    `Услуги и ближайшие свободные окна:\n${svText}`,
    `Если клиент хочет записаться, подскажи, что можно нажать кнопку «Записаться» прямо на сайте и выбрать удобное время.`
  ].join('\n');

  const contents = [];
  for (const h of history) {
    const text = String((h && h.text) || '').trim().slice(0, 400);
    if (!text) continue;
    contents.push({
      role: h.role === 'bot' ? 'model' : 'user',
      parts: [{ text }]
    });
  }
  const userText = contents.length === 0
    ? `${systemPrompt}\n\nВопрос клиента: ${message}`
    : `${systemPrompt}\n\nНовый вопрос клиента: ${message}`;
  contents.push({ role: 'user', parts: [{ text: userText }] });

  const primaryModel = process.env.GEMINI_MODEL || DEFAULT_MODEL;
  const candidates = [primaryModel, ...FALLBACK_MODELS.filter((m) => m !== primaryModel)];

  try {
    const attempts = [];
    for (const model of candidates) {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 6000);
      let resp;
      try {
        resp = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: ctrl.signal,
          body: JSON.stringify({
            contents,
            generationConfig: {
              temperature: 0.4,
              maxOutputTokens: 280
            }
          })
        });
      } catch (_) {
        attempts.push(`${model}:timeout`);
        continue;
      } finally {
        clearTimeout(timer);
      }

      if (resp.status === 404 || resp.status === 429 || resp.status === 503) {
        attempts.push(`${model}:${resp.status}`);
        continue;
      }

      if (!resp.ok) {
        return sendJson(res, { error: 'ai_error', model, status: resp.status, fallback: true }, 502);
      }

      const data = await resp.json();
      const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
      const reply = Array.isArray(parts) ? parts.map((p) => p.text || '').join('').trim() : '';

      if (!reply) {
        attempts.push(`${model}:empty`);
        continue;
      }

      return sendJson(res, { reply, model });
    }
    return sendJson(res, { error: 'ai_error', attempts, fallback: true }, 502);
  } catch (_) {
    return sendJson(res, { error: 'network_error', fallback: true }, 502);
  }
}
