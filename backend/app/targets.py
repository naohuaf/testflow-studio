"""Outbound policy. Set TESTFLOW_ALLOW_PRIVATE_TARGETS=1 only for trusted local demos.

DNS checks do not pin the connection address. The 60-second cache leaves a
short rebinding window where connections can use newer DNS answers than
the policy check. Use network isolation for untrusted
workflows or pages, especially with browser traffic and DNS rebinding.
"""
import asyncio
from concurrent.futures import Future, ThreadPoolExecutor
import errno
import ipaddress
import os
import re
import socket
import threading
from time import monotonic

import httpx

_DNS_TTL = 60
_DNS_TIMEOUT = 10
_DNS_WAITER_TIMEOUT = 25  # Two attempts plus pool scheduling time.
_RETRY_ERRNOS = {errno.EAGAIN, errno.EINTR, errno.ENETUNREACH, errno.ECONNRESET}
for _name in ("WSAEWOULDBLOCK", "WSAEINTR", "WSAENETUNREACH", "WSAECONNRESET", "WSAETIMEDOUT"):
    if (_code := getattr(errno, _name, None)) is not None:
        _RETRY_ERRNOS.add(_code)
_CACHE_LIMIT = 512
_Addresses = tuple[ipaddress.IPv4Address | ipaddress.IPv6Address, ...]

# Keep DNS independent of work queued on either loop's default executor.
# Coordinators wait on blocking calls, so they must use a separate pool.
_flight_pool = ThreadPoolExecutor(max_workers=8, thread_name_prefix="target-flight")
_dns_pool = ThreadPoolExecutor(max_workers=8, thread_name_prefix="target-dns")
_lock = threading.Lock()
_cache: dict[str, tuple[float, _Addresses]] = {}
_pending: dict[str, Future[_Addresses]] = {}


def _clean(value: object) -> str:
    text = "".join(c if c.isprintable() else " " for c in str(value))
    return " ".join(text.split())[:200].rstrip()


def _retryable(exc: Exception) -> bool:
    if isinstance(exc, socket.gaierror):
        return exc.errno is not None and exc.errno == getattr(socket, "EAI_AGAIN", None)
    return isinstance(exc, OSError) and exc.errno in _RETRY_ERRNOS


def _lookup(host: str) -> _Addresses:
    for attempt in range(2):
        try:
            request = _dns_pool.submit(socket.getaddrinfo, host, None, 0, socket.SOCK_STREAM)
            try:
                records = request.result(timeout=_DNS_TIMEOUT)
            except TimeoutError:
                request.cancel()  # Drop queued calls. Running system calls cannot be stopped.
                raise
            addresses = tuple(ipaddress.ip_address(record[4][0]) for record in records)
            if not addresses:
                raise ValueError("no addresses returned")
            return addresses
        except TimeoutError as exc:
            if attempt:
                raise ValueError(f"DNS timeout for {_clean(host)} after two attempts") from exc
        except Exception as exc:
            if not attempt and _retryable(exc):
                continue
            detail = _clean(exc)
            suffix = f": {detail}" if detail else ""
            raise ValueError(f"DNS resolution failed for {_clean(host)}{suffix}") from exc


def _run_flight(host: str) -> _Addresses:
    # The executor completes its Future only after this function exits.
    try:
        addresses = _lookup(host)
        with _lock:
            _cache.pop(host, None)
            if len(_cache) >= _CACHE_LIMIT:
                del _cache[next(iter(_cache))]
            _cache[host] = (monotonic() + _DNS_TTL, addresses)
        return addresses
    except ValueError:
        raise
    except BaseException as exc:
        raise ValueError(f"DNS resolution failed for {_clean(host)}") from exc
    finally:
        with _lock:
            _pending.pop(host, None)


async def _resolve(host: str) -> _Addresses:
    with _lock:
        cached = _cache.get(host)
        if cached and cached[0] > monotonic():
            return cached[1]
        flight = _pending.get(host)
        if flight is None:
            flight = _pending[host] = _flight_pool.submit(_run_flight, host)

    loop = asyncio.get_running_loop()
    waiter = loop.create_future()

    def deliver(done):
        if waiter.done():
            return
        error = done.exception()
        if error is None:
            waiter.set_result(done.result())
        else:
            waiter.set_exception(error)

    def completed(done):
        if waiter.done() or loop.is_closed():
            return
        try:
            loop.call_soon_threadsafe(deliver, done)
        except RuntimeError:
            pass  # The loop closed during scheduling.

    flight.add_done_callback(completed)
    try:
        async with asyncio.timeout(_DNS_WAITER_TIMEOUT):
            return await waiter
    except TimeoutError as exc:
        raise ValueError(f"DNS timeout for {_clean(host)} waiting for resolution") from exc


async def check_target(url: httpx.URL) -> None:
    host = url.raw_host.decode("ascii").lower().rstrip(".")
    if url.scheme not in ("http", "https") or not host or "%" in host or "\\" in host:
        raise ValueError("Expected an HTTP(S) target")
    if host == "metadata.google.internal" or host.endswith(".metadata.google.internal"):
        raise ValueError("Metadata target blocked")

    try:
        addresses = [ipaddress.ip_address(host)]
    except ValueError:
        if re.fullmatch(r"(0x[0-9a-f]+|[0-9]+)(\.(0x[0-9a-f]+|[0-9]+))*", host):
            # Shorthand IPv4 forms (127.1, 0x7f000001, 2130706433) are not
            # parsed by ipaddress, and Windows getaddrinfo rejects them while
            # Linux resolves them. Normalise explicitly so the policy below
            # sees the real address on every platform.
            try:
                addresses = [ipaddress.IPv4Address(socket.inet_aton(host))]
            except OSError as exc:
                raise ValueError("Invalid numeric target blocked") from exc
        else:
            addresses = await _resolve(host)

    for address in addresses:
        if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
            address = address.ipv4_mapped
        if str(address) in {"169.254.169.254", "fd00:ec2::254", "100.100.100.200"}:
            raise ValueError("Metadata target blocked")
        if os.getenv("TESTFLOW_ALLOW_PRIVATE_TARGETS") != "1":
            if not address.is_global or address.is_multicast or address.is_reserved or address.is_link_local:
                raise ValueError("Non-public target blocked")


async def _check_request(request: httpx.Request) -> None:
    await check_target(request.url)


def guarded_client(timeout: float, *, follow_redirects: bool = False) -> httpx.AsyncClient:
    # HTTPX applies request hooks again on each redirect.
    return httpx.AsyncClient(
        timeout=timeout, follow_redirects=follow_redirects, max_redirects=5,
        trust_env=False, event_hooks={"request": [_check_request]},
    )
