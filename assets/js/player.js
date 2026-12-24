// Signal Atlas — playback engine.
// TV + radio: hls.js for HLS, native media for direct streams, auto relay fallback.
// Webcams: YouTube live embed.

const TV_TIMEOUT = 14000;
const RADIO_TIMEOUT = 12000;

export class Player {
  constructor({ video, audio, frame, onStatus, onTrack }) {
    this.video = video;
    this.audio = audio;
    this.frame = frame;
    this.onStatus = onStatus || (() => {});
    this.onTrack = onTrack || (() => {});
    this.hls = null;
    this.item = null;
    this.relayIndex = 0;
    this.session = 0;
    this.timer = null;
    this.bufTimer = null;
    this.autoTries = 0;
    this.muted = false;
    this.volume = Number(localStorage.getItem("sa.volume") || 0.8);
    this.audio.volume = this.volume;
    this.video.volume = this.volume;
    this.state = "idle";
    this._ytLoaded = null;

    for (const el of [this.video, this.audio]) {
      el.addEventListener("playing", () => {
        if (this._activeEl === el) this._lock();
      });
      el.addEventListener("pause", () => {
        if (this._activeEl === el && this.state === "locked" && !el.ended) {
          this.state = "paused";
          this._clearBuf();
          this.onStatus({ state: "paused", item: this.item });
        }
      });
      el.addEventListener("waiting", () => {
        if (this._activeEl !== el || this.state !== "locked") return;
        this.state = "tuning";
        // only surface the BUFFERING overlay if the stall lasts a moment
        this._clearBuf();
        this.bufTimer = setTimeout(() => {
          this.bufTimer = null;
          if (this._activeEl === el && this.state === "tuning" && el.readyState < 3) {
            this.onStatus({ state: "tuning", item: this.item, buffering: true });
          }
        }, 650);
      });
      el.addEventListener("error", () => {
        if (this._activeEl === el) this._fail();
      });
    }
  }

  _clearTimer() {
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

  _stopMedia() {
    this._activeEl = null;
    this._clearTimer();
    this._clearBuf();
    this._destroyHls();
    try {
      this.video.pause();
      this.video.removeAttribute("src");
      this.video.load();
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
    this.frame.src = "about:blank";
    this.frame.hidden = true;
    this.video.hidden = true;
  }

  stop() {
    this.session++;
    this._stopMedia();
    this.item = null;
    this.state = "idle";
    this.onStatus({ state: "idle", item: null });
  }

  play(item, relayIndex = 0) {
    this.session++;
    const sess = this.session;
    this._stopMedia();
    this.item = item;
    this.autoTries = 0;
    this.state = "tuning";
    this.relayIndex = 0;

    if (item.mode === "cam") {
      this._playCam(item, sess);
      return;
    }
    const streams = item.streams || [];
    if (!streams.length) {
      this._fail();
      return;
    }
    this.relayIndex = relayIndex < streams.length ? relayIndex : 0;
    this._startRelay(sess);
  }

  _startRelay(sess) {
    const item = this.item;
    const st = item.streams[this.relayIndex];
    const relays = item.streams.length;
    this.state = "tuning";
    this.onStatus({ state: "tuning", item, relayIndex: this.relayIndex, relays });

    if (item.mode === "tv") {
      this._playMedia(this.video, st.url, true, sess, TV_TIMEOUT);
    } else {
      // radio: direct stream or HLS audio
      const isHls = item.hls || /\.m3u8(\?|$)/i.test(st.url);
      this._playMedia(this.audio, st.url, isHls, sess, RADIO_TIMEOUT);
    }
  }

  _playMedia(el, url, isHls, sess, timeout) {
    this._activeEl = el;
    el.hidden = el === this.video;
    if (el === this.video) this.video.hidden = false;
    el.muted = this.muted;
    el.volume = this.volume;

    this._clearTimer();
    this.timer = setTimeout(() => {
      if (sess === this.session && this.state !== "locked") this._fail("timeout");
    }, timeout);

    const nativeHls = el.canPlayType("application/vnd.apple.mpegurl");

    if (isHls && window.Hls && window.Hls.isSupported() && !nativeHls) {
      const hls = new window.Hls({
        enableWorker: true,
        lowLatencyMode: false,
        backBufferLength: 30,
        maxBufferLength: 20,
        manifestLoadingTimeOut: 9000,
        manifestLoadingMaxRetry: 1,
        manifestLoadingRetryDelay: 700,
        levelLoadingTimeOut: 9000,
        levelLoadingMaxRetry: 1,
        fragLoadingTimeOut: 12000,
        fragLoadingMaxRetry: 2,
        startFragPrefetch: true,
      });
      this.hls = hls;
      hls.on(window.Hls.Events.MEDIA_ATTACHED, () => hls.loadSource(url));
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        if (sess === this.session) this._tryPlay(el);
      });
      hls.on(window.Hls.Events.LEVEL_SWITCHED, (_e, data) => {
        if (sess !== this.session) return;
        const lvl = hls.levels && hls.levels[hls.currentLevel];
        if (lvl) this.onTrack({ height: lvl.height || 0, bitrate: lvl.bitrate || 0, codec: "hls" });
      });
      hls.on(window.Hls.Events.ERROR, (_e, data) => {
        if (sess !== this.session || !data.fatal) return;
        this._fatal(data);
      });
      hls.attachMedia(el);
    } else if (isHls && !nativeHls) {
      this._fail();
    } else {
      el.src = url;
      el.addEventListener("loadedmetadata", () => {
        if (sess === this.session) this._tryPlay(el);
      }, { once: true });
      el.addEventListener("canplay", () => {
        if (sess === this.session) this._tryPlay(el);
      }, { once: true });
      el.load();
      // some browsers need an explicit play for streams without metadata events
      this._tryPlay(el);
    }
  }

