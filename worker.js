// Penghitung rotasi ringan agar beban permintaan terbagi merata ke semua API Key
let roundRobinCounter = 0;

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

/**
 * Mengambil maksimal 3 API Key dari Cloudflare Workers Secrets:
 * - GEMINI_API_KEY (atau GEMINI_API_KEY_1)
 * - GEMINI_API_KEY_2
 * - GEMINI_API_KEY_3
 */
function collectApiKeys(env) {
  const candidates = [
    env.GEMINI_API_KEY,
    env.GEMINI_API_KEY_1,
    env.GEMINI_API_KEY_2,
    env.GEMINI_API_KEY_3
  ];

  const uniqueKeys = [];
  const seen = new Set();

  for (const raw of candidates) {
    const key = typeof raw === 'string' ? raw.trim() : '';
    if (key && !seen.has(key)) {
      seen.add(key);
      uniqueKeys.push({
        key,
        slot: uniqueKeys.length + 1
      });
      if (uniqueKeys.length >= 3) break; // Batas maksimal 3 API Key
    }
  }

  return uniqueKeys;
}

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

  const apiKeys = collectApiKeys(env);
  if (apiKeys.length === 0) {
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

  // Daftar model aktif dengan prioritas Flash-Lite (kuota Free Tier paling lega)
  const models = [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-3-flash-preview'
  ];

  // Rotasi urutan API Key secara bergantian (round-robin) agar pemakaian merata
  const startIdx = roundRobinCounter % apiKeys.length;
  roundRobinCounter = (roundRobinCounter + 1) % 1000000;
  const orderedKeys = [
    ...apiKeys.slice(startIdx),
    ...apiKeys.slice(0, startIdx)
  ];

  const invalidKeySlots = new Set();
  let lastError = 'Gagal terhubung ke Google Gemini API.';
  let lastStatus = 502;

  // Strategi: Coba model terbaik di semua API Key dulu sebelum turun ke model berikutnya
  for (const model of models) {
    for (const entry of orderedKeys) {
      if (invalidKeySlots.has(entry.slot)) continue;

      try {
        const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(entry.key)}`;
        const res = await fetch(apiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(geminiPayload)
        });

        const rawText = await res.text();
        let data = null;
        try {
          data = rawText ? JSON.parse(rawText) : null;
        } catch (_) {
          data = null;
        }

        if (res.ok && data) {
          return new Response(
            JSON.stringify({
              data,
              endpointLabel: `Cloudflare Worker Proxy (${model} • Key #${entry.slot}/${apiKeys.length})`
            }),
            { status: 200, headers: corsHeaders }
          );
        }

        lastStatus = res.status;
        lastError =
          data?.error?.message ||
          (rawText ? rawText.slice(0, 180) : `HTTP ${res.status} pada model ${model}`);

        // Jika model tidak tersedia (404), tidak perlu coba key lain untuk model yang sama
        if (res.status === 404) {
          break;
        }

        // Jika API Key tidak valid / diblokir (401/403), tandai agar tidak dipakai ulang di model lain
        if (res.status === 401 || res.status === 403) {
          invalidKeySlots.add(entry.slot);
          continue;
        }

        // Jika 429 (limit habis) atau 5xx, otomatis lanjut ke API Key berikutnya
      } catch (err) {
        lastError = err?.message || 'Network error ke Google API';
      }
    }
  }

  return new Response(
    JSON.stringify({
      error: `Semua ${apiKeys.length} API Key sedang terkendala/limit. Detail terakhir: ${lastError}`
    }),
    { status: lastStatus, headers: corsHeaders }
  );
}