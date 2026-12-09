// Laadpaal Alarm – Cloudflare Worker
// 1) Doorgeefluik voor de open laadpaaldata van NDW (die geen verzoeken vanuit webpagina's toestaat).
// 2) Controleert elke minuut je favorieten (Cron Trigger) en stuurt een pushmelding naar je telefoon,
//    ook als de app dicht is.
//
// Nodig in Cloudflare (eenmalig):
//  - KV-namespace gekoppeld als variabele LP   (Settings → Bindings → KV namespace)
//  - Cron Trigger "* * * * *"                  (Settings → Trigger events → Cron)
// Sleutels voor pushmeldingen (VAPID) maakt de Worker zelf aan en bewaart hij in KV.

const NDW = 'https://dotnl.ndw.nu/api/rest/geojson/dynamic-road-status/charge-point-data/v1/features';
const TARIFFS = 'https://opendata.ndw.nu/charging_point_tariffs_ocpi.json.gz';
const APP_URL = 'https://vermeulenah-source.github.io/laadpaal-alarm/';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers': '*',
};
const json = (o, status = 200) => new Response(JSON.stringify(o), {status, headers: {...CORS, 'content-type': 'application/json'}});

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, {headers: CORS});
    const url = new URL(request.url);
    try {
      if (url.pathname === '/features') return proxy(NDW + url.search, 20);
      if (url.pathname === '/tariffs') return proxy(TARIFFS, 3600);
      if (url.pathname === '/vapid') {
        if (!env.LP) return json({error: 'KV-koppeling LP ontbreekt'}, 501);
        return json({key: (await vapidKeys(env)).pub});
      }
      if (url.pathname === '/subscribe' && request.method === 'POST') {
        if (!env.LP) return json({error: 'KV-koppeling LP ontbreekt'}, 501);
        const b = await request.json();
        if (!b.sub?.endpoint || !b.sub?.keys?.p256dh || !b.sub?.keys?.auth) return json({error: 'ongeldige subscription'}, 400);
        if (!/^https:\/\/[^/]*(push\.apple\.com|googleapis\.com|mozilla\.com|windows\.com|mozaws\.net)\//.test(b.sub.endpoint)) return json({error: 'onbekende pushdienst'}, 400);
        const favs = (b.favs || []).slice(0, 20).map(f => ({id: String(f.id), name: String(f.name || '').slice(0, 120), lon: +f.lon, lat: +f.lat}))
          .filter(f => isFinite(f.lon) && isFinite(f.lat));
        const devices = await getJSON(env, 'devices', {});
        const id = await hash(b.sub.endpoint);
        const next = {sub: b.sub, favs, nBusy: !!b.nBusy};
        if (JSON.stringify(devices[id]) !== JSON.stringify(next)) { devices[id] = next; await env.LP.put('devices', JSON.stringify(devices)) }
        if (b.test) await sendPush(env, b.sub, {title: 'Laadpaal Alarm', body: 'Pushmeldingen werken! Je krijgt een melding als een favoriet vrijkomt, ook als de app dicht is.'});
        return json({ok: true, device: id, favs: favs.length});
      }
      if (url.pathname === '/unsubscribe' && request.method === 'POST') {
        const b = await request.json();
        const devices = await getJSON(env, 'devices', {});
        delete devices[await hash(b.endpoint || '')];
        await env.LP.put('devices', JSON.stringify(devices));
        return json({ok: true});
      }
      if (url.pathname === '/status') {
        const devices = env.LP ? await getJSON(env, 'devices', {}) : {};
        return json({kv: !!env.LP, devices: Object.keys(devices).length});
      }
    } catch (e) {
      return json({error: String(e.message || e)}, 500);
    }
    return new Response('Laadpaal-proxy werkt.', {headers: {...CORS, 'content-type': 'text/plain; charset=utf-8'}});
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(checkAll(env));
  },
};

async function proxy(target, ttl) {
  const upstream = await fetch(target, {cf: {cacheTtl: ttl, cacheEverything: true}});
  const headers = new Headers(upstream.headers);
  for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
  return new Response(upstream.body, {status: upstream.status, headers});
}

async function getJSON(env, key, def) {
  try { return JSON.parse(await env.LP.get(key)) ?? def } catch { return def }
}

