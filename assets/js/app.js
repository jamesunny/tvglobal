// Signal Atlas — application controller.

import { loadAll, store, listFor, countryCounts, matchesCategory, localClock, utcOffsetLabel, utcClock } from "./data.js";
import { Globe, webglSupported } from "./globe.js";
import { Player } from "./player.js";
import { MODES, CATS, setLang, getLang, t, catLabel, catIcon, hasCat } from "./i18n.js";
import { icon } from "./icons.js";

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pad = (n, w) => String(n).padStart(w, "0");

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

const state = {
  mode: LS.get("sa.mode", "tv"),
  tab: "index",
  country: null,
  category: "all",
  query: "",
  listLimit: 60,
  selectedKey: null,
  monitorOpen: false,
  status: "idle",
  relayIndex: 0,
  relays: 1,
  saved: new Set(JSON.parse(LS.get("sa.saved", "[]") || "[]")),
  muted: false,
  quality: "",
  hover: null,
  booted: false,
};
if (!MODES[state.mode]) state.mode = "tv";

let globe = null;
let player = null;
let searchTimer = null;
let toastTimer = null;

// ------------------------------------------------------------------ helpers

function countryOf(code) {
  return store.countryByCode.get(code) || { code, name: code, flag: "", lat: 0, lng: 0, tz: null, extent: 8 };
}

function accentOf(mode = state.mode) {
  return MODES[mode].accent;
}

function unitLabel(mode = state.mode) {
  return t(MODES[mode].unit);
}

function monogram(name) {
  const words = String(name || "?").replace(/[^\p{L}\p{N}\s]/gu, " ").trim().split(/\s+/);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return String(name || "?").slice(0, 2).toUpperCase();
}

function hashHue(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return Math.abs(h) % 360;
}

function flagImg(code, cls = "") {
  const f = String(code || "").toLowerCase();
  if (!/^[a-z]{2}$/.test(f)) return "";
  return `<span class="flag flag-${f} ${cls}" role="img" aria-label=""></span>`;
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function phones(deg, pos, neg) {
  const v = Math.abs(deg).toFixed(1);
  return `${v}°${deg >= 0 ? pos : neg}`;
}

function toast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("on");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("on"), 2200);
}

// ------------------------------------------------------------------ boot

async function boot() {
  setLang(LS.get("sa.lang", "en"));
  applyI18n();
  try {
    await loadAll();
  } catch (e) {
    console.error(e);
    showBootError();
    return;
  }

  setupGlobe();
  setupPlayer();
  bindUI();
  applyInitialURL();
  state.booted = true;
  document.documentElement.dataset.ready = "true";
  $("app").dataset.ready = "true";

  renderTopbar();
  renderCats();
  renderIndex();
  renderDeck();
  renderMonitor();
  updatePins(true);
  tickClocks();
  setInterval(tickClocks, 1000);
}

function showBootError() {
  const el = $("indexList");
  if (el) {
    el.innerHTML = `<div class="list-empty"><div class="empty-ico">${icon("info", 30)}</div><p>The directory failed to load. Check your connection and reload.</p><button class="ghost-btn" onclick="location.reload()">Reload</button></div>`;
  }
}

function setupGlobe() {
  const canvas = $("globeCanvas");
  if (!webglSupported()) {
    $("globeFallback").hidden = false;
    canvas.hidden = true;
    return;
  }
  try {
    globe = new Globe(canvas, store.geo, {
      onHover: (h) => {
        state.hover = h;
        renderHoverReadout();
      },
      onSelect: (code) => selectCountry(code),
      onTelemetry: (tel) => {
        $("telView").textContent = `${phones(tel.lat, "N", "S")} ${phones(tel.lng, "E", "W")}`;
        if (tel.hover) state.hover = tel.hover;
        else renderHoverReadout();
      },
    });
  } catch (e) {
    console.error("globe init failed", e);
    $("globeFallback").hidden = false;
    canvas.hidden = true;
    globe = null;
  }
}

function setupPlayer() {
  player = new Player({
    video: $("video"),
    audio: $("audio"),
    frame: $("ytFrame"),
    onStatus: onPlayerStatus,
    onTrack: onPlayerTrack,
  });
  $("volSlider").value = String(Math.round(player.volume * 100));
  updateVolumeUI();
}

function applyInitialURL() {
  try {
    const p = new URLSearchParams(location.search);
    const m = p.get("m") || p.get("mode");
    if (m && MODES[m]) state.mode = m;
    const c = p.get("c") || p.get("country");
    if (c && store.countryByCode.has(c.toUpperCase())) state.country = c.toUpperCase();
    const g = p.get("g") || p.get("cat");
    if (g && (g === "all" || store.cats[state.mode].includes(g))) state.category = g;
  } catch {
    /* ignore */
  }
}

