// tvglobal — playback engine.
// TV + radio: hls.js for HLS (desktop / Android), native HLS on iPhone/iPad Safari,
// native <audio> for progressive radio, YouTube live embed for webcams.
// A relay that does not start playing within a few seconds is skipped automatically;
// when every relay of a channel is dead the next live channel is tried.

const TV_RELAY_TIMEOUT = 4200;
const RADIO_RELAY_TIMEOUT = 6500;
const STALL_AFTER_LOCK_MS = 9000;
const MAX_RELAYS_TRIED = 4;
const MAX_AUTO_SKIP_TV = 3;
const MAX_AUTO_SKIP_RADIO = 2;

const isIOS = () => {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  if (/iP(hone|od)/.test(ua)) return true;
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
};

export class Player {
  constructor({ video, audio, frame, onStatus, onTrack, onSkip }) {
    this.video = video;
    this.audio = audio;
    this.frame = frame;
    this.onStatus = onStatus || (() => {});
    this.onTrack = onTrack || (() => {});
    this.onSkip = onSkip || null;
    this.hls = null;
    this.item = null;
    this.relays = [];
    this.relayIndex = 0;
    this.session = 0;
    this.token = 0;
    this.timer = null;
    this.stallTimer = null;
    this.bufTimer = null;
    this.autoSkips = 0;
    this._activeEl = null;
    this._lastTime = 0;
    this._ytLoaded = null;

    let vol = 0.8;
    try {
      const v = Number(localStorage.getItem("tvglobal.volume"));
      if (Number.isFinite(v)) vol = v;
    } catch {
      /* ignore */
    }
    this.muted = false;
    this.volume = Math.min(1, Math.max(0, vol));
    this.state = "idle";

    try {
      this.volume = Math.min(1, Math.max(0, this.volume));
      this.audio.volume = this.volume;
      this.video.volume = this.volume;
    } catch {
      /* ignore */
    }

    // iOS Safari wants these attributes to exist as properties too
    for (const a of ["playsinline", "webkit-playsinline"]) {
      try {
        this.video.setAttribute(a, "");
      } catch {
        /* ignore */
      }
    }

    for (const el of [this.video, this.audio]) {
      el.addEventListener("playing", () => {
        if (this._activeEl !== el) return;
        this._lock();
      });
      el.addEventListener("timeupdate", () => {
        if (this._activeEl !== el) return;
        if (this.state === "locked" && el.currentTime !== this._lastTime) {
          this._lastTime = el.currentTime;
          this._armStallWatch();
        }
      });
      el.addEventListener("pause", () => {
        if (this._activeEl !== el || this.state !== "locked" || el.ended) return;
        this.state = "paused";
        this._clearStall();
        this._clearRelayTimer();
        this.onStatus({ state: "paused", item: this.item });
      });
      el.addEventListener("waiting", () => {
        if (this._activeEl !== el || el.paused) return;
        this._clearBuf();
        this.bufTimer = setTimeout(() => {
          this.bufTimer = null;
          if (this._activeEl === el && !el.paused && el.readyState < 3) {
            if (this.state === "locked") this.state = "buffering";
            this.onStatus({ state: "buffering", item: this.item, relayIndex: this.relayIndex, relays: this.relays.length });
          }
        }, 600);
      });
      el.addEventListener("error", () => {
        if (this._activeEl === el) this._fatal("media-error");
      });
      el.addEventListener("ended", () => {
        if (this._activeEl === el) this._fatal("ended");
      });
    }
  }

  _clearRelayTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  _clearBuf() {
    if (this.bufTimer) {
      clearTimeout(this.bufTimer);
      this.bufTimer = null;
    }
  }