// ---------- elke minuut: favorieten controleren ----------
export async function checkAll(env) {
  if (!env.LP) return;
  const devices = await getJSON(env, 'devices', {});
  const ids = Object.keys(devices);
  if (!ids.length) return;
  const state = await getJSON(env, 'state', {});
  const favMap = new Map();
  for (const d of Object.values(devices)) for (const f of d.favs) favMap.set(f.id, f);

  const now = {};
  for (const f of favMap.values()) {
    try {
      const bbox = [f.lon - .0008, f.lat - .0005, f.lon + .0008, f.lat + .0005].map(n => n.toFixed(6)).join(',');
      const r = await fetch(NDW + '?bbox=' + bbox);
      if (!r.ok) continue;
      const hit = ((await r.json()).features || []).find(x => x.id === f.id);
      if (!hit) continue;
      const av = hit.properties.availabilities || [];
      now[f.id] = {a: av.reduce((s, x) => s + (x.available || 0), 0), t: av.reduce((s, x) => s + (x.total || 0), 0)};
    } catch {}
  }

  let changed = false, devicesChanged = false;
  for (const [id, cur] of Object.entries(now)) {
    const prev = state[id];
    if (prev && prev.a === cur.a && prev.t === cur.t) continue;
    changed = true;
    if (!prev || !cur.t) continue;
    const becameFree = prev.a === 0 && cur.a > 0, becameBusy = prev.a > 0 && cur.a === 0;
    if (!becameFree && !becameBusy) continue;
    for (const [devId, d] of Object.entries(devices)) {
      const f = d.favs.find(x => x.id === id);
      if (!f || (becameBusy && !d.nBusy)) continue;
      const msg = becameFree
        ? {title: 'Laadpaal vrij!', body: f.name + ': ' + cur.a + ' van ' + cur.t + ' vrij'}
        : {title: 'Laadpaal bezet', body: f.name + ' is nu helemaal bezet'};
      const res = await sendPush(env, d.sub, {...msg, tag: id});
      if (res === 404 || res === 410) { delete devices[devId]; devicesChanged = true }
    }
  }
  for (const [id, cur] of Object.entries(now)) state[id] = cur;
  for (const id of Object.keys(state)) if (!favMap.has(id)) { delete state[id]; changed = true }
  if (changed) await env.LP.put('state', JSON.stringify(state));
  if (devicesChanged) await env.LP.put('devices', JSON.stringify(devices));
}

// ---------- Web Push (VAPID + aes128gcm, RFC 8291/8292) ----------
const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
const concat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length } return o };
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}
async function hash(s) { return b64u(await crypto.subtle.digest('SHA-256', enc.encode(s))).slice(0, 22) }

export async function vapidKeys(env) {
  const stored = await getJSON(env, 'vapid', null);
  if (stored) return stored;
  const kp = await crypto.subtle.generateKey({name: 'ECDSA', namedCurve: 'P-256'}, true, ['sign', 'verify']);
  const keys = {pub: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)), jwk: await crypto.subtle.exportKey('jwk', kp.privateKey)};
  await env.LP.put('vapid', JSON.stringify(keys));
  return keys;
}

async function vapidHeader(env, endpoint) {
  const keys = await vapidKeys(env);
  const header = b64u(enc.encode(JSON.stringify({typ: 'JWT', alg: 'ES256'})));
  const claims = b64u(enc.encode(JSON.stringify({aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:laadpaal-alarm@users.noreply.github.com'})));
  const key = await crypto.subtle.importKey('jwk', keys.jwk, {name: 'ECDSA', namedCurve: 'P-256'}, false, ['sign']);
  const sig = await crypto.subtle.sign({name: 'ECDSA', hash: 'SHA-256'}, key, enc.encode(header + '.' + claims));
  return 'vapid t=' + header + '.' + claims + '.' + b64u(sig) + ', k=' + keys.pub;
}

export async function encryptPayload(sub, payload) {
  const uaPublic = unb64u(sub.keys.p256dh), authSecret = unb64u(sub.keys.auth);
  const local = await crypto.subtle.generateKey({name: 'ECDH', namedCurve: 'P-256'}, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, {name: 'ECDH', namedCurve: 'P-256'}, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({name: 'ECDH', public: uaKey}, local.privateKey, 256));
  const prkKey = await hmac(authSecret, shared);
  const ikm = await hmac(prkKey, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic, new Uint8Array([1])));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(enc.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(enc.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({name: 'AES-GCM', iv: nonce}, aes, concat(enc.encode(payload), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]);
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}

export async function sendPush(env, sub, msg) {
  try {
    const body = await encryptPayload(sub, JSON.stringify({...msg, url: APP_URL}));
    const r = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {Authorization: await vapidHeader(env, sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '600', Urgency: 'high'},
      body,
    });
    return r.status;
  } catch { return 0 }
}
