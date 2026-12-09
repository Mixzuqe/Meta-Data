export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Tangani permintaan ke /api/gemini
    if (url.pathname === '/api/gemini') {
      return handleGeminiProxy(request, env);
    }

    // Sajikan file statis (index.html, dll)
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Not Found', { status: 404 });
  }
};

async function handleGeminiProxy(request, env) {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json'
  };

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (request.method !== 'POST') {
    return new Response(
      JSON.stringify({ error: 'Method tidak diizinkan. Gunakan POST.' }),
      { status: 405, headers: corsHeaders }
    );
  }

  const apiKey = (env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return new Response(
      JSON.stringify({
        error: 'Secret GEMINI_API_KEY belum diatur di Cloudflare Workers (Settings -> Variables and Secrets).'
      }),
      { status: 500, headers: corsHeaders }
    );
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return new Response(
      JSON.stringify({ error: 'Body permintaan bukan JSON yang valid.' }),
      { status: 400, headers: corsHeaders }
    );
  }

  const geminiPayload = body?.payload || body;

  // Prioritaskan model Flash-Lite & Flash terbaru yang aktif di Free Tier dengan kuota lebih lega
  const models = [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.8-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.5-flash'
  ];

  let lastError = 'Gagal terhubung ke Google Gemini API.';
  let lastStatus = 502;

  for (const model of models) {
    try {
      const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(geminiPayload)
      });

      const data = await res.json();

      if (res.ok) {
        return new Response(
          JSON.stringify({
            data,
            endpointLabel: `Cloudflare Worker Proxy (${model})`
          }),
          { status: 200, headers: corsHeaders }
        );
      }

      lastStatus = res.status;
      lastError = data?.error?.message || `HTTP ${res.status} pada model ${model}`;

      // Jika API Key memang tidak valid (401/403), hentikan percobaan ke model lain
      if (res.status === 401 || res.status === 403) {
        break;
      }
      // Jika 429 (limit habis) atau 404 (model tidak tersedia), lanjut otomatis ke model berikutnya
    } catch (err) {
      lastError = err?.message || 'Network error ke Google API';
    }
  }

  return new Response(
    JSON.stringify({ error: lastError }),
    { status: lastStatus, headers: corsHeaders }
  );
}