# SIGNAL ATLAS — World Receiver

A free worldwide live **TV, radio & webcam** receiver in the browser, wrapped around a stippled 3D signal globe.
Spin the globe, pick a country, tune in. No account, no ads.

**Live:**
- GitHub Pages — https://jamesunny.github.io/tvglobal/
- Vercel — https://tvglobal-six.vercel.app/ (project `tvglobal`, team `pumat-s-projects11`; alias `tvglobal-pumat-s-projects11.vercel.app`. Note `tvglobal.vercel.app` belongs to an unrelated site)

![Signal Atlas](assets/img/og.png)

## Concept & art direction

Where other directories put a rainbow map on a black starfield, Signal Atlas borrows its look from a
**mid-century broadcast receiver crossed with orbital telemetry**:

- Deep cobalt-teal chassis with warm amber phosphor, copper-thread borders and cream ink.
- The globe is a **dot-matrix cartographic instrument** — ~13,000 land stipple points, a 15° graticule,
  country borders as copper threads, a live **day/night terminator** computed from the real position of
  the sun, pulsing signal beacons sized by station count, and a slowly turning astrolabe ring.
- The player lives in a receiver "monitor" with a CRT bezel, signal meter, frequency band readout
  (`CH 4645 · VHF · TV`) and a state machine surface: TUNING → ON AIR / NO SIGNAL.
- The bottom deck is a tactile faceplate: play key, station plate, 12-cell signal meter, volume,
  favourite latch and a big amber **SCAN** key.
- Typeface pairing: Bebas Neue (signage), IBM Plex Mono (telemetry), IBM Plex Sans (UI), all self-hosted.

## Features

- **Three bands**: TV, Radio, Webcams — switched from the top dial.
- **3D globe** (Three.js, vendored): drag to orbit, wheel/pinch to zoom, hover readout, click any country to
  select it; smooth fly-to when a country is chosen or a random station is scanned.
- **Directory** built from public sources and refreshed by a GitHub Action:
  - TV — **8,553 channels in 181 countries** from [IPTV-org](https://github.com/iptv-org/iptv) (https HLS only).
    Each manifest is probed with the same Origin/CORS rules the browser faces, so playable relays are listed first.
  - Radio — **2,776 stations in 232 countries** from [Radio Browser](https://www.radio-browser.info/).
  - Webcams — **71 hand-picked public YouTube live streams in 32 countries** (city, nature, wildlife, space, aurora…).
- **Playback**: `hls.js` for HLS video/audio, native `<audio>` for direct streams, YouTube live embed for webcams.
  Failing relays auto-fall back (up to two more), and the NO SIGNAL surface offers *Next relay*, *Scan next station*, *Retry*.
- **Browse**: country index with local time and UTC offset per country, category bands (29 TV / 16 radio / 11 cam),
  instant search across the current band, favourites saved in `localStorage`, load-more paging.
- **Bilingual**: English by default, 한국어 toggle. All strings live in `assets/js/i18n.js`.
- Keyboard: `/` search, `r` scan, `m` mute, `f` favourite, `Esc` close.

## Project layout

```
index.html                app shell
assets/css/app.css        receiver UI + responsive layout
assets/css/flags.css      generated flag sprite positions
assets/js/app.js          state, rendering, interactions
assets/js/globe.js        Three.js globe: shaders, controls, ray-picking, fly-to
assets/js/player.js       playback engine (hls.js / audio / YouTube embed)
assets/js/data.js         catalog loading, filtering, time helpers
assets/js/i18n.js         EN/KO strings + category metadata
assets/js/icons.js        inline SVG icon set
assets/vendor/            three.module.min.js (r170), hls.min.js (1.5.20)
assets/fonts/             self-hosted woff2 (OFL)
data/                     generated catalogs (tv, radio, webcams, countries, geo, timezones, meta)
scripts/build-data.mjs    directory builder (probes streams + logos, writes data/*.json)
scripts/build-geo.py      Natural Earth 1:50m -> quantised polygons + land stipple dots
scripts/build-flags.py    flag sprite composer
scripts/webcams.seed.json curated webcam source list
.github/workflows/        pages.yml (deploy) · update-directory.yml (weekly refresh)
```

## Build

Static site — no bundler. To refresh the directories locally:

```bash
node scripts/build-data.mjs          # rebuild data/tv.json, radio.json, webcams.json, countries.json, meta.json
node scripts/build-data.mjs --no-probe   # skip network probing (fast)
python3 scripts/build-geo.py         # rebuild data/geo.json from Natural Earth (cached download)
python3 scripts/build-flags.py       # rebuild assets/img/flags.png + assets/css/flags.css
```

`scripts/.cache/probe.json` caches probe verdicts between local runs (`scripts/.cache/` is git-ignored).

## Data sources & credits

- TV directory: [IPTV-org](https://github.com/iptv-org/iptv) public API.
- Radio directory: [Radio Browser](https://www.radio-browser.info/) public API.
- Map geometry: [Natural Earth](https://www.naturalearthdata.com/) (public domain).
- Flags: [flagcdn.com](https://flagcdn.com/) imagery (public domain flag artwork).
- Globe: [Three.js](https://threejs.org/) (MIT). Playback: [hls.js](https://github.com/video-dev/hls.js) (Apache-2.0).
- Fonts: Bebas Neue, IBM Plex Sans/Mono (SIL Open Font License).

Signal Atlas hosts no video or audio. The browser connects directly to public streams; channel and station
names, logos and streams belong to their respective owners.

## License

Code: MIT (see `LICENSE`). Generated directory data inherits the terms of its sources above.