  _clearStall() {
    if (this.stallTimer) {
      clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
  }

  _armStallWatch() {
    this._clearStall();
    if (this.state !== "locked") return;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      if (this.state === "locked" && this._activeEl && this._activeEl.readyState < 2) {
        this._fatal("stalled");
      }
    }, STALL_AFTER_LOCK_MS);
  }

  _destroyHls() {
    if (this.hls) {
      try {
        this.hls.destroy();
      } catch {
        /* noop */
      }
      this.hls = null;
    }
  }

  _stopCurrentMedia() {
    this._clearRelayTimer();
    this._clearBuf();
    this._clearStall();
    this._destroyHls();
    const el = this._activeEl;
    this._activeEl = null;
    if (el) {
      try {
        el.pause();
        el.removeAttribute("src");
        el.load();
      } catch {
        /* noop */
      }
    }
  }

  _stopMedia() {
    this._stopCurrentMedia();
    try {
      this.video.pause();
      this.video.removeAttribute("src");
      this.video.load();
      this.video.hidden = true;
    } catch {
      /* noop */
    }
    try {
      this.audio.pause();
      this.audio.removeAttribute("src");
      this.audio.load();
    } catch {
      /* noop */
    }
    if (this._ytLoaded) {
      this.frame.removeEventListener("load", this._ytLoaded);
      this._ytLoaded = null;
    }
    try {
      this.frame.src = "about:blank";
    } catch {
      /* noop */
    }
    this.frame.hidden = true;
  }

  stop() {
    this.session++;
    this.token++;
    this._stopMedia();
    this.item = null;
    this.relays = [];
    this.relayIndex = 0;
    this.autoSkips = 0;
    this.state = "idle";
    this.onStatus({ state: "idle", item: null });
  }

  _relaysFor(item) {
    if (item.mode === "cam") return [];
    const all = item.streams || [];
    if (item.mode === "tv") {
      const live = all.filter((s) => s.live !== false);
      return (live.length ? live : []).slice(0, MAX_RELAYS_TRIED);
    }
    return all.slice(0, 2);
  }

  play(item, opts = {}) {
    if (!item) return;
    this.session++;
    this.token++;
    const sess = this.session;
    this._stopMedia();
    this.item = item;
    if (!opts.auto) this.autoSkips = 0;
    this.relayIndex = 0;
    this._lastTime = 0;

    if (item.mode === "cam") {
      this.state = "tuning";
      this.relays = [{ url: "yt:" + item.yt, live: true }];
      this._playCam(item, sess);
      return;
    }

    this.relays = this._relaysFor(item);
    if (!this.relays.length) {
      this._exhausted("no-relay");
      return;
    }
    this.state = "tuning";
    this._startRelay(sess);
  }

  _startRelay(sess) {
    const item = this.item;
    if (!item || sess !== this.session) return;
    const st = this.relays[this.relayIndex];
    this.state = "tuning";
    this._lastTime = 0;
    this.onStatus({ state: "tuning", item, relayIndex: this.relayIndex, relays: this.relays.length });

    const timeout = item.mode === "radio" ? RADIO_RELAY_TIMEOUT : TV_RELAY_TIMEOUT;
    if (item.mode === "tv") this._playStream(this.video, st.url, true, sess, timeout);
    else {
      const isHls = item.hls || /\.m3u8(\?|$)/i.test(st.url);
      this._playStream(this.audio, st.url, isHls, sess, timeout);
    }
  }

  _playStream(el, url, isHls, sess, timeout) {
    const token = ++this.token;
    const myToken = String(token);
    el.dataset.token = myToken;
    this._activeEl = el;
    if (el === this.video) this.video.hidden = false;
    el.loop = false;
    el.muted = this.muted;
    try {
      el.volume = this.volume;
    } catch {
      /* iOS ignores volume */
    }

    this._clearRelayTimer();
    this._clearStall();
    this._clearBuf();
    this.timer = setTimeout(() => {
      if (sess === this.session && token === this.token && this.state !== "locked") this._fatal("timeout");
    }, timeout);

    const useNativeHls = () => (isIOS() ? true : !(window.Hls && window.Hls.isSupported()));

    if (isHls) {
      if (useNativeHls()) {
        if (!el.canPlayType("application/vnd.apple.mpegurl") && isIOS()) {
          this._fatal("no-hls");
          return;
        }
        const onMeta = () => {
          if (sess === this.session && token === this.token) this._tryPlay(el, token, sess);
        };
        el.addEventListener("loadedmetadata", onMeta, { once: true });
        el.addEventListener("canplay", onMeta, { once: true });
        el.src = url;
        try {
          el.load();
        } catch {
          /* noop */
        }
        // called synchronously inside the tap/click so iOS allows sound
        this._tryPlay(el, token, sess);
      } else {
        const hls = new window.Hls({
          enableWorker: true,
          lowLatencyMode: false,
          backBufferLength: 20,
          maxBufferLength: 16,
          startLevel: 0,
          capLevelToPlayerSize: true,
          manifestLoadingTimeOut: Math.max(2500, timeout - 900),
          manifestLoadingMaxRetry: 0,
          manifestLoadingRetryDelay: 200,
          levelLoadingTimeOut: Math.max(2500, timeout - 900),
          levelLoadingMaxRetry: 0,
          fragLoadingTimeOut: Math.max(3000, timeout),
          fragLoadingMaxRetry: 0,
          startFragPrefetch: true,
        });
        this.hls = hls;
        const alive = () => sess === this.session && token === this.token;
        hls.on(window.Hls.Events.MEDIA_ATTACHED, () => {
          if (alive()) hls.loadSource(url);
        });
        hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
          if (alive()) this._tryPlay(el, token, sess);
        });
        hls.on(window.Hls.Events.LEVEL_SWITCHED, (_e, data) => {
          if (!alive()) return;
          const lvl = hls.levels && hls.levels[hls.currentLevel];
          if (lvl && lvl.height) this.onTrack({ height: lvl.height, bitrate: lvl.bitrate || 0 });
        });
        hls.on(window.Hls.Events.ERROR, (_e, data) => {
          if (!alive() || !data.fatal) return;
          this._fatal(data.type || "hls-error");
        });
        hls.attachMedia(el);
      }
    } else {
      // progressive audio (radio)
      const onMeta = () => {
        if (sess === this.session && token === this.token) this._tryPlay(el, token, sess);
      };
      el.addEventListener("loadedmetadata", onMeta, { once: true });
      el.addEventListener("canplay", onMeta, { once: true });
      el.src = url;
      try {
        el.load();
      } catch {
        /* noop */
      }
      this._tryPlay(el, token, sess);
    }
  }

  _tryPlay(el, token, sess) {
    if (sess !== this.session || token !== this.token) return;
    if (!el.paused) return;
    let p;
    try {
      p = el.play();
    } catch {
      this._blocked();
      return;
    }
    if (p && p.then) {
      p.then(() => {
        /* 'playing' event drives the lock */
      }).catch((err) => {
        if (sess !== this.session || token !== this.token) return;
        const name = err && err.name;
        if (name === "NotAllowedError") {
          if (!this.muted) {
            this._applyMuted(true);
            this.onTrack({ muted: true });
            try {
              const p2 = el.play();
              if (p2 && p2.catch) p2.catch(() => this._blocked());
            } catch {
              this._blocked();
            }
          } else {
            this._blocked();
          }
        } else if (name === "AbortError") {
          /* a new source interrupted this one */
        } else {
          this._fatal(name || "play-failed");
        }
      });
    }
  }

  _blocked() {
    if (this.state === "error") return;
    this._clearRelayTimer();
    this.state = "blocked";
    this.onStatus({ state: "blocked", item: this.item, relayIndex: this.relayIndex, relays: this.relays.length });
  }

  _playCam(item, sess) {
    this.onStatus({ state: "tuning", item, relayIndex: 0, relays: 1 });
    const frame = this.frame;
    frame.hidden = false;
    frame.title = item.name;
    const url = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(item.yt)}?autoplay=1&playsinline=1&rel=0&modestbranding=1&color=white`;
    this._ytLoaded = () => {
      if (sess !== this.session) return;
      this._lock();
      this.onTrack({ codec: "youtube" });
    };
    frame.addEventListener("load", this._ytLoaded, { once: true });
    this._clearRelayTimer();
    this.timer = setTimeout(() => {
      if (sess === this.session && this.state !== "locked") this._fatal("timeout");
    }, 12000);
    frame.src = url;
  }

  _lock() {
    if (this.state === "locked") return;
    this._clearRelayTimer();
    this._clearBuf();
    this.state = "locked";
    this._lastTime = this._activeEl ? this._activeEl.currentTime : 0;
    this.onStatus({
      state: "locked",
      item: this.item,
      relayIndex: this.relayIndex,
      relays: this.relays.length,
    });
    this.onTrack({ muted: this.muted });
    if (this.item && this.item.mode !== "cam") this._armStallWatch();
  }

  _fatal(reason) {
    const item = this.item;
    if (!item) return;
    this._clearRelayTimer();
    this._clearBuf();
    this._clearStall();
    this._destroyHls();
    this._stopCurrentMedia();

    if (this.relayIndex + 1 < this.relays.length) {
      this.relayIndex++;
      this._startRelay(this.session);
      return;
    }
    this._exhausted(reason);
  }

  _exhausted(reason) {
    const item = this.item;
    if (!item) return;
    this._clearRelayTimer();
    this._clearBuf();
    this._clearStall();
    this._destroyHls();
    this._stopCurrentMedia();

    const maxSkips = item.mode === "radio" ? MAX_AUTO_SKIP_RADIO : MAX_AUTO_SKIP_TV;
    if (this.onSkip && this.autoSkips < maxSkips) {
      const next = this.onSkip({ item, reason, skips: this.autoSkips });
      if (next) {
        this.autoSkips++;
        this.play(next, { auto: true });
        return;
      }
    }
    this.state = "error";
    this.onStatus({ state: "error", reason, item, relayIndex: this.relayIndex, relays: this.relays.length });
  }

  nextRelay() {
    const item = this.item;
    if (!item || item.mode === "cam" || this.relays.length < 2) return false;
    this.session++;
    this._stopCurrentMedia();
    this.autoSkips = MAX_AUTO_SKIP_TV;
    this.relayIndex = (this.relayIndex + 1) % this.relays.length;
    this.state = "tuning";
    this._startRelay(this.session);
    return true;
  }

  retry() {
    const item = this.item;
    if (!item) return;
    this.session++;
    this._stopCurrentMedia();
    this.autoSkips = 0;
    this.relayIndex = 0;
    this.state = "tuning";
    if (item.mode === "cam") this._playCam(item, this.session);
    else if (this.relays.length) this._startRelay(this.session);
    else this._exhausted("no-relay");
  }

  togglePlay() {
    const item = this.item;
    if (!item) return false;
    if (item.mode === "cam") return false;
    const el = this._activeEl;
    if (!el) return false;
    if (el.paused) {
      this._tryPlay(el, Number(el.dataset.token), this.session);
    } else {
      el.pause();
    }
    return true;
  }

  _applyMuted(m) {
    this.muted = !!m;
    this.video.muted = this.muted;
    this.audio.muted = this.muted;
  }

  toggleMute() {
    this._applyMuted(!this.muted);
    this.onTrack({ muted: this.muted });
    return this.muted;
  }

  unmute() {
    if (!this.muted) return;
    this._applyMuted(false);
    this.onTrack({ muted: false });
  }

  setVolume(v) {
    this.volume = Math.min(1, Math.max(0, Number(v) || 0));
    try {
      this.video.volume = this.volume;
      this.audio.volume = this.volume;
    } catch {
      /* ignore */
    }
    if (this.volume === 0) this._applyMuted(true);
    else if (this.muted) this._applyMuted(false);
    try {
      localStorage.setItem("tvglobal.volume", String(this.volume));
    } catch {
      /* ignore */
    }
    this.onTrack({ muted: this.muted, volume: this.volume });
  }

  isPaused() {
    if (!this.item || this.item.mode === "cam") return false;
    return this._activeEl ? this._activeEl.paused : true;
  }

  currentTime() {
    return this._activeEl ? this._activeEl.currentTime : 0;
  }

  readyState() {
    if (this.item && this.item.mode === "cam") return 4;
    return this._activeEl ? this._activeEl.readyState : 0;
  }

  videoEl() {
    return this._activeEl;
  }
}
