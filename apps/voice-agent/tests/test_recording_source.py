"""Tests for src/recording_source.py: recordings come only from the
configured storage endpoint.

Standard library only. The module is loaded by file path, so nothing else
in the voice agent (FastAPI, LiveKit, the STT/LLM pipeline) is imported and
no model is loaded. The HTTP layer is replaced by fakes; nothing here opens
a network connection.

KEEP IN STEP: the address tables below mirror the isBlockedAddress tables
in packages/shared/test/outbound-url.test.ts (a test diffs them against
that file's text), and is_blocked_address is run over the generated corpus
packages/shared/test/fixtures/outbound-address-corpus.json, whose answers
come from the TypeScript implementation (the TypeScript tests check the
same file). Change both implementations together.

Run from the repo root:
    python -m unittest discover -s apps/voice-agent/tests -v
"""

import importlib.util
import io
import json
import pathlib
import re
import unittest
from unittest import mock

_MODULE_PATH = pathlib.Path(__file__).resolve().parent.parent / "src" / "recording_source.py"
_spec = importlib.util.spec_from_file_location("voice_agent_recording_source", _MODULE_PATH)
rs = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(rs)

ENV = {"S3_ENDPOINT": "http://minio:9000"}
PRESIGNED = (
    "http://minio:9000/bigbluebam-uploads/recordings/call-1.ogg"
    "?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=900&X-Amz-Signature=abc123"
)

# Mirrors packages/shared/test/outbound-url.test.ts, describe('isBlockedAddress').
BLOCKED_ADDRESSES = [
    "0.0.0.0",
    "10.0.0.1",
    "100.100.100.200",
    "127.0.0.1",
    "127.0.0.2",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:a9fe:a9fe",
    "::ffff:10.0.0.1",
    "::127.0.0.1",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b:1::1",
    "2002:a9fe:a9fe::1",
    "2001::1",
    "2001:db8::1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "fe80::1%eth0",
    "fec0::1",
    "ff02::1",
    "[::1]",
    "not-an-ip",
]
PUBLIC_ADDRESSES = [
    "8.8.8.8",
    "93.184.216.34",
    "172.15.255.255",
    "172.32.0.0",
    "100.63.255.255",
    "100.128.0.0",
    "2001:4860:4860::8888",
    "2606:4700::1111",
    "::ffff:8.8.8.8",
    "64:ff9b::808:808",
    "2002:808:808::1",
]


class FakeHttp:
    """Stands in for the HTTP layer: records every request, answers from a
    queue."""

    def __init__(self, *answers):
        self.answers = list(answers)
        self.requests = []
        self.closed = 0

    def __call__(self, target, addresses, timeout):
        self.requests.append((target, list(addresses)))
        status, headers, body = self.answers.pop(0)
        stream = io.BytesIO(body)

        def close():
            self.closed += 1

        return rs.RecordingResponse(status=status, headers=headers, read=stream.read, close=close)


def resolver_for(*answers):
    calls = []

    def resolve(host, port):
        calls.append((host, port))
        return list(answers)

    resolve.calls = calls
    return resolve


_TS_GUARD_TEST = (
    pathlib.Path(__file__).resolve().parents[3] / "packages" / "shared" / "test" / "outbound-url.test.ts"
)


def _ts_address_tables():
    """The two it.each tables of describe('isBlockedAddress') in the shared
    guard's tests, read as text (nothing is executed)."""
    source = _TS_GUARD_TEST.read_text(encoding="utf-8")
    block = source.split("describe('isBlockedAddress', ", 1)[1].split("describe('checkOutboundUrl'", 1)[0]
    tables = re.findall(r"it\.each\(\[(.*?)\]\)\('(refuses|allows public address) ", block, re.S)
    return {kind: re.findall(r"'([^']*)'", body) for body, kind in tables}


_CORPUS = _TS_GUARD_TEST.parent / "fixtures" / "outbound-address-corpus.json"


