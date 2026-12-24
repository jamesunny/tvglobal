/**
 * tvglobal — official / public stream whitelist filter.
 *
 * A TV channel survives only when it has at least one relay on an authorised source:
 *   (a) host in an official broadcaster / public-institution CDN list, or a matching official URL pattern,
 *   (b) host served from the same registrable domain as the channel's official website in the
 *       IPTV-org metadata (fallback), unless the channel is blocked or is a premium movie / series /
 *       sports channel, or
 *   (c) an explicit per-channel rule (FAST feeds, official CDN distributions).
 * Everything else — bare IP hosts, private restreamers, pirate OTT relays — is removed from the
 * catalog itself so it can never reappear through the "show offline channels" switch.
 *
 * The rules live in scripts/official-whitelist.json and are shared by the builder
 * (scripts/build-data.mjs) and the standalone re-filter CLI:
 *   node scripts/official-filter.mjs --apply
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RULES_PATH = join(ROOT, "scripts", "official-whitelist.json");

// second-level labels used under ccTLDs (co.kr, com.au, gob.mx, org.uk ...)
const SECOND_LEVEL = new Set([
  "co", "com", "net", "org", "or", "ne", "go", "gob", "gub", "gov", "govt", "edu", "ac", "re", "ms", "pe", "sc",
  "es", "hs", "kg", "mil", "lg", "gr", "ad", "ed", "gv", "gouv", "asso", "nom", "prd", "tm", "nhs", "sch", "ltd",
  "plc", "me", "mod", "police", "asn", "id", "idv", "school", "gen", "res", "in", "web", "fr", "from", "waw", "pp",
  "info", "biz", "nom", "or", "ne", "gr", "ac", "int", "nic", "dr", "art", "blog", "shop", "med", "law", "pro",
]);

export function registrableDomain(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  const parts = host.split(".");
  if (parts.length <= 2) return host;
  const last = parts[parts.length - 1];
  const second = parts[parts.length - 2];
  if (last.length === 2 && SECOND_LEVEL.has(second)) return parts.slice(-3).join(".");
  return parts.slice(-2).join(".");
}

export function isIpHost(host) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

export function loadRules(rulesPath = RULES_PATH) {
  const raw = JSON.parse(readFileSync(rulesPath, "utf8"));
  return {
    ...raw,
    officialHostSuffixes: raw.officialHostSuffixes || [],
    officialUrlPatterns: raw.officialUrlPatterns || [],
    channelRules: raw.channelRules || {},
    blockedHostSuffixes: raw.blockedHostSuffixes || [],
    blockedDomains: raw.blockedDomains || [],
    blockedChannelIds: raw.blockedChannelIds || [],
    fallbackExcludedCategories: raw.fallbackExcludedCategories || [],
    websiteAggregatorDomains: raw.websiteAggregatorDomains || [],
  };
}

const hostMatches = (host, suffix) => host === suffix || host.endsWith("." + suffix);

export function parseHost(url) {
  try {
    const u = new URL(url);
    return u.hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** Decide whether one stream URL is an authorised official feed for this channel. */