// ------------------------------------------------------------------ i18n / static text

function applyI18n() {
  document.querySelectorAll("[data-t]").forEach((el) => (el.textContent = t(el.dataset.t)));
  document.querySelectorAll("[data-tp]").forEach((el) => (el.placeholder = t(el.dataset.tp)));
  const langBtn = $("langBtn");
  if (langBtn) langBtn.textContent = getLang() === "en" ? "한국어" : "English";
  if ($("aboutBody") && store.meta) renderAbout();
}

function updateVolumeUI() {
  const v = $("volSlider");
  if (!v || !player) return;
  const pct = Math.round(player.volume * 100);
  v.value = String(pct);
  v.style.setProperty("--fill", pct + "%");
  $("muteBtn").innerHTML = icon(player.muted ? "mute" : "vol", 17);
}

// ------------------------------------------------------------------ topbar

function renderTopbar() {
  $("brandCount").textContent = `${fmtNum(store.meta.tv.channels)} TV · ${fmtNum(store.meta.radio.stations)} RADIO · ${fmtNum(store.meta.webcams.cams)} CAM`;
  document.querySelectorAll(".mode-btn").forEach((b) => {
    const on = b.dataset.mode === state.mode;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", on ? "true" : "false");
  });
  $("app").dataset.mode = state.mode;
  $("langBtn").textContent = getLang() === "en" ? "한국어" : "English";
  $("aboutBtnLabel").textContent = t("about");
}

// ------------------------------------------------------------------ categories

function renderCats() {
  const mode = state.mode;
  const ids = store.cats[mode] || ["all"];
  const strip = $("catStrip");
  strip.innerHTML = ids
    .map((id) => {
      const on = state.category === id;
      const ico = id === "all" ? "wave" : catIcon(mode, id);
      const label = id === "all" ? t("cat_all") : catLabel(mode, id);
      const n = id === "all" ? store.catalog[mode].length : store.catCount[mode].get(id) || 0;
      return `<button class="cat-chip${on ? " on" : ""}" data-cat="${esc(id)}" role="tab" aria-selected="${on}">${icon(ico, 13)}<span>${esc(label)}</span><em class="mono">${fmtNum(n)}</em></button>`;
    })
    .join("");
}

// ------------------------------------------------------------------ index panel

function savedItems() {
  const list = store.catalog[state.mode];
  return list.filter((it) => state.saved.has(it.key));
}

function computeList() {
  const { mode, country, category, query, tab } = state;
  if (query.trim()) return listFor(mode, { query });
  if (tab === "saved") {
    let arr = savedItems();
    if (category !== "all") arr = arr.filter((x) => matchesCategory(x, category));
    if (country) arr = arr.filter((x) => x.country === country);
    return arr;
  }
  if (country) return listFor(mode, { country, category });
  if (category !== "all") return listFor(mode, { category });
  return [];
}

function renderIndex() {
  const { mode, country, category, query, tab } = state;
  const backBtn = $("backBtn");
  const titleEl = $("indexTitle");
  const metaEl = $("indexMeta");
  const listEl = $("indexList");
  $("tabIndex").classList.toggle("on", tab === "index");
  $("tabSaved").classList.toggle("on", tab === "saved");
  $("tabIndex").setAttribute("aria-selected", tab === "index" ? "true" : "false");
  $("tabSaved").setAttribute("aria-selected", tab === "saved" ? "true" : "false");
  $("savedCount").textContent = String(savedItems().length);

  const countryView = tab === "index" && !query.trim() && !country && category === "all";

  // header
  backBtn.hidden = !(query.trim() ? false : country || category !== "all");
  if (query.trim()) {
    titleEl.innerHTML = `${icon("search", 15)}<span>${esc(t("list_results"))}</span>`;
    metaEl.innerHTML = `<span class="mono">“${esc(query.trim().slice(0, 24))}”</span>`;
  } else if (tab === "saved") {
    titleEl.innerHTML = `${icon("heart", 15)}<span>${esc(t("list_saved"))}</span>`;
    metaEl.innerHTML = `<span class="mono">${fmtNum(savedItems().length)}</span>`;
  } else if (country) {
    const c = countryOf(country);
    titleEl.innerHTML = `<span class="t-flag">${flagImg(c.code)}</span><span>${esc(c.name)}</span>`;
    metaEl.innerHTML = `<span class="mono clock" data-tz="${esc(c.tz || "")}" data-lng="${c.lng == null ? "" : c.lng}">${localClock(c.tz, c.lng)}</span><span class="off">${esc(utcOffsetLabel(c.tz, c.lng))}</span>`;
  } else if (category !== "all") {
    titleEl.innerHTML = `${icon(catIcon(mode, category), 15)}<span>${esc(catLabel(mode, category))}</span>`;
    metaEl.innerHTML = `<span class="mono">${fmtNum(computeList().length)}</span>`;
  } else {
    titleEl.innerHTML = `${icon("globe", 15)}<span>${esc(t("list_countries"))}</span>`;
    const counts = countryCounts(mode, "all");
    metaEl.innerHTML = `<span class="mono">${fmtNum(counts.size)}</span>`;
  }
  $("indexPanel").dataset.view = countryView ? "countries" : "channels";

  if (countryView) {
    renderCountryRows(listEl);
    return;
  }
  renderChannelRows(listEl, computeList());
}

