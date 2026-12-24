#!/usr/bin/env python3
"""Dev helper: search YouTube live results for webcam candidates and verify liveness.

Not part of the build; output is reviewed by hand into scripts/webcams.seed.json.
"""
import concurrent.futures as cf
import json
import re
import sys
import time
import urllib.parse
import urllib.request

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36"


def get(url, tries=2):
    last = None
    for _ in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "en-US,en;q=0.9"})
            with urllib.request.urlopen(req, timeout=20) as r:
                return r.read().decode("utf-8", "ignore")
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(0.5)
    raise last


def search_live(query, limit=8):
    url = "https://www.youtube.com/results?search_query=" + urllib.parse.quote_plus(query) + "&sp=EgJAAQ%253D%253D"
    try:
        h = get(url)
    except Exception:  # noqa: BLE001
        return []
    m = re.search(r"var ytInitialData = (\{.*?\});</script>", h)
    if not m:
        return []
    try:
        d = json.loads(m.group(1))
    except Exception:  # noqa: BLE001
        return []
    out = []

    def walk(o):
        if isinstance(o, dict):
            if "videoRenderer" in o:
                v = o["videoRenderer"]
                vid = v.get("videoId")
                title = "".join(x.get("text", "") for x in v.get("title", {}).get("runs", []))
                owner = "".join(x.get("text", "") for x in v.get("ownerText", {}).get("runs", []))
                badges = [b.get("metadataParts", [{}])[0].get("text", {}).get("content", "") for b in v.get("badges", [])]
                if vid:
                    out.append({"id": vid, "title": title, "owner": owner, "badges": badges})
            for val in o.values():
                walk(val)
        elif isinstance(o, list):
            for val in o:
                walk(val)

    walk(d)
    live = [x for x in out if any("LIVE" in b.upper() or "시청" in b or "watching" in b.lower() for b in x["badges"])] or out
    return live[:limit]


def verify(vid):
    """Return (live, title, author, viewers) from the watch page."""
    try:
        h = get("https://www.youtube.com/watch?v=" + vid)
    except Exception:  # noqa: BLE001
        return None
    is_live = '"isLive":true' in h
    mt = re.search(r'"videoPrimaryInfoRenderer":\{"title":\{"runs":\[\{"text":"(.*?)"\}\]', h)
    title = mt.group(1) if mt else ""
    if not title:
        mt = re.search(r'<title>(.*?)</title>', h)
        title = mt.group(1).replace(" - YouTube", "") if mt else ""
    mv = re.search(r'"viewCount":\{"runs":\[\{"text":"([\d,]+)"\}\]', h)
    viewers = mv.group(1) if mv else ""
    mo = re.search(r'"ownerChannelName":"(.*?)"', h) or re.search(r'"author":"(.*?)"', h)
    author = mo.group(1) if mo else ""
    return {"id": vid, "live": is_live, "title": title, "author": author, "viewers": viewers}


QUERIES = sys.argv[1:] or [
    "tokyo live camera", "seoul live camera", "busan live cam", "new york city live cam",
    "los angeles live camera", "chicago live cam", "miami beach live cam", "honolulu live cam",
    "venice live cam", "rome live cam", "paris live cam eiffel", "london live cam trafalgar",
    "berlin live cam", "amsterdam live cam", "barcelona live cam", "istanbul live cam",
    "dubai live cam", "singapore live cam", "hong kong live cam", "sydney live cam",
    "rio de janeiro live cam", "buenos aires live cam", "mexico city live cam", "toronto live cam",
    "bangkok live cam", "taipei live cam", "mumbai live cam", "cairo live cam",
    "cape town live cam", "moscow live cam", "reykjavik live cam", "zurich live cam",
    "yellowstone live cam", "niagara falls live cam", "northern lights live cam",
    "monterey bay aquarium live cam", "african safari live cam", "eagle nest live cam",
    "volcano live cam", "great barrier reef live cam", "panda live cam", "zoo live cam",
    "iss live space station", "earth from space live", "underwater live cam", "ski resort live cam",
    "abbey road live cam", "kyoto live cam", "prague live cam", "vienna live cam",
    "yellowstone wolves live", "kilauea volcano live", "jellyfish live cam", "beach live cam 4k",
]


def main():
    seen = set()
    results = []
    for q in QUERIES:
        cands = search_live(q, 6)
        fresh = [c for c in cands if c["id"] not in seen]
        for c in fresh:
            seen.add(c["id"])
        print(f"## {q}: {len(fresh)} candidates", flush=True)
        if fresh:
            with cf.ThreadPoolExecutor(max_workers=4) as ex:
                vers = list(ex.map(lambda c: verify(c["id"]), fresh))
            for c, v in zip(fresh, vers):
                if v and v["live"]:
                    row = {**v, "query": q, "owner2": c["owner"]}
                    results.append(row)
                    print(f"   LIVE {v['id']} | {v['title'][:70]} | {v['author'][:28]} | {v['viewers']}", flush=True)
    with open("webcam_candidates.json", "w", encoding="utf-8") as f:
        json.dump(results, f, ensure_ascii=False, indent=1)
    print("total live", len(results))


if __name__ == "__main__":
    main()
