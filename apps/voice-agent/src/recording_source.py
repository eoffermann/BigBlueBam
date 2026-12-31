"""Download a call recording for offline transcription, from storage only.

POST /transcribe carries a recording_url. The voice agent fetches it only
when it points at the configured object storage endpoint (S3_ENDPOINT, the
same MinIO/S3 endpoint the other services use, for example
http://minio:9000). The allowed recording hosts are exactly that endpoint:

  - http or https, the same scheme, host and port as S3_ENDPOINT (a
    presigned URL for that endpoint is accepted; its query string is kept);
  - no user name or password in the URL, no backslashes, whitespace,
    control characters or non-ASCII characters;
  - S3_ENDPOINT not set (or not a usable http(s) URL): every URL is refused.

The host name is resolved once, the answers are checked, and the socket
dials one of those checked addresses (the name is never resolved again
between the check and the connection). The address rule is the one in the
shared outbound guard (packages/shared/src/outbound-url.ts): a storage
endpoint configured as a public host name must resolve only to public
addresses. A storage endpoint the operator configured as an internal
address (a compose service name such as `minio`, a `.internal` or `.local`
name, `localhost`, or an IP literal) is exempt, because that exact host is
the operator's own choice.

Redirects are never followed: any 3xx answer is refused. The body is read
with a size cap, and the whole download has a deadline
(RECORDING_DOWNLOAD_DEADLINE_SECONDS, default 600). Standard library only,
so it can be tested without loading the voice pipeline.

KEEP IN STEP: is_blocked_address and hostname_refusal port the rules of
isBlockedAddress and hostnameRefusal in packages/shared/src/outbound-url.ts.
A change to either side must be made on both. What is checked
automatically: tests/test_recording_source.py runs is_blocked_address over
the generated corpus packages/shared/test/fixtures/outbound-address-corpus.json
(the TypeScript tests run isBlockedAddress over the same file), and diffs
its copy of the isBlockedAddress tables against
packages/shared/test/outbound-url.test.ts. hostname_refusal has no shared
corpus; only this module's own tests cover it.
"""

import http.client
import ipaddress
import os
import socket
import ssl
import time
from dataclasses import dataclass
from typing import Callable, List, Mapping, Optional, Sequence, Tuple
from urllib.parse import urlsplit

DEFAULT_TIMEOUT_SECONDS = 120.0
DEFAULT_DEADLINE_SECONDS = 600.0
DEFAULT_MAX_BYTES = 512 * 1024 * 1024
_DEFAULT_PORTS = {"http": 80, "https": 443}
_READ_CHUNK = 1024 * 1024


class RecordingUrlRefused(Exception):
    """The recording URL is not on an allowed recording host."""


class RecordingFetchError(Exception):
    """The storage endpoint answered, but not with a usable recording."""


# ---------------------------------------------------------------------------
# Address rules (port of packages/shared/src/outbound-url.ts)
# ---------------------------------------------------------------------------

_BLOCKED_IPV4_NETWORKS = [
    ipaddress.IPv4Network(cidr)
    for cidr in (
        "0.0.0.0/8",  # "this network"
        "10.0.0.0/8",  # RFC1918
        "100.64.0.0/10",  # CGNAT
        "127.0.0.0/8",  # loopback
        "169.254.0.0/16",  # link-local, cloud metadata
        "172.16.0.0/12",  # RFC1918
        "192.0.0.0/24",  # IETF protocol assignments
        "192.0.2.0/24",  # TEST-NET-1
        "192.88.99.0/24",  # 6to4 relay anycast
        "192.168.0.0/16",  # RFC1918
        "198.18.0.0/15",  # benchmarking
        "198.51.100.0/24",  # TEST-NET-2
        "203.0.113.0/24",  # TEST-NET-3
        "224.0.0.0/4",  # multicast
        "240.0.0.0/4",  # reserved + broadcast
    )
]


def _ipv4_int_blocked(n: int) -> bool:
    addr = ipaddress.IPv4Address(n & 0xFFFFFFFF)
    return any(addr in net for net in _BLOCKED_IPV4_NETWORKS)


