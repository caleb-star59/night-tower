// Night Tower relay: a tiny Cloudflare Worker that fetches live aircraft from adsb.lol
// and adds the permission header browsers need. It only forwards aircraft lookups, nothing else.
// Use: https://YOUR-WORKER.workers.dev/?lat=40.64&lon=-73.78&r=40
export default {
  async fetch(request) {
    const u = new URL(request.url);
    const lat = parseFloat(u.searchParams.get("lat")), lon = parseFloat(u.searchParams.get("lon"));
    const r = Math.min(250, Math.max(1, parseInt(u.searchParams.get("r") || "40", 10)));
    const cors = { "Access-Control-Allow-Origin": "*", "Cache-Control": "max-age=3" };
    if (!isFinite(lat) || !isFinite(lon)) return new Response('{"error":"lat and lon needed"}', { status: 400, headers: cors });
    const sources = [
      `https://api.adsb.lol/v2/point/${lat}/${lon}/${r}`,
      `https://opendata.adsb.fi/api/v2/lat/${lat}/lon/${lon}/dist/${r}`
    ];
    for (const src of sources) {
      try {
        const res = await fetch(src, { headers: { "User-Agent": "night-tower-relay" }, cf: { cacheTtl: 3 } });
        if (res.ok) return new Response(await res.text(), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {}
    }
    return new Response('{"error":"sources unavailable"}', { status: 502, headers: cors });
  }
};
