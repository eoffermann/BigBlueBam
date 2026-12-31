"""Credentials for the voice agent's calls back into banter-api.

The offline transcription task posts its result to the callback_url the
caller supplied (the worker's banter-transcription job points it at
banter-api's POST /v1/internal/transcription-callback). That route requires
the shared internal service secret in X-Internal-Secret and refuses any
call without it.

The secret is sent only when the callback URL is on banter-api's internal
address (BANTER_API_INTERNAL_URL, default http://banter-api:4002): the
callback URL arrives in the request body, and the secret must never be
handed to any other host. POST /transcribe also refuses (400) any
callback_url that is not on that address (is_banter_callback_url), so the
voice agent posts results nowhere else. Standard library only, so it can be checked
without loading the voice pipeline.
"""

import logging
import os
from typing import Dict, Optional, Tuple
from urllib.parse import urlsplit

logger = logging.getLogger("voice-agent")

DEFAULT_BANTER_API_INTERNAL_URL = "http://banter-api:4002"
_DEFAULT_PORTS = {"http": 80, "https": 443}


def _has_unsafe_chars(url: str) -> bool:
    return any(c == "\\" or c.isspace() or not (0x21 <= ord(c) <= 0x7E) for c in url)


def _origin(url: str) -> Optional[Tuple[str, str, int]]:
    if not isinstance(url, str) or _has_unsafe_chars(url):
        return None
    try:
        parts = urlsplit(url)
        scheme = (parts.scheme or "").lower()
        host = (parts.hostname or "").lower()
        if scheme not in _DEFAULT_PORTS or not host:
            return None
        if "@" in parts.netloc:
            return None
        port = parts.port if parts.port is not None else _DEFAULT_PORTS[scheme]
        return (scheme, host, port)
    except ValueError:
        return None


def is_banter_callback_url(
    callback_url: str,
    environ: Optional[Dict[str, str]] = None,
) -> bool:
    """True when callback_url has the same scheme, host and port as
    BANTER_API_INTERNAL_URL (default http://banter-api:4002), with no user
    info, backslashes, whitespace, control or non-ASCII characters.

    POST /transcribe refuses any other callback_url with 400, so the voice
    agent only ever posts transcription results to banter-api.
    """
    env = os.environ if environ is None else environ
    banter_base = env.get("BANTER_API_INTERNAL_URL", "") or DEFAULT_BANTER_API_INTERNAL_URL
    target = _origin(callback_url)
    return target is not None and target == _origin(banter_base)


def banter_callback_headers(
    callback_url: str,
    environ: Optional[Dict[str, str]] = None,
) -> Dict[str, str]:
    """Headers for a POST to callback_url.

    Returns {"X-Internal-Secret": <secret>} when INTERNAL_SERVICE_SECRET is
    set and callback_url has the same scheme, host and port as
    BANTER_API_INTERNAL_URL; otherwise an empty dict.
    """
    env = os.environ if environ is None else environ
    secret = env.get("INTERNAL_SERVICE_SECRET", "")
    if not secret:
        logger.warning(
            "INTERNAL_SERVICE_SECRET is not set; banter-api will refuse the transcription callback"
        )
        return {}
    if not is_banter_callback_url(callback_url, env):
        logger.warning(
            "Transcription callback URL is not on BANTER_API_INTERNAL_URL; sending it without the internal secret"
        )
        return {}
    return {"X-Internal-Secret": secret}
