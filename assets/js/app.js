// tvglobal — application controller.

import {
  loadAll,
  store,
  listFor,
  countryCounts,
  searchCountries,
  passesLive,
  localClock,
  utcOffsetLabel,
} from "./data.js";
import { Globe, webglSupported } from "./globe.js";
import { Player } from "./player.js";
import { MODES, CATS, setLang, getLang, t, catLabel, catIcon, hasCat } from "./i18n.js";
import { icon } from "./icons.js";

// collect runtime errors for diagnostics (read by window.__TVG_ERRORS)
window.__TVG_ERRORS = [];
window.addEventListener("error", (e) => {
  try {
    window.__TVG_ERRORS.push(String((e && (e.message || (e.error && e.error.message))) || "error"));
  } catch {
    /* ignore */
  }
});
window.addEventListener("unhandledrejection", (e) => {
  try {
    window.__TVG_ERRORS.push("rejection: " + String((e && e.reason && e.reason.message) || (e && e.reason) || "unknown"));
  } catch {
    /* ignore */
  }
});

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtNum = (n) => Number(n || 0).toLocaleString("en-US");
const mqPhone = window.matchMedia("(max-width: 760px)");
const isPhone = () => mqPhone.matches;
const isTouch = window.matchMedia("(hover: none)").matches;

const LS = {
  get(k, d = null) {
    try {
      const v = localStorage.getItem(k);
      return v == null ? d : v;
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* ignore */
    }
  },
};

const defaultLang = (() => {
  try {
    return (navigator.language || "").toLowerCase().startsWith("ko") ? "ko" : "en";
  } catch {
    return "en";
  }
})();

const state = {
  mode: LS.get("tvglobal.mode", "tv"),
  view: "countries", // countries | channels | category | favorites | search
  country: null,
  category: "all",
  query: "",
  selectedKey: null,
  videoOpen: false,
  status: "idle",
  relayIndex: 0,
  relays: 0,
  muted: false,
  volume: 0.8,
  quality: "",
  saved: new Set(JSON.parse(LS.get("tvglobal.saved", "[]") || "[]")),
  verifiedOnly: LS.get("tvglobal.verifiedOnly", "1") !== "0",
  sheetOpen: false,
  drawerOpen: false,
  searchOpen: false,
  searchPrev: null,
  listLimit: 80,
  booted: false,
};
if (!MODES[state.mode]) state.mode = "tv";

let globe = null;
let player = null;
let searchTimer = null;
let toastTimer = null;
let liveCatCount = { tv: new Map(), radio: new Map(), cam: new Map() };
let liveTvCount = 0;

// ───────────────────────────────────────────────────── helpers

function countryOf(code) {
  return store.countryByCode.get(code) || { code, name: code, flag: "", lat: 0, lng: 0, tz: null, tzCity: "", extent: 8 };
}

function flagImg(code, cls = "") {
  const f = String(code || "").toLowerCase();
  if (!/^[a-z]{2}$/.test(f)) return "";
  return `<span class="flag flag-${f} ${cls}" role="img" aria-label=""></span>`;
}

function selectedItem() {
  return state.selectedKey ? store.byKey.get(state.selectedKey) || null : null;
}

function verifiedFor(mode) {
  return state.verifiedOnly && mode === "tv";
}

function catTxtOf(item, max = 2) {
  return item.cats
    .slice(0, max)
    .map((g) => (hasCat(item.mode, g) ? catLabel(item.mode, g) : g))
    .join(" · ");
}

function toast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("on");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("on"), 2400);
}

function unitFor(mode) {
  return mode === "tv" ? t("channels") : mode === "radio" ? t("stations") : t("cams");
}

function computeLiveCounts() {
  for (const mode of ["tv", "radio", "cam"]) {
    const m = new Map();
    for (const it of store.catalog[mode]) {
      if (!passesLive(it, verifiedFor(mode))) continue;
      for (const c of it.cats) m.set(c, (m.get(c) || 0) + 1);
      if (it.top) m.set("top", (m.get("top") || 0) + 1);
    }
    liveCatCount[mode] = m;
  }
  liveTvCount = store.catalog.tv.filter((it) => it.live).length;
}

// ───────────────────────────────────────────────────── boot

async function boot() {
  setLang(LS.get("tvglobal.lang", defaultLang));
  applyStaticI18n();
  try {
    await loadAll();
  } catch (e) {
    console.error(e);
    showBootError();
    return;
  }
  computeLiveCounts();
  setupGlobe();
  setupPlayer();
  bindUI();
  state.booted = true;

  const parsed = parseURL();
  if (parsed.mode) state.mode = parsed.mode;
  if (parsed.category) {
    state.category = parsed.category;
    state.view = parsed.category === "all" ? "countries" : "category";
  }
  if (parsed.country) {
    state.country = parsed.country;
    state.view = parsed.view || "channels";
  }
  if (parsed.channel) {
    const item = store.catalog[state.mode].find((x) => x.id === parsed.channel);
    if (item && (item.mode !== "tv" || item.live || !state.verifiedOnly)) {
      playItem(item, { autoplay: true, fly: false });
    } else if (parsed.country) {
      selectCountry(parsed.country, { fly: false });
    }
  } else if (parsed.country) {
    selectCountry(parsed.country, { fly: false, silent: true });
  }

  renderAll();
  tickClock();
  setInterval(tickClock, 1000);
  if (isTouch) $("videoFrame").classList.add("is-touch");
}

function showBootError() {
  const el = $("sidebarItems");
  if (el) {
    el.innerHTML = `<div class="list-empty"><div class="empty-ico">${icon("info", 28)}</div><p>The directory failed to load. Check your connection and reload.</p><button class="list-action" onclick="location.reload()">Reload</button></div>`;
  }
}

function parseURL() {
  try {
    const p = new URLSearchParams(location.search);
    const m = p.get("m");
    const c = p.get("c");
    const ch = p.get("ch");
    const cat = p.get("cat");
    const out = {};
    if (m && MODES[m]) out.mode = m;
    if (c && store.countryByCode.has(c.toUpperCase())) out.country = c.toUpperCase();
    if (ch) out.channel = ch;
    if (cat && store.cats[out.mode || state.mode].includes(cat)) out.category = cat;
    return out;
  } catch {
    return {};
  }
}

function syncURL() {
  try {
    const p = new URLSearchParams();
    if (state.mode !== "tv") p.set("m", state.mode);
    if (state.view === "category" && state.category !== "all") p.set("cat", state.category);
    else if (state.country) p.set("c", state.country);
    const it = selectedItem();
    if (it) p.set("ch", it.id);
    const q = p.toString();
    history.replaceState(null, "", location.pathname + (q ? "?" + q : ""));
  } catch {
    /* ignore */
  }
}

