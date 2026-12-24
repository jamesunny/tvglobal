#!/usr/bin/env python3
"""
Signal Atlas — real playback probe.

For every TV relay in data/tv.json this walks the actual playlist chain the browser
will follow (master -> variant -> first real media segment) and checks the headers a
browser media request needs (CORS on every hop). Only relays that pass get marked
live, so the UI can list channels that actually play instead of dead manifests.

Usage:
  python3 scripts/probe-live.py                 # probe everything not cached (24h)
  python3 scripts/probe-live.py --priority      # featured + KR + first 600 channels only
  python3 scripts/probe-live.py --apply         # after probing, write live flags into data/tv.json
  python3 scripts/probe-live.py --apply-only    # skip network, re-apply cached verdicts
  python3 scripts/probe-live.py --force         # ignore probe cache
"""
import argparse
import asyncio
import json
import os
import re
import ssl
import sys
import time
from urllib.parse import urljoin

import aiohttp

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TV_JSON = os.path.join(ROOT, "data", "tv.json")
CACHE_PATH = os.path.join(ROOT, "scripts", ".cache", "probe-live.json")
ORIGIN = "https://tvglobal-six.vercel.app"
CACHE_TTL = 24 * 3600

MANIFEST_TIMEOUT = 4.5
SEGMENT_TIMEOUT = 4.5
TRANSIENT = ("timeout", "ClientConnectorError", "ClientOSError", "ServerDisconnectedError", "ClientPayloadError", "ClientConnectionError", "WSServerHandshakeError")
MAX_MANIFEST_BYTES = 512 * 1024
MIN_SEGMENT_BYTES = 400


def sort_key_for_entry(entry):
    """entry is a stream tuple [url, quality, labels] - lowest bitrate first is fine."""
    q = (entry[1] or "").lower()
    m = re.search(r"(\d+)\s*p", q)
    return int(m.group(1)) if m else 9999


def parse_master(text, base_url):
    """Return (variant_urls sorted low->high bandwidth)."""
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    variants = []
    for i, ln in enumerate(lines):
        if ln.startswith("#EXT-X-STREAM-INF"):
            bw = 0
            mb = re.search(r"BANDWIDTH=(\d+)", ln)
            if mb:
                bw = int(mb.group(1))
            url = None
            for nxt in lines[i + 1 :]:
                if not nxt.startswith("#"):
                    url = nxt
                    break
            if url and url.lower().endswith(".m3u8") or (url and "m3u8" in url.lower()):
                variants.append((bw or 10**12, urljoin(base_url, url)))
    variants.sort(key=lambda x: x[0])
    return [u for _, u in variants]


def parse_media(text, base_url):
    """Return (segment_urls, is_endlist)."""
    segs = []
    endlist = "#EXT-X-ENDLIST" in text
    for ln in text.splitlines():
        ln = ln.strip()
        if not ln or ln.startswith("#"):
            continue
        segs.append(urljoin(base_url, ln))
    return segs, endlist


def cors_ok(headers, origin=ORIGIN):
    acao = (headers.get("Access-Control-Allow-Origin") or "").strip()
    if acao == "*":
        return True
    if acao and (acao == origin or acao in ("null",)):
        return True
    # some CDNs reflect the origin with whitespace/comma lists
    return bool(acao and origin in acao)


async def fetch_text(session, url, timeout):
    t = aiohttp.ClientTimeout(total=timeout, connect=timeout, sock_read=timeout)
    async with session.get(
        url,
        timeout=t,
        allow_redirects=True,
        ssl=False,
        headers={
            "Origin": ORIGIN,
            "Referer": ORIGIN + "/",
            "User-Agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Mobile Safari/537.36",
            "Accept": "*/*",
        },
    ) as resp:
        status = resp.status
        cors = cors_ok(resp.headers)
        ct = (resp.headers.get("Content-Type") or "").lower()
        # read at most MAX_MANIFEST_BYTES
        buf = bytearray()
        async for chunk in resp.content.iter_any():
            buf.extend(chunk)
            if len(buf) >= MAX_MANIFEST_BYTES:
                break
        return status, cors, ct, bytes(buf[:MAX_MANIFEST_BYTES]).decode("utf-8", "replace")


async def fetch_segment_probe(session, url, timeout):
    t = aiohttp.ClientTimeout(total=timeout, connect=timeout, sock_read=timeout)
    async with session.get(
        url,
        timeout=t,
        allow_redirects=True,
        ssl=False,
        headers={
            "Origin": ORIGIN,
            "Referer": ORIGIN + "/",
            "User-Agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Mobile Safari/537.36",
            "Range": "bytes=0-131071",
            "Accept": "*/*",
        },
    ) as resp:
        status = resp.status
        cors = cors_ok(resp.headers)
        ct = (resp.headers.get("Content-Type") or "").lower()
        got = 0
        async for chunk in resp.content.iter_any():
            got += len(chunk)
            if got >= MIN_SEGMENT_BYTES:
                break
        return status, cors, ct, got