def _ipv6_blocked(addr: ipaddress.IPv6Address) -> bool:
    p = addr.packed
    h = [(p[i] << 8) | p[i + 1] for i in range(0, 16, 2)]
    h0, h1, h2, h3, h4, h5, h6, h7 = h
    embedded_v4 = (h6 << 16) | h7

    # ::/96 (unspecified, loopback, v4-compatible) and ::ffff:0:0/96 (v4-mapped)
    if h0 == 0 and h1 == 0 and h2 == 0 and h3 == 0 and h4 == 0 and h5 in (0, 0xFFFF):
        if h5 == 0 and h6 == 0 and h7 in (0, 1):
            return True
        return _ipv4_int_blocked(embedded_v4)
    # ::ffff:0:0:0/96 (SIIT translated)
    if h0 == 0 and h1 == 0 and h2 == 0 and h3 == 0 and h4 == 0xFFFF and h5 == 0:
        return _ipv4_int_blocked(embedded_v4)
    # 64:ff9b::/96 NAT64 well-known prefix; 64:ff9b:1::/48 local-use NAT64
    if h0 == 0x64 and h1 == 0xFF9B:
        if h2 == 1:
            return True
        return _ipv4_int_blocked(embedded_v4)
    # 100::/64 discard-only
    if h0 == 0x100 and h1 == 0 and h2 == 0 and h3 == 0:
        return True
    # 2001::/23 IETF protocol assignments and 2001:db8::/32 documentation
    if h0 == 0x2001 and (h1 < 0x200 or h1 == 0xDB8):
        return True
    # 2002::/16 6to4: embedded IPv4 in hextets 1-2
    if h0 == 0x2002:
        return _ipv4_int_blocked((h1 << 16) | h2)
    # fc00::/7 unique local
    if (h0 & 0xFE00) == 0xFC00:
        return True
    # fe80::/10 link-local, fec0::/10 site-local
    if (h0 & 0xFFC0) in (0xFE80, 0xFEC0):
        return True
    # ff00::/8 multicast
    if (h0 & 0xFF00) == 0xFF00:
        return True
    return False


def _strip_brackets(value: str) -> str:
    if value.startswith("["):
        value = value[1:]
    if value.endswith("]"):
        value = value[:-1]
    return value


def is_blocked_address(ip: str) -> bool:
    """True when an IP literal (v4 or v6, brackets and an IPv6 zone id
    allowed) is not a public internet address. Anything that does not parse
    as an IP address is reported as blocked too."""
    clean = _strip_brackets(ip)
    base = clean.partition("%")[0]
    try:
        addr = ipaddress.ip_address(base)
    except ValueError:
        return True
    if isinstance(addr, ipaddress.IPv4Address):
        if "%" in clean:
            return True
        return _ipv4_int_blocked(int(addr))
    return _ipv6_blocked(addr)


_INTERNAL_SUFFIXES = (".localhost", ".internal", ".local", ".localdomain", ".home.arpa")


def normalize_host(hostname: str) -> str:
    host = _strip_brackets(hostname.lower())
    if host.endswith("."):
        host = host[:-1]
    return host


def _is_ip_literal(host: str) -> bool:
    try:
        ipaddress.ip_address(host.partition("%")[0])
        return True
    except ValueError:
        return False


def hostname_refusal(host: str) -> Optional[str]:
    """Why a (normalized, non-IP) host name is not a public internet host,
    or None when it is."""
    if host == "localhost":
        return 'Hostname "%s" is not allowed' % host
    for suffix in _INTERNAL_SUFFIXES:
        if host.endswith(suffix):
            return 'Hostname "%s" is an internal address' % host
    if "." not in host:
        return 'Hostname "%s" is not a public internet hostname' % host
    return None


# ---------------------------------------------------------------------------
# Allowed recording hosts
# ---------------------------------------------------------------------------


Origin = Tuple[str, str, int]


def _has_unsafe_chars(url: str) -> bool:
    """Backslashes, whitespace, control characters and anything outside
    printable ASCII (a presigned storage URL is plain ASCII; international
    host names and raw non-ASCII paths are refused rather than normalized)."""
    return any(c == "\\" or c.isspace() or not (0x21 <= ord(c) <= 0x7E) for c in url)


def _origin(url: str) -> Optional[Origin]:
    if not isinstance(url, str) or _has_unsafe_chars(url):
        return None
    try:
        parts = urlsplit(url)
        scheme = (parts.scheme or "").lower()
        if scheme not in _DEFAULT_PORTS:
            return None
        if "@" in parts.netloc or parts.username is not None or parts.password is not None:
            return None
        host = normalize_host(parts.hostname or "")
        if not host:
            return None
        port = parts.port if parts.port is not None else _DEFAULT_PORTS[scheme]
    except ValueError:
        return None
    return (scheme, host, port)


