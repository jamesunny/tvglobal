#!/usr/bin/env node
/**
 * Signal Atlas — directory builder.
 *
 * Pulls public directories and writes the compact JSON catalogs the site serves:
 *   data/tv.json       iptv-org (channels + HLS streams, https only)
 *   data/radio.json    Radio Browser (top stations + per-country fill)
 *   data/webcams.json  curated YouTube live cams from scripts/webcams.seed.json
 *   data/countries.json country names + flags
 *   data/meta.json     build stats
 *
 * Run: node scripts/build-data.mjs
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { filterOfficialTV, loadRules } from "./official-filter.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA = join(ROOT, "data");
const IPTV = "https://iptv-org.github.io/api";
const RADIO_HOSTS = ["https://de1.api.radio-browser.info", "https://at1.api.radio-browser.info", "https://fi1.api.radio-browser.info"];

const FEATURED = [
  "NHKWorldJapan.jp", "ArirangTV.kr", "France24.fr", "EuronewsEnglish.fr", "AlJazeera.qa",
  "BBCNews.uk", "CNNInternational.us", "DW.de", "CNBCUK.uk", "TRTWorld.tr", "ABCNewsLive.us",
  "CNA.sg", "AfricanewsEnglish.fr", "WION.in", "IndiaToday.in", "CBCNewsNetwork.ca", "GBNews.uk",
  "FoxWeather.us", "AccuWeatherNOW.us", "Tastemade.us", "IciRadioCanadaTele.ca", "ReutersTV.us", "LoveNature.ca",
  "tagesschau24.de", "CGTN.cn", "MoonbugKids.uk", "CuriosityNOW.de", "ZooMoo.sg", "BabySharkTV.us", "PBS.us",
  "BloombergOriginals.us", "RedBullTV.at", "PBSNature.us", "NBCNewsNOW.us", "PBSKids.us", "AlArabiyaEnglish.sa",
  "SkyNewsArabia.ae", "NDTV24x7.in", "DasErste.de", "TRTHaber.tr", "BFMTV.fr", "NHKWorldPremium.jp", "EBS1TV.kr", "TBSTV.kr",
  "ABCNews.au", "ORF1.at",
];

async function fetchJson(url, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 45000);
      const r = await fetch(url, { signal: ctl.signal, headers: { "user-agent": "tvglobal-directory-builder" } });
      clearTimeout(t);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      last = e;
      await new Promise((res) => setTimeout(res, 800 * (i + 1)));
    }
  }
  throw new Error(`fetch failed ${url}: ${last}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Probe results are cached between local runs (scripts/.cache/probe.json); CI always starts clean.
let PROBE_CACHE = null;
let PROBE_DIRTY = false;
const PROBE_CACHE_PATH = join(ROOT, "scripts", ".cache", "probe.json");
async function loadProbeCache() {
  if (PROBE_CACHE) return PROBE_CACHE;
  try {
    PROBE_CACHE = new Map(Object.entries(JSON.parse(await readFile(PROBE_CACHE_PATH, "utf8"))));
  } catch {
    PROBE_CACHE = new Map();
  }
  return PROBE_CACHE;
}
async function saveProbeCache() {
  if (!PROBE_CACHE || !PROBE_DIRTY) return;
  try {
    await mkdir(join(ROOT, "scripts", ".cache"), { recursive: true });
    await writeFile(PROBE_CACHE_PATH, JSON.stringify(Object.fromEntries(PROBE_CACHE)), "utf8");
    PROBE_DIRTY = false;
  } catch {
    /* cache is best-effort */
  }
}

