// Vercel Serverless Function: прокси только для Supabase этого проекта.
// Разрешённые пути: /rest/v1/rpc/* и /auth/v1/*

const SUPABASE_URL = 'https://xklrlbhtwztdajugkjya.supabase.co';
const ALLOWED_PREFIXES = ['/rest/v1/rpc/', '/auth/v1/'];

function setCors(req, res) {
  const origin = req.headers.origin || '';
  const allowed =
    origin === 'https://zmeekot.github.io' ||
    /^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(origin) ||
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  res.setHeader('Access-Control-Allow-Origin', allowed ? origin : 'https://zmeekot.github.io');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, apikey, Authorization, X-Client-Info, Prefer');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('Vary', 'Origin');
}

export default async function handler(req, res) {
  setCors(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const parsed = new URL(req.url, 'http://localhost');
  const rawPath = parsed.searchParams.get('__p') || '';
  parsed.searchParams.delete('__p');

  if (!rawPath) {
    return res.status(200).json({ ok: true, service: 'supabase-proxy' });
  }

  if (!ALLOWED_PREFIXES.some((p) => rawPath.startsWith(p))) {
    return res.status(403).json({ error: 'forbidden_path' });
  }

  const qs = parsed.searchParams.toString();
  const target = `${SUPABASE_URL}${rawPath}${qs ? '?' + qs : ''}`;

  const fwdHeaders = {};
  for (const h of ['content-type', 'apikey', 'authorization', 'accept', 'prefer']) {
    if (req.headers[h]) fwdHeaders[h] = req.headers[h];
  }

  try {
    let body;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
        body = req.body;
      } else if (req.body != null) {
        body = JSON.stringify(req.body);
      }
    }

    const upstream = await fetch(target, {
      method: req.method,
      headers: fwdHeaders,
      body
    });

    const ct = upstream.headers.get('content-type');
    if (ct) res.setHeader('Content-Type', ct);
    res.setHeader('Cache-Control', 'no-store');

    const buf = Buffer.from(await upstream.arrayBuffer());
    return res.status(upstream.status).send(buf);
  } catch (err) {
    return res.status(502).json({ error: 'upstream_error', message: String((err && err.message) || err) });
  }
}