export function checkStream(url, channelId, channelMeta, cats, rules) {
  if (typeof url !== "string" || !/^https:\/\//i.test(url)) return false;
  const host = parseHost(url);
  if (!host || !host.includes(".") || isIpHost(host)) return false;
  if (rules.blockedHostSuffixes.some((s) => hostMatches(host, s))) return false;

  // (a) official broadcaster / institution CDN
  if (rules.officialHostSuffixes.some((s) => hostMatches(host, s))) return true;
  if (rules.officialUrlPatterns.some((p) => url.includes(p))) return true;

  // (c) per-channel rules (host suffix, or URL substring when the pattern contains "/")
  const own = rules.channelRules[channelId];
  if (own) {
    for (const p of own) {
      if (p.includes("/")) {
        if (url.includes(p)) return true;
      } else if (hostMatches(host, p) || host.startsWith(p)) {
        return true;
      }
    }
  }

  // (b) website-domain fallback
  if (!channelMeta || !channelMeta.website) return false;
  if (rules.blockedChannelIds.includes(channelId)) return false;
  const websiteHost = parseHost(channelMeta.website);
  if (!websiteHost) return false;
  const wd = registrableDomain(websiteHost);
  if (!wd) return false;
  if (rules.blockedDomains.includes(wd)) return false;
  if (rules.websiteAggregatorDomains.some((d) => hostMatches(wd, d) || hostMatches(websiteHost, d))) return false;
  if (cats && cats.some((c) => rules.fallbackExcludedCategories.includes(c))) return false;
  return registrableDomain(host) === wd;
}

const stripProbeLabels = (labels) =>
  String(labels || "")
    .split("|")
    .filter((x) => x && x !== "live" && x !== "dead")
    .join("|");

/**
 * Filter tv.json channel rows in place-style (returns new arrays).
 * rows: [id, name, country, cats, logo, streams[[url, quality, labels, live?]], flags]
 * metaById: { [channelId]: { website } }
 */
export function filterOfficialTV(rows, metaById, rules = loadRules()) {
  const kept = [];
  const dropped = { channels: 0, streams: 0 };
  const droppedByCategory = {};
  const keptStreams = [];

  for (const row of rows) {
    const [id, name, country, cats, logo, streams] = row;
    const meta = metaById ? metaById[id] : null;
    const allowed = [];
    for (const s of streams || []) {
      if (checkStream(s[0], id, meta, cats, rules)) allowed.push(s);
      else dropped.streams++;
    }
    if (!allowed.length) {
      dropped.channels++;
      continue;
    }
    keptStreams.push(...allowed);
    // recompute geo / part flags from the surviving relays (keep any prior live tokens in labels)
    const labels = allowed.map((s) => stripProbeLabels(s[2]));
    const newFlags = (labels.some((l) => l.split("|").includes("geo")) ? 1 : 0) | (labels.some((l) => l.split("|").includes("part")) ? 2 : 0);
    kept.push([id, name, country, cats, logo, allowed, newFlags]);
  }
  return { rows: kept, stats: { channelsIn: rows.length, channelsOut: kept.length, streamsIn: rows.reduce((n, r) => n + ((r[5] && r[5].length) || 0), 0), streamsOut: keptStreams.length, dropped, droppedByCategory } };
}

// ---------- CLI ----------
const isCli = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isCli) {
  const apply = process.argv.includes("--apply");
  const tvPath = join(ROOT, "data", "tv.json");
  const cacheMeta = join(ROOT, "scripts", ".cache", "iptv-channels.json");
  const tv = JSON.parse(readFileSync(tvPath, "utf8"));
  let metaList;
  if (existsSync(cacheMeta)) {
    metaList = JSON.parse(readFileSync(cacheMeta, "utf8"));
  } else {
    const r = await fetch("https://iptv-org.github.io/api/channels.json", { headers: { "user-agent": "tvglobal-directory-builder" } });
    metaList = await r.json();
  }
  const metaById = {};
  for (const c of metaList) metaById[c.id] = c;
  const rules = loadRules();
  const { rows, stats } = filterOfficialTV(tv.channels, metaById, rules);
  // order: keep existing order (already sorted featured-first / live-first by probe-live.py)
  const liveCount = (list) => list.filter((r) => (r[5] || []).some((s) => s.length > 3 && s[3])).length;
  const ids = new Set(rows.map((r) => r[0]));
  tv.featured = (tv.featured || []).filter((id) => ids.has(id));
  tv.channels = rows;
  console.log(
    `official filter: channels ${stats.channelsIn} -> ${stats.channelsOut} (live ${liveCount(rows)}), relays ${stats.streamsIn} -> ${stats.streamsOut}, dropped channels ${stats.dropped.channels}, dropped relays ${stats.dropped.streams}`
  );
  if (apply) {
    const stamp = new Date().toISOString();
    tv.generated = stamp;
    writeFileSync(tvPath, JSON.stringify(tv), "utf8");
    const metaPath = join(ROOT, "data", "meta.json");
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    meta.generated = stamp;
    meta.tv = { channels: rows.length, countries: new Set(rows.map((r) => r[2])).size };
    writeFileSync(metaPath, JSON.stringify(meta), "utf8");
    console.log(`wrote data/tv.json (${rows.length} channels, ${new Set(rows.map((r) => r[2])).size} countries) and data/meta.json`);
  }
}