function renderCountryRows(listEl) {
  const mode = state.mode;
  const counts = countryCounts(mode, state.category === "all" ? "all" : state.category);
  const rows = [...counts.entries()]
    .map(([code, n]) => ({ c: countryOf(code), n }))
    .filter((r) => r.n > 0)
    .sort((a, b) => b.n - a.n || a.c.name.localeCompare(b.c.name));
  if (!rows.length) {
    listEl.innerHTML = emptyBox("info", t("empty_list"));
    return;
  }
  const max = rows[0].n;
  const html = rows
    .map(({ c, n }, i) => {
      const w = 6 + 94 * Math.sqrt(n / max);
      const tz = c.tz || "";
      return `<button class="co-row${state.country === c.code ? " on" : ""}" data-code="${esc(c.code)}" role="listitem">
        <span class="co-rank mono">${pad(i + 1, 2)}</span>
        <span class="co-flag">${flagImg(c.code)}</span>
        <span class="co-main">
          <span class="co-name">${esc(c.name)}</span>
          <span class="co-bar"><i style="width:${w.toFixed(1)}%"></i></span>
        </span>
        <span class="co-side">
          <span class="co-count mono">${fmtNum(n)}</span>
          <span class="co-time mono" data-tz="${esc(tz)}" data-lng="${c.lng == null ? "" : c.lng}">${localClock(tz, c.lng)}</span>
        </span>
      </button>`;
    })
    .join("");
  listEl.innerHTML = html;
}

