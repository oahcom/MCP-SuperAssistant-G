import io
import os
import sys
import tempfile
import time
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

PROXY_DIR = Path(__file__).resolve().parents[1] / "proxy"
sys.path.insert(0, str(PROXY_DIR))
import gemini_jp_rotate as rot


class _FakeResponse:
    def __init__(self, code=200, url="https://gemini.google.com/app", body=b"<html><title>Google Gemini</title></html>"):
        self._code = code
        self._url = url
        self._buf = io.BytesIO(body)
        self.read_sizes = []

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def getcode(self):
        return self._code

    def geturl(self):
        return self._url

    def read(self, n=-1):
        self.read_sizes.append(n)
        return self._buf.read(n)


class _FakeOpener:
    def __init__(self, handlers):
        self.handlers = list(handlers)
        self.requests = []

    def open(self, req, timeout=None):
        self.requests.append((req, timeout))
        item = self.handlers.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


class TestGeminiJpRotate(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state_file = os.path.join(self.tmp.name, "state.json")

    def tearDown(self):
        self.tmp.cleanup()

    def _run_cycle(self, proxies, delays, egress_by_node, state=None, priority_slots=frozenset()):
        live = {k: {"now": v["now"], "all": list(v["all"])} for k, v in proxies.items()}
        puts = []

        def fake_req(path, method="GET", data=None, timeout=6.0):
            if path == "/proxies" and method == "GET":
                return {"proxies": {k: dict(v) for k, v in live.items()}}
            if path.startswith("/proxies/") and method == "PUT":
                tag = path.split("/proxies/", 1)[1]
                live[tag]["now"] = data["name"]
                puts.append((tag, data["name"]))
                return {}
            raise AssertionError(f"unexpected req {method} {path}")

        def fake_measure(name, timeout_ms=3000):
            return delays.get(name)

        def fake_verify(proxy_url):
            port = int(proxy_url.rsplit(":", 1)[1])
            idx = port - rot.ACCT_PORT_BASE + 1
            node = live[f"acct{idx}-jp"]["now"]
            return egress_by_node[node]

        with (
            mock.patch.object(rot, "STATE_PATH", self.state_file),
            mock.patch.object(rot, "PRIORITY_SLOTS", priority_slots),
            mock.patch.object(rot, "req", side_effect=fake_req),
            mock.patch.object(rot, "measure", side_effect=fake_measure),
            mock.patch.object(rot, "verify_egress", side_effect=fake_verify),
        ):
            out = rot.check_once(state)
        return out, live, puts

    def _http_redirect(self, location, code=302):
        return urllib.error.HTTPError(
            rot.GEMINI_PROBE_URL,
            code,
            "Found",
            {"Location": location},
            io.BytesIO(b""),
        )

    def test_verify_egress_uses_get_with_identity_encoding_and_bounded_read(self):
        trace_resp = _FakeResponse(body=b"loc=JP\ncolo=NRT\nip=54.238.18.47\n")
        gemini_resp = _FakeResponse(body=b"<html><title>Google Gemini</title></html>" + b"x" * 70000)
        opener = _FakeOpener([trace_resp, gemini_resp])
        with (
            mock.patch.object(rot, "_get_proxy_opener", return_value=opener),
            mock.patch.object(rot, "ALLOWED_LOCS", frozenset({"JP"})),
        ):
            ok, loc, colo, status, reason, ip = rot.verify_egress("http://127.0.0.1:7935")
        self.assertTrue(ok)
        self.assertEqual((loc, colo, status, reason, ip), ("JP", "NRT", 200, "verified", "54.238.18.47"))
        probe_req = opener.requests[1][0]
        self.assertEqual(probe_req.get_method(), "GET")
        self.assertEqual(probe_req.get_header("Accept-encoding"), "identity")
        self.assertEqual(gemini_resp.read_sizes, [rot.GEMINI_PROBE_MAX_BYTES])

    def test_verify_egress_blocks_sorry_and_encoded_sorry_redirects(self):
        for target in (
            "https://www.google.com/sorry/index?continue=https://gemini.google.com/app&q=abc",
            "https://www.google.com%2Fsorry%2Findex?continue=https://gemini.google.com/app",
        ):
            opener = _FakeOpener([
                _FakeResponse(body=b"loc=JP\ncolo=NRT\nip=31.223.184.243\n"),
                self._http_redirect(target),
            ])
            with (
                mock.patch.object(rot, "_get_proxy_opener", return_value=opener),
                mock.patch.object(rot, "ALLOWED_LOCS", frozenset({"JP"})),
            ):
                ok, loc, colo, status, reason, ip = rot.verify_egress("http://127.0.0.1:7932")
            self.assertFalse(ok)
            self.assertEqual(status, 302)
            self.assertIn("gemini redirect blocked", reason)
            self.assertEqual(ip, "31.223.184.243")

    def test_verify_egress_blocks_google_abuse_and_unsupported_redirects(self):
        for target in (
            "https://gemini.google.com/app?google_abuse=GOOGLE_ABUSE_EXEMPTION%3DID%3Dredacted",
            "https://gemini.google.com/unsupported",
        ):
            opener = _FakeOpener([
                _FakeResponse(body=b"loc=JP\ncolo=NRT\nip=94.177.131.184\n"),
                self._http_redirect(target),
            ])
            with (
                mock.patch.object(rot, "_get_proxy_opener", return_value=opener),
                mock.patch.object(rot, "ALLOWED_LOCS", frozenset({"JP"})),
            ):
                ok, _loc, _colo, status, reason, _ip = rot.verify_egress("http://127.0.0.1:7936")
            self.assertFalse(ok)
            self.assertEqual(status, 302)
            self.assertIn("gemini redirect blocked", reason)

    def test_verify_egress_blocks_risk_body_on_200(self):
        for body in (
            b"<html>Our systems have detected unusual traffic from your computer network.</html>",
            b"<html>Gemini isn't currently supported in your country.</html>",
            b"<html>redirect google_abuse_exemption token</html>",
        ):
            opener = _FakeOpener([
                _FakeResponse(body=b"loc=JP\ncolo=NRT\nip=1.2.3.4\n"),
                _FakeResponse(code=200, body=body),
            ])
            with (
                mock.patch.object(rot, "_get_proxy_opener", return_value=opener),
                mock.patch.object(rot, "ALLOWED_LOCS", frozenset({"JP"})),
            ):
                ok, _loc, _colo, status, reason, _ip = rot.verify_egress("http://127.0.0.1:7931")
            self.assertFalse(ok)
            self.assertEqual(status, 200)
            self.assertIn("gemini risk block", reason)

    def test_verify_egress_allows_normal_redirect_and_200_page(self):
        opener = _FakeOpener([
            _FakeResponse(body=b"loc=JP\ncolo=NRT\nip=35.72.41.207\n"),
            self._http_redirect("https://accounts.google.com/ServiceLogin?continue=https://gemini.google.com/app"),
        ])
        with (
            mock.patch.object(rot, "_get_proxy_opener", return_value=opener),
            mock.patch.object(rot, "ALLOWED_LOCS", frozenset({"JP"})),
        ):
            ok, _loc, _colo, status, reason, _ip = rot.verify_egress("http://127.0.0.1:7935")
        self.assertTrue(ok)
        self.assertEqual(status, 302)
        self.assertEqual(reason, "verified")

    def test_blocked_redirect_quarantines_full_ttl_and_skips_blocked_candidate(self):
        proxies = {"acct1-jp": {"now": "jp_abuse", "all": ["jp_abuse", "jp_sorry", "jp_aws"]}}
        delays = {"jp_abuse": 35, "jp_sorry": 30, "jp_aws": 40}
        egress = {
            "jp_abuse": (False, "JP", "NRT", 302, "gemini redirect blocked (url:google_abuse): ...", "94.177.131.184"),
            "jp_sorry": (False, "JP", "NRT", 302, "gemini redirect blocked (url:/sorry): ...", "94.177.131.117"),
            "jp_aws": (True, "JP", "NRT", 200, "verified", "54.238.18.47"),
        }
        before = time.time()
        state, live, puts = self._run_cycle(proxies, delays, egress)
        self.assertEqual(live["acct1-jp"]["now"], "jp_aws")
        self.assertEqual(puts, [("acct1-jp", "jp_sorry"), ("acct1-jp", "jp_aws")])
        for bad in ("jp_abuse", "jp_sorry"):
            self.assertIn(bad, state["quarantine"])
            self.assertGreaterEqual(state["quarantine"][bad] - before, rot.QUARANTINE_TTL_SEC - 10)

    def test_priority_slots_keep_node_over_non_priority_slot(self):
        proxies = {
            "acct3-jp": {"now": "aws2", "all": ["aws2", "other_jp"]},
            "acct15-jp": {"now": "aws2", "all": ["aws2", "other_jp"]},
        }
        delays = {"aws2": 32, "other_jp": 45}
        egress = {
            "aws2": (True, "JP", "NRT", 200, "verified", "35.72.41.207"),
            "other_jp": (True, "JP", "NRT", 200, "verified", "54.64.95.216"),
        }
        state, live, puts = self._run_cycle(proxies, delays, egress, priority_slots=frozenset({15}))
        self.assertEqual(live["acct15-jp"]["now"], "aws2")
        self.assertEqual(live["acct3-jp"]["now"], "other_jp")
        self.assertEqual(puts, [("acct3-jp", "other_jp")])

    def test_sticky_healthy_jp_never_rotates(self):
        proxies = {
            "acct1-jp": {"now": "jp1", "all": ["jp1", "jp-backup-acct1", "jp2", "jp3"]},
            "acct2-jp": {"now": "jp2", "all": ["jp2", "jp-backup-acct2", "jp1", "jp3"]},
        }
        delays = {"jp1": 900, "jp2": 800, "jp3": 120}
        egress = {
            "jp1": (True, "JP", "NRT", 200, "verified", "1.1.1.1"),
            "jp2": (True, "JP", "NRT", 200, "verified", "2.2.2.2"),
            "jp3": (True, "JP", "NRT", 200, "verified", "3.3.3.3"),
        }
        state, live, puts = self._run_cycle(proxies, delays, egress)
        self.assertEqual(puts, [])
        self.assertEqual(live["acct1-jp"]["now"], "jp1")
        self.assertEqual(live["acct2-jp"]["now"], "jp2")

    def test_dead_node_fails_over_to_unused_jp_and_quarantines(self):
        proxies = {
            "acct1-jp": {"now": "jp1", "all": ["jp1", "jp-backup-acct1", "jp2", "jp3"]},
            "acct2-jp": {"now": "jp2", "all": ["jp2", "jp-backup-acct2", "jp1", "jp3"]},
        }
        delays = {"jp1": None, "jp2": 400, "jp3": 350}
        egress = {
            "jp1": (False, None, None, "unavailable", "trace failure: timeout", None),
            "jp2": (True, "JP", "NRT", 200, "verified", "2.2.2.2"),
            "jp3": (True, "JP", "NRT", 200, "verified", "3.3.3.3"),
        }
        state, live, puts = self._run_cycle(proxies, delays, egress)
        self.assertEqual(live["acct1-jp"]["now"], "jp3")
        self.assertEqual(live["acct2-jp"]["now"], "jp2")
        self.assertIn("jp1", state["quarantine"])
        self.assertEqual(puts, [("acct1-jp", "jp3")])

    def test_non_jp_egress_blocked_and_rotated(self):
        proxies = {"acct1-jp": {"now": "jp1", "all": ["jp1", "jp2", "jp3"]}}
        delays = {"jp1": 200, "jp2": 250, "jp3": 300}
        egress = {
            "jp1": (False, "US", "SJC", "unavailable", "non-JP loc=US", "8.8.8.8"),
            "jp2": (False, "HK", "HKG", "unavailable", "non-JP loc=HK", "9.9.9.9"),
            "jp3": (True, "JP", "NRT", 200, "verified", "3.3.3.3"),
        }
        with mock.patch.object(rot, "ALLOWED_LOCS", frozenset({"JP"})):
            state, live, puts = self._run_cycle(proxies, delays, egress)
        self.assertEqual(live["acct1-jp"]["now"], "jp3")
        self.assertEqual(state["blocked_region"].get("jp1"), "US")
        self.assertEqual(state["blocked_region"].get("jp2"), "HK")

    def test_gemini_429_or_sorry_triggers_failover(self):
        proxies = {"acct1-jp": {"now": "jp1", "all": ["jp1", "jp2"]}}
        delays = {"jp1": 220, "jp2": 280}
        egress = {
            "jp1": (False, "JP", "NRT", 429, "gemini HTTP 429", "1.1.1.1"),
            "jp2": (True, "JP", "NRT", 302, "verified", "2.2.2.2"),
        }
        state, live, puts = self._run_cycle(proxies, delays, egress)
        self.assertEqual(live["acct1-jp"]["now"], "jp2")
        self.assertIn("jp1", state["quarantine"])

    def test_high_latency_debounce_two_cycles(self):
        proxies = {"acct1-jp": {"now": "jp1", "all": ["jp1", "jp2"]}}
        delays = {"jp1": 4500, "jp2": 300}
        egress = {
            "jp1": (True, "JP", "NRT", 200, "verified", "1.1.1.1"),
            "jp2": (True, "JP", "NRT", 200, "verified", "2.2.2.2"),
        }
        state, live, puts1 = self._run_cycle(proxies, delays, egress)
        self.assertEqual(puts1, [])
        self.assertEqual(live["acct1-jp"]["now"], "jp1")
        state, live, puts2 = self._run_cycle(proxies, delays, egress, state=state)
        self.assertEqual(puts2, [("acct1-jp", "jp2")])
        self.assertEqual(live["acct1-jp"]["now"], "jp2")

    def test_soft_ip_dedup_prefers_distinct_ip(self):
        proxies = {
            "acct1-jp": {"now": "jp1", "all": ["jp1", "jp2", "jp3", "jp4"]},
            "acct2-jp": {"now": "jp2", "all": ["jp2", "jp1", "jp3", "jp4"]},
        }
        delays = {"jp1": 300, "jp2": None, "jp3": 200, "jp4": 400}
        egress = {
            "jp1": (True, "JP", "NRT", 200, "verified", "10.0.0.1"),
            "jp2": (False, None, None, "unavailable", "trace failure", None),
            "jp3": (True, "JP", "NRT", 200, "verified", "10.0.0.1"),
            "jp4": (True, "JP", "NRT", 200, "verified", "10.0.0.4"),
        }
        state, live, puts = self._run_cycle(proxies, delays, egress)
        self.assertEqual(live["acct2-jp"]["now"], "jp4")

    def test_all_candidates_fail_restores_original(self):
        proxies = {"acct1-jp": {"now": "jp1", "all": ["jp1", "jp2"]}}
        delays = {"jp1": None, "jp2": 300}
        egress = {
            "jp1": (False, None, None, "unavailable", "trace failure", None),
            "jp2": (False, "JP", "NRT", 403, "gemini HTTP 403", "2.2.2.2"),
        }
        state, live, puts = self._run_cycle(proxies, delays, egress)
        self.assertEqual(live["acct1-jp"]["now"], "jp1")


if __name__ == "__main__":
    unittest.main()