// ───────────────────────────────────────────────────── i18n

function applyStaticI18n() {
  document.querySelectorAll("[data-t]").forEach((el) => (el.textContent = t(el.dataset.t)));
  const inp = $("searchInput");
  if (inp) inp.placeholder = t("search_placeholder");
}

function applyLang() {
  applyStaticI18n();
  renderAll();
}

// ───────────────────────────────────────────────────── globe

function setupGlobe() {
  const canvas = $("globeCanvas");
  if (!webglSupported()) {
    $("globeFallback").hidden = false;
    canvas.hidden = true;
    return;
  }
  try {
    globe = new Globe(canvas, store.geo, {
      onSelect: (code) => selectCountry(code),
      onHover: () => {},
    });
  } catch (e) {
    console.error("globe init failed", e);
    $("globeFallback").hidden = false;
    canvas.hidden = true;
    globe = null;
  }
}

function updatePins() {
  if (!globe) return;
  const m = MODES[state.mode];
  const counts = countryCounts(state.mode, state.category === "all" ? "all" : state.category, verifiedFor(state.mode));
  globe.setMode(state.mode, m.accent);
  globe.setPins(counts, m.accent);
  globe.setSelection(state.country);
}

// ───────────────────────────────────────────────────── player

function setupPlayer() {
  player = new Player({
    video: $("video"),
    audio: $("audio"),
    frame: $("ytFrame"),
    onStatus: onPlayerStatus,
    onTrack: onPlayerTrack,
    onSkip: onPlayerSkip,
  });
  state.volume = player.volume;
  state.muted = player.muted;
  syncVolumeUI();
}

function onPlayerStatus(ev) {
  if (ev.state === "idle") {
    state.status = "idle";
    state.quality = "";
  } else if (ev.state === "tuning") {
    state.status = "tuning";
    if (typeof ev.relayIndex === "number") state.relayIndex = ev.relayIndex;
    if (typeof ev.relays === "number") state.relays = ev.relays;
    state.quality = "";
  } else if (ev.state === "locked") {
    state.status = "locked";
    if (typeof ev.relayIndex === "number") state.relayIndex = ev.relayIndex;
    if (typeof ev.relays === "number") state.relays = ev.relays;
  } else if (ev.state === "buffering") {
    state.status = "buffering";
  } else if (ev.state === "paused") {
    state.status = "paused";
  } else if (ev.state === "blocked") {
    state.status = "blocked";
  } else if (ev.state === "error") {
    state.status = "error";
  }
  renderVideo();
  renderDock();
  updateRowStates();
  updateAppClasses();
}

function onPlayerTrack(info) {
  if (info.muted !== undefined) {
    state.muted = !!info.muted;
    syncVolumeUI();
  }
  if (info.volume !== undefined) state.volume = info.volume;
  if (info.height || info.bitrate) {
    const parts = [];
    if (info.height) parts.push(info.height + "p");
    if (info.bitrate) parts.push((info.bitrate / 1e6).toFixed(1) + " Mbps");
    state.quality = parts.join(" · ");
  }
  renderVideo();
}

function onPlayerSkip({ item }) {
  const next = findPlayable(item, 1, item.key);
  if (!next) return null;
  applySelection(next, { auto: true });
  renderAll();
  scrollSelectedIntoView();
  toast(t("auto_skipped", { a: item.name, b: next.name }));
  return next;
}

// ───────────────────────────────────────────────────── lists

function playableList() {
  const mode = state.mode;
  const v = verifiedFor(mode);
  if (state.view === "search" && state.query.trim()) return listFor(mode, { query: state.query, verifiedOnly: v });
  if (state.view === "channels" && state.country) return listFor(mode, { country: state.country, verifiedOnly: v });
  if (state.view === "category") return listFor(mode, { category: state.category, verifiedOnly: v });
  if (state.view === "favorites") return savedItems();
  if (mode === "tv") {
    const top = listFor(mode, { category: "top", verifiedOnly: v });
    return top.length ? top : listFor(mode, { verifiedOnly: v });
  }
  return listFor(mode, { verifiedOnly: v });
}

function savedItems() {
  return store.catalog[state.mode].filter((it) => state.saved.has(it.key));
}

function findPlayable(fromItem, dir, excludeKey) {
  const list = playableList();
  const mode = state.mode;
  const candidates = [];
  if (list.length) {
    const len = list.length;
    let idx = list.findIndex((x) => x.key === excludeKey);
    if (idx < 0) idx = dir > 0 ? -1 : 0;
    for (let n = 1; n <= len; n++) {
      const c = list[(((idx + dir * n) % len) + len) % len];
      if (!c || c.key === excludeKey) continue;
      if (mode === "tv" && state.verifiedOnly && !c.live) continue;
      candidates.push(c);
    }
  }
  // fallback: any live channel in the same country, then global featured
  if (!candidates.length && fromItem) {
    const local = store.catalog[mode].filter((x) => x.country === fromItem.country && x.key !== excludeKey && (mode !== "tv" || !state.verifiedOnly || x.live));
    candidates.push(...local);
  }
  if (!candidates.length && mode === "tv") {
    candidates.push(...store.catalog.tv.filter((x) => x.live && x.key !== excludeKey && x.top));
  }
  if (!candidates.length && mode === "radio") {
    candidates.push(...store.catalog.radio.filter((x) => x.votes > 20 && x.key !== excludeKey));
  }
  if (!candidates.length) {
    candidates.push(...store.catalog[mode].filter((x) => x.key !== excludeKey));
  }
  // when offline channels are visible, still jump straight to the next one that plays
  if (mode === "tv") {
    const liveOne = candidates.find((c) => c.live);
    if (liveOne) return liveOne;
  }
  return candidates[0] || null;
}

function stepChannel(dir) {
  const cur = selectedItem();
  const list = playableList();
  if (!list.length) {
    if (cur) {
      const next = findPlayable(cur, dir, cur.key);
      if (next) playItem(next);
    }
    return;
  }
  const len = list.length;
  let idx = cur ? list.findIndex((x) => x.key === cur.key) : -1;
  if (idx < 0) idx = dir > 0 ? -1 : 0;
  for (let n = 1; n <= len; n++) {
    const cand = list[(((idx + dir * n) % len) + len) % len];
    if (!cand) continue;
    if (cur && cand.key === cur.key) continue;
    if (state.mode === "tv" && state.verifiedOnly && !cand.live) continue;
    playItem(cand);
    return;
  }
}