function channelLogo(item) {
  const src = item.mode === "tv" ? item.logo : item.mode === "radio" ? item.favicon : "";
  const hue = hashHue(item.name + item.country);
  const mono = monogram(item.name);
  const fallbackIcon = item.mode === "cam" ? icon("cam", 18) : item.mode === "radio" ? icon("radio", 18) : "";
  return `<span class="ch-logo" style="--h:${hue}">
      ${src ? `<img class="ch-img" src="${esc(src)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ""}
      <span class="ch-mono">${fallbackIcon || esc(mono)}</span>
    </span>`;
}

function channelRow(item) {
  const c = countryOf(item.country);
  const playing = item.key === state.selectedKey;
  const fav = state.saved.has(item.key);
  const cats = item.cats
    .slice(0, 2)
    .map((g) => (hasCat(item.mode, g) ? catLabel(item.mode, g) : g))
    .join(" · ");
  const badges = [];
  if (item.top) badges.push(`<span class="bdg top">${icon("spark", 10)}${esc(t("top"))}</span>`);
  if (item.geo) badges.push(`<span class="bdg lock" title="${esc(t("lock_geo"))}">${icon("lock", 10)}</span>`);
  if (item.part) badges.push(`<span class="bdg part" title="${esc(t("part_time"))}">${icon("clock", 10)}</span>`);
  const relayN = item.streams.length;
  return `<div class="ch-row${playing ? " playing" : ""}" data-key="${esc(item.key)}" role="listitem" tabindex="0">
      <span class="ch-idx mono">${pad((item.idx || 0) + 1, 4)}</span>
      ${channelLogo(item)}
      <span class="ch-main">
        <span class="ch-name">${esc(item.name)}</span>
        <span class="ch-meta"><span class="ch-flag">${flagImg(item.country)}</span> ${esc(c.name)}${cats ? " · " + esc(cats) : ""}${item.mode === "tv" && relayN > 1 ? ` · ${relayN} ${esc(t("relays"))}` : ""}${item.mode === "cam" && item.city ? " · " + esc(item.city) : ""}</span>
        ${badges.length ? `<span class="ch-badges">${badges.join("")}</span>` : ""}
      </span>
      <span class="ch-eq" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
      <button class="ch-fav${fav ? " on" : ""}" data-fav="${esc(item.key)}" aria-label="${fav ? "Remove from saved" : "Save channel"}" title="${fav ? "Remove from saved" : "Save channel"}">${icon("heart", 15)}</button>
    </div>`;
}

function renderChannelRows(listEl, list) {
  if (!list.length) {
    if (state.tab === "saved" && !state.query.trim()) {
      listEl.innerHTML = emptyBox("heart", t("empty_saved"));
    } else if (state.query.trim()) {
      listEl.innerHTML = emptyBox("search", t("empty_search", { q: state.query.trim().slice(0, 30) }));
    } else {
      listEl.innerHTML = emptyBox("wave", t("empty_list"));
    }
    return;
  }
  const limit = Math.min(state.listLimit, list.length);
  let html = "";
  for (let i = 0; i < limit; i++) html += channelRow(list[i]);
  if (list.length > limit) {
    html += `<button class="load-more" id="loadMoreBtn">${esc(t("load_more", { n: fmtNum(list.length - limit) }))}</button>`;
  }
  listEl.innerHTML = html;
  hydrateLogos(listEl);
}

function emptyBox(ic, msg) {
  return `<div class="list-empty"><div class="empty-ico">${icon(ic, 30)}</div><p>${esc(msg)}</p></div>`;
}

// ------------------------------------------------------------------ deck

function selectedItem() {
  return state.selectedKey ? store.byKey.get(state.selectedKey) || null : null;
}

function renderDeck() {
  const item = selectedItem();
  const accent = accentOf(item ? item.mode : state.mode);
  const deck = $("deck");
  deck.style.setProperty("--accent", accent);
  const led = $("deckLed");
  $("playBtn").innerHTML = icon(state.status === "locked" || state.status === "paused" ? (player && player.isPaused() ? "play" : "pause") : "play", 22);
  $("playBtn").title = item ? (player && player.isPaused() ? "Play" : "Pause") : t("scan");

  if (!item) {
    $("deckTile").innerHTML = `<span class="ch-logo ghost" style="--h:174">${icon(MODES[state.mode].icon, 20)}</span>`;
    $("deckName").textContent = t("deck_idle");
    $("deckSub").textContent = t("deck_idle_sub");
    $("deckQuality").textContent = "";
    $("favBtn").classList.remove("on");
    $("favBtn").disabled = true;
    $("deck").dataset.status = "idle";
    renderMeter();
    return;
  }
  const c = countryOf(item.country);
  const logoNode = channelLogo(item).replace('class="ch-logo"', 'class="ch-logo deck-logo"');
  $("deckTile").innerHTML = logoNode;
  $("deckName").textContent = item.name;
  const catTxt = item.cats
    .slice(0, 2)
    .map((g) => (hasCat(item.mode, g) ? catLabel(item.mode, g) : g))
    .join(" · ");
  $("deckSub").innerHTML = `${flagImg(item.country)} ${esc(c.name)} · ${esc(catTxt)} · ${state.mode === "tv" ? "TV" : state.mode === "radio" ? "RADIO" : "WEBCAM"}`;
  $("deckQuality").textContent = state.quality || "";
  const fav = state.saved.has(item.key);
  $("favBtn").classList.toggle("on", fav);
  $("favBtn").disabled = false;
  $("deck").dataset.status = state.status;
  renderMeter();
  hydrateLogos($("deck"));
}

function renderMeter() {
  const bars = $("meterBars");
  const n = 12;
  if (!bars.children.length) {
    for (let i = 0; i < n; i++) {
      const b = document.createElement("i");
      b.style.setProperty("--d", (i * 0.09).toFixed(2) + "s");
      bars.appendChild(b);
    }
  }
  const st = state.status;
  const lbl =
    st === "locked"
      ? t("monitor_locked")
      : st === "tuning"
      ? state.buffering
        ? t("monitor_buffering")
        : t("monitor_tuning")
      : st === "error"
      ? t("monitor_error")
      : selectedItem()
      ? "PAUSED"
      : "IDLE";
  $("meterLbl").textContent = lbl;
  $("deck").dataset.status = st;
}

// ------------------------------------------------------------------ monitor

function renderMonitor() {
  const mon = $("monitor");
  const show = state.monitorOpen && state.selectedKey;
  mon.hidden = !show;
  mon.dataset.status = state.status;
  $("stage").classList.toggle("monitor-open", !!show);
  if (!show) return;
  const item = selectedItem();
  if (!item) return;
  const c = countryOf(item.country);
  mon.dataset.mode = item.mode;
  mon.style.setProperty("--accent", accentOf(item.mode));
  $("monName").textContent = item.name;
  const catTxt = item.cats
    .slice(0, 2)
    .map((g) => (hasCat(item.mode, g) ? catLabel(item.mode, g) : g))
    .join(" · ");
  $("monMeta").innerHTML = `${flagImg(item.country)} ${esc(c.name)}${catTxt ? " · " + esc(catTxt) : ""}${item.city ? " · " + esc(item.city) : ""}`;
  $("monBand").textContent =
    item.mode === "tv"
      ? `CH ${pad((item.idx || 0) + 1, 4)} · ${t("band_tv")}`
      : item.mode === "radio"
      ? `RX ${pad((item.idx || 0) + 1, 4)} · ${t("band_radio")}`
      : `CAM ${pad((item.idx || 0) + 1, 3)} · ${t("band_cam")}`;

  const relays = item.streams.length;
  const relayBtn = $("monRelayBtn");
  relayBtn.hidden = !(item.mode !== "cam" && relays > 1);
  $("monRelayLbl").textContent = `${t("btn_next_relay")} · ${state.relayIndex + 1}/${relays}`;

  const radioViz = $("radioViz");
  radioViz.hidden = item.mode !== "radio";
  $("screen").dataset.mode = item.mode;

  const stateEl = $("screenState");
  const noteEl = $("screenNote");
  if (state.status === "error") {
    stateEl.hidden = false;
    stateEl.dataset.kind = "error";
    $("ssIcon").innerHTML = icon("lock", 30);
    $("ssTitle").textContent = t("monitor_error");
    $("ssSub").textContent = state.errorReason === "timeout" ? t("monitor_error_timeout") : t("monitor_error_sub");
    const actions = [];
    if (item.mode !== "cam" && relays > 1) actions.push(`<button class="ghost-btn primary" data-act="relay">${icon("scan", 14)}<span>${esc(t("btn_next_relay"))} (${state.relayIndex + 1}/${relays})</span></button>`);
    actions.push(`<button class="ghost-btn primary" data-act="scan">${icon("scan", 14)}<span>${esc(t("btn_scan_next"))}</span></button>`);
    actions.push(`<button class="ghost-btn" data-act="retry">${icon("play", 14)}<span>${esc(t("btn_retry"))}</span></button>`);
    $("ssActions").innerHTML = actions.join("");
    noteEl.hidden = true;
  } else if (state.status === "tuning") {
    stateEl.hidden = false;
    stateEl.dataset.kind = "tuning";
    $("ssIcon").innerHTML = icon("wave", 30);
    $("ssTitle").textContent = state.buffering ? t("monitor_buffering") : t("monitor_tuning");
    $("ssSub").textContent = state.buffering ? t("monitor_buffering_sub") : t("monitor_tuning_sub");
    $("ssActions").innerHTML = "";
    noteEl.hidden = true;
  } else if (state.status === "idle") {
    stateEl.hidden = false;
    stateEl.dataset.kind = "tuning";
    $("ssIcon").innerHTML = icon("wave", 30);
    $("ssTitle").textContent = t("monitor_tuning");
    $("ssSub").textContent = t("monitor_tuning_sub");
    $("ssActions").innerHTML = "";
  } else {
    stateEl.hidden = true;
    if (item.mode === "cam") {
      noteEl.hidden = false;
      noteEl.textContent = t("cam_note");
    } else if (state.muted) {
      noteEl.hidden = false;
      noteEl.textContent = t("muted_note");
    } else {
      noteEl.hidden = true;
    }
  }

  // top-line indicator
  const led = $("monLed");
  const stTxt =
    state.status === "locked"
      ? t("monitor_live")
      : state.status === "error"
      ? t("monitor_error")
      : state.status === "tuning"
      ? state.buffering
        ? t("monitor_buffering")
        : t("monitor_tuning")
      : t("monitor_locked");
  $("monState").textContent = stTxt;
}

function renderHoverReadout() {
  const el = $("telHover");
  const h = state.hover;
  if (!h || !h.code) {
    el.innerHTML = `<span class="dim">${esc(t("hover_hint"))}</span>`;
    return;
  }
  const c = countryOf(h.code);
  const counts = state.mode === "tv" ? store.byCountry.tv.get(h.code) : state.mode === "radio" ? store.byCountry.radio.get(h.code) : store.byCountry.cam.get(h.code);
  const n = counts ? counts.length : 0;
  el.innerHTML = `<b>▸ ${flagImg(h.code)} ${esc(c.name)}</b> <span class="mono">${fmtNum(n)} ${esc(unitLabel())}</span> <span class="dim mono">${phones(h.lat, "N", "S")} ${phones(h.lng, "E", "W")}</span>`;
}

// ------------------------------------------------------------------ player callbacks

function onPlayerStatus(ev) {
  const item = ev.item || selectedItem();
  if (ev.state === "idle") {
    state.status = "idle";
    state.quality = "";
  } else if (ev.state === "tuning") {
    state.status = "tuning";
    state.buffering = !!ev.buffering;
    if (!ev.buffering) state.quality = "";
    if (typeof ev.relayIndex === "number") state.relayIndex = ev.relayIndex;
    if (typeof ev.relays === "number") state.relays = ev.relays;
  } else if (ev.state === "locked") {
    state.status = "locked";
    state.buffering = false;
    if (typeof ev.relayIndex === "number") state.relayIndex = ev.relayIndex;
    if (typeof ev.relays === "number") state.relays = ev.relays;
    if (item && item.mode === "radio" && !state.quality) {
      state.quality = [item.bitrate ? item.bitrate + " kbps" : "", item.codec || "", item.hls ? "HLS" : ""].filter(Boolean).join(" · ");
    }
    if (item && item.mode === "cam") state.quality = "YouTube Live";
  } else if (ev.state === "paused") {
    state.status = "paused";
    state.buffering = false;
  } else if (ev.state === "error") {
    state.status = "error";
    state.buffering = false;
    state.errorReason = ev.reason || "offline";
    if (typeof ev.relayIndex === "number") state.relayIndex = ev.relayIndex;
    if (typeof ev.relays === "number") state.relays = ev.relays;
  }
  renderDeck();
  renderMonitor();
  updateRowStates();
}

function onPlayerTrack(info) {
  if (info.muted !== undefined) {
    state.muted = info.muted;
    $("muteBtn").innerHTML = icon(state.muted ? "mute" : "vol", 17);
    if (state.monitorOpen) renderMonitor();
  }
  if (info.height || info.bitrate) {
    const parts = [];
    if (info.height) parts.push(info.height + "p");
    if (info.bitrate) parts.push((info.bitrate / 1e6).toFixed(1) + " Mbps");
    if (parts.length) {
      state.quality = parts.join(" · ");
      $("deckQuality").textContent = state.quality;
    }
  }
  if (info.codec === "youtube") {
    state.quality = "YouTube Live";
    $("deckQuality").textContent = state.quality;
  }
}

function updateRowStates() {
  const rows = $("indexList").querySelectorAll(".ch-row");
  rows.forEach((r) => r.classList.toggle("playing", r.dataset.key === state.selectedKey));
}

// ------------------------------------------------------------------ actions

function updatePins(force = false) {
  if (!globe) return;
  const m = MODES[state.mode];
  const counts = countryCounts(state.mode, state.category === "all" ? "all" : state.category);
  globe.setMode(state.mode, m.accent);
  globe.setPins(counts, m.accent);
  globe.setSelection(state.country);
  if (force) globe.setMode(state.mode, m.accent);
}

function selectCountry(code, opts = {}) {
  if (!store.countryByCode.has(code)) return;
  state.country = code;
  state.tab = "index";
  if (!opts.keepCategory) state.category = "all";
  if (!opts.keepQuery) state.query = "";
  $("searchInput").value = state.query;
  state.listLimit = 60;
  if (globe) {
    globe.setSelection(code);
    if (opts.fly !== false) globe.flyToCountry(code);
  }
  updatePins();
  renderCats();
  renderIndex();
  renderDeck();
  renderMonitor();
}

function selectCategory(id) {
  state.category = state.category === id && id !== "all" ? "all" : id;
  state.tab = "index";
  state.listLimit = 60;
  if (globe && state.category !== "all") globe.setSelection(state.country);
  updatePins();
  renderCats();
  renderIndex();
}

function setMode(mode) {
  if (!MODES[mode] || mode === state.mode) return;
  state.mode = mode;
  state.category = "all";
  state.listLimit = 60;
  state.query = "";
  $("searchInput").value = "";
  LS.set("sa.mode", mode);
  updatePins();
  renderTopbar();
  renderCats();
  renderIndex();
  renderDeck();
  renderMonitor();
}

function playItem(item, opts = {}) {
  if (!item) return;
  state.selectedKey = item.key;
  state.monitorOpen = opts.monitor !== false;
  state.relayIndex = 0;
  state.relays = item.streams.length;
  state.status = "tuning";
  state.quality = "";
  state.country = item.country;
  state.tab = "index";
  if (opts.fly !== false && globe) {
    globe.setSelection(item.country);
    globe.flyToCountry(item.country);
  }
  if (globe) globe.setSelection(item.country);
  updatePins();
  renderCats();
  renderIndex();
  renderDeck();
  renderMonitor();
  player.play(item, 0);
  // nudge hydration of logos
  hydrateLogos($("indexList"));
}

function scan() {
  const mode = state.mode;
  const { country, category } = state;
  let pool = listFor(mode, { country, category });
  if (!pool.length) pool = listFor(mode, { category });
  if (!pool.length) pool = store.catalog[mode];
  if (!pool.length) return;

  // bias part of the draws toward known-good "front of the dial" picks
  let pick = null;
  const r = Math.random();
  if (mode === "tv" && r < 0.38) {
    const top = pool.filter((x) => x.top);
    if (top.length) pick = top[Math.floor(Math.random() * top.length)];
  } else if (mode === "radio" && r < 0.38) {
    const top = pool.filter((x) => x.votes > 50);
    if (top.length) pick = top[Math.floor(Math.random() * top.length)];
  }
  if (!pick) {
    for (let i = 0; i < 6 && !pick; i++) {
      const c = pool[Math.floor(Math.random() * pool.length)];
      if (pool.length < 2 || c.key !== state.selectedKey) pick = c;
    }
  }
  if (!pick) pick = pool[0];
  playItem(pick);
  toast(`${state.mode === "tv" ? "TV" : state.mode === "radio" ? "RADIO" : "WEBCAM"} · ${pick.name}`);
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
  LS.set("sa.saved", JSON.stringify([...state.saved]));
  renderIndex();
  renderDeck();
}

function hydrateLogos(root) {
  if (!root) return;
  root.querySelectorAll("img.ch-img").forEach((img) => {
    if (img.dataset.bound) return;
    img.dataset.bound = "1";
    if (img.complete && img.naturalWidth === 0) img.classList.add("dead");
    img.addEventListener("error", () => img.classList.add("dead"));
  });
}

// ------------------------------------------------------------------ clocks

function tickClocks() {
  const d = new Date();
  const utc = $("telUtc");
  if (utc) utc.textContent = utcClock(d);
  document.querySelectorAll("[data-tz]").forEach((el) => {
    const lng = el.dataset.lng === "" || el.dataset.lng == null ? null : Number(el.dataset.lng);
    el.textContent = localClock(el.dataset.tz || null, lng, d);
  });
  const sel = $("telSel");
  if (sel) {
    if (state.country) {
      const c = countryOf(state.country);
      const counts = store.byCountry[state.mode].get(state.country);
      sel.innerHTML = `<b>${flagImg(c.code)} ${esc(c.name)}</b> <span class="mono" data-tz="${esc(c.tz || "")}" data-lng="${c.lng == null ? "" : c.lng}">${localClock(c.tz, c.lng, d)}</span> <span class="dim mono">${esc(utcOffsetLabel(c.tz, c.lng))}</span> · <span class="mono">${fmtNum(counts ? counts.length : 0)} ${esc(unitLabel())}</span>`;
    } else {
      sel.innerHTML = "";
    }
  }
}

// ------------------------------------------------------------------ modal

function openModal() {
  $("aboutModal").hidden = false;
  document.body.classList.add("modal-open");
}
function closeModal() {
  $("aboutModal").hidden = true;
  document.body.classList.remove("modal-open");
}

// ------------------------------------------------------------------ bindings

function bindUI() {
  // mode switch
  document.querySelectorAll(".mode-btn").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode)));

  // search
  const input = $("searchInput");
  input.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.query = input.value;
      state.listLimit = 60;
      renderIndex();
    }, 110);
  });
  $("searchClear").addEventListener("click", () => {
    input.value = "";
    state.query = "";
    renderIndex();
    input.focus();
  });

  // language
  $("langBtn").addEventListener("click", () => {
    const next = getLang() === "en" ? "ko" : "en";
    setLang(next);
    LS.set("sa.lang", next);
    applyI18n();
    renderTopbar();
    renderCats();
    renderIndex();
    renderDeck();
    renderMonitor();
    renderHoverReadout();
    renderAbout();
    tickClocks();
  });

  // about modal
  $("aboutBtn").addEventListener("click", openModal);
  $("aboutClose").addEventListener("click", closeModal);
  $("aboutModal").addEventListener("click", (e) => {
    if (e.target === $("aboutModal")) closeModal();
  });

  // tabs
  $("tabIndex").addEventListener("click", () => {
    state.tab = "index";
    state.listLimit = 60;
    renderIndex();
  });
  $("tabSaved").addEventListener("click", () => {
    state.tab = "saved";
    state.listLimit = 60;
    state.query = "";
    $("searchInput").value = "";
    renderIndex();
  });
  $("backBtn").addEventListener("click", () => {
    if (state.query) {
      state.query = "";
      $("searchInput").value = "";
    } else if (state.country) {
      state.country = null;
      if (globe) {
        globe.setSelection(null);
        globe.flyToLatLng(22, 16, 2.72);
      }
      updatePins();
      tickClocks();
    } else if (state.category !== "all") {
      state.category = "all";
      updatePins();
      renderCats();
    }
    state.listLimit = 60;
    renderIndex();
  });

  // category strip (delegated)
  $("catStrip").addEventListener("click", (e) => {
    const chip = e.target.closest("[data-cat]");
    if (chip) selectCategory(chip.dataset.cat);
  });

  // index list (delegated)
  $("indexList").addEventListener("click", (e) => {
    const fav = e.target.closest("[data-fav]");
    if (fav) {
      e.stopPropagation();
      toggleFavorite(fav.dataset.fav);
      return;
    }
    if (e.target.closest("#loadMoreBtn")) {
      state.listLimit += 80;
      renderIndex();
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
  $("indexList").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.classList.contains("ch-row")) {
      const item = store.byKey.get(e.target.dataset.key);
      if (item) playItem(item);
    }
  });

  // deck
  $("playBtn").addEventListener("click", () => {
    if (!selectedItem()) scan();
    else player.togglePlay();
  });
  $("scanBtn").addEventListener("click", scan);
  $("favBtn").addEventListener("click", () => toggleFavorite(state.selectedKey));
  $("muteBtn").addEventListener("click", () => {
    const m = player.toggleMute();
    state.muted = m;
    updateVolumeUI();
    renderMonitor();
  });
  $("volSlider").addEventListener("input", (e) => {
    player.setVolume(Number(e.target.value) / 100);
    state.muted = player.muted;
    updateVolumeUI();
    renderMonitor();
  });

  // monitor
  $("monCloseBtn").addEventListener("click", () => {
    state.monitorOpen = false;
    renderMonitor();
  });
  $("monAtlasBtn").addEventListener("click", () => {
    state.monitorOpen = false;
    renderMonitor();
  });
  $("monRelayBtn").addEventListener("click", () => player.nextRelay());
  $("monFullBtn").addEventListener("click", () => {
    const el = $("screen");
    if (document.fullscreenElement) document.exitFullscreen();
    else if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
  });
  $("ssActions").addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    if (b.dataset.act === "relay") player.nextRelay();
    else if (b.dataset.act === "retry") player.retry();
    else if (b.dataset.act === "scan") scan();
  });

  // about modal content rendered once
  renderAbout();

  // keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    if (e.target && /INPUT|TEXTAREA/.test(e.target.tagName)) {
      if (e.key === "Escape") e.target.blur();
      return;
    }
    if (e.key === "/") {
      e.preventDefault();
      $("searchInput").focus();
    } else if (e.key === "Escape") {
      if (!$("aboutModal").hidden) closeModal();
      else if (state.monitorOpen) {
        state.monitorOpen = false;
        renderMonitor();
      }
    } else if (e.key === "r" || e.key === "R") scan();
    else if (e.key === "m" || e.key === "M") $("muteBtn").click();
    else if (e.key === "f" || e.key === "F") toggleFavorite(state.selectedKey);
  });

  window.addEventListener("popstate", () => {
    /* noop — state kept in-page */
  });
}

function renderAbout() {
  const body = $("aboutBody");
  const sect = (h, p) => `<section class="am-sec"><h3>${icon("chev", 12)}<span>${esc(t(h))}</span></h3><p>${esc(t(p))}</p></section>`;
  body.innerHTML = `
    <p class="am-lead">${esc(t("about_lead"))}</p>
    ${sect("about_h1", "about_p1")}
    ${sect("about_h2", "about_p2")}
    ${sect("about_h3", "about_p3")}
    ${sect("about_h4", "about_p4")}
    ${sect("about_h5", "about_p5")}
    <p class="am-legal">${esc(t("about_legal"))}</p>`;
}

// ------------------------------------------------------------------ expose for verification & debugging

window.__SA = {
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
  scan,
  toggleFavorite,
};

document.addEventListener("DOMContentLoaded", boot);