def storage_origin(environ: Optional[Mapping[str, str]] = None) -> Optional[Origin]:
    """(scheme, host, port) of S3_ENDPOINT, or None when it is unset or unusable."""
    env = os.environ if environ is None else environ
    endpoint = (env.get("S3_ENDPOINT") or "").strip()
    if not endpoint:
        return None
    return _origin(endpoint)


def storage_host_is_operator_internal(host: str) -> bool:
    """True when the configured storage host is an internal name or an IP
    literal, which the operator chose on purpose and which may therefore
    resolve to a private address."""
    if _is_ip_literal(host):
        return True
    return hostname_refusal(host) is not None


@dataclass(frozen=True)
class RecordingTarget:
    scheme: str
    host: str
    port: int
    host_header: str
    request_target: str


def check_recording_url(url: str, environ: Optional[Mapping[str, str]] = None) -> RecordingTarget:
    """Parse-time check. Raises RecordingUrlRefused unless the URL is on the
    configured storage endpoint. No DNS."""
    allowed = storage_origin(environ)
    if allowed is None:
        raise RecordingUrlRefused("S3_ENDPOINT is not configured, so no recording host is allowed")
    target = _origin(url)
    if target is None:
        raise RecordingUrlRefused("Recording URL is not a plain http(s) URL")
    if target != allowed:
        raise RecordingUrlRefused("Recording URL is not on the configured storage endpoint")
    parts = urlsplit(url)
    path = parts.path or "/"
    request_target = path + ("?" + parts.query if parts.query else "")
    scheme, host, port = target
    host_for_header = "[%s]" % host if ":" in host else host
    host_header = host_for_header if port == _DEFAULT_PORTS[scheme] else "%s:%d" % (host_for_header, port)
    return RecordingTarget(scheme, host, port, host_header, request_target)


Resolver = Callable[[str, int], Sequence[str]]


def _default_resolver(host: str, port: int) -> List[str]:
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    out: List[str] = []
    for info in infos:
        address = info[4][0]
        if address not in out:
            out.append(address)
    return out


def vetted_addresses(target: RecordingTarget, resolver: Optional[Resolver] = None) -> List[str]:
    """Resolve the storage host once and return the addresses to dial.

    A storage host configured as a public name must resolve only to public
    addresses (any private answer refuses the whole request)."""
    if _is_ip_literal(target.host):
        return [target.host.partition("%")[0]]
    resolve = resolver or _default_resolver
    try:
        addresses = list(resolve(target.host, target.port))
    except OSError as exc:
        raise RecordingFetchError("Could not resolve the storage host: %s" % exc) from exc
    if not addresses:
        raise RecordingFetchError("The storage host resolved to no addresses")
    if not storage_host_is_operator_internal(target.host):
        for address in addresses:
            if is_blocked_address(address):
                raise RecordingUrlRefused(
                    'Storage host "%s" resolves to a private or internal address' % target.host
                )
    return addresses


# ---------------------------------------------------------------------------
# HTTP (connections dial a vetted address; redirects are never followed)
# ---------------------------------------------------------------------------


def _dial(addresses: Sequence[str], port: int, timeout: float) -> socket.socket:
    last_error: Optional[OSError] = None
    for address in addresses:
        try:
            return socket.create_connection((address, port), timeout)
        except OSError as exc:
            last_error = exc
    raise last_error or OSError("no address to dial")


class _PinnedHTTPConnection(http.client.HTTPConnection):
    def __init__(self, host, port, addresses, timeout):
        super().__init__(host, port, timeout=timeout)
        self._vetted = list(addresses)
        self.pinned_sock = None

    def connect(self):
        self.sock = _dial(self._vetted, self.port, self.timeout)
        self.pinned_sock = self.sock


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host, port, addresses, timeout):
        # create_default_context: certificate and host name checks on
        # (CERT_REQUIRED, check_hostname=True) against the system CA store.
        self._tls = ssl.create_default_context()
        super().__init__(host, port, timeout=timeout, context=self._tls)
        self._vetted = list(addresses)
        self.pinned_sock = None

    def connect(self):
        raw = _dial(self._vetted, self.port, self.timeout)
        self.sock = self._tls.wrap_socket(raw, server_hostname=self.host)
        self.pinned_sock = self.sock


