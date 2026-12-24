// tvglobal — data loading, normalising and indexing.

const BASE = "./data/";

async function fetchJson(name) {
  const r = await fetch(BASE + name, { cache: "no-cache" });
  if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`);
  return r.json();
}

export const store = {
  meta: null,
  countries: [], // [{code,name,flag,lat,lng,tz,extent}]
  countryByCode: new Map(),
  geo: null,
  catalog: { tv: [], radio: [], cam: [] },
  byKey: new Map(),
  byCountry: { tv: new Map(), radio: new Map(), cam: new Map() },
  featuredOrder: new Map(),
  cats: { tv: [], radio: [], cam: [] },
  catCount: { tv: new Map(), radio: new Map(), cam: new Map() },
  liveProbe: null,
};

function stripCountry(c, geoMap, tzMap) {
  let lat = null, lng = null, extent = 12;
  const g = geoMap[c.code];
  if (g) {
    lat = g.c[0];
    lng = g.c[1];
    if (g.p && g.p.length) {
      let minx = 9999, maxx = -9999, miny = 9999, maxy = -9999;
      for (const ring of g.p) {
        for (let i = 0; i < ring.length; i += 2) {
          const x = ring[i] / 10, y = ring[i + 1] / 10;
          if (x < minx) minx = x;
          if (x > maxx) maxx = x;
          if (y < miny) miny = y;
          if (y > maxy) maxy = y;
        }
      }
      const dLat = maxy - miny;
      const dLng = (maxx - minx) * Math.cos((lat * Math.PI) / 180);
      extent = Math.max(dLat, dLng);
    } else {
      extent = 3;
    }
  }
  const parts = String(tzMap[c.code] || "").split("/");
  const tzCity = parts.length > 1 ? parts[parts.length - 1].replace(/_/g, " ") : "";
  return {
    code: c.code,
    name: c.name,
    flag: c.flag || "",
    lat,
    lng,
    tz: tzMap[c.code] || null,
    tzCity,
    extent,
  };
}

export async function loadAll() {
  const [meta, tv, radio, webcams, countries, geo, tzMap] = await Promise.all([
    fetchJson("meta.json"),
    fetchJson("tv.json"),
    fetchJson("radio.json"),
    fetchJson("webcams.json"),
    fetchJson("countries.json"),
    fetchJson("geo.json"),
    fetchJson("timezones.json").catch(() => ({})),
  ]);
  store.meta = meta;
  store.geo = geo;
  store.liveProbe = tv.liveProbe || null;

  store.countries = countries.map((c) => stripCountry(c, geo.countries, tzMap));
  store.countryByCode = new Map(store.countries.map((c) => [c.code, c]));

  // ---- TV ----
  // row: [id, name, country, cats, logo, streams[[url, quality, labels, live]], flags]
  tv.featured.forEach((id, i) => store.featuredOrder.set(id, i));
  store.catalog.tv = tv.channels.map((r) => {
    const [id, name, country, cats, logo, streams, flags] = r;
    const mapped = (streams || []).map(([url, quality, labels, live]) => {
      const lab = labels || "";
      const isLive = live === 0 || lab.includes("dead") ? false : true;
      return { url, quality: quality || "", geo: lab.includes("geo"), part: lab.includes("part"), live: isLive };
    });
    const item = {
      key: "tv:" + id,
      mode: "tv",
      id,
      name,
      country,
      cats: cats && cats.length ? cats : ["general"],
      logo: logo || "",
      streams: mapped,
      liveStreams: mapped.filter((s) => s.live),
      flags: flags || 0,
      top: store.featuredOrder.has(id),
      order: store.featuredOrder.has(id) ? store.featuredOrder.get(id) : 999,
      geo: !!(flags & 1),
      part: !!(flags & 2),
      live: mapped.some((s) => s.live),
    };
    item.hay = (item.name + " " + item.id + " " + item.cats.join(" ")).toLowerCase();
    return item;
  });

  // ---- Radio ----
  // row: [id, name, country, cats, url, favicon, codec, bitrate, hls, lang, votes, live?]
  store.catalog.radio = radio.stations.map((r) => {
    const [id, name, country, cats, url, favicon, codec, bitrate, hls, lang, votes, live] = r;
    const isLive = live !== 0;
    const item = {
      key: "radio:" + id,
      mode: "radio",
      id,
      name,
      country,
      cats: cats && cats.length ? cats : ["mixed"],
      streams: [{ url, quality: bitrate ? bitrate + " kbps" : codec || "", geo: false, part: false, live: isLive }],
      favicon: favicon || "",
      codec: codec || "",
      bitrate: bitrate || 0,
      hls: !!hls,
      lang: lang || "",
      votes: votes || 0,
      geo: false,
      part: false,
      top: false,
      order: 999,
      live: isLive,
    };
    item.hay = (item.name + " " + item.cats.join(" ")).toLowerCase();
    return item;
  });

  // ---- Webcams ----
  store.catalog.cam = webcams.cams.map((c) => {
    const item = {
      key: "cam:" + c.id,
      mode: "cam",
      id: c.id,
      name: c.n,
      country: c.c,
      cats: c.g && c.g.length ? c.g : ["city"],
      city: c.city || "",
      by: c.by || "",
      yt: c.yt,
      streams: [{ url: "https://www.youtube.com/watch?v=" + c.yt, quality: "YouTube Live", geo: false, part: false, live: true }],
      live: true,
      geo: false,
      part: false,
      top: false,
      order: 999,
    };
    item.hay = (item.name + " " + item.city + " " + item.by + " " + item.cats.join(" ")).toLowerCase();
    return item;
  });

  // ---- indexes ----
  for (const mode of ["tv", "radio", "cam"]) {
    const list = store.catalog[mode];
    const byCountry = store.byCountry[mode];
    const catCount = store.catCount[mode];
    if (mode === "tv") {
      const src = new Map(tv.categories.map((c) => [c.id, c.count]));
      src.set("top", tv.featured.length);
      store.cats.tv = ["all", "top", ...tv.categories.filter((c) => c.id !== "xxx").map((c) => c.id)];
      for (const [k, v] of src) catCount.set(k, v);
    } else if (mode === "radio") {
      store.cats.radio = ["all", ...radio.categories.map((c) => c.id)];
      for (const c of radio.categories) catCount.set(c.id, c.count);
    } else {
      const cc = new Map();
      for (const it of list) for (const g of it.cats) cc.set(g, (cc.get(g) || 0) + 1);
      const order = ["city", "landmark", "nature", "wildlife", "ocean", "beach", "mountain", "weather", "volcano", "space", "transport"];
      store.cats.cam = ["all", ...order.filter((id) => cc.has(id))];
      for (const [k, v] of cc) catCount.set(k, v);
    }
    for (const it of list) {
      store.byKey.set(it.key, it);
      let arr = byCountry.get(it.country);
      if (!arr) {
        arr = [];
        byCountry.set(it.country, arr);
      }
      arr.push(it);
    }
    list.forEach((it, i) => (it.idx = i));
  }
  return store;
}

// ---- filtering helpers ----

export function passesLive(item, verifiedOnly) {
  if (!verifiedOnly) return true;
  if (item.mode !== "tv") return true;
  return !!item.live;
}

export function matchesCategory(item, category) {
  if (!category || category === "all") return true;
  if (category === "top") return !!item.top;
  return item.cats.includes(category);
}

export function listFor(mode, { country = null, category = "all", query = "", verifiedOnly = false } = {}) {
  const list = store.catalog[mode];
  const q = query.trim().toLowerCase();
  if (q) {
    const terms = q.split(/\s+/).filter(Boolean);
    const out = [];
    for (const it of list) {
      if (!passesLive(it, verifiedOnly)) continue;
      if (country && it.country !== country) continue;
      let ok = true;
      for (const term of terms) {
        const cc = store.countryByCode.get(it.country);
        const inCountry = cc && cc.name.toLowerCase().includes(term);
        if (!it.hay.includes(term) && !inCountry) {
          ok = false;
          break;
        }
      }
      if (ok) out.push(it);
      if (out.length >= 400) break;
    }
    if (category === "top") return out.filter((x) => x.top).sort((a, b) => a.order - b.order);
    return out;
  }
  if (country) {
    let arr = store.byCountry[mode].get(country) || [];
    if (verifiedOnly) arr = arr.filter((it) => passesLive(it, true));
    if (category && category !== "all") arr = arr.filter((it) => matchesCategory(it, category));
    return arr;
  }
  if (category === "top") {
    return list.filter((it) => it.top && passesLive(it, verifiedOnly)).sort((a, b) => a.order - b.order);
  }
  if (category && category !== "all") return list.filter((it) => matchesCategory(it, category) && passesLive(it, verifiedOnly));
  return verifiedOnly ? list.filter((it) => passesLive(it, true)) : list;
}

export function countryCounts(mode, category = "all", verifiedOnly = false) {
  const m = new Map();
  const src = store.catalog[mode];
  for (const it of src) {
    if (!passesLive(it, verifiedOnly)) continue;
    if (!matchesCategory(it, category)) continue;
    m.set(it.country, (m.get(it.country) || 0) + 1);
  }
  return m;
}

export function searchCountries(query) {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  const out = [];
  for (const c of store.countries) {
    const name = c.name.toLowerCase();
    const code = c.code.toLowerCase();
    if (terms.every((term) => name.includes(term) || code === term)) out.push(c);
    if (out.length >= 20) break;
  }
  return out;
}

// ---- time helpers ----

const timeFmtCache = new Map();
export function localClock(tz, fallbackLng, date = new Date()) {
  if (tz) {
    let f = timeFmtCache.get(tz);
    if (!f) {
      try {
        f = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false });
        timeFmtCache.set(tz, f);
      } catch {
        f = null;
      }
    }
    if (f) return f.format(date);
  }
  if (typeof fallbackLng === "number") {
    const shifted = new Date(date.getTime() + fallbackLng * 3600 * 1000);
    return shifted.toISOString().slice(11, 16);
  }
  return "--:--";
}

export function utcOffsetLabel(tz, fallbackLng) {
  if (tz) {
    try {
      const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, timeZoneName: "shortOffset" }).formatToParts(new Date());
      const p = parts.find((x) => x.type === "timeZoneName");
      if (p) return p.value.replace("GMT", "UTC").replace(/^UTC$/, "UTC+0");
    } catch {
      /* ignore */
    }
  }
  if (typeof fallbackLng === "number") {
    const sign = fallbackLng >= 0 ? "+" : "−";
    const a = Math.abs(fallbackLng);
    return `UTC${sign}${Math.floor(a)}${a % 1 ? ":" + String(Math.round((a % 1) * 60)).padStart(2, "0") : ""}`;
  }
  return "UTC";
}

export function utcClock(date = new Date()) {
  return date.toISOString().slice(11, 19);
}