async function probeOnce(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6000);
  try {
    const res = await fetch(url, {
      signal: ctl.signal,
      redirect: "follow",
      headers: { "user-agent": "Mozilla/5.0 (tvglobal-directory-probe)", origin: "https://jamesunny.github.io" },
    });
    const acao = res.headers.get("access-control-allow-origin") || "";
    const corsOk = acao === "*" || /jamesunny\.github\.io/.test(acao);
    let head = "";
    if (res.body) {
      const reader = res.body.getReader();
      const { value } = await reader.read();
      if (value) head = new TextDecoder().decode(value.slice(0, 400));
      reader.cancel().catch(() => {});
    }
    const ok = res.ok && corsOk && /#EXTM3U/.test(head);
    // 429 / 5xx are load-related: treat as soft so they get retried later
    const soft = !ok && (res.status === 429 || res.status >= 500);
    return { ok, soft };
  } catch (e) {
    // Abort/timeouts are soft failures: leave uncached so a later pass can retry them.
    return { ok: false, soft: !e || e.name === "AbortError" || /ECONNRESET|ETIMEDOUT|socket/i.test(String(e.cause?.code || "")) };
  } finally {
    clearTimeout(timer);
  }
}

async function probeStream(url, useCache = true) {
  if (useCache && PROBE_CACHE) {
    if (PROBE_CACHE.has(url)) return PROBE_CACHE.get(url);
  }
  const { ok, soft } = await probeOnce(url);
  if (useCache) {
    if (!soft) {
      PROBE_CACHE.set(url, ok);
      PROBE_DIRTY = true;
    } else {
      return null;
    }
  }
  return ok;
}

// Re-probe a priority set (featured + Korean channels) gently with retries so transient
// CDN rate-limits during the mass pass do not bury good relays behind dead ones.
async function reprobePriority(urls, concurrency = 6) {
  await loadProbeCache();
  for (const u of urls) PROBE_CACHE.delete(u);
  let cursor = 0;
  async function worker() {
    while (cursor < urls.length) {
      const u = urls[cursor++];
      let verdict = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        const { ok, soft } = await probeOnce(u);
        if (ok) {
          verdict = true;
          break;
        }
        if (!soft) {
          verdict = false;
          break;
        }
        await sleep(350 + attempt * 500);
      }
      PROBE_CACHE.set(u, verdict);
      PROBE_DIRTY = true;
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  await saveProbeCache();
}

async function probeAll(tasks, concurrency = 24, label = "probe") {
  await loadProbeCache();
  for (let pass = 0; pass < 2; pass++) {
    let cursor = 0;
    let done = 0;
    let soft = 0;
    const t0 = Date.now();
    const pending = tasks.filter((u) => !PROBE_CACHE.has(u));
    console.log(`  ${label} pass ${pass + 1}: ${pending.length} uncached of ${tasks.length}`);
    if (!pending.length) break;
    async function worker() {
      while (cursor < pending.length) {
        const u = pending[cursor++];
        const r = await probeStream(u);
        if (r === null) soft++;
        done++;
        if (done % 500 === 0) {
          const okN = [...PROBE_CACHE.values()].filter(Boolean).length;
          console.log(`  ${label} ${done}/${pending.length} (${((Date.now() - t0) / 1000).toFixed(0)}s, cached-ok ${okN}, soft ${soft})`);
          await saveProbeCache();
        }
      }
    }
    await Promise.all(Array.from({ length: concurrency }, worker));
    await saveProbeCache();
    console.log(`  ${label} pass ${pass + 1} done: soft failures ${soft}`);
    if (!soft) break;
  }
  return tasks.map((u) => PROBE_CACHE.get(u) === true);
}

async function probeAudioOnce(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6000);
  try {
    const res = await fetch(url, {
      signal: ctl.signal,
      redirect: "follow",
      headers: { "user-agent": "Mozilla/5.0 (tvglobal-directory-probe)", "icy-metadata": "1" },
    });
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    const audioLike = /^(audio\/|application\/ogg|application\/x-ogg|application\/vnd\.apple\.mpegurl|application\/x-mpegurl|video\/mp4|video\/webm|application\/octet-stream)/.test(ct) && !ct.includes("html");
    let got = false;
    if (res.body) {
      const reader = res.body.getReader();
      try {
        const { value } = await reader.read();
        got = !!value && value.length > 0;
      } catch {
        got = false;
      }
      reader.cancel().catch(() => {});
    }
    const ok = res.ok && audioLike && got;
    const soft = !ok && (res.status === 429 || res.status >= 500 || !got);
    return { ok, soft };
  } catch (e) {
    return { ok: false, soft: !e || e.name === "AbortError" || /ECONNRESET|ETIMEDOUT|socket/i.test(String(e.cause?.code || "")) };
  } finally {
    clearTimeout(timer);
  }
}

