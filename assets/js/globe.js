// Signal Atlas — the SIGNAL GLOBE.
// A dot-matrix cartographic globe in a teal-and-amber receiver aesthetic:
// stippled land dots, copper borders, teal graticule, live day/night terminator,
// pulsing signal beacons sized by station count, astrolabe rings, smooth fly-to.

import * as THREE from "three";

const DEG = Math.PI / 180;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

function llToVec3(lat, lng, r = 1, out = new THREE.Vector3()) {
  const phi = (90 - lat) * DEG;
  const theta = (lng + 180) * DEG;
  return out.set(-r * Math.sin(phi) * Math.cos(theta), r * Math.cos(phi), r * Math.sin(phi) * Math.sin(theta));
}

function vec3ToLL(v) {
  const r = v.length();
  const lat = 90 - Math.acos(clamp(v.y / r, -1, 1)) / DEG;
  let lng = Math.atan2(v.z, -v.x) / DEG - 180;
  if (lng < -180) lng += 360;
  if (lng > 180) lng -= 360;
  return { lat, lng };
}

function pointInRing(lng, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    const xi = ring[i] / 10, yi = ring[i + 1] / 10;
    const xj = ring[j] / 10, yj = ring[j + 1] / 10;
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Real-time subsolar point (lat/lng of the sun) — drives the day/night shading.
function subsolarPoint(date = new Date()) {
  const n = date.getTime() / 86400000 + 2440587.5 - 2451545.0;
  const L = (280.46 + 0.9856474 * n) * DEG;
  const g = (357.528 + 0.9856003 * n) * DEG;
  const lambda = L + 1.915 * DEG * Math.sin(g) + 0.02 * DEG * Math.sin(2 * g);
  const eps = 23.439 * DEG;
  const decl = Math.asin(Math.sin(eps) * Math.sin(lambda));
  let ra = Math.atan2(Math.cos(eps) * Math.sin(lambda), Math.cos(lambda)) / DEG; // degrees
  if (ra < 0) ra += 360;
  const gmst = 18.697374558 + 24.06570982441908 * n;
  let lng = ((ra - gmst * 15) % 360 + 540) % 360 - 180;
  return { lat: decl / DEG, lng };
}

export function webglSupported() {
  try {
    const c = document.createElement("canvas");
    return !!(c.getContext("webgl2") || c.getContext("webgl"));
  } catch {
    return false;
  }
}

export class Globe {
  constructor(canvas, geo, handlers = {}) {
    this.canvas = canvas;
    this.geo = geo;
    this.handlers = handlers;
    this.disposed = false;
    this.mode = "tv";
    this.accent = new THREE.Color("#ffb547");

    // ---- country lookup tables ----
    this.countryBoxes = [];
    this.countryCentroids = new Map();
    this.countryRings = new Map();
    for (const [code, c] of Object.entries(geo.countries)) {
      let minx = 999, maxx = -999, miny = 999, maxy = -999;
      for (const ring of c.p || []) {
        for (let i = 0; i < ring.length; i += 2) {
          const x = ring[i] / 10, y = ring[i + 1] / 10;
          if (x < minx) minx = x;
          if (x > maxx) maxx = x;
          if (y < miny) miny = y;
          if (y > maxy) maxy = y;
        }
      }
      this.countryCentroids.set(code, c.c);
      this.countryRings.set(code, c.p || []);
      if (c.p && c.p.length) this.countryBoxes.push({ code, minx, maxx, miny, maxy, area: (maxx - minx) * (maxy - miny) });
    }
    this.countryBoxes.sort((a, b) => a.area - b.area);

    // ---- renderer / scene ----
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: "high-performance" });
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.renderer.setPixelRatio(this.dpr);
    this.renderer.setClearColor(0x000000, 0);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(40, 1, 0.1, 120);

    this.view = { lat: 22, lng: 16, dist: 2.72 };
    this.target = null; // flight
    this.vel = { lat: 0, lng: 0 };
    this.autoSpin = true;
    this.lastInteract = 0;
    this.pointers = new Map();
    this.drag = null;
    this.hover = null;
    this.hoverPoint = null;
    this.selection = null;
    this.clock = new THREE.Clock();
    this.time = 0;
    this.sunVec = new THREE.Vector3(1, 0, 0);
    this.telemetryAt = 0;

    this.raycaster = new THREE.Raycaster();
    this.ndc = new THREE.Vector2();

    this._buildScene();
    this._bindEvents();
    this.resize();
    this._lastT = performance.now();
    this._tick = this._tick.bind(this);
    requestAnimationFrame(this._tick);

    this._onVis = () => {
      if (!document.hidden) {
        this._lastT = performance.now();
        this.clock.getDelta();
      }
    };
    document.addEventListener("visibilitychange", this._onVis);
  }

  _buildScene() {
    const scene = this.scene;
    const geo = this.geo;

    // ----- Ocean sphere -----
    const oceanGeo = new THREE.SphereGeometry(1, 96, 64);
    this.oceanMat = new THREE.ShaderMaterial({
      uniforms: {
        uSun: { value: this.sunVec },
        uDeep: { value: new THREE.Color("#05202a") },
        uMid: { value: new THREE.Color("#0f4b58") },
        uLimb: { value: new THREE.Color("#49c2c4") },
        uCam: { value: new THREE.Vector3() },
      },
      vertexShader: /* glsl */ `
        varying vec3 vNormal; varying vec3 vWorldPos; varying vec2 vUv;
        void main(){
          vNormal = normalize(mat3(modelMatrix) * normal);
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldPos = wp.xyz;
          vUv = uv;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uSun; uniform vec3 uDeep; uniform vec3 uMid; uniform vec3 uLimb; uniform vec3 uCam;
        varying vec3 vNormal; varying vec3 vWorldPos; varying vec2 vUv;
        void main(){
          vec3 n = normalize(vNormal);
          vec3 v = normalize(uCam - vWorldPos);
          float ndl = dot(n, uSun);
          float day = smoothstep(-0.2, 0.42, ndl);
          float lat = (vUv.y - 0.5) * 3.14159265;
          float bands = 0.5 + 0.5 * sin(lat * 42.0);
          float fine = 0.5 + 0.5 * sin(lat * 150.0);
          vec3 base = mix(uDeep * 0.5, uMid, day);
          base += vec3(0.02, 0.06, 0.062) * bands * (0.25 + 0.75 * day);
          base += vec3(0.01, 0.028, 0.03) * fine * (0.2 + 0.8 * day);
          float fres = pow(1.0 - max(dot(n, v), 0.0), 2.7);
          vec3 col = base + uLimb * fres * (0.5 + 0.7 * day);
          float term = smoothstep(-0.02, 0.1, ndl) * (1.0 - smoothstep(0.1, 0.34, ndl));
          col += vec3(1.0, 0.56, 0.2) * term * 0.16;
          gl_FragColor = vec4(col, 1.0);
        }`,
    });
    this.ocean = new THREE.Mesh(oceanGeo, this.oceanMat);
    scene.add(this.ocean);

    // ----- Atmosphere halo -----
    const haloMat = new THREE.ShaderMaterial({
      uniforms: { uSun: { value: this.sunVec }, uColor: { value: new THREE.Color("#3fd0d2") } },
      vertexShader: /* glsl */ `
        varying vec3 vNormal; varying vec3 vWorldPos;
        void main(){
          vNormal = normalize(mat3(modelMatrix) * normal);
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldPos = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uSun; uniform vec3 uColor;
        varying vec3 vNormal; varying vec3 vWorldPos;
        void main(){
          vec3 n = normalize(vNormal);
          vec3 v = normalize(cameraPosition - vWorldPos);
          float rim = pow(clamp(1.0 + dot(n, v), 0.0, 1.0), 3.2);
          float day = 0.55 + 0.45 * smoothstep(-0.4, 0.4, dot(n, uSun));
          gl_FragColor = vec4(uColor * rim * day, rim * day * 0.85);
        }`,
      side: THREE.BackSide,
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthWrite: false,
    });
    this.halo = new THREE.Mesh(new THREE.SphereGeometry(1.16, 64, 48), haloMat);
    scene.add(this.halo);

    // ----- Graticule -----
    const gratVerts = [];
    const majorVerts = [];
    const pushSeg = (arr, a, b) => {
      arr.push(a.x, a.y, a.z, b.x, b.y, b.z);
    };
    const pa = new THREE.Vector3(), pb = new THREE.Vector3();
    const R = 1.0022;
    for (let lat = -75; lat <= 75; lat += 15) {
      if (lat === 0) continue;
      for (let lng = -180; lng < 180; lng += 4) {
        llToVec3(lat, lng, R, pa);
        llToVec3(lat, lng + 4, R, pb);
        pushSeg(gratVerts, pa, pb);
      }
    }
    for (let lng = -180; lng < 180; lng += 15) {
      if (lng === 0) continue;
      for (let lat = -88; lat < 88; lat += 4) {
        llToVec3(lat, lng, R, pa);
        llToVec3(lat + 4, lng, R, pb);
        pushSeg(gratVerts, pa, pb);
      }
    }
    for (let lng = -180; lng < 180; lng += 4) {
      llToVec3(0, lng, R + 0.0004, pa);
      llToVec3(0, lng + 4, R + 0.0004, pb);
      pushSeg(majorVerts, pa, pb);
    }
    for (let lat = -88; lat < 88; lat += 4) {
      llToVec3(lat, 0, R + 0.0004, pa);
      llToVec3(lat + 4, 0, R + 0.0004, pb);
      pushSeg(majorVerts, pa, pb);
    }
    const mkLines = (arr, color, opacity) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.Float32BufferAttribute(arr, 3));
      return new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false }));
    };
    scene.add(mkLines(gratVerts, "#2e98a2", 0.3));
    scene.add(mkLines(majorVerts, "#f2a93b", 0.42));

    // ----- Land stipple dots -----
    const dots = geo.dots || [];
    const n = dots.length / 2;
    const pos = new Float32Array(n * 3);
    const seed = new Float32Array(n);
    const v = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      llToVec3(dots[i * 2 + 1] / 10, dots[i * 2] / 10, 1.0045, v);
      pos[i * 3] = v.x;
      pos[i * 3 + 1] = v.y;
      pos[i * 3 + 2] = v.z;
      seed[i] = ((Math.sin(i * 12.9898) * 43758.5453) % 1 + 1) % 1;
    }
    const dotGeo = new THREE.BufferGeometry();
    dotGeo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    dotGeo.setAttribute("aSeed", new THREE.BufferAttribute(seed, 1));
    this.dotMat = new THREE.ShaderMaterial({
      uniforms: {
        uSun: { value: this.sunVec },
        uSize: { value: 2.15 },
        uDpr: { value: this.dpr },
        uDayCol: { value: new THREE.Color("#ffeecb") },
        uNightCol: { value: new THREE.Color("#a07a45") },
        uAccent: { value: new THREE.Color("#ffb547") },
      },
      vertexShader: /* glsl */ `
        attribute float aSeed; uniform vec3 uSun; uniform float uSize; uniform float uDpr;
        varying float vDay; varying float vSeed;
        void main(){
          vec3 nrm = normalize(position);
          float day = smoothstep(-0.2, 0.35, dot(nrm, uSun));
          vDay = day; vSeed = aSeed;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          float s = uSize * uDpr * (1.0 + 0.22 * aSeed) * (2.7 / max(0.6, -mv.z));
          gl_PointSize = clamp(s, 1.0, 12.0 * uDpr);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uDayCol; uniform vec3 uNightCol;
        varying float vDay; varying float vSeed;
        void main(){
          vec2 q = gl_PointCoord - 0.5;
          float d = length(q);
          float a = smoothstep(0.5, 0.26, d);
          vec3 c = mix(uNightCol, uDayCol, vDay);
          gl_FragColor = vec4(c, a * mix(0.35, 0.96, vDay));
        }`,
      transparent: true,
      depthWrite: false,
    });
    this.dots = new THREE.Points(dotGeo, this.dotMat);
    scene.add(this.dots);

    // ----- Country borders (copper thread) -----
    const bv = [];
    for (const code of Object.keys(geo.countries)) {
      const rings = geo.countries[code].p || [];
      for (const ring of rings) {
        for (let i = 0; i < ring.length - 2; i += 2) {
          llToVec3(ring[i + 1] / 10, ring[i] / 10, 1.0036, pa);
          llToVec3(ring[i + 3] / 10, ring[i + 2] / 10, 1.0036, pb);
          pushSeg(bv, pa, pb);
        }
      }
    }
    const borderGeo = new THREE.BufferGeometry();
    borderGeo.setAttribute("position", new THREE.Float32BufferAttribute(bv, 3));
    this.borders = new THREE.LineSegments(
      borderGeo,
      new THREE.LineBasicMaterial({ color: "#f3a948", transparent: true, opacity: 0.5, depthWrite: false })
    );
    scene.add(this.borders);

    // ----- Selection outline (built lazily) -----
    this.selLine = new THREE.LineSegments(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: "#fff0c9", transparent: true, opacity: 0.98, depthWrite: false })
    );
    this.selLine.visible = false;
    this.selLine.renderOrder = 4;
    scene.add(this.selLine);

    // ----- Selection ripples -----
    this.ripples = [];
    for (let i = 0; i < 2; i++) {
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.026, 0.031, 56),
        new THREE.MeshBasicMaterial({ color: "#ffd88f", transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending })
      );
      ring.visible = false;
      ring.renderOrder = 5;
      scene.add(ring);
      this.ripples.push(ring);
    }
    this.selDot = new THREE.Mesh(
      new THREE.CircleGeometry(0.008, 24),
      new THREE.MeshBasicMaterial({ color: "#fff6dd", transparent: true, opacity: 1, side: THREE.DoubleSide, depthWrite: false })
    );
    this.selDot.visible = false;
    scene.add(this.selDot);

    // ----- Signal beacons (pins) -----
    this.pinMat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color("#ffb547") },
        uTime: { value: 0 },
        uDpr: { value: this.dpr },
      },
      vertexShader: /* glsl */ `
        attribute float aSize; attribute float aPhase;
        uniform float uTime; uniform float uDpr;
        varying float vPhase;
        void main(){
          vPhase = aPhase;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          float pulse = 0.86 + 0.14 * sin(uTime * 2.1 + aPhase * 6.2831);
          float s = aSize * uDpr * pulse * (2.6 / max(0.6, -mv.z));
          gl_PointSize = clamp(s, 4.0 * uDpr, 64.0 * uDpr);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor; uniform float uTime;
        varying float vPhase;
        void main(){
          float d = length(gl_PointCoord - 0.5) * 2.0;
          float core = smoothstep(0.36, 0.1, d);
          float ring = smoothstep(0.46, 0.4, d) * (1.0 - smoothstep(0.56, 0.5, d)) * 0.8;
          float halo = smoothstep(1.0, 0.3, d) * 0.32;
          vec3 c = mix(uColor, vec3(1.0, 0.97, 0.88), core * 0.55);
          float pulse = 0.72 + 0.28 * sin(uTime * 2.1 + vPhase * 6.2831);
          gl_FragColor = vec4(c, clamp(core + ring + halo, 0.0, 1.0) * pulse);
        }`,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
    });
    this.pins = new THREE.Points(new THREE.BufferGeometry(), this.pinMat);
    this.pins.renderOrder = 3;
    scene.add(this.pins);

    // ----- Astrolabe rings -----
    const ringGroup = new THREE.Group();
    ringGroup.rotation.x = 23.4 * DEG;
    ringGroup.rotation.y = -0.35;
    const spin = new THREE.Group();
    ringGroup.add(spin);
    const RV = 1.34;
    const tickVerts = [];
    const circle = (r, segs = 180) => {
      const pts = [];
      for (let i = 0; i <= segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        pts.push(Math.cos(a) * r, Math.sin(a) * r, 0);
      }
      return pts;
    };
    const toSegs = (pts) => {
      const out = [];
      for (let i = 0; i < pts.length - 3; i += 3) out.push(pts[i], pts[i + 1], pts[i + 2], pts[i + 3], pts[i + 4], pts[i + 5]);
      return out;
    };
    spin.add(mkLines(toSegs(circle(RV)), "#f2a93b", 0.55));
    spin.add(mkLines(toSegs(circle(RV + 0.035)), "#f2a93b", 0.22));
    spin.add(mkLines(toSegs(circle(RV - 0.035)), "#58d5d5", 0.24));
    for (let a = 0; a < 360; a += 5) {
      const rad = a * DEG;
      const long = a % 30 === 0;
      const r0 = RV + 0.004;
      const r1 = RV + (long ? 0.032 : 0.015);
      tickVerts.push(Math.cos(rad) * r0, Math.sin(rad) * r0, 0, Math.cos(rad) * r1, Math.sin(rad) * r1, 0);
    }
    spin.add(mkLines(tickVerts, "#ffd48a", 0.7));
    // little cardinal pointer on the ring
    const ptrVerts = [];
    const tri = (a0, r0, a1, r1, a2, r2) => {
      const p = (a, r) => [Math.cos(a * DEG) * r, Math.sin(a * DEG) * r, 0];
      ptrVerts.push(...p(a0, r0), ...p(a1, r1), ...p(a1, r1), ...p(a2, r2), ...p(a2, r2), ...p(a0, r0));
    };
    for (const a of [0, 90, 180, 270]) tri(a - 3, RV - 0.07, a, RV - 0.03, a + 3, RV - 0.07);
    spin.add(mkLines(ptrVerts, "#ffd48a", 0.85));
    this.ringSpin = spin;
    this.ringGroup = ringGroup;
    scene.add(ringGroup);

    // ----- Star dust -----
    const N = 520;
    const sp = new Float32Array(N * 3);
    let s = 1234567;
    const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < N; i++) {
      const u = rnd() * 2 - 1;
      const th = rnd() * Math.PI * 2;
      const r = 18 + rnd() * 22;
      const sq = Math.sqrt(1 - u * u);
      sp[i * 3] = Math.cos(th) * sq * r;
      sp[i * 3 + 1] = u * r;
      sp[i * 3 + 2] = Math.sin(th) * sq * r;
    }
    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute("position", new THREE.BufferAttribute(sp, 3));
    this.stars = new THREE.Points(
      starGeo,
      new THREE.PointsMaterial({ color: "#9ad6d3", size: 0.09, sizeAttenuation: true, transparent: true, opacity: 0.55, depthWrite: false })
    );
    scene.add(this.stars);

    this._updateSun();
  }

  _updateSun(date = new Date()) {
    const { lat, lng } = subsolarPoint(date);
    llToVec3(lat, lng, 1, this.sunVec).normalize();
  }

  // ---------- public API ----------

  setMode(mode, accentHex) {
    this.mode = mode;
    this.accent.set(accentHex);
    this.pinMat.uniforms.uColor.value.set(accentHex);
    this.dotMat.uniforms.uAccent.value.set(accentHex);
    for (const r of this.ripples) r.material.color.set(accentHex);
    this.selLine.material.color.set("#fff0c9");
  }

  setPins(countsByCode, colorHex) {
    const codes = [];
    const centroids = this.countryCentroids;
    let max = 1;
    for (const [code, n] of countsByCode) {
      if (!centroids.has(code) || !n) continue;
      codes.push([code, n]);
      if (n > max) max = n;
    }
    const pos = new Float32Array(codes.length * 3);
    const size = new Float32Array(codes.length);
    const phase = new Float32Array(codes.length);
    const v = new THREE.Vector3();
    codes.forEach(([code, n], i) => {
      const c = centroids.get(code);
      llToVec3(c[0], c[1], 1.016, v);
      pos[i * 3] = v.x;
      pos[i * 3 + 1] = v.y;
      pos[i * 3 + 2] = v.z;
      size[i] = 10 + 26 * Math.sqrt(n / max);
      phase[i] = ((i * 0.6180339) % 1);
    });
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    g.setAttribute("aSize", new THREE.BufferAttribute(size, 1));
    g.setAttribute("aPhase", new THREE.BufferAttribute(phase, 1));
    this.pins.geometry.dispose();
    this.pins.geometry = g;
    if (colorHex) this.pinMat.uniforms.uColor.value.set(colorHex);
  }

  setSelection(code) {
    this.selection = code || null;
    if (!code) {
      this.selLine.visible = false;
      this.selDot.visible = false;
      this.ripples.forEach((r) => (r.visible = false));
      return;
    }
    const rings = this.countryRings.get(code) || [];
    const verts = [];
    const a = new THREE.Vector3(), b = new THREE.Vector3();
    const R = 1.007;
    for (const ring of rings) {
      for (let i = 0; i < ring.length - 2; i += 2) {
        llToVec3(ring[i + 1] / 10, ring[i] / 10, R, a);
        llToVec3(ring[i + 3] / 10, ring[i + 2] / 10, R, b);
        verts.push(a.x, a.y, a.z, b.x, b.y, b.z);
      }
    }
    this.selLine.geometry.dispose();
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(verts, 3));
    this.selLine.geometry = g;
    this.selLine.visible = verts.length > 0;

    const c = this.countryCentroids.get(code);
    if (c) {
      const p = llToVec3(c[0], c[1], 1.02, new THREE.Vector3());
      this.selDot.position.copy(p);
      this.selDot.lookAt(p.clone().multiplyScalar(2));
      this.selDot.visible = true;
      for (const r of this.ripples) {
        r.position.copy(p);
        r.lookAt(p.clone().multiplyScalar(2));
        r.visible = true;
        r.material.color.set("#" + this.accent.getHexString());
      }
    }
  }

  flyTo(lat, lng, dist, ms = 1100) {
    let dLng = lng - this.view.lng;
    while (dLng > 180) dLng -= 360;
    while (dLng < -180) dLng += 360;
    this.target = {
      fromLat: this.view.lat,
      fromLng: this.view.lng,
      fromDist: this.view.dist,
      toLat: clamp(lat, -72, 72),
      toLng: this.view.lng + dLng,
      toDist: clamp(dist, 1.62, 4.4),
      t0: performance.now(),
      ms,
    };
    this.vel.lat = this.vel.lng = 0;
    this.lastInteract = performance.now();
  }

  flyToCountry(code, ms = 1100) {
    const c = this.countryCentroids.get(code);
    if (!c) return;
    const box = this.countryBoxes.find((b) => b.code === code);
    let extent = 3;
    if (box) {
      const dLat = box.maxy - box.miny;
      const dLng = (box.maxx - box.minx) * Math.cos((c[0] * Math.PI) / 180);
      extent = Math.max(dLat, dLng);
    }
    const dist = clamp(1.72 + extent * 0.028, 1.72, 2.62);
    this.flyTo(c[0], c[1], dist, ms);
  }

  flyToLatLng(lat, lng, dist = 2.72) {
    this.flyTo(lat, lng, dist, 1200);
  }

  zoomBy(factor) {
    const t = this.target ? this.target.toDist : this.view.dist;
    this.view.dist = clamp(t * factor, 1.55, 4.6);
    this.target = null;
    this.lastInteract = performance.now();
  }

  countryAt(lat, lng) {
    for (const b of this.countryBoxes) {
      if (lng < b.minx || lng > b.maxx || lat < b.miny || lat > b.maxy) continue;
      const rings = this.countryRings.get(b.code) || [];
      for (const ring of rings) if (pointInRing(lng, lat, ring)) return b.code;
    }
    return null;
  }

  resize() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const w = Math.max(1, parent.clientWidth);
    const h = Math.max(1, parent.clientHeight);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.width = w;
    this.height = h;
  }

  // ---------- interaction ----------

  _bindEvents() {
    const el = this.canvas;
    el.style.touchAction = "none";

    el.addEventListener("pointerdown", (e) => {
      el.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this.lastInteract = performance.now();
      this.target = null;
      if (this.pointers.size === 1) {
        this.drag = { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, moved: 0, t: performance.now() };
        this.vel.lat = this.vel.lng = 0;
      } else if (this.pointers.size === 2) {
        this.drag = null;
        const pts = [...this.pointers.values()];
        this.pinch = { d: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y), dist: this.view.dist };
      }
    });

    el.addEventListener("pointermove", (e) => {
      const p = this.pointers.get(e.pointerId);
      if (!p) {
        this._hoverAt(e.clientX, e.clientY);
        return;
      }
      const dx = e.clientX - p.x;
      const dy = e.clientY - p.y;
      p.x = e.clientX;
      p.y = e.clientY;
      this.lastInteract = performance.now();
      if (this.pointers.size === 2 && this.pinch) {
        const pts = [...this.pointers.values()];
        const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        if (d > 0) this.view.dist = clamp((this.pinch.dist * this.pinch.d) / d, 1.55, 4.6);
        return;
      }
      if (this.drag) {
        const k = 0.22 * (this.view.dist / 2.6);
        this.view.lng -= dx * k;
        this.view.lat = clamp(this.view.lat + dy * k, -78, 78);
        this.drag.moved += Math.abs(dx) + Math.abs(dy);
        this.drag.lx = dx;
        this.drag.ly = dy;
        this.vel.lng = -dx * k * 0.55;
        this.vel.lat = dy * k * 0.55;
      }
    });

    const end = (e) => {
      const wasDrag = this.drag;
      this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) this.pinch = null;
      if (this.drag && wasDrag) {
        this.drag = null;
        const held = performance.now() - wasDrag.t;
        if (wasDrag.moved < 6 && held < 600) {
          // a click, not a drag
          this.vel.lat = this.vel.lng = 0;
          this._clickAt(e.clientX, e.clientY);
        }
      }
    };
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
    el.addEventListener("pointerleave", () => {
      if (!this.drag) {
        this.hover = null;
        this.handlers.onHover && this.handlers.onHover(null);
      }
    });

    el.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        this.zoomBy(Math.exp(e.deltaY * 0.0011));
      },
      { passive: false }
    );

    this._ro = new ResizeObserver(() => this.resize());
    this._ro.observe(this.canvas.parentElement);
  }

  _pointerLL(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    this.ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.ndc, this.camera);
    const hits = this.raycaster.intersectObject(this.ocean, false);
    if (!hits.length) return null;
    const ll = vec3ToLL(hits[0].point);
    return ll;
  }

  _hoverAt(clientX, clientY) {
    const ll = this._pointerLL(clientX, clientY);
    if (!ll) {
      if (this.hover) {
        this.hover = null;
        this.handlers.onHover && this.handlers.onHover(null);
      }
      return;
    }
    const code = this.countryAt(ll.lat, ll.lng);
    this.hover = { ...ll, code };
    this.canvas.style.cursor = code ? "pointer" : "grab";
    this.handlers.onHover && this.handlers.onHover(this.hover);
  }

  _clickAt(clientX, clientY) {
    const ll = this._pointerLL(clientX, clientY);
    if (!ll) return;
    const code = this.countryAt(ll.lat, ll.lng);
    if (code) this.handlers.onSelect && this.handlers.onSelect(code);
  }

  // ---------- frame loop ----------

  _tick(now) {
    if (this.disposed) return;
    requestAnimationFrame(this._tick);
    if (document.hidden) return;

    const dt = Math.min(0.05, (now - this._lastT) / 1000 || 0.016);
    this._lastT = now;
    this.time += dt;

    // flight animation
    if (this.target) {
      const t = clamp((now - this.target.t0) / this.target.ms, 0, 1);
      const e = easeInOut(t);
      this.view.lat = this.target.fromLat + (this.target.toLat - this.target.fromLat) * e;
      this.view.lng = this.target.fromLng + (this.target.toLng - this.target.fromLng) * e;
      this.view.dist = this.target.fromDist + (this.target.toDist - this.target.fromDist) * e;
      if (t >= 1) this.target = null;
    } else {
      // inertia
      if (!this.drag) {
        this.view.lng += this.vel.lng;
        this.view.lat = clamp(this.view.lat + this.vel.lat, -78, 78);
        this.vel.lng *= 0.93;
        this.vel.lat *= 0.93;
        if (Math.abs(this.vel.lng) < 0.002) this.vel.lng = 0;
        if (Math.abs(this.vel.lat) < 0.002) this.vel.lat = 0;
      }
      // slow auto spin while idle, no selection
      const idle = now - this.lastInteract > 3500;
      if (this.autoSpin && idle && !this.selection && !this.drag && this.pointers.size === 0) {
        this.view.lng += 1.6 * dt;
      }
    }

    // camera
    const cp = llToVec3(this.view.lat, this.view.lng, this.view.dist, this._camPos || (this._camPos = new THREE.Vector3()));
    this.camera.position.copy(cp);
    this.camera.lookAt(0, 0, 0);
    this.oceanMat.uniforms.uCam.value.copy(cp);

    // sun (refresh every 30 s)
    if (!this._sunAt || now - this._sunAt > 30000) {
      this._updateSun(new Date());
      this._sunAt = now;
    }

    // shader clocks
    this.pinMat.uniforms.uTime.value = this.time;

    // astrolabe rotation + gentle bob
    this.ringSpin.rotation.z = this.time * 0.045;
    this.ringGroup.rotation.x = (23.4 + Math.sin(this.time * 0.11) * 2.2) * DEG;

    // ripples
    if (this.selection) {
      this.ripples.forEach((r, i) => {
        const cycle = ((this.time * 0.55 + i * 0.5) % 1);
        const s = 1 + cycle * 3.4;
        r.scale.set(s, s, s);
        r.material.opacity = (1 - cycle) * 0.85;
      });
      const pulse = 1 + Math.sin(this.time * 3.4) * 0.25;
      this.selDot.scale.set(pulse, pulse, pulse);
    }

    this.renderer.render(this.scene, this.camera);

    // telemetry (throttled ~12/s)
    if (now - this.telemetryAt > 80) {
      this.telemetryAt = now;
      this.handlers.onTelemetry &&
        this.handlers.onTelemetry({
          lat: this.view.lat,
          lng: this.view.lng,
          dist: this.view.dist,
          hover: this.hover,
        });
    }
  }

  dispose() {
    this.disposed = true;
    document.removeEventListener("visibilitychange", this._onVis);
    this._ro && this._ro.disconnect();
    this.renderer.dispose();
  }
}
