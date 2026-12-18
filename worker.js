// TEST-TEST. 中継サーバー（Cloudflare Workers）：チケット制（回数券方式）
// 必要な設定：Secret の GEMINI_API_KEY ／ Text の ALLOWED_ORIGIN ／ KV の bindings（変数名：TICKETS_KV）
const ALLOWED_MODELS = ['gemini-3.5-flash', 'gemini-3.6-flash'];
const MAX_BODY = 8 * 1024 * 1024;   // 1回の送信は8MBまで
const MAX_IMAGES = 10;              // 1回に送れる画像（PDFのページ画像を含む）は10枚まで
const MAX_OUTPUT_TOKENS = 16384;
const CODE_RE = /^[A-Z0-9-]{6,40}$/;

const normCode = s => String(s || '').trim().toUpperCase();                                    // 前後の空白を除き、大文字にそろえる
const todayJst = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);      // 日本時間の今日（YYYY-MM-DD）

// チケットの読み出し（存在・有効期限のチェックつき）
async function loadTicket(env, code) {
  if (!env.TICKETS_KV) return { err: [500, '運営者の設定エラー：チケットの保管場所（TICKETS_KV）が設定されていません。'] };
  let rec = null;
  try { rec = await env.TICKETS_KV.get(code, 'json'); } catch (e) { rec = null; }
  if (!rec || typeof rec.remaining !== 'number') return { err: [401, 'アクセスコードが正しくありません。'] };
  if (rec.expiresAt && todayJst() > rec.expiresAt) {
    return { err: [403, 'このコードの有効期限（' + String(rec.expiresAt).replace(/-/g, '/') + '）が切れています。', { code: 'expired' }] };
  }
  return { rec };
}

// 減算：Geminiから正常な結果が返ったあとにだけ呼ぶ。書き込みに失敗したときは、利用者に有利な側（減らさない）に倒す
async function charge(env, code, cost, fallbackRec) {
  for (let i = 0; i < 2; i++) {
    try {
      const { rec } = await loadTicket(env, code);
      const cur = rec || fallbackRec;
      const remaining = Math.max(0, cur.remaining - cost);
      await env.TICKETS_KV.put(code, JSON.stringify({ ...cur, remaining }));
      return remaining;
    } catch (e) { await new Promise(r => setTimeout(r, 1200)); }   // 同じキーへの書き込みは1秒に1回まで
  }
  return null;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
    const okOrigin = allowed.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': okOrigin ? origin : (allowed[0] || ''),
      'Access-Control-Allow-Headers': 'Content-Type, X-Access-Code',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Expose-Headers': 'X-Tickets-Remaining, X-Tickets-Cost',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin'
    };
    const json = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors, ...extra } });
    const fail = (status, message, extra) => json({ error: { message, ...(extra || {}) } }, status);

    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method === 'GET' && url.pathname !== '/balance') return new Response('TEST-TEST relay: OK', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    if (request.method !== 'GET' && request.method !== 'POST') return fail(405, '許可されていない方法です。');
    if (!okOrigin) return fail(403, '許可されていないサイトからのアクセスです。');

    const code = normCode(request.headers.get('X-Access-Code'));
    if (!CODE_RE.test(code)) return fail(401, 'アクセスコードが正しくありません。');

    // ---- 残高照会 ----
    if (url.pathname === '/balance') {
      const t = await loadTicket(env, code);
      if (t.err) return fail(t.err[0], t.err[1], t.err[2]);
      return json({ remaining: t.rec.remaining, expiresAt: t.rec.expiresAt || '' });
    }

    // ---- AIの呼び出し ----
    if (request.method !== 'POST') return fail(405, '許可されていない方法です。');
    const m = /^\/models\/([A-Za-z0-9.\-]+):generateContent$/.exec(url.pathname);
    if (!m || !ALLOWED_MODELS.includes(m[1])) return fail(404, '指定されたモデルは使えません。');

    const len = Number(request.headers.get('Content-Length') || 0);
    if (!len) return fail(411, '送信内容の大きさが分かりません。');
    if (len > MAX_BODY) return fail(413, '送る内容が大きすぎます。ページを分けてお試しください。');
    const raw = await request.text();
    if (raw.length > MAX_BODY) return fail(413, '送る内容が大きすぎます。ページを分けてお試しください。');

    let body;
    try { body = JSON.parse(raw); } catch (e) { return fail(400, '送信内容を読み取れませんでした。'); }
    if (!body || !Array.isArray(body.contents) || body.tools || body.toolConfig || body.cachedContent) return fail(400, '送信内容の形式が正しくありません。');
    if (body.generationConfig && Number(body.generationConfig.maxOutputTokens) > MAX_OUTPUT_TOKENS) return fail(400, '出力の長さの指定が大きすぎます。');

    // 消費枚数は、実際に届いたデータから数える（ブラウザの申告は使わない）
    let images = 0;
    for (const c of body.contents) {
      if (!c || !Array.isArray(c.parts)) return fail(400, '送信内容の形式が正しくありません。');
      for (const p of c.parts) {
        if (!p || typeof p !== 'object') return fail(400, '送信内容の形式が正しくありません。');
        if (p.file_data || p.fileData) return fail(400, 'ファイルの参照は使えません。');
        if (p.inline_data || p.inlineData) images++;
      }
    }
    if (images > MAX_IMAGES) return fail(400, '1回に送れる画像は' + MAX_IMAGES + '枚までです（今回' + images + '枚）。', { code: 'too_many_images' });
    const cost = images > 0 ? images : 1;   // 画像1枚につき1チケット。画像がなければ一律1チケット

    // 送信前のチェック：コードの存在・有効期限・残高
    const t = await loadTicket(env, code);
    if (t.err) return fail(t.err[0], t.err[1], t.err[2]);
    const rec = t.rec;
    if (rec.remaining < cost) {
      return fail(402, 'チケットが足りません（残り' + rec.remaining + '枚、今回必要' + cost + '枚）。', { code: 'insufficient', remaining: rec.remaining, cost });
    }

    let upstream, text;
    try {
      upstream = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + m[1] + ':generateContent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
        body: raw
      });
      text = await upstream.text();
    } catch (e) {
      return fail(502, '中継サーバーからGeminiにつなげませんでした。チケットは減っていません。', { remaining: rec.remaining });
    }

    // 「正常な結果」：HTTP成功で、文字の答えが入っているとき。それ以外（エラー・空・ブロック）は減らさない
    let success = false;
    if (upstream.ok) {
      try {
        const d = JSON.parse(text);
        const parts = (d && d.candidates && d.candidates[0] && d.candidates[0].content && d.candidates[0].content.parts) || [];
        success = parts.some(p => typeof p.text === 'string' && p.text.trim() !== '');
      } catch (e) { success = false; }
    }
    let remaining = rec.remaining, charged = 0;
    if (success) {
      const after = await charge(env, code, cost, rec);
      if (after !== null) { remaining = after; charged = cost; }
    }
    return new Response(text, {
      status: upstream.status,
      headers: { 'Content-Type': 'application/json', ...cors, 'X-Tickets-Cost': String(charged), 'X-Tickets-Remaining': String(remaining) }
    });
  }
};