async function probeAudioAll(urls, concurrency = 40, label = "radio") {
  await loadProbeCache();
  for (let pass = 0; pass < 2; pass++) {
    const pending = urls.filter((u) => !PROBE_CACHE.has(u));
    console.log(`  ${label} pass ${pass + 1}: ${pending.length} uncached of ${urls.length}`);
    if (!pending.length) break;
    let cursor = 0;
    let done = 0;
    let soft = 0;
    const t0 = Date.now();
    async function worker() {
      while (cursor < pending.length) {
        const u = pending[cursor++];
        const { ok, soft: sf } = await probeAudioOnce(u);
        if (sf) soft++;
        else {
          PROBE_CACHE.set(u, ok);
          PROBE_DIRTY = true;
        }
        done++;
        if (done % 400 === 0) {
          console.log(`  ${label} ${done}/${pending.length} (${((Date.now() - t0) / 1000).toFixed(0)}s, soft ${soft})`);
          await saveProbeCache();
        }
      }
    }
    await Promise.all(Array.from({ length: concurrency }, worker));
    await saveProbeCache();
    console.log(`  ${label} pass ${pass + 1} done: soft ${soft}`);
    if (!soft) break;
  }
  return urls.map((u) => PROBE_CACHE.get(u) === true);
}

async function probeImageOnce(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 4500);
  try {
    const res = await fetch(url, { signal: ctl.signal, redirect: "follow", headers: { "user-agent": "Mozilla/5.0 (tvglobal-directory-probe)", accept: "image/*,*/*;q=0.5" } });
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    let got = false;
    if (res.body) {
      const reader = res.body.getReader();
      try {
        const { value } = await reader.read();
        got = !!value && value.length > 16;
      } catch {
        got = false;
      }
      reader.cancel().catch(() => {});
    }
    return { ok: res.ok && ct.startsWith("image/") && got, soft: !res.ok || !got };
  } catch (e) {
    return { ok: false, soft: true };
  } finally {
    clearTimeout(timer);
  }
}