async def probe_relay(session, url):
    """Return (ok, reason). Walks master -> media -> first/second-last segment."""
    step = "manifest"
    try:
        status, cors, ct, text = await fetch_text(session, url, MANIFEST_TIMEOUT)
        if status != 200:
            return False, f"manifest HTTP {status}"
        if "#EXTM3U" not in text:
            return False, f"manifest not m3u8 ({ct[:24]})"
        if not cors:
            return False, "manifest no CORS"
        media_url = url
        depth = 0
        while "#EXT-X-STREAM-INF" in text and depth < 2:
            variants = parse_master(text, media_url)
            if not variants:
                return False, "master has no variants"
            # try the lowest, then next, then next
            ok_variant = None
            last_reason = "variant unreachable"
            for vurl in variants[:4]:
                try:
                    step = "variant"
                    status, cors, ct, vtext = await fetch_text(session, vurl, MANIFEST_TIMEOUT)
                    if status == 200 and "#EXTM3U" in vtext and cors:
                        ok_variant = (vurl, vtext)
                        break
                    last_reason = f"variant HTTP {status}" if status != 200 else ("variant no CORS" if not cors else "variant not m3u8")
                except Exception as e:  # noqa: BLE001
                    last_reason = f"variant {type(e).__name__}"
            if not ok_variant:
                return False, last_reason
            media_url, text = ok_variant
            depth += 1
        segs, endlist = parse_media(text, media_url)
        if not segs:
            # media playlist with #EXT-X-MEDIA only / no segments yet
            return False, "no segments"
        # live playlists: prefer second-to-last segment (last one may still be packaging)
        order = []
        if len(segs) >= 2:
            order.append(segs[-2])
            order.append(segs[-1])
        else:
            order.append(segs[0])
        if len(segs) >= 3:
            order.append(segs[0])
        reason = "segment unreachable"
        for surl in order[:3]:
            try:
                step = "segment"
                status, cors, ct, got = await fetch_segment_probe(session, surl, SEGMENT_TIMEOUT)
                if status in (200, 206) and got >= MIN_SEGMENT_BYTES and cors:
                    return True, "ok"
                if status in (200, 206) and got >= MIN_SEGMENT_BYTES:
                    reason = "segment no CORS"
                else:
                    reason = f"segment HTTP {status} ({got}b)"
            except Exception as e:  # noqa: BLE001
                reason = f"segment {type(e).__name__}"
        return False, reason
    except asyncio.TimeoutError:
        return False, f"{step} timeout"
    except Exception as e:  # noqa: BLE001
        name = type(e).__name__
        msg = str(e)[:60].replace("\n", " ")
        return False, f"{step} {name}: {msg}"


def load_cache():
    try:
        with open(CACHE_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
            if isinstance(data, dict) and "verdicts" in data:
                return data
    except Exception:  # noqa: BLE001
        pass
    return {"ts": 0, "verdicts": {}}


def save_cache(cache):
    os.makedirs(os.path.dirname(CACHE_PATH), exist_ok=True)
    tmp = CACHE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cache, f, ensure_ascii=False)
    os.replace(tmp, CACHE_PATH)