class AddressRuleTest(unittest.TestCase):
    def test_agrees_with_the_typescript_guard_on_the_shared_corpus(self):
        corpus = json.loads(_CORPUS.read_text(encoding="utf-8"))
        self.assertGreater(len(corpus), 500)
        mismatches = [e for e in corpus if rs.is_blocked_address(e["address"]) != e["blocked"]]
        self.assertEqual(mismatches, [])

    def test_tables_match_the_shared_guard_tests(self):
        tables = _ts_address_tables()
        self.assertEqual(BLOCKED_ADDRESSES, tables["refuses"])
        self.assertEqual(PUBLIC_ADDRESSES, tables["allows public address"])

    def test_blocked_addresses(self):
        for ip in BLOCKED_ADDRESSES:
            self.assertTrue(rs.is_blocked_address(ip), ip)

    def test_public_addresses(self):
        for ip in PUBLIC_ADDRESSES:
            self.assertFalse(rs.is_blocked_address(ip), ip)

    def test_hostname_rule(self):
        for host in ["localhost", "app.localhost", "minio", "postgres.railway.internal", "printer.local"]:
            self.assertIsNotNone(rs.hostname_refusal(host), host)
        self.assertIsNone(rs.hostname_refusal("s3.example.com"))


class AllowedRecordingHostsTest(unittest.TestCase):
    def refused(self, url, env=ENV, resolver=None):
        http = FakeHttp((200, {}, b"audio"))
        resolver = resolver or resolver_for("172.18.0.5")
        with self.assertRaises(rs.RecordingUrlRefused, msg=url):
            rs.fetch_recording(url, env, resolver=resolver, opener=http)
        return http, resolver

    def test_private_ip_url_is_refused_without_a_request(self):
        for url in [
            "http://10.0.0.5:9000/bigbluebam-uploads/x.ogg",
            "http://127.0.0.1:9000/x",
            "http://169.254.169.254/latest/meta-data/",
            "http://[::1]:9000/x",
            "http://[::ffff:169.254.169.254]/x",
        ]:
            http, resolver = self.refused(url)
            self.assertEqual(http.requests, [], url)
            self.assertEqual(resolver.calls, [], url)

    def test_non_storage_host_is_refused(self):
        for url in [
            "http://api:4000/v1/users",
            "http://redis:6379/",
            "http://banter-api:4002/v1/internal/transcription-callback",
            "https://evil.example/x.ogg",
            "http://minio.evil.example:9000/x",
            "http://evil.example/minio:9000/x",
        ]:
            http, _ = self.refused(url)
            self.assertEqual(http.requests, [], url)

    def test_host_that_only_ends_with_the_storage_host_is_refused(self):
        for url in [
            "http://evilminio:9000/x",
            "http://xminio:9000/bigbluebam-uploads/x.ogg",
            "http://evil-minio:9000/x",
            "http://evil.minio:9000/x",
        ]:
            http, _ = self.refused(url)
            self.assertEqual(http.requests, [], url)
        env = {"S3_ENDPOINT": "https://s3.example.com"}
        for url in ["https://evils3.example.com/x", "https://bucket.evil-s3.example.com/x", "https://xs3.example.com/x"]:
            http, _ = self.refused(url, env=env, resolver=resolver_for("93.184.216.34"))
            self.assertEqual(http.requests, [], url)

    def test_non_ascii_is_refused(self):
        for url in [
            "http://minio:9000/bigbluebam-uploads/caf\u00e9.ogg",
            "http://m\u0131nio:9000/x",
            "http://minio:9000/x?sig=\u00ff",
            "http://minio\uff0e:9000/x",
            "http://minio:9000/x\u200b",
            "http://minio:\u0669\u0660\u0660\u0660/x",
        ]:
            http, _ = self.refused(url)
            self.assertEqual(http.requests, [], ascii(url))
        with self.assertRaises(rs.RecordingUrlRefused):
            rs.check_recording_url("http://minio:9000/caf\u00e9.ogg", ENV)

    def test_scheme_or_port_mismatch_is_refused(self):
        for url in ["https://minio:9000/x", "http://minio:9001/x", "http://minio/x", "ftp://minio:9000/x"]:
            http, _ = self.refused(url)
            self.assertEqual(http.requests, [], url)

    def test_userinfo_tricks_are_refused(self):
        for url in [
            "http://minio:9000@10.0.0.5/x",
            "http://minio:9000@evil.example/x",
            "http://user:pw@minio:9000/x",
            "http://@minio:9000/x",
            "http://evil.example\\@minio:9000/x",
            "http://evil.example%40minio:9000/x",
        ]:
            http, _ = self.refused(url)
            self.assertEqual(http.requests, [], url)

    def test_garbage_is_refused(self):
        for url in ["", "not a url", "//minio:9000/x", "http://minio:99999/x", "http://minio:9000/x y", "http://minio:9000/\nx"]:
            http, _ = self.refused(url)
            self.assertEqual(http.requests, [], url)

    def test_no_storage_endpoint_configured_refuses_everything(self):
        for env in [{}, {"S3_ENDPOINT": ""}, {"S3_ENDPOINT": "not a url"}]:
            http, _ = self.refused(PRESIGNED, env=env)
            self.assertEqual(http.requests, [])

    def test_redirect_to_a_private_ip_is_refused(self):
        http = FakeHttp((302, {"location": "http://169.254.169.254/latest/meta-data/"}, b""))
        with self.assertRaises(rs.RecordingUrlRefused):
            rs.fetch_recording(PRESIGNED, ENV, resolver=resolver_for("172.18.0.5"), opener=http)
        self.assertEqual(len(http.requests), 1)
        self.assertEqual(http.closed, 1)

    def test_any_redirect_is_refused_even_to_the_storage_host(self):
        for status in (301, 302, 303, 307, 308):
            http = FakeHttp((status, {"location": PRESIGNED}, b""))
            with self.assertRaises(rs.RecordingUrlRefused):
                rs.fetch_recording(PRESIGNED, ENV, resolver=resolver_for("172.18.0.5"), opener=http)
            self.assertEqual(len(http.requests), 1)

    def test_public_storage_name_resolving_to_a_private_address_is_refused(self):
        env = {"S3_ENDPOINT": "https://s3.example.com"}
        for answers in [("10.0.0.7",), ("93.184.216.34", "127.0.0.1"), ("169.254.169.254",)]:
            http, _ = self.refused("https://s3.example.com/bucket/x.ogg", env=env, resolver=resolver_for(*answers))
            self.assertEqual(http.requests, [], answers)

    def test_allowed_storage_url_passes(self):
        http = FakeHttp((200, {"content-length": "5"}, b"audio"))
        resolver = resolver_for("172.18.0.5")
        body = rs.fetch_recording(PRESIGNED, ENV, resolver=resolver, opener=http)
        self.assertEqual(body, b"audio")
        self.assertEqual(resolver.calls, [("minio", 9000)])
        target, addresses = http.requests[0]
        self.assertEqual(addresses, ["172.18.0.5"])
        self.assertEqual((target.scheme, target.host, target.port), ("http", "minio", 9000))
        self.assertEqual(target.host_header, "minio:9000")
        self.assertEqual(
            target.request_target,
            "/bigbluebam-uploads/recordings/call-1.ogg"
            "?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=900&X-Amz-Signature=abc123",
        )

    def test_host_comparison_ignores_case_and_explicit_default_port(self):
        env = {"S3_ENDPOINT": "https://S3.Example.com/"}
        http = FakeHttp((200, {}, b"a"))
        body = rs.fetch_recording(
            "https://s3.example.com:443/bucket/x.ogg", env, resolver=resolver_for("93.184.216.34"), opener=http
        )
        self.assertEqual(body, b"a")
        self.assertEqual(http.requests[0][0].host_header, "s3.example.com")

    def test_public_storage_name_with_public_answers_passes(self):
        env = {"S3_ENDPOINT": "https://s3.example.com"}
        http = FakeHttp((200, {}, b"a"))
        rs.fetch_recording("https://s3.example.com/b/x.ogg", env, resolver=resolver_for("93.184.216.34"), opener=http)
        self.assertEqual(http.requests[0][1], ["93.184.216.34"])

    def test_error_status_and_oversize_body_fail(self):
        http = FakeHttp((403, {}, b"denied"))
        with self.assertRaises(rs.RecordingFetchError):
            rs.fetch_recording(PRESIGNED, ENV, resolver=resolver_for("172.18.0.5"), opener=http)
        http = FakeHttp((200, {"content-length": "999"}, b"x"))
        with self.assertRaises(rs.RecordingFetchError):
            rs.fetch_recording(PRESIGNED, ENV, resolver=resolver_for("172.18.0.5"), opener=http, max_bytes=10)
        http = FakeHttp((200, {}, b"x" * 11))
        with self.assertRaises(rs.RecordingFetchError):
            rs.fetch_recording(PRESIGNED, ENV, resolver=resolver_for("172.18.0.5"), opener=http, max_bytes=10)


