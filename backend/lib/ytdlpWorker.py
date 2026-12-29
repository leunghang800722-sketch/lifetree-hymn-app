#!/usr/bin/env python3
"""Persistent yt-dlp resolver worker for the zero-queue foreground pool.

Keeps YoutubeDL instances (and YouTube's ~2.5MB player.js + HTTP sessions) warm
in memory so foreground cold-track resolves skip re-downloading player.js.
"""
import json
import shlex
import sys
import yt_dlp


class _CaptureLogger:
    def __init__(self):
        self.lines = []

    def debug(self, msg):
        pass

    def warning(self, msg):
        if msg:
            self.lines.append(str(msg))

    def error(self, msg):
        if msg:
            self.lines.append(str(msg))


def parse_extractor_args(extra_str):
    if not extra_str:
        return {}
    out = {}
    tokens = shlex.split(extra_str)
    i = 0
    while i < len(tokens):
        if tokens[i] == "--extractor-args" and i + 1 < len(tokens):
            spec = tokens[i + 1]
            i += 2
            if ":" not in spec:
                continue
            ie_key, raw_args = spec.split(":", 1)
            ie_map = out.setdefault(ie_key.strip(), {})
            for part in raw_args.split(";"):
                if "=" not in part:
                    continue
                k, v = part.split("=", 1)
                ie_map[k.strip()] = [x.strip() for x in v.split(",") if x.strip()]
        else:
            i += 1
    return out


_ydl_cache = {}


def get_ydl(fmt, extra_str, logger):
    key = (fmt, extra_str)
    ydl = _ydl_cache.get(key)
    if ydl is None:
        opts = {
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "source_address": "0.0.0.0",
            "format": fmt,
            "logger": logger,
        }
        ext_args = parse_extractor_args(extra_str)
        if ext_args:
            opts["extractor_args"] = ext_args
        ydl = yt_dlp.YoutubeDL(opts)
        _ydl_cache[key] = ydl
    else:
        ydl.params["logger"] = logger
    return ydl


def resolve_one(req):
    req_id = req.get("id")
    url = req.get("url", "")
    fmt = req.get("fmt", "bestaudio[ext=m4a]/bestaudio")
    extra = req.get("extra", "")
    logger = _CaptureLogger()
    try:
        ydl = get_ydl(fmt, extra, logger)
        # Clear accumulated YouTube tracking cookies (VISITOR_INFO1_LIVE / YSC) between
        # extractions while preserving the cached player.js JS interpreter in memory.
        try:
            ydl.cookiejar.clear()
        except Exception:
            pass
        info = ydl.extract_info(url, download=False)
        media_url = ""
        if isinstance(info, dict):
            media_url = info.get("url") or ""
            if not media_url and isinstance(info.get("requested_formats"), list) and info["requested_formats"]:
                media_url = info["requested_formats"][0].get("url") or ""
        if isinstance(media_url, str) and media_url.startswith("http"):
            return {"id": req_id, "ok": True, "url": media_url}
        detail = "; ".join(logger.lines[-3:]) or "empty url"
        return {"id": req_id, "ok": False, "err": detail}
    except Exception as exc:
        detail = str(exc)
        if logger.lines:
            detail = detail + " | " + "; ".join(logger.lines[-2:])
        return {"id": req_id, "ok": False, "err": detail}


def main():
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as exc:
            sys.stdout.write(json.dumps({"id": None, "ok": False, "err": f"bad json: {exc}"}) + "\n")
            sys.stdout.flush()
            continue
        res = resolve_one(req)
        sys.stdout.write(json.dumps(res) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