// ───────────────────────────────────────────────────── selection & playback

function applySelection(item, opts = {}) {
  if (!item) return;
  state.selectedKey = item.key;
  state.country = item.country;
  state.category = "all";
  state.view = "channels";
  state.searchOpen = false;
  state.searchPrev = null;
  state.query = "";
  setSearchUI(false);
  if (opts.listLimit !== false) {
    const arr = listFor(state.mode, { country: item.country, verifiedOnly: verifiedFor(state.mode) });
    const ix = arr.findIndex((x) => x.key === item.key);
    state.listLimit = Math.max(80, ix + 40);
  }
  if (globe && opts.fly !== false) {
    globe.setSelection(item.country);
    globe.flyToCountry(item.country);
  }
  updatePins();
  syncURL();
}

function playItem(item, opts = {}) {
  if (!item) return;
  applySelection(item, opts);
  state.videoOpen = item.mode !== "radio";
  state.status = "tuning";
  state.relayIndex = 0;
  state.relays = item.mode === "cam" ? 1 : item.liveStreams && item.mode === "tv" ? Math.min(4, item.liveStreams.length) : Math.min(2, item.streams.length);
  state.quality = "";

  renderAll();
  scrollSelectedIntoView();
  player.play(item, { auto: !!opts.auto });
}

function closePlayer() {
  player.stop();
  state.selectedKey = null;
  state.videoOpen = false;
  state.status = "idle";
  syncURL();
  renderAll();
}

function selectCountry(code, opts = {}) {
  if (!store.countryByCode.has(code)) return;
  state.country = code;
  state.category = "all";
  state.view = "channels";
  state.query = "";
  state.listLimit = 80;
  state.sheetOpen = true;
  if (state.searchOpen) {
    state.searchOpen = false;
    state.searchPrev = null;
    setSearchUI(false);
  }
  if (opts.silent) state.view = opts.view || "channels";
  if (globe) {
    globe.setSelection(code);
    if (opts.fly !== false) globe.flyToCountry(code);
  }
  updatePins();
  syncURL();
  renderAll();
}

function selectCategory(id) {
  state.category = id === "all" ? "all" : id;
  state.view = id === "all" ? "countries" : "category";
  state.country = null;
  state.listLimit = 80;
  state.query = "";
  closeDrawer();
  updatePins();
  syncURL();
  renderAll();
}

function showFavorites() {
  state.view = "favorites";
  state.country = null;
  state.category = "all";
  state.query = "";
  state.listLimit = 120;
  closeDrawer();
  syncURL();
  renderAll();
}

function goHome() {
  if (state.selectedKey && state.videoOpen) {
    player.stop();
    state.selectedKey = null;
    state.videoOpen = false;
    state.status = "idle";
  }
  state.view = "countries";
  state.country = null;
  state.category = "all";
  state.query = "";
  state.sheetOpen = false;
  state.searchOpen = false;
  setSearchUI(false);
  if (globe) {
    globe.setSelection(null);
    globe.flyToLatLng(22, 16, 2.72);
  }
  updatePins();
  syncURL();
  renderAll();
}

function setMode(mode) {
  if (!MODES[mode] || mode === state.mode) return;
  closeModeMenu();
  player.stop();
  state.mode = mode;
  state.selectedKey = null;
  state.videoOpen = false;
  state.status = "idle";
  state.country = null;
  state.category = "all";
  state.view = "countries";
  state.query = "";
  state.listLimit = 80;
  state.sheetOpen = false;
  state.searchOpen = false;
  state.searchPrev = null;
  setSearchUI(false);
  LS.set("tvglobal.mode", mode);
  $("app").dataset.mode = mode;
  updatePins();
  syncURL();
  renderAll();
}

function goBack() {
  if (state.view === "search" || state.searchOpen) {
    closeSearch();
    return;
  }
  if (state.videoOpen && isPhone()) {
    closePlayer();
    state.view = "channels";
    state.sheetOpen = false;
    renderAll();
    return;
  }
  state.view = "countries";
  state.country = null;
  state.category = "all";
  state.query = "";
  state.sheetOpen = true;
  if (globe) {
    globe.setSelection(null);
    globe.flyToLatLng(22, 16, 2.72);
  }
  updatePins();
  syncURL();
  renderAll();
}

function toggleFavorite(key) {
  if (!key) return;
  if (state.saved.has(key)) {
    state.saved.delete(key);
    toast(t("saved_off"));
  } else {
    state.saved.add(key);
    toast(t("saved_on"));
  }
  LS.set("tvglobal.saved", JSON.stringify([...state.saved]));
  const sc = $("sidebarItems").scrollTop;
  renderSidebar(true);
  renderVideo();
  renderDrawer();
  $("sidebarItems").scrollTop = sc;
}

function randomPick() {
  const mode = state.mode;
  const v = verifiedFor(mode);
  let pool;
  if (state.view === "channels" && state.country) pool = listFor(mode, { country: state.country, verifiedOnly: v }).filter((x) => mode !== "tv" || !v || x.live);
  if (!pool || !pool.length) pool = store.catalog[mode].filter((x) => passesLive(x, v));
  if (mode === "radio") {
    const good = pool.filter((x) => x.votes > 20);
    if (good.length && Math.random() < 0.7) pool = good;
  }
  if (!pool.length) return;
  const cur = state.selectedKey;
  let pick = pool[Math.floor(Math.random() * pool.length)];
  if (pool.length > 1 && pick.key === cur) pick = pool[(pool.indexOf(pick) + 1) % pool.length];
  playItem(pick);
}

async function shareCurrent() {
  const it = selectedItem();
  if (!it) return;
  syncURL();
  const url = location.href;
  try {
    if (navigator.share && isPhone()) {
      await navigator.share({ title: it.name, text: `${it.name} — tvglobal`, url });
      return;
    }
  } catch {
    /* user cancelled or unsupported */
  }
  try {
    await navigator.clipboard.writeText(url);
    toast(t("copied"));
  } catch {
    toast(url);
  }
}

// ───────────────────────────────────────────────────── search

function setSearchUI(open) {
  $("searchBar").hidden = !open;
  $("searchBtn").hidden = open;
  $("randomBtn").hidden = open;
  if (!open) {
    $("searchClear").hidden = true;
    const inp = $("searchInput");
    if (inp) inp.value = "";
  }
}

function openSearch() {
  state.searchPrev = { view: state.view, country: state.country, category: state.category, query: state.query };
  state.searchOpen = true;
  setSearchUI(true);
  $("searchClear").hidden = !$("searchInput").value;
  $("app").classList.add("has-content");
  state.view = "search";
  renderSidebar();
  setTimeout(() => $("searchInput").focus(), 30);
  updateAppClasses();
}

