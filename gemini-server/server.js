// Bulk Sender Pro — Gemini proxy server
// The Gemini API key lives ONLY here (environment variable on the server).
// Customers' apps call this server; they never see the key.
//
// Run:  GEMINI_API_KEY=xxx APP_TOKEN=yyy node server.js
// Or put them in a .env file next to this file (see .env.example).

const http = require('http');
const fs = require('fs');
const path = require('path');

// tiny .env loader (no dependencies)
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/i);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
} catch (e) { /* ignore */ }

const PORT = parseInt(process.env.PORT || '8080', 10);
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const APP_TOKEN = process.env.APP_TOKEN || '';
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const RATE_PER_HOUR = parseInt(process.env.RATE_PER_HOUR || '40', 10);

if (!GEMINI_API_KEY) console.error('⚠ GEMINI_API_KEY is not set — requests will fail until you set it.');
if (!APP_TOKEN) console.error('⚠ APP_TOKEN is not set — the endpoint is open. Set it to protect your quota.');

// simple per-IP sliding-window rate limit
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < 3600_000);
  if (arr.length >= RATE_PER_HOUR) return true;
  arr.push(now);
  hits.set(ip, arr);
  return false;
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, x-app-token',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Private-Network': 'true'
  });
  res.end(body);
}

function buildPrompt({ want, goal, tone, current }) {
  return 'انت مساعد تسويق شاطر بيكتب رسائل واتساب بالعربية العامية المصرية، قصيرة وفعالة ومناسبة للإرسال الجماعي.\n'
    + 'اكتب 3 رسائل جاهزة بس، كل رسالة في سطر واحد لوحدها، من غير ترقيم ولا عناوين ولا شرح.\n'
    + 'استخدم {name} مكان اسم العميل، وممكن تستخدم صيغ بديلة بين {كذا|كذا} أحياناً، وختم كل رسالة بدعوة واضحة للرد.\n'
    + `هدف الرسالة: ${goal || 'عام'} - الأسلوب: ${tone || 'ودود'}\n`
    + (want ? `المستخدم عايز يقول: ${want}\n` : '')
    + (!want && current ? `اكتب رسائل زي دي أو أحسن منها: ${current}\n` : '');
}

async function callGemini(prompt) {
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(MODEL) + ':generateContent';
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.9, maxOutputTokens: 900 }
    })
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (j && j.error && j.error.message) || ('HTTP ' + res.status);
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
  return parts.map(p => p.text || '').join('\n').trim();
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true, model: MODEL });
  if (req.method !== 'POST' || req.url !== '/make-message') return send(res, 404, { error: 'not found' });

  if (APP_TOKEN && req.headers['x-app-token'] !== APP_TOKEN) return send(res, 401, { error: 'unauthorized' });
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').toString().split(',')[0].trim();
  if (rateLimited(ip)) return send(res, 429, { error: 'تم تجاوز حد الطلبات المسموح، جرب بعد شوية.' });
  if (!GEMINI_API_KEY) return send(res, 500, { error: 'السيرفر مش مهيأ: مفتاح Gemini مش محطوط.' });

  let body = '';
  req.on('data', c => { body += c; if (body.length > 20000) req.destroy(); });
  req.on('end', async () => {
    let data = {};
    try { data = JSON.parse(body || '{}'); } catch (e) { return send(res, 400, { error: 'bad json' }); }
    const want = String(data.want || '').slice(0, 1000).trim();
    const current = String(data.current || '').slice(0, 1000).trim();
    if (!want && !current) return send(res, 400, { error: 'اكتب انت عايز ايه الأول.' });
    try {
      const txt = await callGemini(buildPrompt({
        want,
        goal: String(data.goal || '').slice(0, 60),
        tone: String(data.tone || '').slice(0, 60),
        current
      }));
      if (!txt) return send(res, 502, { error: 'وصل رد فاضي من جيميناي، جرب تاني.' });
      const messages = txt.split(/\n+/).map(s => s.replace(/^\s*(?:\d+[.)-]|[-*•])\s*/, '').replace(/^\*\*(.*)\*\*$/, '$1').trim()).filter(Boolean).slice(0, 3);
      return send(res, 200, { messages });
    } catch (e) {
      return send(res, e.status === 503 ? 503 : 502, { error: 'جيميناي رد: ' + e.message });
    }
  });
});

server.listen(PORT, () => console.log(`✅ Gemini proxy listening on port ${PORT} (model: ${MODEL})`));
