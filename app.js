{
  // ================= settings =================
  const POLL_MS = 5000;                 // aircraft refresh
  const NM = 1852;                      // metres per nautical mile
  const PROVIDERS = [                   // free open ADS-B feeds, tried in order
    ...(window.NT_RELAY ? [{ name: "Night Tower relay", url: (a, r) => `${window.NT_RELAY.replace(/\/$/, "")}/?lat=${a.lat}&lon=${a.lon}&r=${r}` }] : []),
    { name: "adsb.lol",       url: (a, r) => `https://api.adsb.lol/v2/point/${a.lat}/${a.lon}/${r}` },
    { name: "adsb.fi",        url: (a, r) => `https://opendata.adsb.fi/api/v2/lat/${a.lat}/lon/${a.lon}/dist/${r}` },
    // OpenSky allows browser requests with no account, but only about 400 a day, so it refreshes every 15 s.
    { name: "OpenSky", every: 15000, wait: 25000, url: (a, r) => {
        const dLat = r / 60, dLon = r / (60 * Math.cos(a.lat * Math.PI / 180));
        return `https://opensky-network.org/api/states/all?lamin=${(a.lat - dLat).toFixed(3)}&lomin=${(a.lon - dLon).toFixed(3)}&lamax=${(a.lat + dLat).toFixed(3)}&lomax=${(a.lon + dLon).toFixed(3)}`;
      },
      parse: j => (j.states || []).map(s => ({
        hex: s[0], flight: s[1] || "", lon: s[5], lat: s[6],
        alt_baro: s[8] ? "ground" : s[7] != null ? Math.round(s[7] * 3.281) : undefined,
        gs: s[9] != null ? s[9] * 1.944 : undefined, track: s[10] ?? undefined,
        baro_rate: s[11] != null ? Math.round(s[11] * 196.85) : undefined, squawk: s[14] || undefined
      })) },
    // Public relays that add the browser permission adsb.lol leaves out.
    { name: "adsb.lol via relay 1", every: 8000, wait: 20000, url: (a, r) => "https://api.allorigins.win/raw?url=" + encodeURIComponent(`https://api.adsb.lol/v2/point/${a.lat}/${a.lon}/${r}`) },
    { name: "adsb.lol via relay 2", every: 8000, wait: 20000, url: (a, r) => "https://api.codetabs.com/v1/proxy/?quest=" + `https://api.adsb.lol/v2/point/${a.lat}/${a.lon}/${r}` }
  ];
  const VERSION = "v14";
  const OVERPASS = "https://overpass-api.de/api/interpreter";   // OpenStreetMap airport layout
  const ROUTES = "https://api.adsb.lol/api/0/routeset";         // callsign -> origin/destination
  // Main channels. Sub-sectors (north/south approach, departure) fold into these. Tower is the main one.
  const CHANNELS = [
    { id: "twr", label: "Tower", main: true },
    { id: "gnd", label: "Ground" },
    { id: "clr", label: "Clearance" },
    { id: "app", label: "Approach" },
    { id: "all", label: "All channels" }
  ];
  const RANGES = [20, 40, 80];

  // ================= state =================
  const airports = (window.NT_AIRPORTS || []).slice();
  const $ = id => document.getElementById(id);
  const store = {
    get(k, d) { try { const v = localStorage.getItem("nt." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem("nt." + k, JSON.stringify(v)); } catch {} }
  };
  let current = airports.find(a => a.icao === store.get("airport2")) || airports[0];
  let radius = RANGES.includes(store.get("radius")) ? store.get("radius") : 40;
  let channel = CHANNELS.some(c => c.id === store.get("channel")) ? store.get("channel") : "twr";
  let providerIdx = 0, timer = null, inflight = false;
  let selected = null, following = false;
  let lastList = [];
  const markers = new Map();            // hex -> {marker, data, path}
  const routeCache = new Map();         // callsign -> "EWR → ORD" | ""
  let routesOff = false;

  // ================= map =================
  const map = L.map("map", { zoomControl: false, worldCopyJump: true, zoomSnap: 0.5, preferCanvas: true, fadeAnimation: false })
    .setView([current.lat, current.lon], 13.5);
  // Plain basemap: land, water and outlines only, no highway or street labels. Runways and taxiways are drawn on top.
  L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 19, maxNativeZoom: 16,
    attribution: 'Map &copy; Esri, OpenStreetMap contributors · planes: adsb.lol, adsb.fi, OpenSky Network · radio: <a href="https://www.liveatc.net">LiveATC.net</a>'
  }).addTo(map);
  map.createPane("layout"); map.getPane("layout").style.zIndex = 350;
  const layoutRenderer = L.canvas({ pane: "layout", padding: 0.3 });   // one canvas for all runways and taxiways
  const layoutLayer = L.layerGroup().addTo(map);
  const trailLayer = L.layerGroup().addTo(map);
  const planeLayer = L.layerGroup().addTo(map);
  const ringLayer = L.layerGroup().addTo(map);

  const PLANE = '<path d="M12 1.5c.8 0 1.3.9 1.3 2v5.3l8.2 4.8v2.1l-8.2-2.5v4.9l2.4 1.8v1.7L12 20.5l-3.7 1.1v-1.7l2.4-1.8v-4.9l-8.2 2.5v-2.1l8.2-4.8V3.5c0-1.1.5-2 1.3-2z"/>';

  // ================= helpers =================
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const rad = d => d * Math.PI / 180, deg = r => r * 180 / Math.PI;
  function distNm(a1, o1, a2, o2) {
    const dA = rad(a2 - a1), dO = rad(o2 - o1);
    const x = Math.sin(dA / 2) ** 2 + Math.cos(rad(a1)) * Math.cos(rad(a2)) * Math.sin(dO / 2) ** 2;
    return 2 * 3440.065 * Math.asin(Math.sqrt(x));
  }
  function bearing(a1, o1, a2, o2) {
    const y = Math.sin(rad(o2 - o1)) * Math.cos(rad(a2));
    const x = Math.cos(rad(a1)) * Math.sin(rad(a2)) - Math.sin(rad(a1)) * Math.cos(rad(a2)) * Math.cos(rad(o2 - o1));
    return (deg(Math.atan2(y, x)) + 360) % 360;
  }
  const callsign = p => (p.flight || "").trim() || p.r || p.hex.toUpperCase();
  const onGround = p => p.alt_baro === "ground" || (typeof p.alt_baro === "number" && p.alt_baro < 100 && (p.gs ?? 0) < 60);
  const altNum = p => typeof p.alt_baro === "number" ? p.alt_baro : 0;
  const vsOf = p => p.baro_rate ?? p.geom_rate ?? 0;
  const chLabel = id => CHANNELS.find(c => c.id === id).label;

  // Which main channel the aircraft is most likely on, for the airport being watched.
  function channelOf(p) {
    const nm = distNm(p.lat, p.lon, current.lat, current.lon), gs = p.gs ?? 0;
    if (onGround(p)) {
      if (nm > 4) return null;
      if (gs < 3) return "clr";
      return gs > 40 ? "twr" : "gnd";
    }
    if (nm < 10 && altNum(p) < 3500) return "twr";
    if (nm <= Math.max(radius, 40) && altNum(p) < 18000) return "app";
    return null;
  }
  function doing(p) {
    const nm = distNm(p.lat, p.lon, current.lat, current.lon), gs = p.gs ?? 0, vs = vsOf(p);
    if (onGround(p)) return gs < 3 ? "Parked or holding" : gs > 40 ? "On the runway" : "Taxiing";
    if (nm < 10 && altNum(p) < 3500) return vs < 0 ? "Landing" : "Taking off";
    if (altNum(p) >= 18000) return "Cruising overhead";
    return vs < -200 ? "Coming in" : vs > 200 ? "Climbing out" : "Flying nearby";
  }
  function hint(t) { const h = $("hint"); h.textContent = t; clearTimeout(hint.t); hint.t = setTimeout(() => h.textContent = "", 3500); }

  // ================= airport layout (OpenStreetMap via Overpass) =================
  function offsetPoly(pts, halfW) {   // turn a runway centre line into a polygon of its real width
    const out = [], back = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
      const br = rad(bearing(a[0], a[1], b[0], b[1]) + 90);
      const dLat = (halfW * Math.cos(br)) / 111320, dLon = (halfW * Math.sin(br)) / (111320 * Math.cos(rad(pts[i][0])));
      out.push([pts[i][0] + dLat, pts[i][1] + dLon]); back.unshift([pts[i][0] - dLat, pts[i][1] - dLon]);
    }
    return out.concat(back);
  }
  function drawLayout(ways) {
    layoutLayer.clearLayers();
    const placed = [];
    const order = { apron: 0, terminal: 1, hangar: 1, taxiway: 2, taxilane: 2, runway: 3 };
    ways.sort((a, b) => (order[a.k] ?? 0) - (order[b.k] ?? 0));
    for (const w of ways) {
      const g = w.g;
      if (w.k === "apron") L.polygon(g, { pane: "layout", renderer: layoutRenderer, stroke: false, fillColor: "#2a3358", fillOpacity: .9, interactive: false }).addTo(layoutLayer);
      else if (w.k === "terminal" || w.k === "hangar") L.polygon(g, { pane: "layout", renderer: layoutRenderer, color: "#4b5585", weight: 1, fillColor: "#343e6b", fillOpacity: 1, interactive: false }).addTo(layoutLayer);
      else if (w.k === "taxiway" || w.k === "taxilane") {
        L.polyline(g, { pane: "layout", renderer: layoutRenderer, color: "#c9a227", weight: w.k === "taxiway" ? 1.6 : 1, opacity: .85, interactive: false }).addTo(layoutLayer);
        if (w.ref && g.length) {
          const mid = g[Math.floor(g.length / 2)];
          if (!placed.some(p => p.ref === w.ref && distNm(p.at[0], p.at[1], mid[0], mid[1]) < 0.15)) {
            placed.push({ ref: w.ref, at: mid });
            L.marker(mid, { pane: "layout", renderer: layoutRenderer, interactive: false, keyboard: false,
              icon: L.divIcon({ className: "twy", html: esc(w.ref), iconSize: [30, 12], iconAnchor: [15, 6] }) }).addTo(layoutLayer);
          }
        }
      } else if (w.k === "runway" && g.length > 1) {
        const halfW = (parseFloat(w.width) || 45) / 2;
        L.polygon(offsetPoly(g, halfW), { pane: "layout", renderer: layoutRenderer, color: "#5c6694", weight: 1, fillColor: "#0b0f1f", fillOpacity: 1, interactive: false }).addTo(layoutLayer);
        L.polyline(g, { pane: "layout", renderer: layoutRenderer, color: "#e8ebf8", weight: 1.5, dashArray: "10 10", opacity: .8, interactive: false }).addTo(layoutLayer);
        if (w.ref) {   // put each end's number at the threshold it belongs to
          const [e1, e2] = w.ref.split("/").map(s => s.trim());
          const a = g[0], b = g[g.length - 1], br = bearing(a[0], a[1], b[0], b[1]);
          const n1 = parseInt(e1, 10) * 10;
          const diff = Math.abs(((br - n1 + 540) % 360) - 180);
          const [startLbl, endLbl] = isNaN(n1) || diff < 90 ? [e1, e2] : [e2, e1];
          [[a, startLbl], [b, endLbl]].forEach(([pt, t]) => t && L.marker(pt, { pane: "layout", renderer: layoutRenderer, interactive: false, keyboard: false,
            icon: L.divIcon({ className: "rwy", html: esc(t), iconSize: null }) }).addTo(layoutLayer));
        }
      }
    }
  }
  async function loadLayout(a) {
    const key = "osm2." + a.icao;
    const cached = store.get(key);
    if (cached) { drawLayout(cached); return; }
    layoutLayer.clearLayers();
    const s = a.lat - 0.05, n = a.lat + 0.05, w = a.lon - 0.07, e = a.lon + 0.07;
    const q = `[out:json][timeout:40];(way["aeroway"~"^(runway|taxiway|taxilane|apron|terminal|hangar)$"](${s},${w},${n},${e}););out tags geom;`;
    try {
      const r = await fetch(OVERPASS, { method: "POST", body: "data=" + encodeURIComponent(q), headers: { "Content-Type": "application/x-www-form-urlencoded" } });
      if (!r.ok) throw new Error(r.status);
      const j = await r.json();
      const ways = (j.elements || []).filter(el => el.geometry).map(el => ({
        k: el.tags.aeroway, ref: el.tags.ref || "", width: el.tags.width || "",
        g: el.geometry.map(p => [+p.lat.toFixed(6), +p.lon.toFixed(6)])
      }));
      if (a !== current) return;
      drawLayout(ways);
      store.set(key, ways);
    } catch { hint("Couldn't load the runway map just now"); }
  }

  // ================= aircraft =================
  function planeClass(p) {
    let c = "pl" + (onGround(p) ? " gnd" : "") + (p.hex === selected ? " sel" : "");
    if (channel !== "all") c += channelOf(p) === channel ? " on" : " off";
    return c;
  }
  function planeHtml(p) {
    const rot = Math.round(p.track ?? p.true_heading ?? 0);
    return `<div class="${planeClass(p)}"><svg viewBox="0 0 24 24" style="transform:rotate(${rot}deg)">${PLANE}</svg><span class="cs">${esc(callsign(p))}</span></div>`;
  }
  const icon = p => L.divIcon({ className: "", html: planeHtml(p), iconSize: [30, 30], iconAnchor: [15, 15] });

  function updatePlanes(list) {
    const seen = new Set();
    const sz = map.getSize(), view = sz.x > 0 && sz.y > 0 ? map.getBounds().pad(0.25) : null;
    const counts = { twr: 0, gnd: 0, clr: 0, app: 0, all: 0 };
    for (const p of list) {
      if (typeof p.lat !== "number" || typeof p.lon !== "number" || !p.hex) continue;
      const ch = channelOf(p); if (ch) { counts[ch]++; counts.all++; }
      if (view && p.hex !== selected && !view.contains([p.lat, p.lon])) continue;   // skip planes off screen
      seen.add(p.hex);
      let m = markers.get(p.hex);
      if (!m) {
        m = { marker: L.marker([p.lat, p.lon], { icon: icon(p), keyboard: false }).on("click", e => { L.DomEvent.stop(e); select(p.hex); }).addTo(planeLayer), data: p, path: [] };
        markers.set(p.hex, m);
      } else {
        m.data = p;
        m.marker.setLatLng([p.lat, p.lon]);
        const div = m.marker.getElement()?.querySelector(".pl");
        if (div) {
          div.className = planeClass(p);
          div.querySelector("svg").style.transform = `rotate(${Math.round(p.track ?? p.true_heading ?? 0)}deg)`;
          div.querySelector(".cs").textContent = callsign(p);
        }
      }
      if (p.hex === selected) m.marker.setZIndexOffset(1000);
      const last = m.path[m.path.length - 1];
      if (!last || last[0] !== p.lat || last[1] !== p.lon) { m.path.push([p.lat, p.lon]); if (m.path.length > 120) m.path.shift(); }
    }
    for (const [hex, m] of markers) if (!seen.has(hex)) { planeLayer.removeLayer(m.marker); markers.delete(hex); }
    drawBar(counts);
    if (selected) markers.has(selected) ? drawCard() : closeCard();
  }

  const results = {};   // source name -> last result, shown when you tap LIVE/OFFLINE
  async function fetchFrom(i) {
    const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), PROVIDERS[i].wait || 8000);
    try {
      const r = await fetch(PROVIDERS[i].url(current, radius), { signal: ctrl.signal });
      if (!r.ok) { results[PROVIDERS[i].name] = "error " + r.status; throw new Error(r.status); }
      const j = await r.json();
      results[PROVIDERS[i].name] = "OK";
      return PROVIDERS[i].parse ? PROVIDERS[i].parse(j) : (j.ac || j.aircraft || []);
    } catch (e) {
      if (!results[PROVIDERS[i].name] || results[PROVIDERS[i].name] === "OK") results[PROVIDERS[i].name] = e.name === "AbortError" ? "timed out" : (String(e.message || e).slice(0, 40) || "blocked");
      throw e;
    } finally { clearTimeout(t); }
  }
  $("live").addEventListener("click", () => {
    const lines = PROVIDERS.map(p => `${p.name}: ${results[p.name] || "not tried yet"}`);
    alertBox(`Night Tower ${VERSION}\n` + lines.join("\n"));
  });
  function alertBox(t) {
    let b = $("diag");
    if (!b) { b = document.createElement("pre"); b.id = "diag"; document.body.appendChild(b); b.addEventListener("click", () => b.remove()); }
    b.textContent = t + "\n\nTap to close";
  }
  let lastOk = 0;
  async function poll(force) {
    if (inflight && !force) return;
    const every = PROVIDERS[providerIdx].every;
    if (!force && every && Date.now() - lastOk < every) return;
    inflight = true;
    let list = null;
    for (let n = 0; n < PROVIDERS.length && !list; n++) {
      const i = (providerIdx + n) % PROVIDERS.length;
      try { list = await fetchFrom(i); providerIdx = i; } catch {}
    }
    inflight = false;
    const live = $("live");
    if (!list) { live.textContent = "OFFLINE"; live.classList.add("wait"); hint(`Can't reach plane data right now (${VERSION}). Retrying.`); return; }
    lastOk = Date.now();
    live.textContent = "LIVE"; live.classList.remove("wait");
    live.title = `${list.length} aircraft from ${PROVIDERS[providerIdx].name}`;
    lastList = list;
    updatePlanes(list);
  }
  function start() { stop(); poll(true); timer = setInterval(poll, POLL_MS); }
  function stop() { clearInterval(timer); timer = null; }
  document.addEventListener("visibilitychange", () => document.hidden ? stop() : start());

  // ================= route lookup (best effort) =================
  async function route(p) {
    const cs = (p.flight || "").trim();
    if (!cs || routesOff) return "";
    if (routeCache.has(cs)) return routeCache.get(cs);
    routeCache.set(cs, "");
    try {
      const r = await fetch(ROUTES, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planes: [{ callsign: cs, lat: p.lat, lng: p.lon }] }) });
      if (!r.ok) throw new Error(r.status);
      const j = await r.json();
      const codes = (j[0] && (j[0]._airport_codes_iata || j[0].airport_codes)) || "";
      const txt = codes && codes !== "unknown" ? codes.split("-").join(" → ") : "";
      routeCache.set(cs, txt);
      return txt;
    } catch { routesOff = true; return ""; }
  }

  // ================= selected aircraft card =================
  function select(hex) {
    const prev = selected; selected = hex;
    [prev, hex].forEach(h => { const m = h && markers.get(h); if (m) m.marker.setIcon(icon(m.data)); });
    $("card").hidden = false;
    drawCard();
    const m = markers.get(hex);
    if (m) route(m.data).then(t => { if (selected === hex) $("card-route").textContent = t || (m.data.r || ""); });
  }
  function drawCard() {
    const m = markers.get(selected); if (!m) return;
    const p = m.data, ch = channelOf(p);
    $("card-call").textContent = callsign(p);
    $("card-type").textContent = p.t || "";
    const cs = (p.flight || "").trim();
    $("card-route").textContent = routeCache.get(cs) || p.r || "";
    $("card-spd").textContent = p.gs != null ? Math.round(p.gs) + " kt" : "–";
    $("card-alt").textContent = onGround(p) ? "GND" : altNum(p).toLocaleString() + " ft";
    $("card-note").textContent = doing(p) + (ch ? `. Likely on ${current.icao} ${chLabel(ch)}.` : ". Probably with Center, not this airport.");
    trailLayer.clearLayers();
    if (m.path.length > 1) L.polyline(m.path, { color: "#a855f7", weight: 3, opacity: .85, interactive: false }).addTo(trailLayer);
    if (following) map.panTo([p.lat, p.lon], { animate: true, duration: .8 });
  }
  function closeCard() {
    const m = selected && markers.get(selected);
    selected = null; setFollow(false); $("card").hidden = true; trailLayer.clearLayers();
    if (m) { m.marker.setIcon(icon(m.data)); m.marker.setZIndexOffset(0); }
  }
  function setFollow(on) { following = on; $("follow").setAttribute("aria-pressed", on); $("follow").textContent = on ? "Following" : "Follow"; if (on) drawCard(); }
  $("follow").addEventListener("click", () => setFollow(!following));
  map.on("click", closeCard);
  map.on("dragstart", () => following && setFollow(false));

  // ================= channel bar =================
  let lastCounts = {};
  function drawBar(counts = lastCounts) {
    lastCounts = counts;
    const c = CHANNELS.find(x => x.id === channel);
    $("ch-name").innerHTML = `<b>${esc(current.icao)}</b>${esc(c.label)}${c.main ? " (Main)" : ""}`;
    const n = counts[channel];
    $("ch-sub").textContent = current.atcNote && channel !== "all" ? "No live feed here"
      : n == null ? "Loading planes" : `${n} plane${n === 1 ? "" : "s"} likely on this channel`;
    $("listen").href = current.atc;
  }
  function stepChannel(d) {
    const i = CHANNELS.findIndex(c => c.id === channel);
    setChannel(CHANNELS[(i + d + CHANNELS.length) % CHANNELS.length].id);
  }
  function setChannel(id) {
    channel = id; store.set("channel", channel);
    updatePlanes(lastList);
    hint(channel === "all" ? "Showing every plane" : `Glowing planes are the ones likely on ${chLabel(channel)}`);
  }
  $("ch-mid").addEventListener("click", e => {
    e.stopPropagation();
    const m = $("ch-menu"), open = m.hidden;
    if (open) m.innerHTML = CHANNELS.map(c => `<button type="button" role="menuitem" data-ch="${c.id}" aria-current="${c.id === channel}"><span>${esc(c.label)}${c.main ? " (Main)" : ""}</span><small>${lastCounts[c.id] ?? ""}</small></button>`).join("");
    m.hidden = !open; $("ch-mid").setAttribute("aria-expanded", open);
  });
  $("ch-menu").addEventListener("click", e => {
    const b = e.target.closest("button[data-ch]"); if (!b) return;
    $("ch-menu").hidden = true; $("ch-mid").setAttribute("aria-expanded", false);
    setChannel(b.dataset.ch);
  });
  document.addEventListener("click", e => { if (!e.target.closest("#ch-menu,#ch-mid")) $("ch-menu").hidden = true; });
  $("ch-prev").addEventListener("click", () => stepChannel(-1));
  $("ch-next").addEventListener("click", () => stepChannel(1));

  // ================= airport picker & range =================
  function drawAirportBtn() { $("apt-code").textContent = current.icao; }
  function drawMenu() {
    $("apt-menu").innerHTML = airports.map(a =>
      `<button type="button" role="menuitem" data-icao="${esc(a.icao)}" aria-current="${a === current}"><b>${esc(a.icao)}</b><span>${esc(a.name)}</span></button>`).join("");
  }
  $("apt-btn").addEventListener("click", e => {
    e.stopPropagation();
    const m = $("apt-menu"), open = m.hidden;
    if (open) drawMenu();
    m.hidden = !open; $("apt-btn").setAttribute("aria-expanded", open);
  });
  $("apt-menu").addEventListener("click", e => {
    const b = e.target.closest("button[data-icao]"); if (!b) return;
    $("apt-menu").hidden = true; $("apt-btn").setAttribute("aria-expanded", false);
    pickAirport(airports.find(a => a.icao === b.dataset.icao));
  });
  document.addEventListener("click", e => { if (!e.target.closest("#apt-menu,#apt-btn")) $("apt-menu").hidden = true; });

  function drawRing() {
    ringLayer.clearLayers();
    L.circle([current.lat, current.lon], { radius: radius * NM, color: "#ffb703", weight: 1, opacity: .3, fill: false, dashArray: "4 8", interactive: false }).addTo(ringLayer);
    $("range-btn").textContent = radius + " nm";
  }
  $("range-btn").addEventListener("click", () => {
    radius = RANGES[(RANGES.indexOf(radius) + 1) % RANGES.length]; store.set("radius", radius);
    drawRing(); poll(true);
    hint(`Showing planes within ${radius} nautical miles`);
  });

  function pickAirport(a) {
    if (!a || a === current) return;
    current = a; store.set("airport2", a.icao);
    closeCard(); planeLayer.clearLayers(); markers.clear();
    drawAirportBtn(); drawRing(); drawBar({});
    map.setView([a.lat, a.lon], 13.5);
    loadLayout(a); poll(true);
  }

  // ================= zoom-dependent labels =================
  function zoomClasses() {
    const z = map.getZoom(), el = map.getContainer();
    el.classList.toggle("lbl", z >= 13);
    el.classList.toggle("hide-twy", z < 15);
  }
  map.on("zoomend", zoomClasses);
  map.on("moveend", () => updatePlanes(lastList));

  // ================= go =================
  drawAirportBtn(); drawRing(); drawBar({}); zoomClasses();
  loadLayout(current); start();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
}
