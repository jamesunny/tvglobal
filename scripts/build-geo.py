#!/usr/bin/env python3
"""Build data/geo.json for Signal Atlas from Natural Earth 1:50m admin-0 countries.

Output (compact, quantised to 0.1 degrees):
  countries[iso2] = { n: name, c: [lat, lng] centroid, p: [ring, ...] }
    ring = flat int array [lon10, lat10, lon10, lat10, ...] (closed)
  dots = flat int array of land stipple points [lon10, lat10, ...]

Source: Natural Earth (public domain) via nvkelso/natural-earth-vector.
"""
import json
import math
import os
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CACHE = os.path.join(HERE, ".cache")
SRC_URL = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_50m_admin_0_countries.geojson"
OUT = os.path.join(ROOT, "data", "geo.json")

# iptv-org uses UK for the United Kingdom; Natural Earth uses GB.
CODE_FIX = {"GB": "UK"}

# Territories without a Natural Earth 1:50m polygon: centroid fallback [lat, lng].
FALLBACK = {
    "BQ": ("Bonaire", 12.18, -68.27),
    "BV": ("Bouvet Island", -54.42, 3.36),
    "CC": ("Cocos Islands", -12.17, 96.83),
    "CX": ("Christmas Island", -10.49, 105.63),
    "GF": ("French Guiana", 3.93, -53.13),
    "GI": ("Gibraltar", 36.14, -5.35),
    "GP": ("Guadeloupe", 16.25, -61.55),
    "MQ": ("Martinique", 14.64, -61.02),
    "RE": ("Reunion", -21.11, 55.53),
    "SJ": ("Svalbard and Jan Mayen", 78.0, 16.0),
    "TK": ("Tokelau", -9.2, -171.83),
    "UM": ("U.S. Minor Outlying Islands", 0.2, -160.0),
    "YT": ("Mayotte", -12.83, 45.15),
}


def fetch():
    os.makedirs(CACHE, exist_ok=True)
    path = os.path.join(CACHE, "ne_50m_admin_0_countries.geojson")
    if not os.path.exists(path):
        print("downloading Natural Earth 50m ...", flush=True)
        req = urllib.request.Request(SRC_URL, headers={"User-Agent": "tvglobal-data-builder"})
        with urllib.request.urlopen(req, timeout=120) as r, open(path, "wb") as f:
            f.write(r.read())
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def simplify(ring, tol):
    """Douglas-Peucker on [lng, lat] list."""
    if len(ring) <= 4:
        return ring
    keep = [False] * len(ring)
    keep[0] = keep[-1] = True
    stack = [(0, len(ring) - 1)]
    t2 = tol * tol
    while stack:
        a, b = stack.pop()
        if b <= a + 1:
            continue
        ax, ay = ring[a]
        bx, by = ring[b]
        dx, dy = bx - ax, by - ay
        den = dx * dx + dy * dy
        best, bi = -1.0, -1
        for i in range(a + 1, b):
            px, py = ring[i]
            if den == 0:
                d2 = (px - ax) ** 2 + (py - ay) ** 2
            else:
                t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / den))
                qx, qy = ax + t * dx, ay + t * dy
                d2 = (px - qx) ** 2 + (py - qy) ** 2
            if d2 > best:
                best, bi = d2, i
        if best > t2:
            keep[bi] = True
            stack.append((a, bi))
            stack.append((bi, b))
    out = [ring[0]] + [ring[i] for i in range(1, len(ring) - 1) if keep[i]] + [ring[-1]]
    return out


def quant(ring):
    """Quantise to 0.1 degree, drop consecutive duplicates."""
    out = []
    last = None
    for lng, lat in ring:
        x = int(round(lng * 10))
        y = int(round(lat * 10))
        x = max(-1800, min(1800, x))
        y = max(-900, min(900, y))
        if last == (x, y):
            continue
        out.append(x)
        out.append(y)
        last = (x, y)
    if len(out) >= 6 and (out[0] != out[-2] or out[1] != out[-1]):
        out.extend((out[0], out[1]))
    return out


