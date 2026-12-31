"""Inbound credentials for the voice agent's HTTP API.

Every route except GET /health takes the shared internal service secret in
the X-Internal-Secret header. Callers are other services on the backend
network: the worker's banter-transcription job (POST /transcribe) and
banter-api (POST /config, the /agents routes).

  - INTERNAL_SERVICE_SECRET not set: 503, nothing is served.
  - header missing, repeated or wrong: 401.

The comparison runs on raw bytes with hmac.compare_digest, so its time does
not depend on how much of the secret matched and a header with any byte
values is handled without raising.

InternalSecretMiddleware is a plain ASGI middleware with no dependencies
beyond the standard library, so it can be tested without loading FastAPI or
the voice pipeline. api.py installs it with app.add_middleware.
"""

import hmac
import json
import logging
import os
from typing import Iterable, Mapping, Optional, Tuple

logger = logging.getLogger("voice-agent")

HEADER_NAME = b"x-internal-secret"
OPEN_PATHS = frozenset({"/health"})


def _secret_bytes(value: str) -> bytes:
    return value.encode("utf-8", "surrogatepass")


def internal_request_refusal(
    presented: Iterable[bytes],
    environ: Optional[Mapping[str, str]] = None,
) -> Optional[Tuple[int, str, str]]:
    """Decide whether a request carries the internal secret.

    `presented` is every raw X-Internal-Secret header value on the request.
    Returns None when the request may proceed, otherwise
    (http_status, error_code, message).
    """
    env = os.environ if environ is None else environ
    configured = env.get("INTERNAL_SERVICE_SECRET", "") or ""
    if not configured:
        return (
            503,
            "INTERNAL_SECRET_NOT_CONFIGURED",
            "INTERNAL_SERVICE_SECRET is not set on the voice agent",
        )
    values = list(presented)
    if len(values) != 1:
        return (401, "UNAUTHORIZED", "X-Internal-Secret header is required")
    if not hmac.compare_digest(values[0], _secret_bytes(configured)):
        return (401, "UNAUTHORIZED", "X-Internal-Secret header is not valid")
    return None


def _header_values(scope: Mapping) -> list:
    return [v for (k, v) in scope.get("headers") or [] if k.lower() == HEADER_NAME]


class InternalSecretMiddleware:
    """ASGI middleware: refuse every http/websocket request outside
    OPEN_PATHS that does not carry the internal secret."""

    def __init__(self, app, environ: Optional[Mapping[str, str]] = None, open_paths=OPEN_PATHS):
        self.app = app
        self.environ = environ
        self.open_paths = frozenset(open_paths)

    async def __call__(self, scope, receive, send):
        kind = scope.get("type")
        if kind not in ("http", "websocket") or scope.get("path") in self.open_paths:
            await self.app(scope, receive, send)
            return
        refusal = internal_request_refusal(_header_values(scope), self.environ)
        if refusal is None:
            await self.app(scope, receive, send)
            return
        status, code, message = refusal
        if status == 503:
            logger.error("Refusing %s %s: %s", scope.get("method", kind), scope.get("path"), message)
        if kind == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return
        body = json.dumps({"error": {"code": code, "message": message}}).encode("utf-8")
        await send(
            {
                "type": "http.response.start",
                "status": status,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(body)).encode("ascii")),
                ],
            }
        )
        await send({"type": "http.response.body", "body": body})