class FakeClock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


def slow_http(clock, chunks, seconds_per_read):
    """An HTTP layer whose every read takes seconds_per_read on the fake clock."""
    state = {"timeouts": [], "opened_with": None, "closed": 0}
    pending = list(chunks)

    def opener(target, addresses, timeout):
        state["opened_with"] = timeout

        def read(n):
            clock.now += seconds_per_read
            return pending.pop(0) if pending else b""

        def close():
            state["closed"] += 1

        return rs.RecordingResponse(
            status=200, headers={}, read=read, close=close, set_timeout=state["timeouts"].append
        )

    return opener, state


class DownloadDeadlineTest(unittest.TestCase):
    def test_a_slow_body_is_cut_off_at_the_deadline(self):
        clock = FakeClock()
        opener, state = slow_http(clock, [b"a"] * 100, seconds_per_read=4)
        with self.assertRaises(rs.RecordingFetchError) as ctx:
            rs.fetch_recording(
                PRESIGNED, ENV, resolver=resolver_for("172.18.0.5"), opener=opener, deadline=10, clock=clock
            )
        self.assertIn("longer than 10", str(ctx.exception))
        self.assertLessEqual(clock.now - 1000.0, 12)
        self.assertEqual(state["closed"], 1)

    def test_socket_timeout_shrinks_to_the_time_left(self):
        clock = FakeClock()
        opener, state = slow_http(clock, [b"a", b"b"], seconds_per_read=3)
        body = rs.fetch_recording(
            PRESIGNED, ENV, resolver=resolver_for("172.18.0.5"), opener=opener, deadline=20, clock=clock, timeout=120
        )
        self.assertEqual(body, b"ab")
        self.assertEqual(state["opened_with"], 20)
        self.assertEqual(state["timeouts"], [20, 17, 14])

    def test_a_fast_body_within_the_deadline_passes(self):
        clock = FakeClock()
        opener, _ = slow_http(clock, [b"x" * 10] * 3, seconds_per_read=1)
        body = rs.fetch_recording(
            PRESIGNED, ENV, resolver=resolver_for("172.18.0.5"), opener=opener, deadline=600, clock=clock
        )
        self.assertEqual(len(body), 30)

    def test_deadline_comes_from_the_environment(self):
        f = rs.download_deadline_seconds
        self.assertEqual(f({}), 600.0)
        self.assertEqual(f({"RECORDING_DOWNLOAD_DEADLINE_SECONDS": "90"}), 90.0)
        self.assertEqual(f({"RECORDING_DOWNLOAD_DEADLINE_SECONDS": " 2.5 "}), 2.5)
        for bad in ["", "0", "-5", "soon", "nan", "inf"]:
            self.assertEqual(f({"RECORDING_DOWNLOAD_DEADLINE_SECONDS": bad}), 600.0, bad)
        clock = FakeClock()
        opener, _ = slow_http(clock, [b"a"] * 100, seconds_per_read=2)
        env = dict(ENV, RECORDING_DOWNLOAD_DEADLINE_SECONDS="5")
        with self.assertRaises(rs.RecordingFetchError):
            rs.fetch_recording(PRESIGNED, env, resolver=resolver_for("172.18.0.5"), opener=opener, clock=clock)
        self.assertLessEqual(clock.now - 1000.0, 6)


