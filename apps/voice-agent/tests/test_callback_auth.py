"""Tests for src/callback_auth.py: which transcription callbacks get the
internal secret.

Standard library only. The module is loaded by file path, so nothing else
in the voice agent (FastAPI, LiveKit, the STT/LLM pipeline) is imported and
no model is loaded.

Run from the repo root:
    python -m unittest discover -s apps/voice-agent/tests -v
"""

import importlib.util
import logging
import pathlib
import unittest

_MODULE_PATH = pathlib.Path(__file__).resolve().parent.parent / "src" / "callback_auth.py"
_spec = importlib.util.spec_from_file_location("voice_agent_callback_auth", _MODULE_PATH)
callback_auth = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(callback_auth)

SECRET = "s" * 64
BASE = "http://banter-api:4002"
CALLBACK = BASE + "/v1/internal/transcription-callback"
ENV = {"INTERNAL_SERVICE_SECRET": SECRET, "BANTER_API_INTERNAL_URL": BASE}
WITH_SECRET = {"X-Internal-Secret": SECRET}


class BanterCallbackHeadersTest(unittest.TestCase):
    def setUp(self):
        logging.getLogger("voice-agent").setLevel(logging.CRITICAL)

    def headers(self, url, env=ENV):
        return callback_auth.banter_callback_headers(url, env)

    def test_banter_callback_gets_the_secret(self):
        self.assertEqual(self.headers(CALLBACK), WITH_SECRET)

    def test_default_banter_base_when_unset(self):
        self.assertEqual(self.headers(CALLBACK, {"INTERNAL_SERVICE_SECRET": SECRET}), WITH_SECRET)

    def test_host_comparison_ignores_case_and_explicit_default_port(self):
        env = {"INTERNAL_SERVICE_SECRET": SECRET, "BANTER_API_INTERNAL_URL": "http://banter-api"}
        self.assertEqual(self.headers("http://BANTER-API:80/v1/internal/transcription-callback", env), WITH_SECRET)

    def test_scheme_mismatch_gets_nothing(self):
        self.assertEqual(self.headers("https://banter-api:4002/v1/internal/transcription-callback"), {})

    def test_host_mismatch_gets_nothing(self):
        self.assertEqual(self.headers("http://evil.example:4002/v1/internal/transcription-callback"), {})
        self.assertEqual(self.headers("http://banter-api.evil.example:4002/x"), {})

    def test_port_mismatch_gets_nothing(self):
        self.assertEqual(self.headers("http://banter-api:9999/v1/internal/transcription-callback"), {})
        self.assertEqual(self.headers("http://banter-api/v1/internal/transcription-callback"), {})

    def test_userinfo_does_not_pass_as_the_host(self):
        self.assertEqual(self.headers("http://banter-api:4002@evil.example/x"), {})
        self.assertEqual(self.headers("http://user:pw@evil.example:4002/x"), {})

    def test_non_http_and_garbage_urls_get_nothing(self):
        for url in ["not a url", "", "ftp://banter-api:4002/x", "//banter-api:4002/x", "http://banter-api:99999/x"]:
            self.assertEqual(self.headers(url), {}, url)

    def test_no_secret_configured_gets_nothing(self):
        self.assertEqual(self.headers(CALLBACK, {"BANTER_API_INTERNAL_URL": BASE}), {})


class BanterCallbackUrlTest(unittest.TestCase):
    """POST /transcribe accepts only callback URLs on BANTER_API_INTERNAL_URL."""

    def allowed(self, url, env=ENV):
        return callback_auth.is_banter_callback_url(url, env)

    def test_banter_callback_is_allowed(self):
        self.assertTrue(self.allowed(CALLBACK))
        self.assertTrue(self.allowed(CALLBACK, {}))
        self.assertTrue(self.allowed("http://BANTER-API:4002/v1/internal/transcription-callback"))

    def test_any_other_destination_is_refused(self):
        for url in [
            "http://api:4000/v1/internal/anything",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.5:4002/v1/internal/transcription-callback",
            "https://banter-api:4002/v1/internal/transcription-callback",
            "http://banter-api:4003/v1/internal/transcription-callback",
            "http://banter-api/v1/internal/transcription-callback",
            "http://evilbanter-api:4002/x",
            "http://banter-api.evil.example:4002/x",
            "https://example.com/hook",
        ]:
            self.assertFalse(self.allowed(url), url)

    def test_userinfo_and_odd_characters_are_refused(self):
        for url in [
            "http://user:pw@banter-api:4002/x",
            "http://banter-api:4002@evil.example/x",
            "http://evil.example\\@banter-api:4002/x",
            "http://banter-api:4002/x y",
            "http://banter-api:4002/\nx",
            "http://banter-api:4002/caf\u00e9",
            "http://b\u0430nter-api:4002/x",
            "",
            "not a url",
        ]:
            self.assertFalse(self.allowed(url), ascii(url))

    def test_follows_the_configured_banter_address(self):
        env = {"BANTER_API_INTERNAL_URL": "http://banter-api.railway.internal:8080"}
        self.assertTrue(self.allowed("http://banter-api.railway.internal:8080/v1/internal/transcription-callback", env))
        self.assertFalse(self.allowed(CALLBACK, env))


if __name__ == "__main__":
    unittest.main()