@dataclass
class RecordingResponse:
    status: int
    headers: Mapping[str, str]
    # Returns at most n bytes from a single read of the connection, so one
    # call is bounded by the socket timeout.
    read: Callable[[int], bytes]
    close: Callable[[], None]
    # Sets the socket timeout for the following reads (None: not supported).
    set_timeout: Optional[Callable[[float], None]] = None


Opener = Callable[[RecordingTarget, Sequence[str], float], RecordingResponse]


def _default_opener(target: RecordingTarget, addresses: Sequence[str], timeout: float) -> RecordingResponse:
    cls = _PinnedHTTPSConnection if target.scheme == "https" else _PinnedHTTPConnection
    conn = cls(target.host, target.port, addresses, timeout)
    try:
        conn.putrequest("GET", target.request_target, skip_host=True, skip_accept_encoding=True)
        conn.putheader("Host", target.host_header)
        conn.putheader("Accept-Encoding", "identity")
        conn.endheaders()
        resp = conn.getresponse()
    except Exception:
        conn.close()
        raise

    def close():
        resp.close()
        conn.close()

    def set_timeout(seconds: float):
        if conn.pinned_sock is not None:
            conn.pinned_sock.settimeout(seconds)

    return RecordingResponse(
        status=resp.status,
        headers={k.lower(): v for k, v in resp.getheaders()},
        read=resp.read1,
        close=close,
        set_timeout=set_timeout,
    )


DEADLINE_ENV = "RECORDING_DOWNLOAD_DEADLINE_SECONDS"


def download_deadline_seconds(environ: Optional[Mapping[str, str]] = None) -> float:
    """Whole-download deadline: RECORDING_DOWNLOAD_DEADLINE_SECONDS when it
    is a positive number, otherwise DEFAULT_DEADLINE_SECONDS (10 minutes)."""
    env = os.environ if environ is None else environ
    raw = (env.get(DEADLINE_ENV) or "").strip()
    try:
        value = float(raw)
    except ValueError:
        return DEFAULT_DEADLINE_SECONDS
    if not (value > 0) or value == float("inf"):
        return DEFAULT_DEADLINE_SECONDS
    return value


def fetch_recording(
    url: str,
    environ: Optional[Mapping[str, str]] = None,
    *,
    resolver: Optional[Resolver] = None,
    opener: Optional[Opener] = None,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    max_bytes: int = DEFAULT_MAX_BYTES,
    deadline: Optional[float] = None,
    clock: Callable[[], float] = time.monotonic,
) -> bytes:
    """Download a recording from the storage endpoint and return its bytes.

    `timeout` bounds each socket operation; `deadline` (seconds, default
    from download_deadline_seconds) bounds the whole download, so a body
    that trickles in slowly is cut off too.

    Raises RecordingUrlRefused when the URL (or a redirect) leaves the
    allowed recording hosts, RecordingFetchError for any other failure.
    Blocking: run it with asyncio.to_thread from async code.
    """
    limit = download_deadline_seconds(environ) if deadline is None else deadline
    ends_at = clock() + limit

    def remaining() -> float:
        left = ends_at - clock()
        if left <= 0:
            raise RecordingFetchError("Recording download took longer than %g seconds" % limit)
        return left

    target = check_recording_url(url, environ)
    addresses = vetted_addresses(target, resolver)
    resp = (opener or _default_opener)(target, addresses, min(timeout, remaining()))
    try:
        if 300 <= resp.status < 400:
            raise RecordingUrlRefused(
                "Storage answered with a redirect (HTTP %d); redirects are not followed" % resp.status
            )
        if resp.status != 200:
            raise RecordingFetchError("Storage answered HTTP %d" % resp.status)
        declared = resp.headers.get("content-length")
        if declared and declared.isdigit() and int(declared) > max_bytes:
            raise RecordingFetchError("Recording is larger than %d bytes" % max_bytes)
        chunks = []
        total = 0
        while True:
            left = remaining()
            if resp.set_timeout is not None:
                resp.set_timeout(min(timeout, left))
            chunk = resp.read(_READ_CHUNK)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise RecordingFetchError("Recording is larger than %d bytes" % max_bytes)
            chunks.append(chunk)
        remaining()
        return b"".join(chunks)
    finally:
        resp.close()
