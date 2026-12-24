# SIGNAL ATLAS — World Receiver

A free worldwide live **TV, radio & webcam** receiver in the browser, wrapped around a stippled 3D signal globe.
Spin the globe, pick a country, tune in. No account, no ads.

**Live:**
- GitHub Pages — https://jamesunny.github.io/tvglobal/
- Vercel — https://tvglobal-six.vercel.app/ (project `tvglobal`, team `pumat-s-projects11`; alias `tvglobal-pumat-s-projects11.vercel.app`. Note `tvglobal.vercel.app` belongs to an unrelated site)

![Signal Atlas](assets/img/og.png)

## Concept & design

tvglobal keeps the simple, familiar structure of a world receiver: a slim top bar, a full-stage 3D globe,
a country/channel sidebar on the right (a bottom sheet on phones) and a single video card when a channel
plays. On phones the video sits at the top of the screen with the channel list right underneath.

- Calm near-black palette, cyan selection pill, green back control, IBM Plex Sans/Mono.
- The globe is a **dot-matrix cartographic instrument** — ~13,000 land stipple points, a 15° graticule,
  country borders, a live **day/night terminator** computed from the real position of the sun, pulsing
  signal beacons sized by station count, and a slowly turning astrolabe ring.
- Playback is one tap: a channel row opens the player card with Favorite, Share, Prev / Next and Close,
  custom mute / volume / PiP / fullscreen controls, a LIVE badge and a tap-to-unmute pill.
- Radio plays in a slim bottom dock with an equalizer, title and play / volume controls.
- Drawer (burger) holds Favorites, Random, category bands, the offline-channel switch, language and About.

## Features

- **Three bands**: TV, Radio, Webcams — switched from the header mode menu.
- **3D globe** (Three.js, vendored): drag to orbit, wheel/pinch to zoom, click any country to
  select it; smooth fly-to when a country is chosen.
- **Directory** built from public sources and refreshed by a GitHub Action:
  - TV — **8,553 channels in 181 countries** from [IPTV-org](https://github.com/iptv-org/iptv) (https HLS only).
    Every relay is probed end-to-end by `scripts/probe-live.py` (master → variant → first media segment, CORS
    included) and only channels that actually play are listed by default — currently **4,404 live channels**.
  - Radio — **2,776 stations in 232 countries** from [Radio Browser](https://www.radio-browser.info/).
  - Webcams — **71 hand-picked public YouTube live streams in 32 countries** (city, nature, wildlife, space, aurora…).
- **Playback**: `hls.js` for HLS on desktop/Android, **native HLS on iPhone/iPad** (`playsinline`), native `<audio>`
  for direct radio streams, YouTube live embed for webcams. A relay that has not started within ~4 s is skipped
  to the next relay, and when a whole channel is dead the player hops to the next live channel automatically.
  Autoplay that is blocked falls back to muted playback with a tap-to-unmute pill.
- **Browse**: country list ordered by live channel count with local time per country, category bands in the
  drawer, instant search across channels and countries, favorites saved in `localStorage`, load-more paging,
  and an optional “Show offline channels” switch.
- **Bilingual**: English/Korean with auto-detection, toggle in the drawer. Strings live in `assets/js/i18n.js`.
- Keyboard: `/` search, `r` random, `m` mute, `f` favorite, `←/→` prev/next channel, `Esc` close.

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
scripts/build-data.mjs    directory builder (probes manifests + logos, writes data/*.json, runs probe-live.py)
scripts/probe-live.py     end-to-end relay probe: manifest -> variant -> first segment, writes live flags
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