class _FakeSocket:
    """Socket stand-in for http.client: captures what is sent, replays a
    canned response."""

    def __init__(self, response):
        self.sent = b""
        self._response = response

    def sendall(self, data):
        self.sent += data

    def makefile(self, mode, *args, **kwargs):
        return io.BytesIO(self._response)

    def close(self):
        pass

    def settimeout(self, value):
        pass


class PinnedConnectionTest(unittest.TestCase):
    """The default HTTP layer dials the checked address, sends the original
    Host, and hands a redirect back instead of following it."""

    def run_default(self, response):
        dialed = []
        sock = _FakeSocket(response)

        def create_connection(address, timeout=None, *args, **kwargs):
            dialed.append(address)
            return sock

        with mock.patch.object(rs.socket, "create_connection", create_connection):
            with mock.patch.object(rs.socket, "getaddrinfo", side_effect=AssertionError("re-resolved")):
                target = rs.check_recording_url(PRESIGNED, ENV)
                resp = rs._default_opener(target, ["172.18.0.5"], 5.0)
                body = resp.read(1024)
                resp.close()
        return dialed, sock.sent, resp, body

    def test_dials_the_vetted_address_with_the_original_host(self):
        dialed, sent, resp, body = self.run_default(
            b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\naudio"
        )
        self.assertEqual(dialed, [("172.18.0.5", 9000)])
        self.assertTrue(sent.startswith(b"GET /bigbluebam-uploads/recordings/call-1.ogg?X-Amz-Algorithm="), sent)
        self.assertIn(b"\r\nHost: minio:9000\r\n", sent)
        self.assertEqual(sent.count(b"Host:"), 1)
        self.assertEqual((resp.status, body), (200, b"audio"))

    def test_redirect_is_returned_not_followed(self):
        dialed, _, resp, _ = self.run_default(
            b"HTTP/1.1 302 Found\r\nLocation: http://10.0.0.1/\r\nContent-Length: 0\r\n\r\n"
        )
        self.assertEqual(dialed, [("172.18.0.5", 9000)])
        self.assertEqual(resp.status, 302)

    def test_https_dials_the_vetted_address_and_verifies_the_storage_host(self):
        env = {"S3_ENDPOINT": "https://s3.example.com"}
        url = "https://s3.example.com/bigbluebam-uploads/recordings/call-1.ogg?X-Amz-Signature=abc123"
        dialed = []
        wrapped = []
        raw = _FakeSocket(b"")
        tls = _FakeSocket(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\naudio")

        def create_connection(address, timeout=None, *args, **kwargs):
            dialed.append(address)
            return raw

        def wrap_socket(context, sock, *args, server_hostname=None, **kwargs):
            wrapped.append(
                {
                    "sock": sock,
                    "server_hostname": server_hostname,
                    "check_hostname": context.check_hostname,
                    "verify_mode": context.verify_mode,
                }
            )
            return tls

        with mock.patch.object(rs.socket, "create_connection", create_connection):
            with mock.patch.object(rs.ssl.SSLContext, "wrap_socket", wrap_socket):
                with mock.patch.object(rs.socket, "getaddrinfo", side_effect=AssertionError("re-resolved")):
                    target = rs.check_recording_url(url, env)
                    addresses = rs.vetted_addresses(target, resolver_for("93.184.216.34"))
                    resp = rs._default_opener(target, addresses, 5.0)
                    body = resp.read(1024)
                    resp.close()

        self.assertEqual(dialed, [("93.184.216.34", 443)])
        self.assertEqual(len(wrapped), 1)
        self.assertIs(wrapped[0]["sock"], raw)
        self.assertEqual(wrapped[0]["server_hostname"], "s3.example.com")
        self.assertTrue(wrapped[0]["check_hostname"])
        self.assertEqual(wrapped[0]["verify_mode"], rs.ssl.CERT_REQUIRED)
        self.assertEqual(raw.sent, b"")
        self.assertIn(b"\r\nHost: s3.example.com\r\n", tls.sent)
        self.assertEqual((resp.status, body), (200, b"audio"))


if __name__ == "__main__":
    unittest.main()