  _tryPlay(el) {
    if (!el.paused) return;
    let p;
    try {
      p = el.play();
    } catch {
      return;
    }
    if (p && p.catch) {
      p.catch((err) => {
        if (err && err.name === "NotAllowedError" && !this.muted) {
          this.muted = true;
          el.muted = true;
          this.onTrack({ muted: true });
          el.play().catch(() => {});
        }
      });
    }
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
      this.onTrack({ codec: "youtube", height: 0, bitrate: 0 });
    };
    frame.addEventListener("load", this._ytLoaded, { once: true });
    this._clearTimer();
    this.timer = setTimeout(() => {
      if (sess === this.session && this.state !== "locked" && !frame.src.startsWith("https://www.youtube")) {
        this._fail("timeout");
      }
    }, 15000);
    frame.src = url;
  }

  _lock() {
    this._clearTimer();
    this._clearBuf();
    if (this.state === "locked") return;
    this.state = "locked";
    this.onStatus({ state: "locked", item: this.item, relayIndex: this.relayIndex, relays: this.item.streams.length });
    this.onTrack({ muted: this.muted });
  }

  _fatal() {
    const item = this.item;
    if (!item) return;
    const relays = item.streams.length;
    if (relays > 1 && this.autoTries < 2) {
      this.autoTries++;
      const next = (this.relayIndex + 1) % relays;
      this.relayIndex = next;
      this._destroyHls();
      this._stopCurrentMedia();
      this._startRelay(this.session);
      return;
    }
    this._fail();
  }

  _stopCurrentMedia() {
    this._clearTimer();
    try {
      if (this._activeEl) {
        this._activeEl.pause();
        this._activeEl.removeAttribute("src");
        this._activeEl.load();
      }
    } catch {
      /* noop */
    }
  }

  _fail(reason = "offline") {
    if (this.state === "error") return;
    this._clearTimer();
    this._clearBuf();
    this._destroyHls();
    this._stopCurrentMedia();
    this.state = "error";
    this.onStatus({ state: "error", reason, item: this.item, relayIndex: this.relayIndex, relays: this.item ? this.item.streams.length : 0 });
  }

  nextRelay() {
    const item = this.item;
    if (!item || item.mode === "cam" || item.streams.length < 2) return false;
    this.session++;
    this._stopCurrentMedia();
    this._destroyHls();
    this.autoTries = 2;
    this.relayIndex = (this.relayIndex + 1) % item.streams.length;
    this._startRelay(this.session);
    return true;
  }

  retry() {
    const item = this.item;
    if (!item) return;
    this.session++;
    this._stopCurrentMedia();
    this._destroyHls();
    this.autoTries = 0;
    if (item.mode === "cam") this._playCam(item, this.session);
    else this._startRelay(this.session);
  }

  togglePlay() {
    const item = this.item;
    if (!item) return;
    if (item.mode === "cam") {
      this.session++;
      this._stopMedia();
      this._playCam(item, this.session);
      return;
    }
    const el = this._activeEl;
    if (!el) return;
    if (el.paused) {
      el.play().catch(() => {});
    } else {
      el.pause();
    }
  }

  toggleMute() {
    this.muted = !this.muted;
    this.video.muted = this.muted;
    this.audio.muted = this.muted;
    this.onTrack({ muted: this.muted });
    return this.muted;
  }

  setVolume(v) {
    this.volume = Math.min(1, Math.max(0, v));
    this.video.volume = this.volume;
    this.audio.volume = this.volume;
    if (this.volume === 0) this.muted = true;
    else if (this.muted) this.muted = false;
    this.video.muted = this.muted;
    this.audio.muted = this.muted;
    try {
      localStorage.setItem("sa.volume", String(this.volume));
    } catch {
      /* ignore */
    }
    this.onTrack({ muted: this.muted, volume: this.volume });
  }

  isPaused() {
    if (!this.item) return true;
    if (this.item.mode === "cam") return false;
    return this._activeEl ? this._activeEl.paused : true;
  }
}