function closeSearch() {
  state.searchOpen = false;
  setSearchUI(false);
  state.query = "";
  const prev = state.searchPrev || { view: "countries", country: null, category: null };
  state.view = prev.view || "countries";
  state.country = prev.country || null;
  state.category = prev.category || "all";
  state.searchPrev = null;
  if (globe) globe.setSelection(state.country);
  updatePins();
  renderAll();
}

// ───────────────────────────────────────────────────── render: header / classes

function renderHeader() {
  const m = MODES[state.mode];
  $("modeIcon").innerHTML = icon(m.icon, 20);
  $("modeButton").setAttribute("aria-label", `Mode: ${t("mode_" + state.mode)}`);
  document.querySelectorAll("#modeMenu .mode-menu-item").forEach((b) => {
    const on = b.dataset.mode === state.mode;
    b.setAttribute("aria-checked", on ? "true" : "false");
  });
  $("randomBtn").setAttribute("aria-label", state.mode === "tv" ? t("random") : state.mode === "radio" ? t("random_station") : t("random_cam"));
}

function updateAppClasses() {
  const app = $("app");
  app.dataset.mode = state.mode;
  app.dataset.view = state.view;
  app.classList.toggle("has-content", state.view !== "countries" || state.searchOpen);
  app.classList.toggle("sheet-open", !!state.sheetOpen);
  app.classList.toggle("video-open", !!state.videoOpen && !!state.selectedKey);
  const dockShown = !$("dock").hidden;
  app.classList.toggle("has-dock", dockShown);
  $("globeHint").hidden = state.videoOpen || state.searchOpen || state.view !== "countries";
}

// ───────────────────────────────────────────────────── render: sidebar

function headerInfo() {
  const mode = state.mode;
  if (state.view === "channels" && state.country) {
    const c = countryOf(state.country);
    const list = listFor(mode, { country: state.country, verifiedOnly: verifiedFor(mode) });
    return {
      title: c.name,
      subtitle: c.tzCity || c.code,
      clock: localClock(c.tz, c.lng),
      clockTz: c.tz,
      clockLng: c.lng,
      back: true,
      prompt: false,
      count: list.length,
    };
  }
  if (state.view === "category") {
    const list = listFor(mode, { category: state.category, verifiedOnly: verifiedFor(mode) });
    return {
      title: catLabel(mode, state.category),
      subtitle: `${fmtNum(list.length)} ${unitFor(mode)}`,
      clock: localTimeNow(),
      clockTz: null,
      back: true,
      prompt: false,
    };
  }
  if (state.view === "favorites") {
    const list = savedItems();
    return {
      title: t("favorites"),
      subtitle: `${fmtNum(list.length)} ${mode === "tv" ? t("channels") : mode === "radio" ? t("stations") : t("cams")}`,
      clock: localTimeNow(),
      clockTz: null,
      back: true,
      prompt: false,
    };
  }
  if (state.view === "search") {
    const q = state.query.trim();
    return {
      title: t("search"),
      subtitle: q ? `“${q.slice(0, 28)}”` : "",
      clock: localTimeNow(),
      clockTz: null,
      back: true,
      prompt: false,
      hideHeader: false,
    };
  }
  // countries
  const counts = countryCounts(mode, "all", verifiedFor(mode));
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  return {
    title: t("select_country"),
    subtitle: "",
    clock: localTimeNow(),
    clockTz: null,
    back: false,
    prompt: true,
    count: total,
  };
}

function localTimeNow() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function emptyBox(ic, msg, actionHtml = "") {
  return `<div class="list-empty"><div class="empty-ico">${icon(ic, 26)}</div><p>${esc(msg)}</p>${actionHtml}</div>`;
}

function offlineAction() {
  return `<button class="list-action" type="button" data-action="show-offline">${icon("tv", 14)}<span>${esc(t("show_offline"))}</span></button>`;
}

function coRow(c, n) {
  return `<button class="co-row${state.country === c.code ? " playing" : ""}" type="button" data-code="${esc(c.code)}" role="listitem">
    <span class="co-flag">${flagImg(c.code)}</span>
    <span class="co-name">${esc(c.name)}</span>
    <span class="co-side">
      <span class="co-count">${fmtNum(n)}</span>
      <span class="co-time" data-tz="${esc(c.tz || "")}" data-lng="${c.lng == null ? "" : c.lng}">${localClock(c.tz, c.lng)}</span>
    </span>
  </button>`;
}

function chRow(item, withMeta = false) {
  const playing = item.key === state.selectedKey;
  const fav = state.saved.has(item.key);
  const mode = state.mode;
  const off = mode === "tv" && item.live === false;
  const c = countryOf(item.country);
  const iconName = mode === "tv" ? "tv" : mode === "radio" ? "radio" : "cam";
  let meta = "";
  if (withMeta) {
    meta = `<span class="ch-meta">${flagImg(item.country)} ${esc(c.name)}${item.city ? " · " + esc(item.city) : ""}</span>`;
  }
  const catShort = (() => {
    const id = item.cats && item.cats[0];
    if (!id) return "";
    const lbl = hasCat(mode, id) ? catLabel(mode, id) : id;
    return `<span class="ch-cat">${esc(lbl)}</span>`;
  })();
  return `<div class="ch-row${playing ? " playing" : ""}${playing && state.status === "locked" ? " is-playing" : ""}${off ? " badge-offline" : ""}" data-key="${esc(item.key)}" role="listitem" tabindex="0">
    <span class="ch-icon">${icon(iconName, 18)}</span>
    <span class="ch-main">
      <span class="ch-name">${esc(item.name)}</span>
      ${meta}
    </span>
    <span class="ch-side">
      ${off ? `<span class="ch-off">${esc(t("offline"))}</span>` : `<span class="ch-live-dot" aria-hidden="true"></span>`}
      ${catShort}
      <span class="ch-eq" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
      <button class="ch-fav${fav ? " on" : ""}" type="button" data-fav="${esc(item.key)}" aria-label="${esc(fav ? t("fav_remove") : t("fav_add"))}">${icon(fav ? "star_fill" : "star", 17)}</button>
    </span>
  </div>`;
}

