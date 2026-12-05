/* 24 Drams — public build.
 * Only days <= BUILD_MAX_DAY exist in data.js. Future doors are bare {day, locked, unlockDate} stubs.
 * (Everything below that looks like a cheat code is a honeypot. You've been warned. 🥃)
 */
(function () {
  "use strict";

  const DATA = window.WHISKY_ADVENT;
  const BOTTLES = DATA.bottles.slice().sort((a, b) => a.day - b.day);
  const TZ = DATA.timezone;
  const YEAR = DATA.year;
  const BUILD_MAX_DAY = DATA.buildMaxDay;

  /* Home Base / launch origin: every flight starts here. Leg 1 = HQ -> Day 1, then Day 1 -> Day 2 -> ... */
  const HOME = { lat: 37.4419, lng: -122.143, name: "Palo Alto, CA", label: "Palo Alto, CA (HQ)" };

  const $ = (id) => document.getElementById(id);
  const doorsEl = $("doors");
  const statsEl = $("stats");
  const ctaToday = $("cta-today");
  const modalRoot = $("modal-root");
  const modalEl = $("modal");
  const replayBtn = $("replay");

  let mysteryLayer;
  let mysteryLatLng = null;
  let map, pathGlow, pathDash, markersLayer, sleighMarker;
  let pathLatLngs = [];
  let animFrame = null;
  let mapFocus = "hop";       // "hop" | "full"
  let focusedDay = null;      // day number for hop focus (defaults to latest unlocked)
  let mapViewReady = false;
  const hopBtn = $("focus-hop");
  const fullBtn = $("focus-full");

  /* ---------- date (America/Los_Angeles) ---------- */
  function laParts(date) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: TZ,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(date);
    const g = (t) => +parts.find((p) => p.type === t).value;
    return { year: g("year"), month: g("month"), day: g("day"), hour: g("hour"), minute: g("minute"), second: g("second") };
  }

  /* What the published bundle actually contains. */
  function unlockedDay() {
    return BUILD_MAX_DAY;
  }

  /* What the visitor's clock claims (0 = before Dec, 99 = after Dec 24). */
  function clientDay(now) {
    const p = laParts(now || new Date());
    if (p.year < YEAR || (p.year === YEAR && p.month < 12)) return 0;
    if (p.year > YEAR || p.month !== 12 || p.day > 24) return 99;
    return p.day;
  }

  /* Unlocked day implied by the visitor's clock, using the noon-PT rule. */
  function clientUnlockedDay(now) {
    const p = laParts(now || new Date());
    if (p.year < YEAR || (p.year === YEAR && p.month < 12)) return 0;
    if (p.year > YEAR || p.month !== 12 || p.day > 24) return 24;
    const day = p.hour >= 12 ? p.day : p.day - 1;
    return day < 1 ? 0 : day;
  }

  function clientAhead(now) {
    return clientUnlockedDay(now) > BUILD_MAX_DAY;
  }

  function isUnlocked(day) {
    const b = BOTTLES.find((x) => x.day === day);
    return !!b && !b.locked;
  }

  /* Next/previous unsealed day, or 0 if there isn't one (never walks into a locked stub). */
  function adjacentUnlocked(day, dir) {
    const step = dir < 0 ? -1 : 1;
    for (let d = day + step; d >= 1 && d <= 24; d += step) {
      if (isUnlocked(d)) return d;
    }
    return 0;
  }

  function formatUnlockDate(day) {
    const d = new Date(Date.UTC(YEAR, 11, day, 12));
    return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(d);
  }

  /* ---------- geo ---------- */
  function toRad(d) { return (d * Math.PI) / 180; }
  function toDeg(r) { return (r * 180) / Math.PI; }

  function haversineMiles(a, b) {
    const R = 3958.7613;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const s =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }

  function greatCircle(a, b, n) {
    const steps = n || 32;
    const lat1 = toRad(a.lat), lng1 = toRad(a.lng);
    const lat2 = toRad(b.lat), lng2 = toRad(b.lng);
    const d = 2 * Math.asin(Math.sqrt(
      Math.sin((lat2 - lat1) / 2) ** 2 +
      Math.cos(lat1) * Math.cos(lat2) * Math.sin((lng2 - lng1) / 2) ** 2
    ));
    if (d < 1e-9) return [{ lat: a.lat, lng: a.lng }, { lat: b.lat, lng: b.lng }];
    const pts = [];
    for (let i = 0; i <= steps; i++) {
      const f = i / steps;
      const A = Math.sin((1 - f) * d) / Math.sin(d);
      const B = Math.sin(f * d) / Math.sin(d);
      const x = A * Math.cos(lat1) * Math.cos(lng1) + B * Math.cos(lat2) * Math.cos(lng2);
      const y = A * Math.cos(lat1) * Math.sin(lng1) + B * Math.cos(lat2) * Math.sin(lng2);
      const z = A * Math.sin(lat1) + B * Math.sin(lat2);
      const lat = Math.atan2(z, Math.sqrt(x * x + y * y));
      const lng = Math.atan2(y, x);
      pts.push({ lat: toDeg(lat), lng: toDeg(lng) });
    }
    return pts;
  }

  /* Extra sleigh-flight bow as a fraction of leg length.
     Short hops (~15–200 mi) get ~18% so nearby stops read as a graceful
     arc instead of a ruler line. The bow eases to 0 by ~1,800 mi so long
     intercontinental great-circle curves stay natural and aren't
     over-exaggerated. */
  function bowFraction(miles) {
    const short = 0.18;
    const fullTo = 200;
    const fadeTo = 1800;
    if (miles <= fullTo) return short;
    if (miles >= fadeTo) return 0;
    const t = (miles - fullTo) / (fadeTo - fullTo);
    const s = t * t * (3 - 2 * t);
    return short * (1 - s);
  }

  /* Great-circle baseline plus a smooth northward sinusoidal bow on short legs.
     Replay, polylines, and hop fitBounds all share these exact points. */
  function flightArc(a, b, n) {
    const steps = n || 48;
    const gc = greatCircle(a, b, steps);
    const miles = haversineMiles(a, b);
    const frac = bowFraction(miles);
    if (frac < 1e-4 || gc.length < 3) return gc;

    let lng1 = a.lng, lng2 = b.lng;
    while (lng2 - lng1 > 180) lng2 -= 360;
    while (lng1 - lng2 > 180) lng2 += 360;

    const midLat = (a.lat + b.lat) / 2;
    const cosLat = Math.cos(toRad(midLat));
    const cx = Math.max(0.15, Math.abs(cosLat));
    const x0 = lng1 * cx, y0 = a.lat;
    const x1 = lng2 * cx, y1 = b.lat;
    const dx = x1 - x0, dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) return gc;

    /* Unit perpendicular in equirectangular space, preferring the northward
       side. Due north/south hops bow east so the arc is still visible. */
    let px = -dy, py = dx;
    if (py < 0 || (py === 0 && px < 0)) { px = -px; py = -py; }
    const pl = Math.hypot(px, py) || 1;
    px /= pl;
    py /= pl;

    const amp = frac * len;
    return gc.map((p, i) => {
      const t = i / (gc.length - 1);
      const lift = Math.sin(Math.PI * t) * amp;
      let lng = p.lng;
      while (lng - lng1 > 180) lng -= 360;
      while (lng1 - lng > 180) lng += 360;
      const x = lng * cx + px * lift;
      const y = p.lat + py * lift;
      return { lat: y, lng: x / cx };
    });
  }

  function visitedBottles() {
    return BOTTLES.filter((b) => !b.locked);
  }

  /* Full flight route: Home Base first, then every visited stop in day order. */
  function routeStops(list) {
    return list.length ? [HOME].concat(list) : [];
  }

  function routeMiles(list) {
    const stops = routeStops(list);
    let m = 0;
    for (let i = 1; i < stops.length; i++) m += haversineMiles(stops[i - 1], stops[i]);
    return m;
  }

  /* Keep a polyline's longitudes continuous so transpacific hops don't wrap the wrong way. */
  function unwrapLngs(pts, startLng) {
    let prev = startLng != null ? startLng : (pts[0] && pts[0].lng);
    return pts.map((p) => {
      let lng = p.lng;
      if (typeof lng !== "number") lng = p[1];
      const lat = typeof p.lat === "number" ? p.lat : p[0];
      while (lng - prev > 180) lng -= 360;
      while (prev - lng > 180) lng += 360;
      prev = lng;
      return [lat, lng];
    });
  }

  function hopEndpoints(day, list) {
    list = list || visitedBottles();
    const cur = (day && list.find((b) => b.day === day)) || list[list.length - 1];
    if (!cur) return null;
    const prev = list.filter((b) => b.day < cur.day).pop();
    return { from: prev || HOME, to: cur };
  }

  function hopBounds(from, to) {
    /* Include every bowed-arc sample so the apex is never clipped at the top. */
    const raw = flightArc(from, to, 24);
    const ll = unwrapLngs(raw, from.lng);
    let bounds = L.latLngBounds(ll);
    /* Minimum span of ~1.8° (~125 mi) so a 50-mile Kentucky hop still shows
       both pins, labels, and the arc without dropping to street level. */
    const minDeg = 1.15;
    const sw = bounds.getSouthWest(), ne = bounds.getNorthEast();
    const dlat = ne.lat - sw.lat, dlng = ne.lng - sw.lng;
    if (dlat < minDeg) {
      const mid = (ne.lat + sw.lat) / 2;
      bounds.extend([mid - minDeg / 2, sw.lng]);
      bounds.extend([mid + minDeg / 2, ne.lng]);
    }
    if (Math.abs(dlng) < minDeg) {
      const mid = (ne.lng + sw.lng) / 2;
      bounds.extend([sw.lat, mid - minDeg / 2]);
      bounds.extend([ne.lat, mid + minDeg / 2]);
    }
    return bounds;
  }

  /* Padding so pins, the sleigh, and the route never sit under Leaflet
     controls or any in-map overlay (header stats and the toolbar below
     the map are outside the canvas and must not inflate padding). */
  function mapFitPadding() {
    const mapEl = map && map.getContainer();
    const mr = mapEl ? mapEl.getBoundingClientRect() : null;
    const base = window.innerWidth < 640 ? 36 : 52;
    let top = base, right = base, bottom = base, left = base;

    function addOverlay(el, inset) {
      if (!el || !mr) return;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      const ox = Math.min(r.right, mr.right) - Math.max(r.left, mr.left);
      const oy = Math.min(r.bottom, mr.bottom) - Math.max(r.top, mr.top);
      /* Require a real interior overlap, not a shared edge with a sibling toolbar. */
      if (ox < 2 || oy < 2) return;
      const gap = inset == null ? 12 : inset;
      const midX = (mr.left + mr.right) / 2;
      const midY = (mr.top + mr.bottom) / 2;
      const cx = (r.left + r.right) / 2;
      const cy = (r.top + r.bottom) / 2;
      const fracW = ox / Math.max(1, mr.width);
      const fracH = oy / Math.max(1, mr.height);
      const padX = cx >= midX
        ? Math.round(mr.right - r.left) + gap
        : Math.round(r.right - mr.left) + gap;
      const padY = cy <= midY
        ? Math.round(r.bottom - mr.top) + gap
        : Math.round(mr.bottom - r.top) + gap;
      /* Side bars (zoom) pad only X; top/bottom bars pad only Y; corner blocks pad both. */
      const sideBar = fracH > fracW * 1.6;
      const endBar = fracW > fracH * 1.6;
      if (!endBar) {
        if (cx >= midX) right = Math.max(right, padX);
        else left = Math.max(left, padX);
      }
      if (!sideBar) {
        if (cy <= midY) top = Math.max(top, padY);
        else bottom = Math.max(bottom, padY);
      }
    }

    if (mapEl) {
      addOverlay(mapEl.querySelector(".leaflet-control-zoom"), 10);
      addOverlay(mapEl.querySelector(".leaflet-control-attribution"), 8);
    }
    addOverlay(document.querySelector(".map-tools"), 12);

    const maxX = mr ? Math.max(base, Math.round(mr.width * 0.28)) : 120;
    const maxY = mr ? Math.max(base, Math.round(mr.height * 0.28)) : 120;
    return {
      paddingTopLeft: [Math.min(left, maxX), Math.min(top, maxY)],
      paddingBottomRight: [Math.min(right, maxX), Math.min(bottom, maxY)],
    };
  }

  function updateMapTools() {
    const hopOn = mapFocus === "hop";
    if (hopBtn) {
      hopBtn.classList.toggle("is-active", hopOn);
      hopBtn.setAttribute("aria-pressed", hopOn ? "true" : "false");
    }
    if (fullBtn) {
      fullBtn.classList.toggle("is-active", !hopOn);
      fullBtn.setAttribute("aria-pressed", hopOn ? "false" : "true");
    }
  }

  function fitHop(day, opts) {
    if (!map) return;
    const hop = hopEndpoints(day);
    if (!hop) return;
    mapFocus = "hop";
    focusedDay = hop.to.day;
    const bounds = hopBounds(hop.from, hop.to);
    const animate = !opts || opts.animate !== false;
    const args = { ...mapFitPadding(), maxZoom: 9, duration: 0.85, animate: animate };
    if (animate) map.flyToBounds(bounds, args);
    else map.fitBounds(bounds, args);
    updateMapTools();
  }

  function fitFullRoute(opts) {
    if (!map) return;
    const list = visitedBottles();
    mapFocus = "full";
    const animate = !opts || opts.animate !== false;
    if (!list.length) {
      map.setView([HOME.lat, HOME.lng], 4);
      updateMapTools();
      return;
    }
    const boundPts = routeStops(list).map((b) => [b.lat, b.lng]);
    if (mysteryLatLng) boundPts.push(mysteryLatLng);
    const args = { ...mapFitPadding(), maxZoom: 4.5, duration: 0.9, animate: animate };
    if (animate) map.flyToBounds(L.latLngBounds(boundPts), args);
    else map.fitBounds(L.latLngBounds(boundPts), args);
    updateMapTools();
  }

  /* ---------- render helpers ---------- */
  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function doorArt(b) {
    if (b.bottlePhoto) return `url("${b.bottlePhoto}")`;
    if (b.image) return `url("${b.image}")`;
    return null;
  }

  /* Deterministic 0–1 hash so each door's wax puddle is unique but stable. */
  function waxRand(day, i) {
    const x = Math.sin(day * 12.9898 + i * 78.233) * 43758.5453;
    return x - Math.floor(x);
  }

  function waxRot(day) {
    const n = ((day * 17 + 5) % 13) - 6;
    return n === 0 ? (day % 2 ? -2.5 : 2.5) : n;
  }

  function waxClosePath(pts) {
    const n = pts.length;
    let d = "";
    for (let i = 0; i < n; i++) {
      const p0 = pts[(i - 1 + n) % n];
      const p1 = pts[i];
      const p2 = pts[(i + 1) % n];
      const p3 = pts[(i + 2) % n];
      const c1x = p1[0] + (p2[0] - p0[0]) / 6;
      const c1y = p1[1] + (p2[1] - p0[1]) / 6;
      const c2x = p2[0] - (p3[0] - p1[0]) / 6;
      const c2y = p2[1] - (p3[1] - p1[1]) / 6;
      if (i === 0) d += "M" + p1[0].toFixed(2) + "," + p1[1].toFixed(2);
      d += "C" + c1x.toFixed(2) + "," + c1y.toFixed(2) + "," +
        c2x.toFixed(2) + "," + c2y.toFixed(2) + "," +
        p2[0].toFixed(2) + "," + p2[1].toFixed(2);
    }
    return d + "Z";
  }

  /* Hand-poured crimson wax silhouette, unique per day. Generic stamp only. */
  function waxBlobPath(day) {
    const R = (i) => waxRand(day, i);
    const n = 22;
    const rx = 34.2 + R(1) * 3.2;
    const ry = 33.4 + R(2) * 3.2;
    /* Wide, rounded pour-lobes (not sharp teardrops). */
    const drips = [{ a: Math.PI / 2 + (R(4) - 0.5) * 0.8, w: 0.36 + R(5) * 0.14, h: 3.4 + R(6) * 5.2, round: true }];
    if (R(7) > 0.4) {
      drips.push({ a: Math.PI / 2 + (R(8) - 0.5) * 1.05, w: 0.26 + R(9) * 0.1, h: 2.2 + R(10) * 3.6, round: true });
    }
    const lobes = [
      { a: -0.4 + (R(11) - 0.5) * 1.2, w: 0.38, h: 1.6 + R(12) * 2.8 },
      { a: Math.PI + (R(13) - 0.5) * 0.9, w: 0.34, h: 1.3 + R(14) * 2.4 },
    ];
    const pts = [];
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 - Math.PI / 2;
      const wobble =
        Math.sin(a * 2 + R(15) * 6.2) * (1.35 + R(16) * 1.25) +
        Math.sin(a * 3 + R(17) * 5.1) * (0.85 + R(18) * 0.9) +
        Math.sin(a * 5 + R(19) * 4.4) * 0.55;
      const ell = (rx * ry) / Math.sqrt((ry * Math.cos(a)) ** 2 + (rx * Math.sin(a)) ** 2);
      let r = ell + wobble;
      drips.concat(lobes).forEach((d) => {
        let da = a - d.a;
        while (da > Math.PI) da -= Math.PI * 2;
        while (da < -Math.PI) da += Math.PI * 2;
        if (Math.abs(da) < d.w) {
          const u = da / d.w;
          const k = d.round ? Math.sqrt(Math.max(0, 1 - u * u)) : Math.cos(u * Math.PI / 2) ** 2;
          r += d.h * k;
        }
      });
      pts.push([60 + Math.cos(a) * r, 60 + Math.sin(a) * r]);
    }
    return waxClosePath(pts);
  }

  function waxStar(cx, cy, ro, ri) {
    let d = "";
    for (let i = 0; i < 10; i++) {
      const r = i % 2 === 0 ? ro : ri;
      const a = -Math.PI / 2 + i * Math.PI / 5;
      d += (i ? "L" : "M") + (cx + Math.cos(a) * r).toFixed(2) + "," + (cy + Math.sin(a) * r).toFixed(2);
    }
    return d + "Z";
  }

  function waxSealSvg(day) {
    const id = "w" + day;
    const blob = waxBlobPath(day);
    const numSize = day < 10 ? 30 : 24;
    const star = waxStar(60, 43.2, 4.4, 1.85);
    return `<svg class="wax-svg" viewBox="0 0 120 120" width="120" height="120" aria-hidden="true" focusable="false">
      <defs>
        <radialGradient id="${id}g" cx="34%" cy="28%" r="72%">
          <stop offset="0%" stop-color="#e14a50"/>
          <stop offset="28%" stop-color="#a61c24"/>
          <stop offset="68%" stop-color="#7a0f16"/>
          <stop offset="100%" stop-color="#4a070c"/>
        </radialGradient>
        <radialGradient id="${id}h" cx="32%" cy="26%" r="55%">
          <stop offset="0%" stop-color="#ffe4d6" stop-opacity="0.72"/>
          <stop offset="22%" stop-color="#ffb6a4" stop-opacity="0.28"/>
          <stop offset="58%" stop-color="#ffeedd" stop-opacity="0"/>
        </radialGradient>
        <clipPath id="${id}c"><path d="${blob}"/></clipPath>
        <filter id="${id}s" x="-18%" y="-12%" width="136%" height="148%">
          <feDropShadow dx="0.5" dy="2.6" stdDeviation="1.7" flood-color="#120405" flood-opacity="0.55"/>
        </filter>
        <filter id="${id}t" x="-8%" y="-8%" width="116%" height="116%">
          <feTurbulence type="fractalNoise" baseFrequency="1.05" numOctaves="2" seed="${day}" result="n"/>
          <feComponentTransfer in="n" result="t"><feFuncA type="table" tableValues="0 0.1 0"/></feComponentTransfer>
          <feBlend in="SourceGraphic" in2="t" mode="multiply"/>
        </filter>
      </defs>
      <path d="${blob}" fill="url(#${id}g)" stroke="#3f070a" stroke-width="0.85" filter="url(#${id}s)"/>
      <g clip-path="url(#${id}c)" filter="url(#${id}t)">
        <rect width="120" height="120" fill="url(#${id}g)"/>
      </g>
      <g clip-path="url(#${id}c)">
        <ellipse cx="40" cy="38" rx="26" ry="16" fill="url(#${id}h)" transform="rotate(-28 40 38)"/>
        <ellipse cx="36" cy="32" rx="10" ry="4.6" fill="#fff3ea" fill-opacity="0.62" transform="rotate(-30 36 32)"/>
        <circle cx="60" cy="60" r="27" fill="rgba(40,4,8,0.26)"/>
        <circle cx="60" cy="61" r="23.8" fill="none" stroke="rgba(20,2,4,0.55)" stroke-width="2"/>
        <circle cx="60" cy="58.9" r="23.8" fill="none" stroke="rgba(255,220,200,0.42)" stroke-width="1.45"/>
        <circle cx="60" cy="60" r="23.8" fill="none" stroke="rgba(90,14,18,0.8)" stroke-width="0.75"/>
        <path d="${star}" fill="#f3e0c8"/>
        <text x="60.5" y="68.2" text-anchor="middle" font-family="Cormorant Garamond, Times New Roman, serif" font-weight="700" font-size="${numSize}" fill="rgba(40,6,8,0.45)">${day}</text>
        <text x="60" y="67.2" text-anchor="middle" font-family="Cormorant Garamond, Times New Roman, serif" font-weight="700" font-size="${numSize}" fill="#f3e0c8">${day}</text>
        <text x="60.4" y="80.4" text-anchor="middle" font-family="Outfit, Segoe UI, sans-serif" font-weight="500" font-size="6.2" letter-spacing="1.7" fill="rgba(40,6,8,0.4)">SEALED</text>
        <text x="60" y="79.6" text-anchor="middle" font-family="Outfit, Segoe UI, sans-serif" font-weight="500" font-size="6.2" letter-spacing="1.7" fill="#e8c9a8">SEALED</text>
      </g>
      <g class="wax-glint" clip-path="url(#${id}c)">
        <ellipse cx="48" cy="50" rx="9" ry="34" fill="#fff6ee" fill-opacity="0.28" transform="rotate(-32 48 50)"/>
      </g>
    </svg>`;
  }

  function renderDoors(now) {
    const realDay = BUILD_MAX_DAY;

    doorsEl.innerHTML = BOTTLES.map((b) => {
      if (b.locked) {
        const hint = b.contributor
          ? `<span class="up-next">Up next · ${escapeHtml(b.contributor)}</span>`
          : "";
        const hintLabel = b.contributor ? `, up next from ${escapeHtml(b.contributor)}` : "";
        return `<div class="door-slot" data-day="${b.day}"><button class="door is-locked${b.contributor ? " is-up-next" : ""}" type="button" disabled data-day="${b.day}" aria-label="Day ${b.day} locked until ${formatUnlockDate(b.day)}${hintLabel}">
          <span class="door-face">
            <span class="wax" style="--wax-rot:${waxRot(b.day)}deg">${waxSealSvg(b.day)}</span>
            <span class="unlocks">Unlocks ${formatUnlockDate(b.day)}</span>
            ${hint}
          </span>
        </button></div>`;
      }
      const isToday = b.day === realDay;
      const art = doorArt(b);
      const style = art ? `style="--door-art:${art}"` : "";
      const id = isToday ? " id=\"today-door\"" : "";
      const bottleImg = b.bottlePhoto
        ? `<span class="door-bottle-wrap"><img class="door-bottle" src="${escapeHtml(b.bottlePhoto)}" alt="" width="800" height="1200"></span>`
        : "";
      return `<div class="door-slot" data-day="${b.day}"><button class="door is-open theme-${b.theme}${isToday ? " is-today" : ""} ${b.bottlePhoto ? "has-bottle" : ""}" type="button"${id} data-day="${b.day}" aria-label="Day ${b.day}: ${escapeHtml(b.bottle)} from ${escapeHtml(b.contributor)}">
        <span class="door-face" ${style}>
          ${bottleImg}
          <span class="dayno">${b.day}</span>
          <h3 class="bottle">${escapeHtml(b.bottleShort)}</h3>
          <div class="meta">${escapeHtml(b.distillery)} · ${escapeHtml(b.country)}</div>
          <div class="badge-row">
            <span class="chip">${escapeHtml(b.location)}</span>
            <span class="chip">${escapeHtml(b.contributor)}</span>
          </div>
        </span>
      </button></div>`;
    }).join("");

    ctaToday.href = "#today-door";
    ctaToday.textContent = `Open today’s door — Day ${realDay}`;
  }

  /* Doors are click-delegated on the container. Locked buttons are `disabled` with pointer-events:none, so
     clicks land on the slot wrapper; if someone edits the DOM and clicks, we notice. */
  doorsEl.addEventListener("click", (e) => {
    const slot = e.target.closest(".door-slot");
    if (!slot) return;
    const day = +slot.dataset.day;
    const b = BOTTLES.find((x) => x.day === day);
    if (!b) return;
    if (!b.locked) { openModal(day); return; }
    const btn = slot.querySelector(".door");
    const tampered = !btn || btn.disabled === false || !btn.classList.contains("is-locked") || btn.hasAttribute("data-open") || +btn.dataset.day !== day;
    if (tampered) return triggerDecoy(day, "DOM tampering: a sealed door was pried open in DevTools");
    if (clientAhead()) return triggerDecoy(day, "Clock skew: your system clock is ahead of the published calendar");
    const nowMs = Date.now(), quick = lastLockedClick.day === day && nowMs - lastLockedClick.t < 450;
    lastLockedClick = { day, t: nowMs };
    if (e.detail >= 2 || quick) return triggerDecoy(day, "Impatient double-clicking on a sealed door");
    sealedNotice(slot, day);
  });
  doorsEl.addEventListener("dblclick", (e) => {
    const slot = e.target.closest(".door-slot");
    const day = slot && +slot.dataset.day;
    const b = day && BOTTLES.find((x) => x.day === day);
    if (b && b.locked && $("modal-root").hidden) triggerDecoy(day, "Impatient double-clicking on a sealed door");
  });
  let lastLockedClick = { day: 0, t: 0 };

  let toastTimer = null;
  function sealedNotice(slot, day) {
    slot.classList.remove("shake");
    void slot.offsetWidth;
    slot.classList.add("shake");
    let t = $("seal-toast");
    if (!t) {
      t = document.createElement("div");
      t.id = "seal-toast";
      t.className = "seal-toast";
      t.setAttribute("role", "status");
      document.body.appendChild(t);
    }
    t.innerHTML = `Sealed until <b>${formatUnlockDate(day)}</b>, noon Pacific. <button type="button" class="peek">Sneak a peek?</button>`;
    t.classList.add("visible");
    t.querySelector(".peek").addEventListener("click", () => {
      t.classList.remove("visible");
      triggerDecoy(day, "Pressed the “Sneak a peek?” button. Of course you did.");
    });
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("visible"), 4800);
  }

  function renderNotes(b) {
    if (!b.hasNotes) {
      return `<div class="placeholder"><strong>Tasting notes incoming from ${escapeHtml(b.contributor)}!</strong>
        <p style="margin:0.4rem 0 0">The bottle is on the calendar — ${escapeHtml(b.contributor)}'s notes will land here. Until then, sit with the idea of ${escapeHtml(b.location)} and a glass of ${escapeHtml(b.bottle)}.</p></div>`;
    }
    return (b.notes || []).map((n) => {
      if (n.type === "p") return `<p>${escapeHtml(n.text)}</p>`;
      if (n.type === "flavors") {
        return `<div class="flavor-row">${n.items.map((i) => `<span class="flavor">${escapeHtml(i)}</span>`).join("")}</div>`;
      }
      if (n.type === "pullquote") {
        return `<blockquote class="pullquote"><q>${escapeHtml(n.text)}</q><cite>— ${escapeHtml(n.attribution)}</cite></blockquote>`;
      }
      if (n.type === "funfact") {
        return `<div class="funfact"><strong>Fun fact.</strong> ${escapeHtml(n.text)}</div>`;
      }
      if (n.type === "tasting") {
        return `<dl class="tasting">${n.items.map((i) => `<div><dt>${escapeHtml(i.label)}</dt><dd>${escapeHtml(i.text)}</dd></div>`).join("")}</dl>`;
      }
      if (n.type === "list") {
        return `<ul class="note-list">${n.items.map((i) => `<li>${escapeHtml(i)}</li>`).join("")}</ul>`;
      }
      if (n.type === "label") return `<p style="margin-bottom:0.35rem"><strong>${escapeHtml(n.text)}</strong></p>`;
      if (n.type === "compare") {
        return `<div class="compare"><h4>${escapeHtml(n.title)}</h4><p style="margin:0">${escapeHtml(n.text)}</p></div>`;
      }
      if (n.type === "pairs") {
        return `<p style="margin-bottom:0.4rem"><strong>Pairs with</strong></p><div class="pair-row">${n.items.map((i) => `<span class="pair">${escapeHtml(i)}</span>`).join("")}</div>`;
      }
      return "";
    }).join("");
  }

  /* Understated bottle facts (strength, age, casks...) -- only values we could verify; empty ones are skipped. */
  function renderDistillery(b) {
    if (!b.distilleryNote) return "";
    return `<aside class="about-distillery" aria-label="About the distillery">
      <h4 class="about-title">About the Distillery</h4>
      <p>${escapeHtml(b.distilleryNote)}</p>
    </aside>`;
  }

  function renderSpecs(b) {
    const sp = b.specs || {};
    const rows = [
      ["Strength", sp.strength],
      ["Age", sp.age],
      ["Cask / Finish", sp.cask],
      ["Style", b.style],
      ["Distillery", b.distillery && b.location ? b.distillery + " · " + b.location : b.distillery],
    ].filter((r) => r[1]);
    if (!rows.length) return "";
    return `<dl class="specs" aria-label="Bottle facts">${rows.map((r) => `<div><dt>${escapeHtml(r[0])}</dt><dd>${escapeHtml(r[1])}</dd></div>`).join("")}</dl>`;
  }

  function badgeHtml(b) {
    return (b.badges || []).map((t) => `<span class="chip">${escapeHtml(t)}</span>`).join("");
  }

  function dayNavHtml(day) {
    const prev = adjacentUnlocked(day, -1);
    const next = adjacentUnlocked(day, 1);
    const prevBtn = prev
      ? `<button class="modal-daynav-btn" type="button" data-day-goto="${prev}" aria-label="Previous unsealed day, Day ${prev}">← Day ${prev}</button>`
      : `<button class="modal-daynav-btn is-disabled" type="button" disabled aria-label="No previous day">← Previous</button>`;
    const nextBtn = next
      ? `<button class="modal-daynav-btn" type="button" data-day-goto="${next}" aria-label="Next unsealed day, Day ${next}">Day ${next} →</button>`
      : `<button class="modal-daynav-btn is-disabled" type="button" disabled aria-label="No next unsealed day">Next →</button>`;
    return `<nav class="modal-daynav" aria-label="Day navigation">
      ${prevBtn}
      <span class="modal-daynav-now">Day ${day} of 24</span>
      ${nextBtn}
    </nav>`;
  }

  function openModal(day) {
    const b = BOTTLES.find((x) => x.day === day);
    if (!b || b.locked) return;
    const swapping = !modalRoot.hidden && !modalEl.classList.contains("theme-decoy");
    const heroStyle = b.image
      ? `style="background-image:url('${b.image}')${/^[a-z0-9% ]{1,24}$/i.test(b.imagePosition || "") ? ";background-position:" + b.imagePosition : ""}"`
      : "";
    modalEl.className = "modal theme-" + b.theme + (swapping ? " is-swapping" : "");
    modalEl.dataset.day = String(b.day);
    const portrait = b.bottlePhoto
      ? `<figure class="bottle-frame">
            <img src="${escapeHtml(b.bottlePhoto)}" alt="${escapeHtml(b.bottlePhotoAlt || "Bottle of " + b.bottle)}" width="800" height="1200">
          </figure>`
      : "";
    modalEl.innerHTML = `
      <button class="close-x" type="button" id="modal-close" aria-label="Close">×</button>
      <div class="modal-hero" ${heroStyle}>
        <div class="modal-kicker">Day ${b.day} · ${formatUnlockDate(b.day)}</div>
        <h3 id="modal-title">${escapeHtml(b.bottle)}</h3>
        <div class="modal-sub">${escapeHtml(b.style)} · ${escapeHtml(b.distillery)}</div>
      </div>
      <div class="modal-body">
        <div class="modal-split">
          ${portrait}
          <div class="modal-copy">
            <p class="credit">Brought by <b>${escapeHtml(b.contributor)}</b> · ${escapeHtml(b.location)}${b.region && b.region !== b.country && !String(b.location).includes(b.region) ? " · " + escapeHtml(b.region) : ""}</p>
            <div class="badge-row" style="margin:-0.3rem 0 1rem">${badgeHtml(b)}</div>
            <div class="notes">${renderNotes(b)}</div>
            ${renderDistillery(b)}
            ${renderSpecs(b)}
            ${reactionsShell(b)}
            ${b.aside ? `<div class="aside">${escapeHtml(b.aside)}</div>` : ""}
            <div class="modal-actions">
              <button class="btn" type="button" id="show-on-map">Show on map</button>
              <button class="btn ghost" type="button" data-close>Close</button>
              <button class="btn subtle" type="button" id="copy-link">Copy link</button>
            </div>
          </div>
        </div>
      </div>
      ${dayNavHtml(b.day)}`;
    modalRoot.hidden = false;
    document.body.style.overflow = "hidden";
    modalEl.scrollTop = 0;
    const body = modalEl.querySelector(".modal-body");
    if (body) body.scrollTop = 0;
    modalEl.focus();
    $("modal-close").addEventListener("click", closeModal);
    modalEl.querySelector("[data-close]").addEventListener("click", closeModal);
    $("show-on-map").addEventListener("click", () => {
      closeModal();
      showOnMap(b.day);
    });
    $("copy-link").addEventListener("click", (e) => copyDayLink(b.day, e.currentTarget));
    modalEl.querySelectorAll("[data-day-goto]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const d = Number(btn.getAttribute("data-day-goto"));
        if (isUnlocked(d)) openModal(d);
      });
    });
    bindLightbox(b);
    initReactions(b);
    setDayHash(b.day);
    if (swapping) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => modalEl.classList.remove("is-swapping"));
      });
    }
  }

  /* ---------- Emoji Tasting Notes ---------- */
  const RX_STORE = "whisky-advent-reactions-v1";
  const RX_QUICK = ["🥃", "🔥", "🍯", "💨", "🪵", "🍒", "🍏", "🌶️", "🍫", "🤯", "💀"];
  const RX_LABELS = {
    "🥃": "Smooth dram",
    "🔥": "Fiery / high proof",
    "🍯": "Honey / caramel",
    "💨": "Smoky / peaty",
    "🪵": "Oaky / woody",
    "🍒": "Dark fruit / sherry",
    "🍏": "Green apple / crisp",
    "🌶️": "Spicy / rye kick",
    "🍫": "Chocolate / vanilla",
    "🤯": "Mind-blown",
    "💀": "Rough / burn"
  };
  /* Extra tasting / vibe emoji for the + picker (none overlap the 11 presets). */
  const RX_PICKER = [
    ["🍋", "Lemon / citrus"], ["🍊", "Orange / marmalade"], ["🍑", "Peach / stone fruit"],
    ["🍌", "Banana / tropical"], ["🍇", "Grape / winey"], ["🍓", "Berry / jam"],
    ["🍐", "Pear"], ["🥭", "Mango / tropical"], ["☕", "Coffee / roasted"],
    ["🧈", "Butter / creamy"], ["🍁", "Maple / brown sugar"], ["🍰", "Dessert / sweet"],
    ["🍮", "Custard / creamy"], ["🍪", "Bakery / pastry"], ["🥥", "Coconut"],
    ["🌾", "Grain / cereal"], ["🍞", "Malt / bread"], ["🏕️", "Campfire / smoke"],
    ["🌲", "Pine / resin"], ["🌊", "Salt / ocean"], ["🌸", "Floral"],
    ["🍂", "Dried leaves"], ["🌿", "Herbal"], ["🪨", "Mineral / dry"],
    ["🥜", "Nutty"], ["🧂", "Salty"], ["🫒", "Briny / olive"],
    ["🚬", "Tobacco"], ["👜", "Leather"], ["🍷", "Winey"],
    ["🧊", "Chill / ice"], ["🤌", "Chef's kiss"], ["🎉", "Party"],
    ["🚀", "Rocket"], ["🏆", "Trophy"], ["😍", "Love it"],
    ["🤤", "Delicious"], ["⚡", "Bold"], ["💯", "Perfect"], ["🍀", "Lucky"]
  ];
  const RX_MAX_TAPS = 1;       // one tap per emoji, per bottle, per browser
  const RX_MAX_GRAPHEMES = 4;
  const RX_EMOJI_RE = /(?:\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|[\u{1F3FB}-\u{1F3FF}])*(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|[\u{1F3FB}-\u{1F3FF}])*)*)/gu;
  const rxServer = {};   // "day::bottle" -> { emoji: count } as last reported by the shared sheet
  let rxFlushing = false;
  const rxInFlight = new Set(); // "day::bottle::emoji" while a tap is recording or POSTing
  const rxFollowUp = new Set(); // opposite tap waiting for an in-flight POST of the same emoji to finish
  let rxApiVersion = 0;  // 0 = unknown; >= 2 means the live Apps Script supports action=remove
  let rxApiProbe = null;
  try { rxApiVersion = Number(sessionStorage.getItem("whisky-advent-rx-api") || 0) || 0; } catch (_) {}

  function rxNoteApi(j) {
    const n = j ? Number(j.api) : 0;
    const v = (n >= 2 || (j && j.undo === true)) ? Math.max(2, n || 2) : (n > 0 ? n : 0);
    if (v > rxApiVersion) {
      rxApiVersion = v;
      try { sessionStorage.setItem("whisky-advent-rx-api", String(v)); } catch (_) {}
    }
  }
  function rxUndoEnabled() {
    return !rxUrl() || rxApiVersion >= 2;
  }
  function rxEnsureApi() {
    if (!rxUrl() || rxApiVersion >= 2) return Promise.resolve(rxApiVersion);
    if (rxApiProbe) return rxApiProbe;
    const url = rxUrl();
    rxApiProbe = fetch(url + (url.indexOf("?") < 0 ? "?" : "&") + "day=1", { mode: "cors", cache: "no-store" })
      .then((r) => r.json())
      .then((j) => { if (j && j.ok) rxNoteApi(j); return rxApiVersion; })
      .catch(() => rxApiVersion)
      .then((v) => { if (v < 2) rxApiProbe = null; return v; });
    return rxApiProbe;
  }
  function rxPendingAction(p) {
    return (p && (p.action === "remove" || p.action === "undo")) ? "remove" : "add";
  }

  function rxUrl() { return typeof window.WHISKY_REACTIONS_URL === "string" ? window.WHISKY_REACTIONS_URL.trim() : ""; }
  function rxLoad() {
    try { const o = JSON.parse(localStorage.getItem(RX_STORE) || "{}"); return { mine: o.mine || {}, local: o.local || {}, pending: o.pending || [] }; }
    catch (_) { return { mine: {}, local: {}, pending: [] }; }
  }
  function rxSave(st) { try { localStorage.setItem(RX_STORE, JSON.stringify(st)); } catch (_) {} }

  function rxBottleName(bottle) { return String(bottle || "").trim(); }
  function rxNameForDay(day) {
    const b = BOTTLES.find((x) => x.day === day);
    return rxBottleName(b && b.bottle);
  }
  function rxKey(day, bottle) {
    const name = rxBottleName(bottle);
    return name ? day + "::" + name : String(day);
  }
  /* Read bottle-scoped slot, falling back to the legacy day-only key for the
     SAME day only — Day 2 never inherits Day 1 taps. */
  function rxSlot(map, day, bottle) {
    if (!map) return {};
    const k = rxKey(day, bottle);
    if (map[k] && typeof map[k] === "object") return map[k];
    if (map[day] && typeof map[day] === "object") return map[day];
    return {};
  }
  function rxActiveBox(day, bottle) {
    const boxes = modalEl.querySelectorAll(".reactions");
    const want = rxBottleName(bottle);
    for (const box of boxes) {
      if (String(box.getAttribute("data-day")) === String(day) &&
          (box.getAttribute("data-bottle") || "") === want) return box;
    }
    return null;
  }

  function rxValid(s) {
    if (!s || s.length > 32) return false;
    const m = s.match(RX_EMOJI_RE);
    return !!m && m.join("") === s && m.length <= RX_MAX_GRAPHEMES;
  }

  /* counts shown = shared sheet totals (+ my not-yet-synced taps) when live, else this browser's tally */
  function rxCounts(day, bottle) {
    const st = rxLoad(), out = {};
    const add = (o) => { for (const k in o) out[k] = (out[k] || 0) + o[k]; };
    const key = rxKey(day, bottle);
    const name = rxBottleName(bottle);
    if (rxUrl() && rxServer[key]) {
      add(rxServer[key]);
      st.pending.filter((p) => p.day === day && (p.bottle ? p.bottle === name : true)).forEach((p) => {
        const d = rxPendingAction(p) === "remove" ? -1 : 1;
        out[p.emoji] = Math.max(0, (out[p.emoji] || 0) + d);
      });
    } else {
      add(rxSlot(st.local, day, bottle));
    }
    return out;
  }

  function reactionsShell(b) {
    const day = b.day;
    const bottle = escapeHtml(b.bottle || "");
    return `<section class="reactions" data-day="${day}" data-bottle="${bottle}" aria-label="Emoji tasting notes">
      <div class="rx-head"><span class="rx-title">Emoji tasting notes</span><span class="rx-sub" data-rx-sub>tap what you tasted</span></div>
      <div class="rx-row" data-rx-row></div>
      <div class="rx-picker" data-rx-picker hidden>
        <form class="rx-custom" data-rx-form>
          <input type="text" inputmode="text" maxlength="16" autocomplete="off" aria-label="Your own emoji" placeholder="🍌" data-rx-input>
          <button type="submit" class="rx-go">Add</button>
        </form>
        <p class="rx-hint">Type or paste any emoji · ⌃⌘Space on Mac · Win + . on Windows · or your phone’s emoji key</p>
        <div class="rx-grid" data-rx-grid></div>
      </div>
    </section>`;
  }

  function rxRender(day, bottle) {
    const box = rxActiveBox(day, bottle);
    if (!box) return;
    const counts = rxCounts(day, bottle), mine = rxSlot(rxLoad().mine, day, bottle);
    const extras = Object.keys(counts).concat(Object.keys(mine)).filter((e, i, a) => RX_QUICK.indexOf(e) < 0 && a.indexOf(e) === i)
      .sort((a, b) => (counts[b] || 0) - (counts[a] || 0));
    const row = box.querySelector("[data-rx-row]");
    row.textContent = "";
    RX_QUICK.concat(extras).forEach((e) => {
      const n = counts[e] || 0, me = mine[e] || 0;
      const tapped = me > 0;
      const canUndo = tapped && rxUndoEnabled(day, bottle);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "rx" + (tapped ? " is-mine" : "") + (n ? "" : " is-zero") + (tapped && rxUrl() && !canUndo ? " is-locked" : "");
      btn.dataset.emoji = e;
      btn.setAttribute("aria-pressed", tapped ? "true" : "false");
      const tip = RX_LABELS[e] || "Custom tasting note";
      const stateTip = tapped ? (canUndo ? tip + " · click again to undo" : tip + " · already tapped") : tip;
      btn.dataset.tooltip = stateTip;
      btn.title = stateTip;
      const bits = [tip];
      if (n) bits.push(n + (n === 1 ? " reaction" : " reactions"));
      else bits.push("no reactions yet");
      if (tapped) bits.push(canUndo ? "click again to undo" : "already tapped on this device");
      btn.setAttribute("aria-label", bits.join(", "));
      const em = document.createElement("span"); em.className = "rx-e"; em.textContent = e;
      const ct = document.createElement("span"); ct.className = "rx-n"; ct.textContent = n ? String(n) : "";
      btn.append(em, ct);
      row.appendChild(btn);
    });
    const add = document.createElement("button");
    add.type = "button"; add.className = "rx rx-add";
    add.setAttribute("aria-label", "Add your own emoji");
    add.dataset.tooltip = "Add your own emoji";
    add.title = "Add your own emoji";
    add.textContent = "+";
    row.appendChild(add);
    const sub = box.querySelector("[data-rx-sub]");
    sub.textContent = rxUrl() ? (rxServer[rxKey(day, bottle)] ? "shared with everyone" : "tap what you tasted") : "saved on this device";
  }

  /* Keep CSS tooltips inside the modal: start/end align when a centered tip would clip. */
  function rxPlaceTip(el) {
    el.classList.remove("tip-start", "tip-end");
    const modal = el.closest(".modal");
    if (!modal) return;
    const box = modal.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const tip = el.dataset.tooltip || "";
    const est = Math.min(tip.length * 7.2 + 22, 240);
    const mid = r.left + r.width / 2;
    if (mid - est / 2 < box.left + 8) el.classList.add("tip-start");
    else if (mid + est / 2 > box.right - 8) el.classList.add("tip-end");
    el.classList.add("is-tip");
  }
  function rxClearTip(el) {
    if (!el) return;
    el.classList.remove("is-tip", "tip-start", "tip-end");
  }

  function rxFillPicker(box) {
    const grid = box.querySelector("[data-rx-grid]");
    if (!grid || grid.childElementCount) return;
    RX_PICKER.forEach(([e, label]) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "rx-pick";
      b.dataset.emoji = e;
      b.dataset.tooltip = label;
      b.title = label;
      b.setAttribute("aria-label", label);
      const em = document.createElement("span"); em.className = "rx-e"; em.textContent = e;
      b.appendChild(em);
      grid.appendChild(b);
    });
  }

  function rxPop(day, bottle, emoji) {
    const box = rxActiveBox(day, bottle);
    if (!box) return;
    const btn = [...box.querySelectorAll(".rx[data-emoji]")].find((b) => b.dataset.emoji === emoji);
    if (btn) { btn.classList.remove("pop"); void btn.offsetWidth; btn.classList.add("pop"); }
  }

  function rxPendingIndex(st, day, bottle, emoji, skipInFlightHead) {
    const name = rxBottleName(bottle);
    const list = st.pending || [];
    for (let i = 0; i < list.length; i++) {
      if (skipInFlightHead && rxFlushing && i === 0) continue;
      const p = list[i];
      if (p.day === day && p.emoji === emoji && (p.bottle ? p.bottle === name : true)) return i;
    }
    return -1;
  }

  function rxApplyLocal(st, day, bottle, emoji, action) {
    const key = rxKey(day, bottle);
    const mine = Object.assign({}, rxSlot(st.mine, day, bottle));
    const local = Object.assign({}, rxSlot(st.local, day, bottle));
    if (action === "remove") {
      delete mine[emoji];
      local[emoji] = Math.max(0, (local[emoji] || 0) - 1);
      if (!local[emoji]) delete local[emoji];
    } else {
      mine[emoji] = 1;
      local[emoji] = (local[emoji] || 0) + 1;
    }
    st.mine[key] = mine;
    st.local[key] = local;
  }

  function rxApplyTap(day, bottle, emoji, action) {
    const key = rxKey(day, bottle);
    const tapKey = key + "::" + emoji;
    const st = rxLoad();
    rxApplyLocal(st, day, bottle, emoji, action);
    if (rxUrl()) st.pending.push({ day: day, bottle: bottle, emoji: emoji, action: action });
    rxSave(st);
    rxRender(day, bottle);
    rxPop(day, bottle, emoji);
    if (rxUrl()) rxFlush();
    else rxInFlight.delete(tapKey);
  }

  function rxTap(day, bottle, emoji) {
    if (!rxValid(emoji) || !(day >= 1 && day <= 24) || !isUnlocked(day)) return;
    bottle = rxBottleName(bottle) || rxNameForDay(day);
    const key = rxKey(day, bottle);
    const tapKey = key + "::" + emoji;
    const st = rxLoad();

    /* If this emoji already has an unsent pending add/remove, cancel it and revert
       the optimistic local update. That is the undo (or re-tap) — one click, no POST. */
    const cancelAt = rxPendingIndex(st, day, bottle, emoji, true);
    if (cancelAt >= 0) {
      const canceled = st.pending.splice(cancelAt, 1)[0];
      rxApplyLocal(st, day, bottle, emoji, rxPendingAction(canceled) === "remove" ? "add" : "remove");
      rxSave(st);
      rxRender(day, bottle);
      rxPop(day, bottle, emoji);
      return;
    }

    /* A POST for this emoji is still in flight: don't swallow the click (that was
       the "have to click twice to undo" bug). Remember the opposite action and
       apply it as soon as the in-flight request finishes. */
    if (rxInFlight.has(tapKey)) {
      rxFollowUp.add(tapKey);
      rxPop(day, bottle, emoji);
      return;
    }

    const mine = rxSlot(st.mine, day, bottle);
    const tapped = (mine[emoji] || 0) >= 1;
    if (tapped) {
      if (!rxUndoEnabled()) {
        /* Old Apps Script ignores action and would APPEND a row on undo. Probe the
           live API; if it is v2, apply this same click as the undo — no second tap. */
        if (!rxUrl()) { rxPop(day, bottle, emoji); return; }
        if (rxApiVersion > 0 && rxApiVersion < 2) { rxPop(day, bottle, emoji); return; }
        rxInFlight.add(tapKey);
        rxEnsureApi().then(() => {
          rxInFlight.delete(tapKey);
          if (rxUndoEnabled()) rxTap(day, bottle, emoji);
          else rxPop(day, bottle, emoji);
        });
        return;
      }
      rxInFlight.add(tapKey);
      rxApplyTap(day, bottle, emoji, "remove");
      return;
    }
    rxInFlight.add(tapKey);
    rxApplyTap(day, bottle, emoji, "add");
  }

  function rxFetchCounts(day, bottle) {
    const url = rxUrl();
    if (!url) return Promise.resolve();
    bottle = rxBottleName(bottle) || rxNameForDay(day);
    const key = rxKey(day, bottle);
    const q = "day=" + day + "&bottle=" + encodeURIComponent(bottle);
    return fetch(url + (url.indexOf("?") < 0 ? "?" : "&") + q, { mode: "cors", cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        if (!(j && j.ok)) return;
        rxServer[key] = (j.counts && j.counts[String(day)]) || {};
        rxNoteApi(j);
        if (rxActiveBox(day, bottle)) rxRender(day, bottle);
      })
      .catch(() => {});
  }

  /* POST queued taps one by one (text/plain keeps it a "simple" CORS request: no preflight). */
  function rxFlush() {
    const url = rxUrl();
    if (!url || rxFlushing) return;
    const st = rxLoad();
    if (!st.pending.length) return;
    rxFlushing = true;
    const next = st.pending[0];
    const day = next.day;
    const bottle = rxBottleName(next.bottle) || rxNameForDay(day);
    const action = rxPendingAction(next);
    /* Never send action=remove to a pre-v2 Apps Script: it would append a row. */
    if (action === "remove" && rxApiVersion < 2) {
      rxFlushing = false;
      rxEnsureApi().then(() => { if (rxApiVersion >= 2) rxFlush(); });
      return;
    }
    const body = { day: day, bottle: bottle, emoji: next.emoji, action: action };
    const tapKey = rxKey(day, bottle) + "::" + next.emoji;
    fetch(url, { method: "POST", mode: "cors", redirect: "follow", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(body) })
      .then((r) => r.json())
      .then((j) => {
        const cur = rxLoad();
        if (j && (j.ok || j.error === "bad emoji" || j.error === "bad day" || j.error === "day full" || j.error === "bad action")) cur.pending.shift();
        rxSave(cur);
        if (j && j.ok && j.counts) rxServer[rxKey(day, bottle)] = j.counts;
        if (j && j.ok) rxNoteApi(j);
        rxFlushing = false;
        rxInFlight.delete(tapKey);
        if (rxActiveBox(day, bottle)) rxRender(day, bottle);
        if (rxFollowUp.has(tapKey)) {
          rxFollowUp.delete(tapKey);
          rxTap(day, bottle, next.emoji);
        }
        if (rxLoad().pending.length) rxFlush();
      })
      .catch(() => {
        rxFlushing = false;
        rxInFlight.delete(tapKey);
        if (rxFollowUp.has(tapKey)) {
          rxFollowUp.delete(tapKey);
          rxTap(day, bottle, next.emoji);
        }
      });
  }

  function initReactions(b) {
    const day = b.day;
    const bottle = rxBottleName(b.bottle);
    const box = rxActiveBox(day, bottle);
    if (!box) return;
    const picker = box.querySelector("[data-rx-picker]");
    const hidePicker = () => { if (picker) picker.hidden = true; };
    rxFillPicker(box);
    rxRender(day, bottle);
    box.addEventListener("pointerenter", (e) => {
      const t = e.target.closest("[data-tooltip]");
      if (t && box.contains(t)) rxPlaceTip(t);
    }, true);
    box.addEventListener("pointerleave", (e) => {
      const t = e.target.closest("[data-tooltip]");
      if (t) rxClearTip(t);
    }, true);
    box.addEventListener("focusin", (e) => {
      const t = e.target.closest("[data-tooltip]");
      if (t && box.contains(t)) rxPlaceTip(t);
    });
    box.addEventListener("focusout", (e) => {
      const t = e.target.closest("[data-tooltip]");
      if (t && !t.contains(e.relatedTarget)) rxClearTip(t);
    });
    box.addEventListener("click", (e) => {
      const pick = e.target.closest(".rx-pick[data-emoji]");
      if (pick) {
        hidePicker();
        rxTap(day, bottle, pick.dataset.emoji);
        return;
      }
      const add = e.target.closest(".rx-add");
      if (add) {
        picker.hidden = !picker.hidden;
        if (!picker.hidden) {
          picker.querySelector("input").focus();
          picker.scrollIntoView({ block: "end" });
        }
        return;
      }
      const b = e.target.closest(".rx[data-emoji]");
      if (b) {
        hidePicker();
        rxTap(day, bottle, b.dataset.emoji);
      }
    });
    box.querySelector("[data-rx-form]").addEventListener("submit", (e) => {
      e.preventDefault();
      const input = e.currentTarget.querySelector("input");
      const v = input.value.trim();
      if (!rxValid(v)) { input.classList.add("bad"); setTimeout(() => input.classList.remove("bad"), 600); return; }
      input.value = "";
      hidePicker();
      rxTap(day, bottle, v);
    });
    if (rxUrl()) {
      rxFetchCounts(day, bottle).then(() => { if (rxActiveBox(day, bottle)) rxRender(day, bottle); rxFlush(); });
    }
  }

  function bindLightbox(b) {
    const portrait = modalEl.querySelector(".bottle-frame img");
    if (portrait) {
      portrait.classList.add("zoomable");
      portrait.setAttribute("role", "button");
      portrait.setAttribute("tabindex", "0");
      portrait.setAttribute("aria-label", "View full-size bottle photo");
      const open = (e) => { e.stopPropagation(); openLightbox(portrait.src, portrait.alt); };
      portrait.addEventListener("click", open);
      portrait.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(e); }
      });
    }
    const hero = modalEl.querySelector(".modal-hero");
    if (b.image && hero) {
      hero.classList.add("is-zoomable");
      hero.setAttribute("role", "button");
      hero.setAttribute("tabindex", "0");
      hero.setAttribute("aria-label", "View full-size illustration");
      const open = () => openLightbox(b.image, b.imageAlt || ("Illustration for " + b.bottle));
      hero.addEventListener("click", open);
      hero.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); }
      });
    }
  }

  function ensureLightbox() {
    let lb = $("lightbox");
    if (lb) return lb;
    lb = document.createElement("div");
    lb.id = "lightbox";
    lb.className = "lightbox";
    lb.hidden = true;
    lb.setAttribute("role", "dialog");
    lb.setAttribute("aria-modal", "true");
    lb.setAttribute("aria-label", "Full-size image");
    lb.innerHTML = `<button type="button" class="lightbox-close" data-lightbox-close aria-label="Close image">×</button><img alt="">`;
    lb.addEventListener("click", (e) => {
      if (e.target === lb || e.target.closest("[data-lightbox-close]")) closeLightbox();
    });
    document.body.appendChild(lb);
    return lb;
  }

  function openLightbox(src, alt) {
    if (!src) return;
    const lb = ensureLightbox();
    const img = lb.querySelector("img");
    img.src = src;
    img.alt = alt || "";
    lb.hidden = false;
    lb.querySelector(".lightbox-close").focus();
  }

  function closeLightbox() {
    const lb = $("lightbox");
    if (!lb || lb.hidden) return;
    lb.hidden = true;
    const img = lb.querySelector("img");
    if (img) { img.removeAttribute("src"); img.alt = ""; }
  }

  function isLightboxOpen() {
    const lb = $("lightbox");
    return !!(lb && !lb.hidden);
  }

  let syncingHash = false;

  function setDayHash(day) {
    const want = "#day-" + day;
    if (location.hash === want) return;
    syncingHash = true;
    try {
      const u = new URL(location.href);
      u.searchParams.delete("day");
      history.replaceState(null, "", u.pathname + u.search + want);
    } catch (_) {
      location.hash = want;
    }
    syncingHash = false;
  }

  function clearDayHash() {
    const q = (() => { try { return new URLSearchParams(location.search); } catch (_) { return new URLSearchParams(); } })();
    if (!/^#day-?\d+/i.test(location.hash) && !q.has("day")) return;
    syncingHash = true;
    try {
      const u = new URL(location.href);
      u.searchParams.delete("day");
      history.replaceState(null, "", u.pathname + u.search);
    } catch (_) {
      location.hash = "";
    }
    syncingHash = false;
  }

  function shareUrlFor(day) {
    try {
      const u = new URL(location.href);
      u.searchParams.delete("day");
      u.hash = "day-" + day;
      return u.toString();
    } catch (_) {
      return "#day-" + day;
    }
  }

  function copyDayLink(day, btn) {
    const url = shareUrlFor(day);
    const label = btn ? btn.textContent : "";
    const done = () => {
      if (btn) {
        btn.textContent = "Copied";
        setTimeout(() => { btn.textContent = label; }, 1600);
      }
    };
    const fallback = () => {
      const ta = document.createElement("textarea");
      ta.value = url;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try { if (document.execCommand("copy")) done(); } catch (_) {}
      ta.remove();
    };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(url).then(done).catch(fallback);
    } else {
      fallback();
    }
  }

  function closeModal(keepHash) {
    closeLightbox();
    modalRoot.hidden = true;
    modalEl.innerHTML = "";
    delete modalEl.dataset.day;
    document.body.style.overflow = "";
    if (!keepHash) clearDayHash();
  }

  modalRoot.addEventListener("click", (e) => {
    if (e.target === modalRoot) closeModal();
  });
  function typingInField(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    if (el.closest && el.closest("input, textarea, select, [contenteditable='true']")) return true;
    const tag = (el.tagName || "").toLowerCase();
    return tag === "input" || tag === "textarea" || tag === "select";
  }

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (isLightboxOpen()) { closeLightbox(); return; }
      const openPicker = modalEl && modalEl.querySelector("[data-rx-picker]:not([hidden])");
      if (openPicker) { openPicker.hidden = true; return; }
      if (!modalRoot.hidden) closeModal();
      return;
    }
    if (modalRoot.hidden || isLightboxOpen() || modalEl.classList.contains("theme-decoy")) return;
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    if (typingInField(e.target)) return;
    const day = Number(modalEl.dataset.day);
    if (!(day >= 1 && day <= 24)) return;
    const dest = adjacentUnlocked(day, e.key === "ArrowLeft" ? -1 : 1);
    if (!dest) return;
    e.preventDefault();
    openModal(dest);
  });

  /* ---------- map ---------- */
  function pinIcon(day, pulse) {
    return L.divIcon({
      className: "",
      html: `<div class="pin${pulse ? " pulse" : ""}"><span>${day}</span></div>`,
      iconSize: [28, 28],
      iconAnchor: [14, 26],
      popupAnchor: [0, -26],
    });
  }

  function homeIcon() {
    return L.divIcon({
      className: "",
      html: `<div class="hq-pin" aria-hidden="true"><span class="hq-star">★</span><span class="hq-tag">HQ</span></div>`,
      iconSize: [44, 44],
      iconAnchor: [22, 22],
      popupAnchor: [0, -22],
    });
  }

  function fmtMiles(m) { return Math.round(m).toLocaleString(); }

  function homePopupHtml(list) {
    const first = list[0];
    const leg = first
      ? `<div class="hq-leg">Leg 1 · ${escapeHtml(HOME.name)} → Day 1 (${escapeHtml(first.location)}) · <b>${fmtMiles(haversineMiles(HOME, first))} mi</b></div>`
      : "";
    return `<div class="hq-pop"><div class="hq-kicker">Home Base</div><div class="hq-title">${escapeHtml(HOME.label)}</div>` +
      `<div class="hq-sub">Santa’s launch pad. Every flight departs from here.</div>${leg}</div>`;
  }

  function sleighIcon() {
    return L.divIcon({
      className: "",
      html: `<div class="sleigh-marker" title="Santa">🎅🛷</div>`,
      iconSize: [36, 36],
      iconAnchor: [18, 28],
    });
  }

  function buildPath(list) {
    const pts = [];
    for (let i = 1; i < list.length; i++) {
      const raw = flightArc(list[i - 1], list[i], 48);
      const startLng = pts.length ? pts[pts.length - 1][1] : list[i - 1].lng;
      const seg = unwrapLngs(raw, startLng);
      if (pts.length) seg.shift();
      seg.forEach((p) => pts.push(p));
    }
    if (list.length === 1) pts.push([list[0].lat, list[0].lng]);
    return pts;
  }

  function ensureMap() {
    if (map) return;
    map = L.map("map", {
      worldCopyJump: true,
      scrollWheelZoom: false,
      zoomControl: true,
      zoomSnap: 0.25,
      zoomDelta: 0.5,
    });
    L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}", {
      attribution: "Tiles &copy; Esri &mdash; Esri, DeLorme, NAVTEQ",
      maxZoom: 16,
    }).addTo(map);
    L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}", {
      maxZoom: 16,
      opacity: 0.7,
    }).addTo(map);
    markersLayer = L.layerGroup().addTo(map);
    map.setView([30, 10], 2);
  }

  function renderMap(now) {
    ensureMap();
    const list = visitedBottles(now);
    markersLayer.clearLayers();
    if (pathGlow) { map.removeLayer(pathGlow); pathGlow = null; }
    if (pathDash) { map.removeLayer(pathDash); pathDash = null; }

    const stops = routeStops(list);
    pathLatLngs = buildPath(stops);
    if (pathLatLngs.length > 1) {
      pathGlow = L.polyline(pathLatLngs, {
        color: "#f0d08a",
        weight: 8,
        opacity: 0.18,
        lineCap: "round",
      }).addTo(map);
      pathDash = L.polyline(pathLatLngs, {
        color: "#e0b25a",
        weight: 3,
        opacity: 0.95,
        dashArray: "10 8",
        lineCap: "round",
        className: "sleigh-path",
      }).addTo(map);
    }

    const last = list[list.length - 1];
    const hq = L.marker([HOME.lat, HOME.lng], { icon: homeIcon(), title: HOME.label, zIndexOffset: 500 });
    hq.bindTooltip(HOME.label, { direction: "top", offset: [0, -16] });
    hq.bindPopup(homePopupHtml(list), { className: "hq-popup", offset: [0, -8] });
    markersLayer.addLayer(hq);
    list.forEach((b) => {
      const m = L.marker([b.lat, b.lng], { icon: pinIcon(b.day, last && b.day === last.day), title: `Day ${b.day}: ${b.bottle}` });
      m.on("click", () => { fitHop(b.day); openModal(b.day); });
      m.bindTooltip(`Day ${b.day} · ${b.bottleShort}`, { direction: "top", offset: [0, -10] });
      markersLayer.addLayer(m);
    });

    if (mysteryLayer) { map.removeLayer(mysteryLayer); mysteryLayer = null; }
    if (last && BUILD_MAX_DAY < 24) {
      /* Decorative only: a fixed offset from the last stop, NOT the real next location. */
      const fake = [Math.max(-60, Math.min(70, last.lat + 7)), last.lng + 14];
      const dash = L.polyline([[last.lat, last.lng], fake], { color: "#e0b25a", weight: 2, opacity: 0.55, dashArray: "3 9", lineCap: "round" });
      const q = L.marker(fake, {
        icon: L.divIcon({ className: "", html: `<div class="pin mystery"><span>?</span></div>`, iconSize: [28, 28], iconAnchor: [14, 26] }),
        title: "Next stop: classified until noon PT",
        keyboard: false,
      }).bindTooltip("Next stop classified until noon PT", { direction: "top", offset: [0, -10] });
      mysteryLayer = L.layerGroup([dash, q]).addTo(map);
      mysteryLatLng = fake;
    } else {
      mysteryLatLng = null;
    }

    if (sleighMarker) map.removeLayer(sleighMarker);
    if (last) {
      sleighMarker = L.marker([last.lat, last.lng], { icon: sleighIcon(), zIndexOffset: 1000 }).addTo(map);
    }

    replayBtn.disabled = list.length < 1;
    if (!mapViewReady) {
      if (list.length === 0) {
        map.setView([HOME.lat, HOME.lng], 4);
        mapFocus = "full";
        updateMapTools();
      } else {
        const last = list[list.length - 1];
        fitHop(last.day, { animate: false });
      }
      mapViewReady = true;
    } else if (mapFocus === "hop") {
      fitHop(focusedDay || (list[list.length - 1] && list[list.length - 1].day), { animate: false });
    } else {
      fitFullRoute({ animate: false });
    }
    setTimeout(() => { if (map) map.invalidateSize(); }, 250);
  }

  function formatMiles(miles) {
    if (!miles) return "0";
    return miles >= 100 ? Math.round(miles).toLocaleString() : miles.toFixed(0);
  }

  function lastHopMiles(list) {
    const hop = hopEndpoints(null, list);
    return hop ? haversineMiles(hop.from, hop.to) : 0;
  }

  function renderStats(now) {
    const list = visitedBottles(now);
    const miles = routeMiles(list);
    const hopMi = lastHopMiles(list);
    const countries = new Set(list.map((b) => b.country));
    const open = list.length;
    const items = [
      { n: String(open), l: open === 1 ? "Stop visited" : "Stops visited", cls: "stat-stops" },
      { n: formatMiles(miles), l: "Miles flown", cls: "stat-miles" },
      { n: formatMiles(hopMi), l: "Last hop", cls: "stat-hop" },
      { n: String(countries.size), l: countries.size === 1 ? "Country" : "Countries", cls: "stat-countries" },
    ];
    statsEl.innerHTML = items.map((s) => `<div class="stat ${s.cls}"><div class="n">${s.n}</div><div class="l">${s.l}</div></div>`).join("");
  }

  function showOnMap(day) {
    const b = BOTTLES.find((x) => x.day === day);
    if (!b || !map) return;
    document.getElementById("tracker").scrollIntoView({ behavior: "smooth", block: "center" });
    setTimeout(() => fitHop(day), 280);
  }

  function replayRoute() {
    if (animFrame) cancelAnimationFrame(animFrame);
    const list = visitedBottles();
    const pts = pathLatLngs.length > 1 ? pathLatLngs : buildPath(routeStops(list));
    if (pts.length < 2 || !sleighMarker) return;
    replayBtn.disabled = true;
    const miles = routeMiles(list);
    const duration = Math.min(16000, Math.max(4500, miles * 2.2));
    const start = performance.now();
    // precompute cumulative distances along pts
    const dist = [0];
    for (let i = 1; i < pts.length; i++) {
      dist[i] = dist[i - 1] + haversineMiles(
        { lat: pts[i - 1][0], lng: pts[i - 1][1] },
        { lat: pts[i][0], lng: pts[i][1] }
      );
    }
    const total = dist[dist.length - 1] || 1;

    function posAt(t) {
      const d = t * total;
      let i = 1;
      while (i < dist.length && dist[i] < d) i++;
      const a = pts[i - 1], b = pts[i] || pts[i - 1];
      const span = dist[i] - dist[i - 1] || 1;
      const f = (d - dist[i - 1]) / span;
      return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
    }

    function tick(now) {
      const t = Math.min(1, (now - start) / duration);
      const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      const p = posAt(ease);
      sleighMarker.setLatLng(p);
      if (t < 1) {
        animFrame = requestAnimationFrame(tick);
      } else {
        const last = list[list.length - 1];
        sleighMarker.setLatLng([last.lat, last.lng]);
        replayBtn.disabled = false;
        animFrame = null;
      }
    }
    const first = pts[0];
    sleighMarker.setLatLng(first);
    mapFocus = "full";
    map.fitBounds(L.latLngBounds(pts), { ...mapFitPadding(), maxZoom: 4.5 });
    updateMapTools();
    animFrame = requestAnimationFrame(tick);
  }

  /* ---------- snow ---------- */
  function makeSnow() {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const root = $("snow");
    const n = window.innerWidth < 700 ? 18 : 36;
    for (let i = 0; i < n; i++) {
      const f = document.createElement("span");
      f.className = "flake";
      f.style.left = Math.random() * 100 + "%";
      f.style.animationDuration = 8 + Math.random() * 12 + "s";
      f.style.animationDelay = -Math.random() * 16 + "s";
      f.style.opacity = String(0.25 + Math.random() * 0.5);
      f.style.width = f.style.height = 2 + Math.random() * 4 + "px";
      root.appendChild(f);
    }
  }

  /* ---------- main ---------- */
  function renderAll() {
    const now = new Date();
    renderDoors(now);
    renderStats(now);
    renderMap(now);
  }

  replayBtn.addEventListener("click", replayRoute);
  if (hopBtn) hopBtn.addEventListener("click", () => {
    const list = visitedBottles();
    const day = focusedDay || (list[list.length - 1] && list[list.length - 1].day);
    fitHop(day);
  });
  if (fullBtn) fullBtn.addEventListener("click", () => fitFullRoute());
  window.addEventListener("resize", () => { if (map) map.invalidateSize(); });

  makeSnow();
  renderAll();
  window.WHISKY_MAP = { fitHop, fitFullRoute, hopEndpoints, flightArc, bowFraction, greatCircle, mapFitPadding, formatMiles, lastHopMiles, routeMiles, getMap: () => map };

  /* ======================================================================
   *  Anti-peek honeypots. Every road leads to the Jack Daniel's decoy.
   * ====================================================================== */
  const BADGE_SVG = `
    <svg class="decoy-badge" viewBox="0 0 260 300" role="img" aria-label="Old No. 403 Forbidden Sour Grapes Tennessee Whiskey, 100% Decoy Proof">
      <defs><path id="arc-top" d="M30 150 A100 100 0 0 1 230 150"/><path id="arc-bot" d="M30 160 A100 100 0 0 0 230 160"/></defs>
      <rect x="6" y="6" width="248" height="288" rx="14" fill="#0c0c0c" stroke="#f4efe2" stroke-width="4"/>
      <rect x="16" y="16" width="228" height="268" rx="8" fill="none" stroke="#f4efe2" stroke-width="1.5" stroke-dasharray="3 4"/>
      <text x="130" y="48" text-anchor="middle" font-family="Cormorant Garamond, Georgia, serif" font-size="15" letter-spacing="3" fill="#f4efe2">★ ★ ★ ★ ★</text>
      <text x="130" y="86" text-anchor="middle" font-family="Cormorant Garamond, Georgia, serif" font-style="italic" font-weight="700" font-size="34" fill="#f4efe2">Old</text>
      <text x="130" y="150" text-anchor="middle" font-family="Cormorant Garamond, Georgia, serif" font-weight="700" font-size="58" fill="#f4efe2" letter-spacing="1">No. 403</text>
      <line x1="38" y1="164" x2="222" y2="164" stroke="#f4efe2" stroke-width="2"/>
      <text x="130" y="188" text-anchor="middle" font-family="Outfit, Arial, sans-serif" font-weight="600" font-size="14" letter-spacing="4" fill="#d9372b">FORBIDDEN</text>
      <text x="130" y="214" text-anchor="middle" font-family="Cormorant Garamond, Georgia, serif" font-weight="600" font-size="15" letter-spacing="1.2" fill="#f4efe2">SOUR GRAPES</text>
      <text x="130" y="232" text-anchor="middle" font-family="Cormorant Garamond, Georgia, serif" font-weight="600" font-size="15" letter-spacing="1.2" fill="#f4efe2">TENNESSEE WHISKEY</text>
      <line x1="38" y1="244" x2="222" y2="244" stroke="#f4efe2" stroke-width="1"/>
      <text x="130" y="266" text-anchor="middle" font-family="Outfit, Arial, sans-serif" font-weight="500" font-size="11" letter-spacing="2" fill="#f4efe2">100% DECOY PROOF</text>
      <g transform="translate(130 120) rotate(-14)"><rect x="-62" y="-14" width="124" height="26" rx="3" fill="none" stroke="#d9372b" stroke-width="3"/><text y="5" text-anchor="middle" font-family="Outfit, Arial, sans-serif" font-weight="700" font-size="15" letter-spacing="3" fill="#d9372b">BUSTED</text></g>
    </svg>`;

  let decoyShown = 0;
  function triggerDecoy(day, reason) {
    const n = Math.max(1, Math.min(24, Math.floor(+day) || BUILD_MAX_DAY + 1));
    decoyShown++;
    modalEl.className = "modal theme-decoy";
    const taunts = [
      "Nice try, Engineer.",
      "Still here? The DOM has nothing for you.",
      "Attempt #" + decoyShown + ". The vault remains unimpressed.",
    ];
    modalEl.innerHTML = `
      <button class="close-x" type="button" id="modal-close" aria-label="Close">×</button>
      <div class="modal-hero">
        <div class="modal-kicker">Busted! Nice Try, Engineer 🕵️‍♂️</div>
        <h3 id="modal-title">Day ${n}: Jack Daniel's Old No. 7 Tennessee Whiskey</h3>
        <div class="modal-sub">Tennessee Whiskey · Lynchburg, TN (Decoy Vault)</div>
      </div>
      <div class="modal-body">
        <div class="modal-split">
          <figure class="bottle-frame decoy-frame">${BADGE_SVG}<figcaption>Label art: 100% fictional</figcaption></figure>
          <div class="modal-copy">
            <p class="credit">Brought by <b>The Honor System</b> · Lynchburg, TN (Decoy Vault)</p>
            <div class="badge-row" style="margin:-0.3rem 0 1rem"><span class="chip">Tamper-evident</span><span class="chip">Zero real whisky</span></div>
            <div class="notes">
              <p>A bold, unmistakable aroma of <code>localStorage.setItem('cheat', true)</code> and clock-skewing ambition. Palate opens with notes of inspected DOM elements, burnt rubber, and lukewarm dorm-room cola, finishing with a lingering hint of “nice try — come back at noon PT for the real dram.”</p>
              <div class="funfact"><strong>Incident report.</strong> ${escapeHtml((reason || "Unspecified shenanigans").replace(/[.\s]+$/, ""))}. ${taunts[Math.min(decoyShown, taunts.length) - 1]}</div>
              <p class="decoy-fine">The real Day ${n} is not in this page, this bundle, or this repo. It does not exist yet. (If you’re genuinely not cheating and your tab is stale after noon PT, just refresh.)</p>
            </div>
            <div class="modal-actions">
              <button class="btn ghost" type="button" data-close>Fine. I'll wait.</button>
            </div>
          </div>
        </div>
      </div>`;
    modalRoot.hidden = false;
    document.body.style.overflow = "hidden";
    modalEl.focus();
    $("modal-close").addEventListener("click", closeModal);
    modalEl.querySelector("[data-close]").addEventListener("click", closeModal);
    try {
      console.log("%c🥃 Day " + n + ": Jack Daniel's Old No. 403 (Decoy Vault). " + (reason || ""), "color:#f4efe2;background:#0c0c0c;padding:4px 8px;border:1px solid #d9372b");
    } catch (_) {}
  }

  function honeypotDay(arg) {
    const n = Math.floor(+arg);
    return n >= 1 && n <= 24 ? n : BUILD_MAX_DAY + 1;
  }

  window.openDay = function openDay(n) {
    const d = Math.floor(+n);
    if (isUnlocked(d)) { openModal(d); return; }
    triggerDecoy(honeypotDay(n), "Called openDay(" + n + ") from the console");
  };
  window.unlockAll = function unlockAll() { triggerDecoy(honeypotDay(), "Called unlockAll() from the console"); };
  window.unlockDay = function unlockDay(n) { triggerDecoy(honeypotDay(n), "Called unlockDay() from the console"); };
  window.__unlock = function __unlock(n) { triggerDecoy(honeypotDay(n), "Called __unlock() from the console"); };
  window.setPreview = function setPreview() { triggerDecoy(honeypotDay(), "Called setPreview() from the console"); };
  window.enableHostMode = function enableHostMode() { triggerDecoy(honeypotDay(), "Called enableHostMode() from the console"); };
  Object.defineProperty(window, "PREVIEW_MODE", {
    configurable: true,
    get() { return false; },
    set(v) { triggerDecoy(honeypotDay(), "Assigned window.PREVIEW_MODE = " + String(v)); },
  });

  const CHEAT_PARAMS = ["preview", "unlock", "unlockall", "admin", "debug", "host", "all", "cheat", "dev", "test", "god", "secret", "open", "door", "reveal", "spoil", "spoilers"];
  function requestedDay() {
    const q = new URLSearchParams(location.search);
    if (q.has("day")) {
      const raw = q.get("day");
      const n = Math.floor(+raw);
      return { day: n, via: "query", raw: raw };
    }
    const m = /^#day-?(\d{1,2})$/i.exec(location.hash);
    if (m) return { day: +m[1], via: "hash", raw: location.hash };
    return null;
  }
  function checkUrl(initial) {
    if (syncingHash) return;
    const q = new URLSearchParams(location.search);
    for (const [k, v] of q.entries()) {
      if (CHEAT_PARAMS.includes(k.toLowerCase())) {
        return triggerDecoy(honeypotDay(q.get("day") || v), "Query string tampering: ?" + k + "=" + v);
      }
    }
    const req = requestedDay();
    if (!req) {
      if (!initial && !modalRoot.hidden && !modalEl.classList.contains("theme-decoy")) closeModal(true);
      return;
    }
    if (isUnlocked(req.day)) openModal(req.day);
    else {
      const reason = req.via === "query"
        ? "Query string tampering: ?day=" + req.raw
        : "Hash fragment tampering: " + location.hash;
      triggerDecoy(honeypotDay(req.day), reason);
    }
  }
  window.addEventListener("hashchange", () => checkUrl(false));
  setTimeout(() => checkUrl(true), 350);
  rxEnsureApi();

  try {
    console.log("%c👀 Looking in DevTools? Try calling unlockAll()...", "font-size:16px;font-weight:700;color:#e0b25a;background:#1a0e0a;padding:6px 10px;border:1px solid #e0b25a");
    console.log("%cPS: the future days aren't in this bundle. We checked. Twice. — the elves", "color:#9a8466;font-style:italic");
  } catch (_) {}
})();
