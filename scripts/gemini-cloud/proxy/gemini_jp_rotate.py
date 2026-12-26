#!/usr/bin/env python3
"""Sticky-first Japan-only proxy failover rotator for Gemini Cloud (127.0.0.1:19095).

Modeled on ChatGPT's proven /opt/auto-switch-ip/slot7_latency_rotate.py, adapted
for Google/Gemini anti-risk-control:
  - Strict JP-only egress (ALLOWED_LOCS = {"JP"})
  - Sticky-first: healthy JP nodes NEVER churn just for slightly lower latency
  - Fast failover on dead/timeout/non-JP/HTTP 403/429/5xx/Google /sorry
  - High-latency debounce (HIGH_DELAY_STREAK_LIMIT=2) before rotating slow nodes
  - Node quarantine (1800s), dead_cache (300s), blocked_region, and soft egress-IP dedup
  - Concrete JP node selection only (skips jp-backup-acct* meta-groups, direct, block)
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import errno
import json
import os
import re
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = os.environ.get("GEMINI_CLASH_API", "http://127.0.0.1:19095").rstrip("/")
PROXY_DIR = os.path.dirname(os.path.abspath(__file__))
BASE_DIR = os.path.dirname(PROXY_DIR)
CLASH_SECRET_PATH = os.environ.get(
    "GEMINI_CLASH_SECRET_FILE", os.path.join(PROXY_DIR, "clash.secret")
)
SINGBOX_CONFIG_PATH = os.environ.get(
    "GEMINI_SINGBOX_CONFIG", os.path.join(PROXY_DIR, "singbox-jp-sticky.json")
)
STATE_PATH = os.environ.get(
    "GEMINI_ROTATE_STATE_FILE", os.path.join(BASE_DIR, "run", "jp-rotate-state.json")
)

ACCT_PORT_BASE = int(os.environ.get("GEMINI_ACCT_PORT_BASE", "7921"))
TRACE_URL = os.environ.get("GEMINI_TRACE_URL", "https://www.cloudflare.com/cdn-cgi/trace")
GEMINI_PROBE_URL = os.environ.get("GEMINI_PROBE_URL", "https://gemini.google.com/app")
GEMINI_PROBE_MAX_BYTES = max(4096, int(os.environ.get("GEMINI_PROBE_MAX_BYTES", "32768")))
DELAY_TEST_URL = os.environ.get("GEMINI_DELAY_TEST_URL", "https://www.gstatic.com/generate_204")

ALLOWED_LOCS = frozenset(
    loc.strip().upper()
    for loc in os.environ.get("GEMINI_ALLOWED_LOCS", "JP").split(",")
    if loc.strip()
)
PRIORITY_SLOTS = frozenset(
    int(part.strip())
    for part in os.environ.get("GEMINI_PRIORITY_SLOTS", "").split(",")
    if part.strip().isdigit() and int(part.strip()) > 0
)

_BLOCKED_URL_PATTERNS = (
    "/sorry",
    "google_abuse",
    "google_abuse_exemption",
    "unsupported",
)
_BLOCKED_BODY_PATTERNS = (
    "google_abuse_exemption",
    "google_abuse=",
    "our systems have detected unusual traffic",
    "/sorry/index",
    "not available in your country",
    "isn't available in your country",
    "not currently supported in your country",
    "isn't currently supported in your country",
    "supported countries and territories",
)
MAX_ACCEPTABLE_MS = int(os.environ.get("GEMINI_MAX_ACCEPTABLE_MS", "3000"))
HIGH_DELAY_STREAK_LIMIT = int(os.environ.get("GEMINI_HIGH_DELAY_STREAK_LIMIT", "2"))
QUARANTINE_TTL_SEC = int(os.environ.get("GEMINI_QUARANTINE_TTL_SEC", "1800"))
TRANSIENT_QUARANTINE_TTL_SEC = int(os.environ.get("GEMINI_TRANSIENT_QUARANTINE_TTL_SEC", "300"))
DEAD_CACHE_TTL_SEC = int(os.environ.get("GEMINI_DEAD_CACHE_TTL_SEC", "300"))
QUARANTINE_MAX_ENTRIES = 256
PROBE_WORKERS = 8
ALLOW_SHARED_EGRESS = os.environ.get("GEMINI_ALLOW_SHARED_EGRESS", "1").strip().lower() in (
    "1",
    "true",
    "yes",
    "on",
)
REQ_CONN_REFUSED_RETRIES = max(0, int(os.environ.get("GEMINI_REQ_CONN_REFUSED_RETRIES", "3")))
REQ_CONN_REFUSED_BACKOFF_SEC = max(0.0, float(os.environ.get("GEMINI_REQ_CONN_REFUSED_BACKOFF_SEC", "0.5")))

SLOT_TAG_RE = re.compile(r"^acct([1-9]\d*)-jp$")
META_SKIP_RE = re.compile(r"^(?:jp-backup-acct\d+|direct|block|dns-out)$", re.IGNORECASE)

USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

SSL_CONTEXT = ssl.create_default_context()
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
_PROXY_OPENERS_LOCK = threading.Lock()
_PROXY_OPENERS: dict[str, urllib.request.OpenerDirector] = {}
_CLASH_SECRET = None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _get_proxy_opener(proxy_url: str) -> urllib.request.OpenerDirector:
    with _PROXY_OPENERS_LOCK:
        opener = _PROXY_OPENERS.get(proxy_url)
        if opener is None:
            opener = urllib.request.build_opener(
                urllib.request.ProxyHandler({"http": proxy_url, "https": proxy_url}),
                urllib.request.HTTPSHandler(context=SSL_CONTEXT),
                _NoRedirect(),
            )
            _PROXY_OPENERS[proxy_url] = opener
        return opener


def log(message: str) -> None:
    print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {message}", flush=True)


def load_clash_secret() -> str:
    global _CLASH_SECRET
    if _CLASH_SECRET:
        return _CLASH_SECRET
    secret = os.environ.get("GEMINI_CLASH_SECRET", "").strip()
    if not secret and os.path.isfile(CLASH_SECRET_PATH):
        with open(CLASH_SECRET_PATH, "r", encoding="utf-8") as fh:
            secret = fh.read().strip()
    if not secret and os.path.isfile(SINGBOX_CONFIG_PATH):
        with open(SINGBOX_CONFIG_PATH, "r", encoding="utf-8") as fh:
            cfg = json.load(fh)
        secret = (
            cfg.get("experimental", {})
            .get("clash_api", {})
            .get("secret", "")
            .strip()
        )
    if not secret:
        raise RuntimeError(
            f"Clash API secret not found in GEMINI_CLASH_SECRET, {CLASH_SECRET_PATH}, or {SINGBOX_CONFIG_PATH}"
        )
    _CLASH_SECRET = secret
    return _CLASH_SECRET


def req(path: str, method: str = "GET", data: dict | None = None, timeout: float = 6.0) -> dict:
    headers = {"Authorization": f"Bearer {load_clash_secret()}"}
    payload = None
    if data is not None:
        headers["Content-Type"] = "application/json"
        payload = json.dumps(data).encode("utf-8")
    request = urllib.request.Request(
        BASE + path, headers=headers, method=method, data=payload
    )
    for attempt in range(REQ_CONN_REFUSED_RETRIES + 1):
        try:
            with OPENER.open(request, timeout=timeout) as response:
                raw = response.read().decode("utf-8", errors="replace")
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as exc:
            if "/delay?" not in path:
                log(f"req HTTP error {method} {path}: {exc}")
            raise
        except Exception as exc:
            reason = getattr(exc, "reason", exc)
            is_conn_refused = (
                getattr(exc, "errno", None) == errno.ECONNREFUSED
                or getattr(reason, "errno", None) == errno.ECONNREFUSED
                or isinstance(reason, ConnectionRefusedError)
            )
            if is_conn_refused and attempt < REQ_CONN_REFUSED_RETRIES:
                delay = REQ_CONN_REFUSED_BACKOFF_SEC * (attempt + 1)
                log(
                    f"req retry {method} {path} "
                    f"({attempt + 1}/{REQ_CONN_REFUSED_RETRIES}) after {delay:.2f}s: {exc}"
                )
                if delay > 0:
                    time.sleep(delay)
                continue
            if "/delay?" not in path:
                log(f"req error {method} {path}: {exc}")
            raise


def measure(name: str, timeout_ms: int = 3000) -> int | None:
    try:
        q = urllib.parse.quote(name, safe="")
        url_q = urllib.parse.quote(DELAY_TEST_URL, safe="")
        result = req(f"/proxies/{q}/delay?timeout={timeout_ms}&url={url_q}", timeout=5.0)
        delay = result.get("delay")
        return int(delay) if isinstance(delay, (int, float)) and delay > 0 else None
    except Exception:
        return None


def _proxy_url(slot_index: int) -> str:
    return f"http://127.0.0.1:{ACCT_PORT_BASE + slot_index - 1}"


def _detect_gemini_block(url_or_location: str, body_snippet: str = "") -> str | None:
    """Return matched risk-control/geo-block signal from URL/Location or body prefix."""
    if url_or_location:
        low_url = url_or_location.lower()
        decoded_url = urllib.parse.unquote(low_url)
        for pat in _BLOCKED_URL_PATTERNS:
            if pat in low_url or pat in decoded_url:
                return f"url:{pat}"
    if body_snippet:
        low_body = body_snippet.lower()
        for pat in _BLOCKED_BODY_PATTERNS:
            if pat in low_body:
                return f"body:{pat}"
    return None


def verify_egress(proxy_url: str) -> tuple[bool, str | None, str | None, int | str, str, str | None]:
    """Verify strict JP egress via Cloudflare trace + Gemini endpoint reachability."""
    opener = _get_proxy_opener(proxy_url)
    loc = colo = egress_ip = None
    status: int | str = "unavailable"
    trace = None
    last_trace_exc = None
    for _attempt in range(2):
        try:
            trace_req = urllib.request.Request(
                TRACE_URL, headers={"User-Agent": USER_AGENT, "Accept": "text/plain"}
            )
            with opener.open(trace_req, timeout=8.0) as resp:
                trace = resp.read().decode("utf-8", errors="replace")
            break
        except Exception as exc:
            last_trace_exc = exc
            if _attempt == 0:
                time.sleep(0.4)
    if trace is None:
        return False, loc, colo, status, f"trace failure: {last_trace_exc}", egress_ip
    fields = dict(line.split("=", 1) for line in trace.splitlines() if "=" in line)
    loc = (fields.get("loc") or "").strip().upper() or None
    colo = (fields.get("colo") or "").strip().upper() or None
    egress_ip = (fields.get("ip") or "").strip() or None

    if not loc:
        return False, loc, colo, status, "unreadable location", egress_ip
    if loc not in ALLOWED_LOCS:
        return False, loc, colo, status, f"non-JP loc={loc}", egress_ip

    # Use GET instead of HEAD: Google returns HTTP/2 204 to HEAD even on flagged IPs,
    # whereas GET exposes 302 -> /sorry or ?google_abuse=... and body-level blocks.
    probe_req = urllib.request.Request(
        GEMINI_PROBE_URL,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "text/html,*/*;q=0.8",
            "Accept-Encoding": "identity",
        },
        method="GET",
    )
    try:
        with opener.open(probe_req, timeout=10.0) as resp:
            status = resp.getcode()
            final_url = resp.geturl() or ""
            body_snippet = resp.read(GEMINI_PROBE_MAX_BYTES).decode("utf-8", errors="replace")
        hit = _detect_gemini_block(final_url, body_snippet)
        if hit:
            return False, loc, colo, status, f"gemini risk block ({hit})", egress_ip
    except urllib.error.HTTPError as exc:
        status = exc.code
        location = (exc.headers.get("Location") or "") if exc.headers else ""
        if status in (301, 302, 303, 307, 308):
            hit = _detect_gemini_block(location)
            if hit:
                return False, loc, colo, status, f"gemini redirect blocked ({hit}): {location[:120]}", egress_ip
            return True, loc, colo, status, "verified", egress_ip
        if status in (403, 429) or status >= 500:
            return False, loc, colo, status, f"gemini HTTP {status}", egress_ip
    except Exception as exc:
        return False, loc, colo, status, f"gemini probe failure: {exc}", egress_ip

    if isinstance(status, int) and (status in (403, 429) or status >= 500):
        return False, loc, colo, status, f"gemini HTTP {status}", egress_ip
    return True, loc, colo, status, "verified", egress_ip


def ensure_state(state: dict | None) -> dict:
    if not isinstance(state, dict):
        state = {}
    for key in ("quarantine", "dead_cache", "blocked_region", "acct_slots", "node_ips"):
        if not isinstance(state.get(key), dict):
            state[key] = {}
    return state


def prune(state: dict) -> None:
    now = time.time()
    q = state["quarantine"]
    for name, expiry in list(q.items()):
        if not isinstance(expiry, (int, float)) or expiry <= now:
            del q[name]
    if len(q) > QUARANTINE_MAX_ENTRIES:
        for name, _ in sorted(q.items(), key=lambda item: item[1])[: len(q) - QUARANTINE_MAX_ENTRIES]:
            del q[name]
    dead = state["dead_cache"]
    for name, expiry in list(dead.items()):
        if not isinstance(expiry, (int, float)) or expiry <= now:
            del dead[name]


def quarantined(state: dict, name: str) -> bool:
    return bool(name and state["quarantine"].get(name, 0) > time.time())


def quarantine(state: dict, name: str, reason: str, loc=None, colo=None, status=None) -> None:
    if not name:
        return
    prune(state)
    is_transient = reason.startswith(("trace failure", "gemini probe failure", "delay timeout"))
    ttl = TRANSIENT_QUARANTINE_TTL_SEC if is_transient else QUARANTINE_TTL_SEC
    state["quarantine"][name] = time.time() + ttl
    prune(state)
    log(
        f"quarantine: {name} reason={reason} loc={loc or 'unknown'} "
        f"colo={colo or 'unknown'} status={status} ttl={ttl}s"
    )


def _is_concrete_candidate(name: str) -> bool:
    return bool(isinstance(name, str) and name and not META_SKIP_RE.match(name))


def _discover_slots(proxies: dict) -> list[tuple[int, str, dict]]:
    slots = []
    for tag, info in proxies.items():
        if not isinstance(info, dict):
            continue
        m = SLOT_TAG_RE.match(tag)
        if m:
            slots.append((int(m.group(1)), tag, info))
    slots.sort(key=lambda item: (0 if item[0] in PRIORITY_SLOTS else 1, item[0]))
    return slots


def _prepare_delay_cache(names: list[str], state: dict, cache: dict[str, int | None]) -> None:
    prune(state)
    excluded = set(state["blocked_region"]) | set(state["dead_cache"])
    pending = []
    for name in dict.fromkeys(names):
        if (
            not _is_concrete_candidate(name)
            or name in cache
            or quarantined(state, name)
            or name in excluded
        ):
            continue
        pending.append(name)
    if not pending:
        return
    with ThreadPoolExecutor(max_workers=min(PROBE_WORKERS, len(pending))) as pool:
        results = list(pool.map(measure, pending))
    now = time.time()
    for name, delay in zip(pending, results):
        cache[name] = delay
        if delay is None:
            state["dead_cache"][name] = now + DEAD_CACHE_TTL_SEC


def _save_state_atomic(state: dict) -> None:
    if not STATE_PATH:
        return
    try:
        os.makedirs(os.path.dirname(STATE_PATH), exist_ok=True)
        tmp = f"{STATE_PATH}.tmp.{os.getpid()}"
        payload = dict(state, updated_at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
        os.chmod(tmp, 0o600)
        os.replace(tmp, STATE_PATH)
    except Exception as exc:
        log(f"warn: failed to save state {STATE_PATH}: {exc}")


def _load_state() -> dict:
    if STATE_PATH and os.path.isfile(STATE_PATH):
        try:
            with open(STATE_PATH, "r", encoding="utf-8") as fh:
                return ensure_state(json.load(fh))
        except Exception:
            pass
    return ensure_state({})


def check_once(state: dict | None = None) -> dict:
    state = ensure_state(state)
    prune(state)
    proxies_resp = req("/proxies")
    proxies = proxies_resp.get("proxies") or {}
    slots = _discover_slots(proxies)
    if not slots:
        log("no acct*-jp selectors found in Clash API")
        return state

    def _inspect_slot(slot_tuple: tuple[int, str, dict]) -> dict:
        idx, tag, info = slot_tuple
        current = info.get("now") or ""
        proxy_url = _proxy_url(idx)
        delay = measure(current) if _is_concrete_candidate(current) else None
        ok, loc, colo, status, reason, egress_ip = verify_egress(proxy_url)
        return {
            "index": idx,
            "tag": tag,
            "info": info,
            "current": current,
            "delay": delay,
            "ok": ok,
            "loc": loc,
            "colo": colo,
            "status": status,
            "reason": reason,
            "egress_ip": egress_ip,
        }

    with ThreadPoolExecutor(max_workers=min(PROBE_WORKERS, len(slots))) as pool:
        inspected = list(pool.map(_inspect_slot, slots))

    assigned = {item["tag"]: item["current"] for item in inspected}
    node_ips = state["node_ips"]
    delay_cache: dict[str, int | None] = {}
    for item in inspected:
        if item["current"] and item["delay"] is not None:
            delay_cache[item["current"]] = item["delay"]
        if item["current"] and item["egress_ip"] and _is_concrete_candidate(item["current"]):
            node_ips[item["current"]] = item["egress_ip"]

    occupied: set[str] = set()
    occupied_ips: set[str] = set()

    needs_pool_probe = False
    priority_tags = {item["tag"] for item in inspected if item["index"] in PRIORITY_SLOTS}
    assigned_nodes = {v for v in assigned.values() if v}
    priority_assigned_nodes = {v for k, v in assigned.items() if k in priority_tags and v}
    for item in inspected:
        cur = item["current"]
        is_priority = item["index"] in PRIORITY_SLOTS
        other_nodes = {
            v
            for k, v in assigned.items()
            if k != item["tag"] and v and (not is_priority or k in priority_tags)
        }
        dup = bool(cur and cur in other_nodes)
        non_concrete = not _is_concrete_candidate(cur)
        unhealthy = non_concrete or not item["ok"] or item["loc"] not in ALLOWED_LOCS or item["delay"] is None
        high_lat = item["delay"] is not None and item["delay"] > MAX_ACCEPTABLE_MS
        dedup_scope = priority_assigned_nodes if is_priority else assigned_nodes
        dup_needs_probe = dup and (
            not ALLOW_SHARED_EGRESS
            or any(
                _is_concrete_candidate(n)
                and n not in dedup_scope
                and not quarantined(state, n)
                and n not in state["blocked_region"]
                and n not in state["dead_cache"]
                for n in (item["info"].get("all") or [])
            )
        )
        if unhealthy or dup_needs_probe or high_lat:
            needs_pool_probe = True
            break

    if needs_pool_probe:
        all_candidates: list[str] = []
        for item in inspected:
            all_candidates.extend(
                n for n in (item["info"].get("all") or []) if _is_concrete_candidate(n)
            )
        _prepare_delay_cache(all_candidates, state, delay_cache)

    for item in inspected:
        idx = item["index"]
        tag = item["tag"]
        info = item["info"]
        current = item["current"]
        delay = item["delay"]
        ok = item["ok"]
        loc = item["loc"]
        colo = item["colo"]
        status = item["status"]
        reason = item["reason"]
        egress_ip = item["egress_ip"]

        slot_state = state["acct_slots"].setdefault(
            tag, {"node": current, "high_delay_streak": 0}
        )
        if slot_state.get("node") != current:
            slot_state["node"] = current
            slot_state["high_delay_streak"] = 0

        is_priority = idx in PRIORITY_SLOTS
        other_occupied = {
            v
            for k, v in assigned.items()
            if k != tag and v and (not is_priority or k in priority_tags)
        }
        duplicate = bool(current and current in occupied)
        non_concrete = not _is_concrete_candidate(current)
        bad_region = bool(loc and loc not in ALLOWED_LOCS)
        unhealthy = non_concrete or not ok or bad_region or delay is None

        slot_state.update(
            {
                "port": ACCT_PORT_BASE + idx - 1,
                "loc": loc,
                "colo": colo,
                "ip": egress_ip,
                "delay_ms": delay,
                "status": status,
                "egress_ok": ok,
                "reason": reason,
            }
        )

        if not unhealthy and not duplicate and delay is not None and delay <= MAX_ACCEPTABLE_MS:
            slot_state["high_delay_streak"] = 0
            occupied.add(current)
            if egress_ip:
                occupied_ips.add(egress_ip)
            continue

        if not unhealthy and not duplicate and delay is not None and delay > MAX_ACCEPTABLE_MS:
            slot_state["high_delay_streak"] = int(slot_state.get("high_delay_streak", 0)) + 1
            if slot_state["high_delay_streak"] < HIGH_DELAY_STREAK_LIMIT:
                log(
                    f"{tag}: high latency debounce {current} {delay}ms "
                    f"[{slot_state['high_delay_streak']}/{HIGH_DELAY_STREAK_LIMIT}]"
                )
                occupied.add(current)
                if egress_ip:
                    occupied_ips.add(egress_ip)
                continue

        all_concrete = [
            n
            for n in (info.get("all") or [])
            if _is_concrete_candidate(n)
            and n != current
            and not quarantined(state, n)
            and n not in state["blocked_region"]
            and n not in state["dead_cache"]
        ]
        unique = [n for n in all_concrete if n not in occupied and n not in other_occupied]
        shared = [n for n in all_concrete if n in occupied or n in other_occupied]

        if not unhealthy and duplicate and ALLOW_SHARED_EGRESS:
            usable_unique = [
                n
                for n in unique
                if delay_cache.get(n) is not None and delay_cache.get(n) <= MAX_ACCEPTABLE_MS
            ]
            if not usable_unique:
                if delay is not None and delay <= MAX_ACCEPTABLE_MS:
                    slot_state["high_delay_streak"] = 0
                    occupied.add(current)
                    if egress_ip:
                        occupied_ips.add(egress_ip)
                    continue
                slot_state["high_delay_streak"] = int(slot_state.get("high_delay_streak", 0)) + 1
                if slot_state["high_delay_streak"] < HIGH_DELAY_STREAK_LIMIT:
                    log(
                        f"{tag}: high latency debounce {current} {delay}ms "
                        f"[{slot_state['high_delay_streak']}/{HIGH_DELAY_STREAK_LIMIT}]"
                    )
                    occupied.add(current)
                    if egress_ip:
                        occupied_ips.add(egress_ip)
                    continue

        log(
            f"{tag}: failover needed current={current} delay={delay}ms loc={loc or 'unknown'} "
            f"ip={egress_ip or 'unknown'} status={status} ok={ok} dup={duplicate} reason={reason}"
        )
        if current and _is_concrete_candidate(current):
            if bad_region:
                state["blocked_region"][current] = loc
                log(f"blocked_region: {current} loc={loc}")
            elif not ok or delay is None:
                quarantine(state, current, reason if not ok else "delay timeout", loc, colo, status)
        slot_state["high_delay_streak"] = 0

        groups = [(unique, False)]
        if unhealthy:
            groups.append((shared, True))

        switched = False
        fallback_candidate = None
        last_put = current
        tag_q = urllib.parse.quote(tag, safe="")

        for candidates, is_shared in groups:
            scored = []
            for name in candidates:
                cdelay = delay_cache.get(name)
                if cdelay is None or cdelay > MAX_ACCEPTABLE_MS:
                    continue
                ip_dup_rank = 1 if (node_ips.get(name) and node_ips.get(name) in occupied_ips) else 0
                scored.append((ip_dup_rank, cdelay, name))
            for _, cdelay, name in sorted(scored):
                if not is_shared and (name in occupied or name in other_occupied):
                    continue
                if quarantined(state, name) or name in state["blocked_region"]:
                    continue
                try:
                    req(f"/proxies/{tag_q}", method="PUT", data={"name": name})
                    last_put = name
                except Exception as exc:
                    log(f"{tag}: PUT failed {current} -> {name}: {exc}")
                    continue

                new_ok, new_loc, new_colo, new_status, new_reason, new_ip = verify_egress(
                    _proxy_url(idx)
                )
                if new_ip:
                    node_ips[name] = new_ip
                if not new_ok or new_loc not in ALLOWED_LOCS:
                    if new_loc and new_loc not in ALLOWED_LOCS:
                        state["blocked_region"][name] = new_loc
                        log(f"blocked_region: {name} loc={new_loc}")
                    else:
                        quarantine(state, name, new_reason, new_loc, new_colo, new_status)
                    continue

                if new_ip and new_ip in occupied_ips:
                    if fallback_candidate is None:
                        fallback_candidate = (name, cdelay, new_loc, new_colo, new_status, new_ip)
                    continue

                slot_state.update(
                    {
                        "node": name,
                        "high_delay_streak": 0,
                        "loc": new_loc,
                        "colo": new_colo,
                        "ip": new_ip,
                        "delay_ms": cdelay,
                        "status": new_status,
                        "egress_ok": True,
                        "reason": "verified",
                        "last_rotated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    }
                )
                occupied.add(name)
                if new_ip:
                    occupied_ips.add(new_ip)
                assigned[tag] = name
                switched = True
                log(
                    f"{tag}: rotated {current} -> {name} ({cdelay}ms; "
                    f"loc={new_loc} colo={new_colo} ip={new_ip or 'unknown'} status={new_status})"
                )
                break
            if switched:
                break

        if not switched and fallback_candidate is not None:
            fb_name, fb_delay, fb_loc, fb_colo, fb_status, fb_ip = fallback_candidate
            applied = last_put == fb_name
            if not applied:
                try:
                    req(f"/proxies/{tag_q}", method="PUT", data={"name": fb_name})
                    last_put = fb_name
                    applied = True
                except Exception as exc:
                    log(f"{tag}: fallback PUT failed {current} -> {fb_name}: {exc}")
            if applied:
                slot_state.update(
                    {
                        "node": fb_name,
                        "high_delay_streak": 0,
                        "loc": fb_loc,
                        "colo": fb_colo,
                        "ip": fb_ip,
                        "delay_ms": fb_delay,
                        "status": fb_status,
                        "egress_ok": True,
                        "reason": "verified-shared-ip",
                        "last_rotated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    }
                )
                occupied.add(fb_name)
                if fb_ip:
                    occupied_ips.add(fb_ip)
                assigned[tag] = fb_name
                switched = True
                log(
                    f"{tag}: rotated (shared-ip fallback) {current} -> {fb_name} ({fb_delay}ms; "
                    f"loc={fb_loc} colo={fb_colo} ip={fb_ip or 'unknown'} status={fb_status})"
                )

        if not switched:
            if current and last_put != current:
                try:
                    req(f"/proxies/{tag_q}", method="PUT", data={"name": current})
                except Exception as exc:
                    log(f"{tag}: restore {current} failed: {exc}")
            if current:
                occupied.add(current)
            if egress_ip:
                occupied_ips.add(egress_ip)
            log(f"{tag}: no better verified JP candidate found; kept {current}")

    _save_state_atomic(state)
    return state


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Gemini JP-only sticky proxy failover rotator")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--once", action="store_true", help="Run a single inspection/failover cycle")
    group.add_argument("--loop", type=float, metavar="SECONDS", help="Run continuously every N seconds")
    args = parser.parse_args(argv)

    state = _load_state()
    if args.loop is not None:
        interval = max(5.0, float(args.loop))
        log(
            f"starting gemini_jp_rotate loop interval={interval}s api={BASE} "
            f"port_base={ACCT_PORT_BASE} allow_shared={ALLOW_SHARED_EGRESS} "
            f"allowed_locs={','.join(sorted(ALLOWED_LOCS))} "
            f"priority_slots={','.join(str(s) for s in sorted(PRIORITY_SLOTS)) or 'none'}"
        )
        while True:
            try:
                state = check_once(state)
            except Exception as exc:
                log(f"cycle error: {exc}")
            time.sleep(interval)
    else:
        check_once(state)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