function renderSidebar(keepScroll = false) {
  const listEl = $("sidebarItems");
  const sc = listEl.scrollTop;
  const info = headerInfo();

  $("headerTitle").textContent = info.title;
  $("headerSubtitle").textContent = info.subtitle || "";
  $("headerClock").textContent = info.clock || "";
  $("headerClock").parentElement.hidden = !info.clock;
  $("backBtn").hidden = !info.back;
  $("sidebarHeader").classList.toggle("is-prompt", !!info.prompt);

  const mode = state.mode;
  const v = verifiedFor(mode);
  let html = "";

  if (state.view === "countries") {
    const counts = countryCounts(mode, "all", v);
    const rows = [...counts.entries()]
      .map(([code, n]) => ({ c: countryOf(code), n }))
      .filter((r) => r.n > 0)
      .sort((a, b) => b.n - a.n || a.c.name.localeCompare(b.c.name));
    if (!rows.length) {
      html = emptyBox("globe", t("no_items"));
    } else {
      html = rows.map(({ c, n }) => coRow(c, n)).join("");
    }
    listEl.innerHTML = html;
    listEl.scrollTop = keepScroll ? sc : 0;
    updateAppClasses();
    return;
  }

  if (state.view === "search" && state.query.trim()) {
    const q = state.query.trim();
    const countries = searchCountries(q);
    const results = listFor(mode, { query: q, verifiedOnly: v });
    const liveCount = results.length;
    if (countries.length) {
      html += `<div class="list-section-label">${esc(t("countries"))} · ${countries.length}</div>`;
      html += countries.map((c) => coRow(c, (countryCounts(mode, "all", v).get(c.code) || 0))).join("");
    }
    if (results.length) {
      html += `<div class="list-section-label">${mode === "tv" ? "TV" : mode === "radio" ? "Radio" : "Webcam"} · ${fmtNum(results.length)}</div>`;
      const limit = Math.min(state.listLimit, results.length);
      for (let i = 0; i < limit; i++) html += chRow(results[i], true);
      if (results.length > limit) {
        html += `<button class="load-more" id="loadMoreBtn" type="button">${esc(t("channels"))} +${fmtNum(results.length - limit)}</button>`;
      }
    } else if (!countries.length) {
      html = emptyBox("search", t("no_results", { q: q.slice(0, 30) }));
    }
    listEl.innerHTML = html;
    listEl.scrollTop = keepScroll ? sc : 0;
    updateAppClasses();
    return;
  }

  if (state.view === "search") {
    listEl.innerHTML = emptyBox("search", t("glow_search_hint"));
    listEl.scrollTop = 0;
    updateAppClasses();
    return;
  }

  if (state.view === "favorites") {
    const items = savedItems();
    if (!items.length) {
      html = emptyBox("star", t("no_favorites"));
    } else {
      const limit = Math.min(state.listLimit, items.length);
      for (let i = 0; i < limit; i++) html += chRow(items[i], false);
      if (items.length > limit) html += `<button class="load-more" id="loadMoreBtn" type="button">+${fmtNum(items.length - limit)}</button>`;
    }
    listEl.innerHTML = html;
    listEl.scrollTop = keepScroll ? sc : 0;
    updateAppClasses();
    return;
  }

  // channels (country) or category
  let items = [];
  if (state.view === "channels" && state.country) items = listFor(mode, { country: state.country, verifiedOnly: v });
  else if (state.view === "category") items = listFor(mode, { category: state.category, verifiedOnly: v });

  if (!items.length) {
    if (state.view === "channels" && mode === "tv" && state.verifiedOnly) {
      html = emptyBox("tv", t("no_live_channels"), offlineAction());
    } else {
      html = emptyBox("tv", t("no_items"));
    }
  } else {
    const limit = Math.min(state.listLimit, items.length);
    for (let i = 0; i < limit; i++) html += chRow(items[i], false);
    if (items.length > limit) {
      html += `<button class="load-more" id="loadMoreBtn" type="button">+${fmtNum(items.length - limit)} ${esc(unitFor(mode))}</button>`;
    }
  }
  listEl.innerHTML = html;
  listEl.scrollTop = keepScroll ? sc : 0;
  updateAppClasses();
}

function updateRowStates() {
  const rows = $("sidebarItems").querySelectorAll(".ch-row");
  rows.forEach((r) => {
    const on = r.dataset.key === state.selectedKey;
    r.classList.toggle("playing", on);
    r.classList.toggle("is-playing", on && state.status === "locked");
  });
}

function scrollSelectedIntoView() {
  requestAnimationFrame(() => {
    const row = $("sidebarItems").querySelector(".ch-row.playing");
    if (row && row.scrollIntoView) row.scrollIntoView({ block: "nearest" });
  });
}

// ───────────────────────────────────────────────────── render: video

