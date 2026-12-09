// Cloudflare Worker: doorgeefluik voor de open laadpaaldata van NDW (DOT-NL).
// NDW staat geen verzoeken vanuit webpagina's toe (CORS); deze Worker haalt de
// data op en geeft hem door met de juiste headers. Alleen NDW-adressen zijn toegestaan.
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': '*',
};

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, {headers: CORS});
    const url = new URL(request.url);
    let target, ttl;
    if (url.pathname === '/features') {
      target = 'https://dotnl.ndw.nu/api/rest/geojson/dynamic-road-status/charge-point-data/v1/features' + url.search;
      ttl = 20;
    } else if (url.pathname === '/tariffs') {
      target = 'https://opendata.ndw.nu/charging_point_tariffs_ocpi.json.gz';
      ttl = 3600;
    } else {
      return new Response('Laadpaal-proxy werkt. Gebruik /features?bbox=... of /tariffs', {headers: {...CORS, 'content-type': 'text/plain; charset=utf-8'}});
    }
    const upstream = await fetch(target, {cf: {cacheTtl: ttl, cacheEverything: true}});
    const headers = new Headers(upstream.headers);
    for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
    return new Response(upstream.body, {status: upstream.status, headers});
  },
};
