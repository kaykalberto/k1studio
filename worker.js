// K1 Studio — proxy das chaves (Cloudflare Worker, plano grátis)
// Secrets: FISH_KEY, MINIMAX_KEY, SHOTSTACK_KEY, K1_ACCESS_KEY
// Rotas: POST /fish  {text, voice?}  -> {audio_base64, mime}
//        POST /minimax {prompt, image?} -> {video_url}
//        POST /shotstack {timeline, output} -> {video_url}
//        GET  /health -> {ok:true}

const ALLOWED_ORIGINS = [
  'https://k1agencia.com',
  'https://www.k1agencia.com',
  'https://kaykalberto.github.io'
];

function corsHeaders(origin) {
  const ok = ALLOWED_ORIGINS.indexOf(origin) >= 0;
  return {
    'Access-Control-Allow-Origin': ok ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type, x-k1-key',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({ 'content-type': 'application/json; charset=utf-8' }, corsHeaders(origin))
  });
}

function b64(bytes) {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/health') {
      return json({ ok: true, service: 'k1studio-proxy' }, 200, origin);
    }
    if (request.method !== 'POST') return json({ error: 'Método não permitido.' }, 405, origin);
    const key = request.headers.get('x-k1-key') || '';
    if (!env.K1_ACCESS_KEY || key !== env.K1_ACCESS_KEY) {
      return json({ error: 'Senha de acesso inválida.' }, 401, origin);
    }
    let body;
    try { body = await request.json(); } catch (e) { return json({ error: 'JSON inválido.' }, 400, origin); }
    try {
      if (url.pathname === '/fish') return await handleFish(body, env, origin);
      if (url.pathname === '/minimax') return await handleMinimax(body, env, origin);
      if (url.pathname === '/shotstack') return await handleShotstack(body, env, origin);
      return json({ error: 'Rota não encontrada.' }, 404, origin);
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 500, origin);
    }
  }
};

async function handleFish(body, env, origin) {
  const text = String(body.text || '').trim();
  if (!text) return json({ error: 'Texto vazio.' }, 400, origin);
  const voice = body.voice && String(body.voice).trim();
  const payload = {
    text: text,
    format: 'mp3',
    reference_id: voice || env.FISH_DEFAULT_VOICE || '933563129e564b19a115bedd57b7406a'
  };
  const r = await fetch('https://api.fish.audio/v1/tts', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + env.FISH_KEY,
      'Content-Type': 'application/json',
      'model': 's3-pro'
    },
    body: JSON.stringify(payload)
  });
  if (!r.ok) {
    const t = await r.text();
    return json({ error: 'Fish Audio: ' + t.slice(0, 300) }, 502, origin);
  }
  const buf = new Uint8Array(await r.arrayBuffer());
  return json({ audio_base64: b64(buf), mime: 'audio/mpeg' }, 200, origin);
}

async function handleMinimax(body, env, origin) {
  const prompt = String(body.prompt || '').trim();
  if (!prompt) return json({ error: 'Prompt vazio.' }, 400, origin);
  const payload = {
    model: 'MiniMax-Hailuo-2.3',
    prompt: prompt.slice(0, 2000),
    duration: 6,
    resolution: '768P',
    prompt_optimizer: true
  };
  if (body.image && /^data:image\//.test(String(body.image))) payload.first_frame_image = body.image;

  const hosts = ['https://api.minimax.io', 'https://api.minimaxi.com'];
  let host = hosts[0];
  let r = null;
  for (let h = 0; h < hosts.length; h++) {
    host = hosts[h];
    try {
      r = await fetch(host + '/v1/video_generation', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + env.MINIMAX_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (r.ok) break;
      if (r.status !== 401 && r.status !== 404) break;
    } catch (e) { r = null; }
  }
  if (!r) return json({ error: 'MiniMax não respondeu.' }, 502, origin);
  if (!r.ok) {
    const t = await r.text();
    return json({ error: 'MiniMax: ' + t.slice(0, 300) }, 502, origin);
  }
  const j = await r.json();
  const taskId = j.task_id || (j.data && j.data.task_id);
  if (!taskId) return json({ error: 'MiniMax: ' + JSON.stringify(j).slice(0, 300) }, 502, origin);

  let fileId = null;
  for (let i = 0; i < 36; i++) {
    await sleep(5000);
    const q = await fetch(host + '/v1/query/video_generation?task_id=' + encodeURIComponent(taskId), {
      headers: { 'Authorization': 'Bearer ' + env.MINIMAX_KEY }
    });
    const qj = await q.json();
    const st = qj.status || (qj.data && qj.data.status);
    if (st === 'Success') { fileId = qj.file_id || (qj.data && qj.data.file_id); break; }
    if (st === 'Fail') return json({ error: 'MiniMax falhou: ' + JSON.stringify(qj).slice(0, 300) }, 502, origin);
  }
  if (!fileId) return json({ error: 'MiniMax demorou demais para gerar o vídeo.' }, 504, origin);

  const f = await fetch(host + '/v1/files/retrieve?file_id=' + encodeURIComponent(fileId), {
    headers: { 'Authorization': 'Bearer ' + env.MINIMAX_KEY }
  });
  const fj = await f.json();
  const dl = (fj.file && fj.file.download_url) || (fj.data && fj.data.file && fj.data.file.download_url);
  if (!dl) return json({ error: 'MiniMax sem link do vídeo: ' + JSON.stringify(fj).slice(0, 300) }, 502, origin);
  return json({ video_url: dl }, 200, origin);
}

async function handleShotstack(body, env, origin) {
  if (!body || !body.timeline) return json({ error: 'Timeline vazia.' }, 400, origin);
  const base = 'https://api.shotstack.io/edit/v1/render';
  const headers = { 'x-api-key': env.SHOTSTACK_KEY, 'Content-Type': 'application/json' };
  const payload = { timeline: body.timeline, output: body.output || { format: 'mp4', resolution: 'hd' } };
  const r = await fetch(base, { method: 'POST', headers: headers, body: JSON.stringify(payload) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return json({ error: 'Shotstack: ' + JSON.stringify(j).slice(0, 300) }, 502, origin);
  const id = j.response && j.response.id;
  if (!id) return json({ error: 'Shotstack: ' + JSON.stringify(j).slice(0, 300) }, 502, origin);

  for (let i = 0; i < 36; i++) {
    await sleep(5000);
    const q = await fetch(base + '/' + encodeURIComponent(id), { headers: { 'x-api-key': env.SHOTSTACK_KEY } });
    const qj = await q.json().catch(() => ({}));
    const resp = qj.response || {};
    if (resp.status === 'done' && resp.url) return json({ video_url: resp.url, id: id }, 200, origin);
    if (resp.status === 'failed') return json({ error: 'Shotstack falhou: ' + JSON.stringify(resp).slice(0, 300) }, 502, origin);
  }
  return json({ error: 'Shotstack demorou demais para renderizar.' }, 504, origin);
}