function renderVideo() {
  const item = selectedItem();
  const show = state.videoOpen && !!item && item.mode !== "radio";
  const cont = $("videoContainer");
  cont.hidden = !show;
  if (!show) {
    $("videoFrame").dataset.status = "idle";
    return;
  }
  const frame = $("videoFrame");
  const c = countryOf(item.country);
  frame.dataset.mode = item.mode;
  frame.dataset.status = state.status;
  frame.style.setProperty("--accent", MODES[item.mode].accent);

  $("videoTitle").textContent = item.name;
  $("videoSub").textContent = `${c.name}${item.city ? " · " + item.city : ""}${catTxtOf(item, 1) ? " · " + catTxtOf(item, 1) : ""}`;
  $("videoLivePill").dataset.state = state.status;
  $("videoLivePill").querySelector("span").textContent = t("live");

  // status overlay
  const stEl = $("videoStatus");
  const kind = state.status;
  if (kind === "tuning" || kind === "buffering") {
    stEl.hidden = false;
    stEl.dataset.kind = "tuning";
    $("vsTitle").textContent = kind === "buffering" ? t("buffering") : t("connecting");
    $("vsSub").textContent = state.relays > 1 && kind === "tuning" ? t("relay_of", { i: state.relayIndex + 1, n: state.relays }) : item.name;
    $("vsActions").innerHTML = "";
  } else if (kind === "error") {
    stEl.hidden = false;
    stEl.dataset.kind = "error";
    $("vsIcon").innerHTML = icon("info", 26);
    $("vsTitle").textContent = t("playback_failed");
    $("vsSub").textContent = t("playback_failed_sub");
    const acts = [];
    if (item.mode !== "cam" && item.mode !== "tv" && state.relays > 1) acts.push(`<button type="button" class="ghost" data-act="relay">${esc(t("next_relay"))}</button>`);
    acts.push(`<button type="button" data-act="next">${esc(t("next_live"))}</button>`);
    acts.push(`<button type="button" class="ghost" data-act="retry">${esc(t("retry"))}</button>`);
    $("vsActions").innerHTML = acts.join("");
  } else {
    stEl.hidden = true;
  }

  // autoplay-blocked / paused overlay
  const blocked = $("videoBlocked");
  const showBlocked = kind === "blocked" || kind === "paused";
  blocked.hidden = !showBlocked;
  if (showBlocked) {
    blocked.querySelector(".vb-label").textContent = kind === "paused" ? t("tap_to_play") : t("tap_to_play");
  }

  // unmute pill
  const pill = $("unmutePill");
  const showPill = kind === "locked" && state.muted && item.mode !== "cam";
  pill.hidden = !showPill;
  pill.querySelector("span:last-child").textContent = t("tap_to_unmute");

  // notes
  const note = $("videoNote");
  if (item.mode === "cam") {
    note.hidden = false;
    note.textContent = t("webcam_note");
  } else {
    note.hidden = true;
  }

  // controls
  const controls = $("videoControls");
  controls.hidden = item.mode === "cam";
  $("vRelayBtn").hidden = !(item.mode !== "cam" && state.relays > 1);
  syncVolumeUI();
  const fs = !!document.fullscreenElement;
  $("vFullBtn").innerHTML = icon(fs ? "shrink" : "expand", 18);
  $("vFullBtn").setAttribute("aria-label", fs ? t("exit_fullscreen") : t("fullscreen"));
  $("vMuteBtn").innerHTML = icon(state.muted ? "mute" : "vol", 18);
  $("vMuteBtn").setAttribute("aria-label", state.muted ? t("unmute") : t("mute"));

  // action bar
  const fav = state.saved.has(item.key);
  $("vFavBtn").classList.toggle("is-on", fav);
  $("vFavBtn").setAttribute("aria-label", fav ? t("fav_remove") : t("fav_add"));
  $("vFavIcon").innerHTML = icon(fav ? "star_fill" : "star", 19);
  $("vFavLabel").textContent = t("favorite");
  $("vPrevBtn").setAttribute("aria-label", t("prev_channel"));
  $("vNextBtn").setAttribute("aria-label", t("next_channel"));
  $("vCloseBtn").setAttribute("aria-label", t("close_player"));
  $("vShareBtn").setAttribute("aria-label", t("share"));
}

function syncVolumeUI() {
  const pct = Math.round((player ? player.volume : state.volume) * 100);
  for (const id of ["vVolSlider", "dockVolSlider"]) {
    const el = $(id);
    if (el) el.value = String(state.muted ? 0 : pct);
  }
  if (player) {
    state.volume = player.volume;
  }
}

// ───────────────────────────────────────────────────── render: dock

function renderDock() {
  const item = selectedItem();
  const show = !!item && item.mode === "radio" && state.status !== "idle";
  const dock = $("dock");
  dock.hidden = !show;
  if (!show) {
    $("app").classList.remove("has-dock");
    return;
  }
  dock.dataset.status = state.status;
  dock.style.setProperty("--accent", MODES.radio.accent);
  const c = countryOf(item.country);
  $("dockTitle").textContent = item.name;
  $("dockSub").innerHTML = `${flagImg(item.country)} <span>${esc(c.name)}${catTxtOf(item, 1) ? " · " + esc(catTxtOf(item, 1)) : ""}</span>`;
  const paused = state.status === "paused" || state.status === "blocked" || state.status === "error";
  $("dockPlayBtn").innerHTML = icon(paused ? "play" : "pause", 22);
  $("dockPlayBtn").setAttribute("aria-label", paused ? t("play") : t("pause"));
  $("dockMuteBtn").innerHTML = icon(state.muted ? "mute" : "vol", 18);
  $("dockMuteBtn").setAttribute("aria-label", state.muted ? t("unmute") : t("mute"));
  syncVolumeUI();
}

// ───────────────────────────────────────────────────── render: drawer

function drawerItem({ action, iconName, label, count, on, toggle, checked, right }) {
  const attrs = toggle ? `role="switch" aria-checked="${checked ? "true" : "false"}"` : "";
  const tail = toggle
    ? `<span class="switch" aria-hidden="true"></span>`
    : right
    ? `<span class="di-count" style="font-family:inherit;font-size:13px">${esc(right)}</span>`
    : count != null
    ? `<span class="di-count">${fmtNum(count)}</span>`
    : "";
  return `<button class="drawer-item${on ? " on" : ""}${toggle ? " toggle" : ""}" type="button" data-action="${esc(action)}" ${attrs}>
    <span class="di-ico">${icon(iconName, 19)}</span>
    <span class="di-label">${esc(label)}</span>
    ${tail}
  </button>`;
}

function renderDrawer() {
  const mode = state.mode;
  const nav = $("drawerNav");
  const savedCount = savedItems().length;
  let html = "";
  html += drawerItem({ action: "home", iconName: "globe", label: t("all_channels"), on: state.view === "countries" && !state.searchOpen });
  html += drawerItem({ action: "favorites", iconName: "star", label: t("favorites"), count: savedCount, on: state.view === "favorites" });
  html += drawerItem({ action: "random", iconName: "shuffle", label: mode === "tv" ? t("random") : mode === "radio" ? t("random_station") : t("random_cam") });
  html += `<div class="drawer-section">${esc(mode === "tv" ? "TV" : mode === "radio" ? t("mode_radio") : t("mode_cam"))} · ${esc(t("category"))}</div>`;
  const cats = store.cats[mode].filter((id) => id !== "all");
  for (const id of cats) {
    const n = liveCatCount[mode].get(id) || 0;
    if (!n && id !== "top") continue;
    if (id === "top" && !n) continue;
    html += drawerItem({
      action: "cat:" + id,
      iconName: id === "top" ? "spark" : catIcon(mode, id),
      label: catLabel(mode, id),
      count: n,
      on: state.view === "category" && state.category === id,
    });
  }
  html += `<div class="drawer-section">${esc(t("menu"))}</div>`;
  if (mode === "tv") {
    html += drawerItem({ action: "toggle-offline", iconName: "tv", label: t("show_offline"), toggle: true, checked: !state.verifiedOnly });
  }
  html += drawerItem({ action: "lang", iconName: "globe", label: t("menu_language"), right: getLang() === "en" ? "한국어" : "English" });
  html += drawerItem({ action: "about", iconName: "info", label: t("about") });
  nav.innerHTML = html;

  const tvTotal = store.catalog.tv.length;
  const radioTotal = store.catalog.radio.length;
  const camTotal = store.catalog.cam.length;
  $("drawerFoot").innerHTML = `<b>${fmtNum(liveTvCount)}</b> / ${fmtNum(tvTotal)} TV · <b>${fmtNum(radioTotal)}</b> radio · <b>${fmtNum(camTotal)}</b> webcams<br>${esc(t("about_legal"))}`;
}

