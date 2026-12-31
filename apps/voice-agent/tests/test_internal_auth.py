"""Tests for src/internal_auth.py: every voice agent route but /health takes
the internal secret.

Standard library only. internal_auth.py is loaded by file path, so nothing
else in the voice agent (FastAPI, LiveKit, the STT/LLM pipeline) is
imported and no model is loaded. api.py is only parsed (ast), never
imported, to check that it installs the middleware.

Run from the repo root:
    python -m unittest discover -s apps/voice-agent/tests -v
"""

import ast
import asyncio
import importlib.util
import json
import logging
import pathlib
import unittest

_SRC = pathlib.Path(__file__).resolve().parent.parent / "src"
_spec = importlib.util.spec_from_file_location("voice_agent_internal_auth", _SRC / "internal_auth.py")
internal_auth = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(internal_auth)

SECRET = "k" * 64
ENV = {"INTERNAL_SERVICE_SECRET": SECRET}


class _App:
    """Downstream ASGI app: records that it was reached."""

    def __init__(self):
        self.calls = 0

    async def __call__(self, scope, receive, send):
        self.calls += 1
        if scope["type"] == "http":
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"ok"})


def _run(path, headers=(), env=ENV, kind="http", method="POST"):
    app = _App()
    mw = internal_auth.InternalSecretMiddleware(app, environ=env)
    sent = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        sent.append(message)

    scope = {"type": kind, "path": path, "method": method, "headers": list(headers)}
    asyncio.run(mw(scope, receive, send))
    return app.calls, sent


def _status(sent):
    return sent[0].get("status") if sent else None


def _error_code(sent):
    return json.loads(sent[1]["body"])["error"]["code"]


class InternalSecretMiddlewareTest(unittest.TestCase):
    def setUp(self):
        logging.getLogger("voice-agent").setLevel(logging.CRITICAL)

    def test_transcribe_without_the_secret_is_401(self):
        calls, sent = _run("/transcribe")
        self.assertEqual(calls, 0)
        self.assertEqual(_status(sent), 401)
        self.assertEqual(_error_code(sent), "UNAUTHORIZED")

    def test_wrong_secret_is_401(self):
        for value in [b"wrong", SECRET.encode()[:-1], SECRET.encode() + b"x", b"", b"\xff\xfe" * 32]:
            calls, sent = _run("/transcribe", [(b"x-internal-secret", value)])
            self.assertEqual((calls, _status(sent)), (0, 401), value)

    def test_repeated_header_is_401(self):
        h = (b"x-internal-secret", SECRET.encode())
        calls, sent = _run("/transcribe", [h, h])
        self.assertEqual((calls, _status(sent)), (0, 401))

    def test_unconfigured_secret_is_503(self):
        for env in [{}, {"INTERNAL_SERVICE_SECRET": ""}]:
            calls, sent = _run("/transcribe", [(b"x-internal-secret", SECRET.encode())], env=env)
            self.assertEqual(calls, 0)
            self.assertEqual(_status(sent), 503)
            self.assertEqual(_error_code(sent), "INTERNAL_SECRET_NOT_CONFIGURED")

    def test_right_secret_reaches_the_route(self):
        calls, sent = _run("/transcribe", [(b"X-Internal-Secret", SECRET.encode())])
        self.assertEqual((calls, _status(sent)), (1, 200))

    def test_every_other_route_takes_the_secret(self):
        for method, path in [
            ("POST", "/agents/spawn"),
            ("POST", "/agents/agent_1/despawn"),
            ("GET", "/agents/agent_1/status"),
            ("GET", "/agents"),
            ("GET", "/config"),
            ("POST", "/config"),
            ("GET", "/docs"),
            ("GET", "/openapi.json"),
            ("GET", "/no-such-route"),
            ("GET", "/health/"),
        ]:
            calls, sent = _run(path, method=method)
            self.assertEqual((calls, _status(sent)), (0, 401), path)

    def test_health_stays_open(self):
        calls, sent = _run("/health", method="GET", env={})
        self.assertEqual((calls, _status(sent)), (1, 200))

    def test_websocket_without_the_secret_is_closed(self):
        calls, sent = _run("/ws", kind="websocket")
        self.assertEqual(calls, 0)
        self.assertEqual(sent, [{"type": "websocket.close", "code": 1008}])

    def test_lifespan_passes_through(self):
        calls, _ = _run("", kind="lifespan", env={})
        self.assertEqual(calls, 1)


class InternalRequestRefusalTest(unittest.TestCase):
    def test_decisions(self):
        f = internal_auth.internal_request_refusal
        self.assertIsNone(f([SECRET.encode()], ENV))
        self.assertEqual(f([], ENV)[0], 401)
        self.assertEqual(f([b"nope"], ENV)[0], 401)
        self.assertEqual(f([SECRET.encode()], {})[0], 503)


class ApiWiringTest(unittest.TestCase):
    """api.py is parsed, not imported (importing it loads the pipeline)."""

    def setUp(self):
        self.tree = ast.parse((_SRC / "api.py").read_text(encoding="utf-8"))

    def _calls(self, node):
        return [n for n in ast.walk(node) if isinstance(n, ast.Call)]

    def test_middleware_is_installed_on_the_app(self):
        installed = [
            c
            for c in self._calls(self.tree)
            if isinstance(c.func, ast.Attribute)
            and c.func.attr == "add_middleware"
            and isinstance(c.func.value, ast.Name)
            and c.func.value.id == "app"
            and c.args
            and isinstance(c.args[0], ast.Name)
            and c.args[0].id == "InternalSecretMiddleware"
        ]
        self.assertEqual(len(installed), 1)

    def test_transcribe_checks_both_urls_before_queueing(self):
        fn = next(
            n for n in ast.walk(self.tree) if isinstance(n, ast.AsyncFunctionDef) and n.name == "transcribe"
        )

        def first_line(name):
            lines = [
                c.lineno
                for c in self._calls(fn)
                if (isinstance(c.func, ast.Name) and c.func.id == name)
                or (isinstance(c.func, ast.Attribute) and c.func.attr == name)
            ]
            self.assertTrue(lines, name)
            return min(lines)

        queued = first_line("create_task")
        self.assertLess(first_line("check_recording_url"), queued)
        self.assertLess(first_line("is_banter_callback_url"), queued)

    def test_recording_download_goes_through_recording_source(self):
        fn = next(
            n
            for n in ast.walk(self.tree)
            if isinstance(n, ast.AsyncFunctionDef) and n.name == "_run_offline_transcription"
        )
        names = {
            a.id for c in self._calls(fn) for a in ast.walk(c) if isinstance(a, ast.Name)
        }
        self.assertIn("fetch_recording", names)
        gets = [c for c in self._calls(fn) if isinstance(c.func, ast.Attribute) and c.func.attr == "get"]
        self.assertEqual(gets, [])


if __name__ == "__main__":
    unittest.main()