def ring_area_centroid(ring):
    """Planar shoelace with cos(lat) correction. Returns (area, cx, cy)."""
    if len(ring) < 3:
        return 0.0, 0.0, 0.0
    lat0 = sum(p[1] for p in ring) / len(ring)
    k = math.cos(math.radians(max(-85.0, min(85.0, lat0))))
    s = 0.0
    cx = 0.0
    cy = 0.0
    for i in range(len(ring) - 1):
        x0, y0 = ring[i][0] * k, ring[i][1]
        x1, y1 = ring[i + 1][0] * k, ring[i + 1][1]
        f = x0 * y1 - x1 * y0
        s += f
        cx += (x0 + x1) * f
        cy += (y0 + y1) * f
    area = abs(s) / 2.0
    if abs(s) < 1e-9:
        return 0.0, sum(p[0] for p in ring) / len(ring), sum(p[1] for p in ring) / len(ring)
    return area, (cx / (3.0 * s)) / k, cy / (3.0 * s)


def main():
    gj = fetch()
    countries = {}
    test_polys = []  # (iso, bbox, [rings(lng,lat)])

    for feat in gj["features"]:
        p = feat["properties"]
        code = p.get("ISO_A2_EH")
        if not code or code == "-99":
            code = p.get("ISO_A2")
        if not code or code == "-99":
            continue
        code = CODE_FIX.get(code, code)
        g = feat.get("geometry")
        if not g:
            continue
        polys = g["coordinates"] if g["type"] == "MultiPolygon" else [g["coordinates"]]
        rings_q = []
        best = None
        for poly in polys:
            ext = poly[0]
            if len(ext) < 4:
                continue
            xs = [c[0] for c in ext]
            ys = [c[1] for c in ext]
            maxdim = max(max(xs) - min(xs), max(ys) - min(ys))
            tol = max(0.012, min(0.16, maxdim / 55.0))
            simp = simplify(ext, tol)
            q = quant(simp)
            if len(q) < 6:
                continue
            rings_q.append(q)
            area, cx, cy = ring_area_centroid(simp)
            if best is None or area > best[0]:
                best = (area, cx, cy)
            test_polys.append((code, (min(xs), min(ys), max(xs), max(ys)), ext))
        if not rings_q or best is None:
            continue
        name = p.get("NAME") or p.get("ADMIN") or code
        entry = countries.get(code)
        if entry:
            entry["p"].extend(rings_q)
        else:
            entry = {"n": name, "c": [round(best[2], 2), round(best[1], 2)], "p": rings_q}
            countries[code] = entry

    # Fallback centroids for tiny territories that have no NE 50m polygon.
    for code, (name, lat, lng) in FALLBACK.items():
        if code not in countries:
            countries[code] = {"n": name, "c": [lat, lng], "p": []}

    # ---- land stipple points (Fibonacci sphere) ----
    n = 46000
    golden = math.pi * (3.0 - math.sqrt(5.0))
    # bucket test polygons by rough 30-degree cell for speed
    grid = {}
    for code, bb, rings in test_polys:
        for gx in range(int((bb[0] + 180) // 30), int((bb[2] + 180) // 30) + 1):
            for gy in range(int((bb[1] + 90) // 30), int((bb[3] + 90) // 30) + 1):
                grid.setdefault((gx, gy), []).append((code, bb, rings))

    def pip(lng, lat, ring):
        inside = False
        j = len(ring) - 1
        for i in range(len(ring)):
            xi, yi = ring[i]
            xj, yj = ring[j]
            if (yi > lat) != (yj > lat) and lng < (xj - xi) * (lat - yi) / (yj - yi) + xi:
                inside = not inside
            j = i
        return inside

    dots = []
    seen = set()
    for i in range(n):
        y = 1 - (i / (n - 1)) * 2
        lat = math.degrees(math.asin(y))
        lng = math.degrees((i * golden) % (2 * math.pi)) - 180.0
        gx = int((lng + 180) // 30)
        gy = int((lat + 90) // 30)
        hit = False
        for code, bb, rings in grid.get((gx, gy), ()):
            if lng < bb[0] or lng > bb[2] or lat < bb[1] or lat > bb[3]:
                continue
            if pip(lng, lat, rings):
                hit = True
                break
        if not hit:
            continue
        q = (int(round(lng * 10)), int(round(lat * 10)))
        if q in seen:
            continue
        seen.add(q)
        dots.append(q[0])
        dots.append(q[1])

    out = {"generated": "natural-earth-50m", "countries": countries, "dots": dots}
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(out, f, separators=(",", ":"), ensure_ascii=False)
    size = os.path.getsize(OUT)
    print(f"geo.json: {len(countries)} countries, {len(dots)//2} dots, {size/1024:.0f} KB")


if __name__ == "__main__":
    main()