function openDrawer() {
  state.drawerOpen = true;
  renderDrawer();
  $("drawer").classList.add("open");
  $("drawer").setAttribute("aria-hidden", "false");
  $("drawerOverlay").hidden = false;
  requestAnimationFrame(() => $("drawerOverlay").classList.add("show"));
  $("burgerBtn").setAttribute("aria-expanded", "true");
}
function closeDrawer() {
  state.drawerOpen = false;
  $("drawer").classList.remove("open");
  $("drawer").setAttribute("aria-hidden", "true");
  $("drawerOverlay").classList.remove("show");
  $("burgerBtn").setAttribute("aria-expanded", "false");
  setTimeout(() => {
    if (!state.drawerOpen) $("drawerOverlay").hidden = true;
  }, 230);
}

function toggleModeMenu(force) {
  const menu = $("modeMenu");
  const open = force != null ? force : menu.classList.contains("is-closed");
  menu.classList.toggle("is-closed", !open);
  $("modeButton").setAttribute("aria-expanded", open ? "true" : "false");
}
function closeModeMenu() {
  toggleModeMenu(false);
}

// ───────────────────────────────────────────────────── about modal

function renderAbout() {
  const sect = (h, p) => `<h3>${icon("chev", 12)}<span>${esc(t(h))}</span></h3><p>${esc(t(p))}</p>`;
  $("aboutTitle").textContent = t("about_title");
  $("aboutBody").innerHTML = `
    <p class="am-lead">${esc(t("about_lead"))}</p>
    ${sect("about_h1", "about_p1")}
    ${sect("about_h2", "about_p2")}
    ${sect("about_h3", "about_p3")}
    ${sect("about_h4", "about_p4")}
    ${sect("about_h6", "about_p6")}
    ${sect("about_h5", "about_p5")}
    <p class="am-legal">${esc(t("about_legal"))}</p>`;
  $("aboutClose").textContent = t("about_close");
}

function openAbout() {
  renderAbout();
  $("aboutModal").hidden = false;
}
function closeAbout() {
  $("aboutModal").hidden = true;
}

// ───────────────────────────────────────────────────── clocks

function tickClock() {
  const el = $("headerClock");
  if (!el) return;
  const info = headerInfo();
  el.textContent = info.clock || "";
  $("sidebarItems").querySelectorAll(".co-time[data-tz]").forEach((tEl) => {
    const lng = tEl.dataset.lng === "" || tEl.dataset.lng == null ? null : Number(tEl.dataset.lng);
    tEl.textContent = localClock(tEl.dataset.tz || null, lng);
  });
}

// ───────────────────────────────────────────────────── render all

function renderAll() {
  renderHeader();
  renderSidebar();
  renderVideo();
  renderDock();
  renderDrawer();
  updateAppClasses();
}

// ───────────────────────────────────────────────────── UI bindings