async def run_probe(channels, featured_ids, limit=None, priority=False, force=False, concurrency=32, budget_s=None, retry_soft=False):
    cache = load_cache()
    now = time.time()
    if now - cache.get("ts", 0) > CACHE_TTL:
        # keep entries but mark them stale via per-url timestamp check
        pass
    verdicts = cache.get("verdicts", {})
    # normalize cache entries: url -> {"ok": bool, "reason": str, "t": epoch}
    tasks = []  # (url, kind)
    seen = set()

    def add_channel(row, include_all_streams):
        streams = row[5] or []
        for s in streams:
            url = s[0]
            if url in seen:
                continue
            # the shell sandbox only permits outbound 80/443; other ports cannot be probed here
            if re.match(r"https?://[^/]+:\d+", url) and not re.match(r"https?://[^/]+:(80|443)(/|$)", url):
                verdicts.setdefault(url, {"ok": False, "reason": "non-standard port (not probed)", "t": now, "soft": True})
                continue
            seen.add(url)
            c = verdicts.get(url)
            ttl = 6 * 3600 if (c and c.get("soft")) else CACHE_TTL
            fresh = c and (now - c.get("t", 0) < ttl) and not force
            if retry_soft and c and c.get("soft"):
                fresh = False
            if fresh:
                continue
            tasks.append(url)

    pri = set(featured_ids) | {r[0] for r in channels if r[2] == "KR"}
    if priority:
        # featured + KR: all relays; then fill until limit channels
        picked = [r for r in channels if r[0] in pri]
        for r in picked:
            add_channel(r, True)
        for r in channels:
            if len(picked) >= (limit or 900):
                break
            if r[0] in pri:
                continue
            picked.append(r)
            add_channel(r, False)
    else:
        for r in channels:
            if limit and len(seen) > limit:
                break
            add_channel(r, True)

    # oldest verdicts first so partial (budgeted) runs keep moving through the whole set
    tasks.sort(key=lambda u: verdicts.get(u, {}).get("t", 0))
    print(f"probe: {len(tasks)} uncached relay urls (cache has {len(verdicts)})", flush=True)
    if not tasks:
        return cache

    started = time.time()
    done = 0
    okN = 0
    sem = asyncio.Semaphore(concurrency)
    connector = aiohttp.TCPConnector(limit=concurrency, ttl_dns_cache=300, ssl=False, force_close=True)
    stop_flag = False

    transientN = 0

    async def worker(session, url):
        nonlocal done, okN, stop_flag, transientN
        if stop_flag:
            return
        async with sem:
            if stop_flag:
                return
            ok, reason = await probe_relay(session, url)
            # a transient network failure gets one more chance before it is recorded
            tries = 0
            while not ok and any(t in reason for t in TRANSIENT) and tries < 1 and not stop_flag:
                tries += 1
                await asyncio.sleep(0.2)
                ok, reason = await probe_relay(session, url)
            soft = (not ok) and any(t in reason for t in TRANSIENT)
            if soft:
                transientN += 1
            verdicts[url] = {"ok": ok, "reason": reason, "t": time.time(), "soft": soft}
            done += 1
            if ok:
                okN += 1
            if done % 250 == 0:
                print(f"  {done}/{len(tasks)} ok={okN} transient={transientN} ({time.time()-started:.0f}s)", flush=True)
                save_cache({"ts": time.time(), "verdicts": verdicts})
            if budget_s and time.time() - started > budget_s:
                stop_flag = True

    async with aiohttp.ClientSession(connector=connector) as session:
        await asyncio.gather(*(worker(session, u) for u in tasks))
    cache = {"ts": time.time(), "verdicts": verdicts}
    save_cache(cache)
    print(f"probe done: {done} checked, {okN} live in {time.time()-started:.0f}s", flush=True)
    return cache


def apply_verdicts(channels, featured_ids, cache):
    verdicts = cache.get("verdicts", {})
    live_channels = 0
    live_relays = 0
    total_relays = 0
    for row in channels:
        streams = row[5] or []
        annotated = []
        for s in streams:
            url, quality, labels = s[0], s[1], (s[2] if len(s) > 2 else "")
            v = verdicts.get(url)
            live = 1 if (v and v.get("ok")) else 0
            # strip old probe tokens
            base_labels = "|".join(x for x in labels.split("|") if x and x not in ("live", "dead"))
            new_labels = (base_labels + "|live").strip("|") if live else (base_labels + "|dead").strip("|")
            annotated.append([url, quality, new_labels, live])
            total_relays += 1
            if live:
                live_relays += 1
        annotated.sort(key=lambda s: (-s[3], sort_key_for_entry(s)))
        row[5] = annotated
        if any(s[3] for s in annotated):
            live_channels += 1
    return {"liveChannels": live_channels, "liveRelays": live_relays, "totalRelays": total_relays}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--priority", action="store_true")
    ap.add_argument("--limit", type=int, default=0, help="max streams to check (0 = all)")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--apply-only", action="store_true")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--retry-soft", action="store_true", help="re-probe earlier transient failures")
    ap.add_argument("--concurrency", type=int, default=32)
    ap.add_argument("--budget", type=int, default=0, help="stop after N seconds")
    args = ap.parse_args()

    with open(TV_JSON, "r", encoding="utf-8") as f:
        tv = json.load(f)
    channels = tv["channels"]
    featured = tv.get("featured", [])

    if args.apply_only:
        cache = load_cache()
    else:
        cache = asyncio.run(
            run_probe(
                channels,
                featured,
                limit=args.limit or None,
                priority=args.priority,
                force=args.force,
                concurrency=args.concurrency,
                budget_s=args.budget or None,
                retry_soft=args.retry_soft,
            )
        )

    if args.apply or args.apply_only:
        stats = apply_verdicts(channels, featured, cache)
        tv["liveProbe"] = {
            "probedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(cache.get("ts", time.time()))),
            **stats,
        }
        # sort channels: featured order first (if live), then live channels, dead last
        featured_rank = {cid: i for i, cid in enumerate(featured)}

        def ch_key(r):
            is_live = any(len(s) > 3 and s[3] for s in r[5])
            if r[0] in featured_rank and is_live:
                return (0, featured_rank[r[0]])
            if is_live:
                return (1, r[1].lower())
            return (2, r[1].lower())

        # featured: keep only channels that actually play, in their curated order
        live_ids = {r[0] for r in channels if any(len(s) > 3 and s[3] for s in r[5])}
        tv["featured"] = [fid for fid in featured if fid in live_ids]
        channels.sort(key=ch_key)
        tmp = TV_JSON + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(tv, f, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, TV_JSON)
        print(
            f"applied: live channels {stats['liveChannels']}/{len(channels)}, "
            f"live relays {stats['liveRelays']}/{stats['totalRelays']}",
            flush=True,
        )


if __name__ == "__main__":
    main()