async function probeImages(urls, concurrency = 70, label = "logos") {
  await loadProbeCache();
  const key = (u) => "IMG|" + u;
  const pending = urls.filter((u) => !PROBE_CACHE.has(key(u)));
  console.log(`  ${label} probe: ${pending.length} uncached of ${urls.length}`);
  if (!pending.length) return new Map(urls.map((u) => [u, PROBE_CACHE.get(key(u)) === true]));
  let cursor = 0;
  let done = 0;
  const t0 = Date.now();
  async function worker() {
    while (cursor < pending.length) {
      const u = pending[cursor++];
      const { ok, soft } = await probeImageOnce(u);
      if (!soft) {
        PROBE_CACHE.set(key(u), ok);
        PROBE_DIRTY = true;
      }
      done++;
      if (done % 800 === 0) {
        console.log(`  ${label} ${done}/${pending.length} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
        await saveProbeCache();
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  await saveProbeCache();
  return new Map(urls.map((u) => [u, PROBE_CACHE.get(key(u)) === true]));
}

// ---------- TV ----------
async function buildTV() {
  const [channels, streams, categories, logos] = await Promise.all([
    fetchJson(`${IPTV}/channels.json`),
    fetchJson(`${IPTV}/streams.json`),
    fetchJson(`${IPTV}/categories.json`),
    fetchJson(`${IPTV}/logos.json`),
  ]);

  const logoByChannel = new Map();
  for (const l of logos) {
    if (!l.channel || !l.url || !l.url.startsWith("https://")) continue;
    const cur = logoByChannel.get(l.channel);
    if (!cur || (l.in_use && !cur.in_use)) logoByChannel.set(l.channel, { url: l.url, in_use: !!l.in_use });
  }

  const streamsByChannel = new Map();
  for (const s of streams) {
    if (!s.channel || typeof s.url !== "string") continue;
    if (!s.url.startsWith("https://") || !/\.m3u8(\?|$)/i.test(s.url)) continue;
    const list = streamsByChannel.get(s.channel) || [];
    if (list.length >= 5) continue;
    if (list.some((x) => x.u === s.url)) continue;
    const labels = (s.labels || []).filter((x) => x === "Geo-blocked" || x === "Not 24/7");
    list.push({ u: s.url, q: s.quality || "", l: labels.map((x) => (x === "Geo-blocked" ? "geo" : "part")).join("") });
    streamsByChannel.set(s.channel, list);
  }

  const rows = [];
  for (const c of channels) {
    if (!c.id || !c.country || c.is_nsfw || c.closed) continue;
    const ss = streamsByChannel.get(c.id);
    if (!ss || !ss.length) continue;
    const cats = (c.categories || []).filter((x) => x !== "xxx");
    const logo = logoByChannel.get(c.id)?.url || "";
    const flags = (ss.some((s) => s.l.includes("geo")) ? 1 : 0) | (ss.some((s) => s.l.includes("part")) ? 2 : 0);
    rows.push([
      c.id,
      c.name || c.id,
      c.country,
      cats,
      logo,
      ss.map((s) => [s.u, s.q, s.l]),
      flags,
    ]);
  }
  rows.sort((a, b) => a[1].localeCompare(b[1]) || a[2].localeCompare(b[2]));

  // ---- official free / public stream whitelist (scripts/official-whitelist.json) ----
  // Keep only broadcaster / public-institution official streams and channels whose relay is
  // served from their own official website domain. Unofficial relays are removed from the data.
  const metaById = {};
  for (const c of channels) metaById[c.id] = c;
  const filtered = filterOfficialTV(rows, metaById, loadRules());
  rows.splice(0, rows.length, ...filtered.rows);
  console.log(
    `Official whitelist: ${filtered.stats.channelsIn} -> ${filtered.stats.channelsOut} channels, ${filtered.stats.streamsIn} -> ${filtered.stats.streamsOut} relays`
  );

  // drop logos that no longer answer with an image, so the deck falls back to a clean monogram
  if (!process.argv.includes("--no-probe")) {
    const uniq = [...new Set(rows.map((r) => r[4]).filter(Boolean))];
    const map = await probeImages(uniq, 64, "tv logos");
    let live = 0;
    for (const r of rows) {
      if (r[4]) {
        if (map.get(r[4])) live++;
        else r[4] = "";
      }
    }
    console.log(`TV logos: ${live}/${uniq.length} live`);
  }

  const ids = new Set(rows.map((r) => r[0]));
  const featured = FEATURED.filter((id) => ids.has(id));

  // ---- probe manifests so playable relays come first ----
  const probe = !process.argv.includes("--no-probe");
  if (probe) {
    const flat = [];
    rows.forEach((r, ri) => r[5].forEach((s, si) => flat.push({ ri, si, url: s[0] })));
    const res = await probeAll(flat.map((f) => f.url), 44, "tv");
    const good = rows.map(() => Array(rows[0] ? rows[0][5].length : 0));
    for (let i = 0; i < rows.length; i++) good[i] = new Array(rows[i][5].length).fill(false);
    flat.forEach((f, i) => (good[f.ri][f.si] = res[i]));
    let playable = 0;
    for (let ri = 0; ri < rows.length; ri++) {
      const st = rows[ri][5];
      const ok = st.filter((_, si) => good[ri][si]);
      if (ok.length) {
        playable++;
        rows[ri][5] = [...ok, ...st.filter((_, si) => !good[ri][si])];
      }
    }
    // gentle retry for featured + KR channels, then re-order their relays
    const pri = new Set([...featured, ...rows.filter((r) => r[2] === "KR").map((r) => r[0])]);
    const priUrls = [];
    for (const r of rows) if (pri.has(r[0])) for (const st of r[5]) priUrls.push(st[0]);
    await reprobePriority(priUrls, 6);
    const isOk = (u) => PROBE_CACHE.get(u) === true;
    playable = 0;
    for (const r of rows) {
      const st = r[5];
      const ok = st.filter((s) => isOk(s[0]));
      if (ok.length) playable++;
      r[5] = [...ok, ...st.filter((s) => !isOk(s[0]))];
    }
    console.log(`TV probe: ${playable}/${rows.length} channels have a playable in-browser relay`);
  }

  // category display catalog (ordered by size in the directory)
  const counts = {};
  for (const r of rows) for (const g of r[3]) counts[g] = (counts[g] || 0) + 1;
  const cats = categories
    .filter((c) => c.id !== "xxx" && counts[c.id])
    .map((c) => ({ id: c.id, n: c.name, count: counts[c.id] }))
    .sort((a, b) => b.count - a.count);

  console.log(`TV: ${rows.length} channels, ${new Set(rows.map((r) => r[2])).size} countries, ${featured.length} featured, ${cats.length} categories`);
  return {
    generated: new Date().toISOString(),
    source: "iptv-org",
    cols: ["id", "name", "country", "cats", "logo", "streams", "flags"],
    featured,
    categories: cats,
    channels: rows,
  };
}

// ---------- Radio ----------
const RADIO_TAG_RULES = [
  ["news", /\b(news|noticias|actualit|nachrichten|novosti|nyheter|haber|ニュース|뉴스|أخبار|informa)\b/i],
  ["talk", /\b(talk|speech|podcast|debate|conversation|opinion|interview)\b/i],
  ["sports", /\b(sport|sports|football|soccer|futbol|nba|nfl|mlb|espn|rugby|cricket|motorsport|tennis|deporte)\b/i],
  ["pop", /\b(pop|top ?40|hits|hitradio|chart|chartshow|contemporary|chanson)\b/i],
  ["rock", /\b(rock|metal|indie|alternative|punk|grunge|hardcore|prog)\b/i],
  ["jazz", /\b(jazz|blues|soul|funk|swing|bossa|ragtime)\b/i],
  ["classical", /\b(classical|classic music|classique|klassik|opera|symphony|baroque|chamber|orchestra|filharmon|philharmon)\b/i],
  ["dance", /\b(dance|electronic|edm|house|techno|trance|club|electro|dubstep|rave|garage|drum)\b/i],
  ["hiphop", /\b(hip ?hop|hip-hop|rap|r&b|rnb|urban|trap)\b/i],
  ["oldies", /\b(oldies|retro|50s|60s|70s|80s|80er|90s|90er|golden|classic hits|evergreen|nostalgia)\b/i],
  ["latin", /\b(latin|latinas|salsa|reggaeton|cumbia|bachata|merengue|samba|bossa|tango|mambo|grupera|norte(?:n|ñ)a|banda)\b/i],
  ["world", /\b(world|afro|arabic|bollywood|hindi|desi|j-pop|jpop|k-pop|kpop|greek|turkish|celtic|balkan|flamenco|reggae|dub)\b/i],
  ["chill", /\b(chill|chillout|lounge|ambient|lo-?fi|relax|easy listening|sleep|spa|study|calm|meditation)\b/i],
  ["faith", /\b(gospel|christian|religious|islam|quran|buddh|faith|worship|church|catholic|radio maria|evangel|hindu|jewish)\b/i],
  ["culture", /\b(culture|arts|community|variety|entertainment|local|public radio|news ?talk|magazine|story|drama|kids|children|family)\b/i],
];

function radioCats(tags, name) {
  const hay = `${tags} ${name}`.toLowerCase();
  const out = [];
  for (const [id, re] of RADIO_TAG_RULES) if (re.test(hay)) out.push(id);
  return out.slice(0, 4);
}

const BAD_TAG = /\b(adult|xxx|porn|sex|erotic|swinger|nsfw)\b/i;

function slimStation(s) {
  const url = (s.url_resolved || s.url || "").trim();
  if (!url.startsWith("https://")) return null;
  const cc = s.countrycode === "GB" ? "UK" : s.countrycode;
  if (!cc) return null;
  if (BAD_TAG.test(`${s.name} ${s.tags || ""}`)) return null;
  const favicon = (s.favicon || "").startsWith("https://") ? s.favicon : "";
  const lang = (s.language || "").split(",")[0].trim().slice(0, 12);
  const g = radioCats(s.tags || "", s.name || "");
  return {
    id: s.stationuuid,
    name: (s.name || "Station").trim(),
    country: cc,
    cats: g.length ? g : ["mixed"],
    url,
    favicon,
    codec: (s.codec || "").replace(/[,\s]+/g, " ").trim().slice(0, 10),
    bitrate: Number(s.bitrate) || 0,
    hls: s.hls ? 1 : 0,
    lang,
    votes: Number(s.votes) || 0,
    clicks: Number(s.clickcount) || 0,
  };
}

async function buildRadio(countries) {
  const top = await fetchJson(`${RADIO_HOSTS[0]}/json/stations/search?hidebroken=true&order=clickcount&reverse=true&limit=6000`);
  const picked = [];
  const seenUrl = new Set();
  const seenName = new Set();
  const perCountry = new Map();
  const add = (s, cap) => {
    const x = slimStation(s);
    if (!x) return false;
    const key = x.url.replace(/\/+$/, "");
    const nk = `${x.country}|${x.name.toLowerCase()}`;
    if (seenUrl.has(key) || seenName.has(nk)) return false;
    if ((perCountry.get(x.country) || 0) >= cap) return false;
    seenUrl.add(key);
    seenName.add(nk);
    perCountry.set(x.country, (perCountry.get(x.country) || 0) + 1);
    picked.push(x);
    return true;
  };

  // global top: cap 90 per country so no single country floods the dial
  for (const s of top) {
    if (picked.length >= 2400) break;
    add(s, 90);
  }

  // fill countries that have fewer than 4 stations
  const wanted = countries.map((c) => c.code).filter((c) => (perCountry.get(c) || 0) < 4);
  let cursor = 0;
  async function worker() {
    while (cursor < wanted.length) {
      const code = wanted[cursor++];
      const q = code === "UK" ? "GB" : code;
      try {
        const list = await fetchJson(`${RADIO_HOSTS[cursor % RADIO_HOSTS.length]}/json/stations/search?countrycode=${q}&hidebroken=true&order=clickcount&reverse=true&limit=8`);
        let n = 0;
        for (const s of list) {
          if (n >= 4) break;
          if (add(s, 4)) n++;
        }
      } catch (e) {
        console.warn("radio fill failed", code, e.message);
      }
      await sleep(120);
    }
  }
  await Promise.all([worker(), worker(), worker()]);

  picked.sort((a, b) => b.clicks - a.clicks);

  // Probe streams so stations that answer right now lead the dial.
  // HLS radio needs CORS just like TV; direct streams only need to answer like an audio stream.
  if (!process.argv.includes("--no-probe")) {
    const hlsIdx = [];
    const directIdx = [];
    picked.forEach((x, i) => (x.hls ? hlsIdx : directIdx).push(i));
    if (hlsIdx.length) {
      const res = await probeAll(hlsIdx.map((i) => picked[i].url), 20, "radio-hls");
      let ok = 0;
      hlsIdx.forEach((i, k) => {
        if (res[k]) ok++;
        else picked[i]._dead = true;
      });
      console.log(`Radio HLS probe: ${ok}/${hlsIdx.length} playable`);
    }
    {
      const res = await probeAudioAll(directIdx.map((i) => picked[i].url), 44, "radio");
      let ok = 0;
      directIdx.forEach((i, k) => {
        if (res[k]) ok++;
        else picked[i]._dead = true;
      });
      console.log(`Radio stream probe: ${ok}/${directIdx.length} playable`);
    }
    picked.sort((a, b) => Number(!!a._dead) - Number(!!b._dead) || b.clicks - a.clicks);
    const favs = [...new Set(picked.map((x) => x.favicon).filter(Boolean))];
    const fm = await probeImages(favs, 64, "radio favicons");
    for (const x of picked) if (x.favicon && !fm.get(x.favicon)) x.favicon = "";
  }
  const rows = picked.map((x) => [x.id, x.name, x.country, x.cats, x.url, x.favicon, x.codec, x.bitrate, x.hls, x.lang, x.votes]);
  const catCount = {};
  for (const x of picked) for (const g of x.cats) catCount[g] = (catCount[g] || 0) + 1;
  console.log(`Radio: ${rows.length} stations, ${new Set(picked.map((x) => x.country)).size} countries`);
  return {
    generated: new Date().toISOString(),
    source: "radio-browser.info",
    cols: ["id", "name", "country", "cats", "url", "favicon", "codec", "bitrate", "hls", "lang", "votes"],
    categories: Object.entries(catCount).map(([id, count]) => ({ id, count })).sort((a, b) => b.count - a.count),
    stations: rows,
  };
}

// ---------- Webcams ----------
async function buildWebcams() {
  const seed = JSON.parse(await readFile(join(ROOT, "scripts", "webcams.seed.json"), "utf8"));
  const cams = seed.map((x) => ({ id: x.id, yt: x.yt, n: x.n, city: x.city, c: x.c, g: x.g, by: x.by }));
  console.log(`Webcams: ${cams.length} curated, ${new Set(cams.map((c) => c.c)).size} countries`);
  return { generated: new Date().toISOString(), source: "curated YouTube live streams", cams };
}

async function main() {
  await mkdir(DATA, { recursive: true });
  const iptvCountries = await fetchJson(`${IPTV}/countries.json`);
  const geo = JSON.parse(await readFile(join(DATA, "geo.json"), "utf8"));

  const [tv, radio, webcams] = await Promise.all([buildTV(), buildRadio(iptvCountries), buildWebcams()]);

  const used = new Set();
  for (const r of tv.channels) used.add(r[2]);
  for (const r of radio.stations) used.add(r[2]);
  for (const c of webcams.cams) used.add(c.c);

  const countries = iptvCountries.map((c) => {
    const code = c.code === "GB" ? "UK" : c.code;
    return { code, name: c.name, flag: c.flag || "" };
  });
  const have = new Set(countries.map((c) => c.code));
  for (const code of used) {
    if (have.has(code)) continue;
    const g = geo.countries[code];
    countries.push({ code, name: g?.n || code, flag: "" });
  }
  // sort by name
  countries.sort((a, b) => a.name.localeCompare(b.name));

  const meta = {
    generated: new Date().toISOString(),
    tv: { channels: tv.channels.length, countries: new Set(tv.channels.map((r) => r[2])).size },
    radio: { stations: radio.stations.length, countries: new Set(radio.stations.map((r) => r[2])).size },
    webcams: { cams: webcams.cams.length, countries: new Set(webcams.cams.map((c) => c.c)).size },
  };

  const write = async (name, obj) => {
    const p = join(DATA, name);
    await writeFile(p, JSON.stringify(obj), "utf8");
    const kb = (Buffer.byteLength(JSON.stringify(obj)) / 1024).toFixed(0);
    console.log(`wrote data/${name} (${kb} KB)`);
  };
  await write("tv.json", tv);
  await write("radio.json", radio);
  await write("webcams.json", webcams);
  await write("countries.json", countries);
  await write("meta.json", meta);

  // Walk each TV relay to its first media segment and stamp live flags into tv.json so the
  // UI only lists channels that actually play. Skipped for --no-probe runs.
  if (!process.argv.includes("--no-probe")) {
    try {
      execFileSync("python3", [join(ROOT, "scripts", "probe-live.py"), "--apply", "--concurrency", "16"], {
        stdio: "inherit",
        timeout: 50 * 60 * 1000,
      });
    } catch (e) {
      console.warn("live probe skipped:", e && e.message);
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