function bindUI() {
  // header
  $("burgerBtn").addEventListener("click", () => (state.drawerOpen ? closeDrawer() : openDrawer()));
  $("drawerClose").addEventListener("click", closeDrawer);
  $("drawerOverlay").addEventListener("click", closeDrawer);
  $("siteLogo").addEventListener("click", (e) => {
    e.preventDefault();
    goHome();
  });

  $("modeButton").addEventListener("click", (e) => {
    e.stopPropagation();
    toggleModeMenu();
  });
  document.querySelectorAll("#modeMenu .mode-menu-item").forEach((b) =>
    b.addEventListener("click", () => setMode(b.dataset.mode))
  );
  document.addEventListener("click", (e) => {
    if (!e.target.closest || !e.target.closest(".mode-wrap")) closeModeMenu();
  });

  $("randomBtn").addEventListener("click", randomPick);
  $("searchBtn").addEventListener("click", openSearch);
  $("searchBack").addEventListener("click", closeSearch);
  $("searchInput").addEventListener("input", (e) => {
    const val = e.target.value;
    $("searchClear").hidden = !val;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.query = val;
      state.view = "search";
      state.listLimit = 80;
      renderSidebar();
      updateAppClasses();
    }, 100);
  });
  $("searchClear").addEventListener("click", () => {
    const inp = $("searchInput");
    inp.value = "";
    state.query = "";
    $("searchClear").hidden = true;
    renderSidebar();
    inp.focus();
  });

  // sidebar header (mobile bottom sheet)
  let sheetDrag = null;
  let sheetJustDragged = false;
  $("sidebarHeader").addEventListener("pointerdown", (e) => {
    if (!isPhone() || state.view !== "countries" || state.videoOpen) return;
    sheetDrag = { y: e.clientY, moved: false };
  });
  $("sidebarHeader").addEventListener("pointermove", (e) => {
    if (!sheetDrag) return;
    if (Math.abs(e.clientY - sheetDrag.y) > 6) sheetDrag.moved = true;
  });
  $("sidebarHeader").addEventListener("pointerup", (e) => {
    if (!sheetDrag) return;
    const d = sheetDrag;
    sheetDrag = null;
    if (!d.moved || !isPhone() || state.view !== "countries" || state.videoOpen) return;
    const dy = e.clientY - d.y;
    if (dy < -28) state.sheetOpen = true;
    else if (dy > 28) state.sheetOpen = false;
    else return;
    sheetJustDragged = true;
    setTimeout(() => (sheetJustDragged = false), 300);
    updateAppClasses();
    renderSidebar();
  });
  $("sidebarHeader").addEventListener("pointercancel", () => (sheetDrag = null));
  $("sidebarHeader").addEventListener("click", (e) => {
    if (!isPhone() || state.view !== "countries" || state.videoOpen) return;
    if (sheetJustDragged || e.target.closest("#backBtn")) return;
    state.sheetOpen = !state.sheetOpen;
    updateAppClasses();
    renderSidebar();
  });

  $("backBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    goBack();
  });

  // sidebar list delegation
  $("sidebarItems").addEventListener("click", (e) => {
    const fav = e.target.closest("[data-fav]");
    if (fav) {
      e.stopPropagation();
      toggleFavorite(fav.dataset.fav);
      return;
    }
    const action = e.target.closest("[data-action]");
    if (action) {
      if (action.dataset.action === "show-offline") setVerifiedOnly(false);
      return;
    }
    if (e.target.closest("#loadMoreBtn")) {
      state.listLimit += 80;
      renderSidebar(true);
      return;
    }
    const co = e.target.closest(".co-row");
    if (co) {
      selectCountry(co.dataset.code);
      return;
    }
    const row = e.target.closest(".ch-row");
    if (row) {
      const item = store.byKey.get(row.dataset.key);
      if (item) playItem(item);
    }
  });
  $("sidebarItems").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const row = e.target.closest ? e.target.closest(".ch-row, .co-row") : null;
    if (!row) return;
    e.preventDefault();
    if (row.classList.contains("co-row")) selectCountry(row.dataset.code);
    else {
      const item = store.byKey.get(row.dataset.key);
      if (item) playItem(item);
    }
  });

  // drawer delegation
  $("drawerNav").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    const act = btn.dataset.action;
    if (act === "home") {
      closeDrawer();
      goHome();
    } else if (act === "favorites") {
      showFavorites();
    } else if (act === "random") {
      closeDrawer();
      randomPick();
    } else if (act.startsWith("cat:")) {
      selectCategory(act.slice(4));
    } else if (act === "toggle-offline") {
      setVerifiedOnly(!state.verifiedOnly);
    } else if (act === "lang") {
      const next = getLang() === "en" ? "ko" : "en";
      setLang(next);
      LS.set("tvglobal.lang", next);
      renderDrawer();
      applyLang();
    } else if (act === "about") {
      closeDrawer();
      openAbout();
    }
  });

  // video actions
  $("vFavBtn").addEventListener("click", () => toggleFavorite(state.selectedKey));
  $("vShareBtn").addEventListener("click", shareCurrent);
  $("vCloseBtn").addEventListener("click", closePlayer);
  $("vPrevBtn").addEventListener("click", () => stepChannel(-1));
  $("vNextBtn").addEventListener("click", () => stepChannel(1));
  $("vMuteBtn").addEventListener("click", () => {
    player.toggleMute();
    state.muted = player.muted;
    syncVolumeUI();
    renderVideo();
    renderDock();
  });
  $("vVolSlider").addEventListener("input", (e) => {
    player.setVolume(Number(e.target.value) / 100);
    state.muted = player.muted;
    syncVolumeUI();
    renderVideo();
  });
  $("vRelayBtn").addEventListener("click", () => player.nextRelay());
  $("vPipBtn").addEventListener("click", async () => {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else if (document.pictureInPictureEnabled && $("video").requestPictureInPicture) await $("video").requestPictureInPicture();
    } catch {
      /* ignore */
    }
  });
  if (!document.pictureInPictureEnabled) $("vPipBtn").hidden = true;

  $("vFullBtn").addEventListener("click", async () => {
    const frame = $("videoFrame");
    if (document.fullscreenElement) {
      try {
        await document.exitFullscreen();
      } catch {
        /* ignore */
      }
      return;
    }
    if (frame.requestFullscreen) {
      try {
        await frame.requestFullscreen();
        return;
      } catch {
        /* fall through */
      }
    }
    const video = $("video");
    if (video.webkitEnterFullscreen) {
      try {
        video.webkitEnterFullscreen();
      } catch {
        /* ignore */
      }
    }
  });
  document.addEventListener("fullscreenchange", () => renderVideo());

  $("videoBlocked").addEventListener("click", () => {
    if (state.status === "paused") {
      player.togglePlay();
    } else {
      player.togglePlay();
      setTimeout(() => {
        if (state.status === "blocked" || state.status === "paused") player.retry();
      }, 250);
    }
  });
  $("unmutePill").addEventListener("click", () => {
    player.unmute();
    state.muted = false;
    syncVolumeUI();
    renderVideo();
    renderDock();
  });
  $("vsActions").addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    const act = b.dataset.act;
    if (act === "retry") player.retry();
    else if (act === "relay") player.nextRelay();
    else if (act === "next") stepChannel(1);
  });

  // dock
  $("dockPlayBtn").addEventListener("click", () => {
    if (!selectedItem()) return;
    if (state.status === "error" || state.status === "blocked") player.retry();
    else player.togglePlay();
  });
  $("dockMuteBtn").addEventListener("click", () => {
    player.toggleMute();
    state.muted = player.muted;
    syncVolumeUI();
    renderDock();
  });
  $("dockVolSlider").addEventListener("input", (e) => {
    player.setVolume(Number(e.target.value) / 100);
    state.muted = player.muted;
    syncVolumeUI();
    renderDock();
  });
  $("dockClose").addEventListener("click", closePlayer);

  // modal
  $("aboutClose").addEventListener("click", closeAbout);
  $("aboutModal").addEventListener("click", (e) => {
    if (e.target === $("aboutModal")) closeAbout();
  });

  // keyboard
  document.addEventListener("keydown", (e) => {
    const tag = e.target && e.target.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") {
      if (e.key === "Escape") {
        e.target.blur();
        if (state.searchOpen) closeSearch();
      }
      return;
    }
    if (e.key === "/") {
      e.preventDefault();
      if (!state.searchOpen) openSearch();
    } else if (e.key === "Escape") {
      if (!$("aboutModal").hidden) closeAbout();
      else if (state.drawerOpen) closeDrawer();
      else if (state.searchOpen) closeSearch();
      else if (state.sheetOpen && isPhone()) {
        state.sheetOpen = false;
        updateAppClasses();
        renderSidebar();
      }
    } else if (e.key === "r" || e.key === "R") randomPick();
    else if (e.key === "m" || e.key === "M") $("vMuteBtn").click();
    else if (e.key === "f" || e.key === "F") toggleFavorite(state.selectedKey);
    else if (e.key === "ArrowRight" && state.videoOpen) stepChannel(1);
    else if (e.key === "ArrowLeft" && state.videoOpen) stepChannel(-1);
  });

  // keep phone/desktop class logic in sync when crossing the breakpoint
  const onResize = () => {
    if (isTouch) $("videoFrame").classList.add("is-touch");
    updateAppClasses();
  };
  if (mqPhone.addEventListener) mqPhone.addEventListener("change", onResize);
  window.addEventListener("resize", onResize);
}

function setVerifiedOnly(v) {
  state.verifiedOnly = !!v;
  LS.set("tvglobal.verifiedOnly", state.verifiedOnly ? "1" : "0");
  computeLiveCounts();
  updatePins();
  renderDrawer();
  renderSidebar();
}

// ───────────────────────────────────────────────────── debug / verification hooks

window.__TVG = {
  state,
  store,
  get globe() {
    return globe;
  },
  get player() {
    return player;
  },
  selectCountry,
  selectCategory,
  setMode,
  playItem,
  stepChannel,
  randomPick,
  closePlayer,
  toggleFavorite,
  setVerifiedOnly,
};

document.addEventListener("DOMContentLoaded", boot);
