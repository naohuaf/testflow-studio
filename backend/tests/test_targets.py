import asyncio
import errno
import gc
import socket
import threading
from unittest.mock import Mock

import httpx
import pytest

from app import targets

pytestmark = pytest.mark.asyncio
URL = httpx.URL("https://example.test/")


def answer(ip="8.8.8.8"):
    return [(2, 1, 6, "", (ip, 0))]


@pytest.fixture
def resolver(monkeypatch):
    monkeypatch.delenv("TESTFLOW_ALLOW_PRIVATE_TARGETS", raising=False)
    monkeypatch.setattr(targets, "_cache", {})
    monkeypatch.setattr(targets, "_pending", {})
    resolve = Mock(return_value=answer())
    monkeypatch.setattr(socket, "getaddrinfo", resolve)
    return resolve


async def test_cache_and_expiry(resolver, monkeypatch):
    clock = Mock(return_value=0)
    monkeypatch.setattr(targets, "monotonic", clock)
    await targets.check_target(URL)
    clock.return_value = 59
    await targets.check_target(httpx.URL("http://EXAMPLE.test.:8080/resource"))
    assert resolver.call_count == 1
    clock.return_value = 60
    resolver.return_value = answer("10.0.0.1")
    with pytest.raises(ValueError, match="Non-public target blocked"):
        await targets.check_target(URL)
    assert resolver.call_count == 2


async def test_cached_policy(resolver, monkeypatch):
    resolver.return_value = answer() + answer("::ffff:10.0.0.1")
    monkeypatch.setenv("TESTFLOW_ALLOW_PRIVATE_TARGETS", "1")
    await targets.check_target(URL)
    monkeypatch.delenv("TESTFLOW_ALLOW_PRIVATE_TARGETS")
    with pytest.raises(ValueError, match="Non-public target blocked"):
        await targets.check_target(URL)
    resolver.assert_called_once()


async def test_single_flight_across_loops(resolver):
    started = asyncio.Event()
    release = threading.Event()
    loop = asyncio.get_running_loop()

    def resolve(*args):
        loop.call_soon_threadsafe(started.set)
        assert release.wait(3)
        return answer()

    resolver.side_effect = resolve
    worker = asyncio.create_task(asyncio.to_thread(asyncio.run, targets.check_target(URL)))
    try:
        await asyncio.wait_for(started.wait(), 2)
        waiters = [asyncio.create_task(targets.check_target(URL)) for _ in range(8)]
        await asyncio.sleep(0)
        waiters.pop().cancel()
        await asyncio.sleep(0)
    finally:
        release.set()
    await asyncio.wait_for(asyncio.gather(worker, *waiters), 3)
    resolver.assert_called_once()


async def test_timeout_retries(resolver, monkeypatch):
    release = threading.Event()
    resolver.side_effect = lambda *args: release.wait(2)
    monkeypatch.setattr(targets, "_DNS_TIMEOUT", 0.1)
    try:
        with pytest.raises(ValueError, match="DNS timeout for example.test"):
            await targets.check_target(URL)
    finally:
        release.set()
    assert resolver.call_count == 2


async def test_transient_retry(resolver):
    resolver.side_effect = [socket.gaierror(socket.EAI_AGAIN, "temporary"), answer()]
    await targets.check_target(URL)
    assert resolver.call_count == 2


async def test_nxdomain_not_cached(resolver):
    resolver.side_effect = [socket.gaierror(socket.EAI_NONAME, "unknown\r\nhost\x00"), answer()]
    with pytest.raises(ValueError, match="DNS resolution failed for example.test: .*unknown host$"):
        await targets.check_target(URL)
    resolver.assert_called_once()
    await targets.check_target(URL)
    assert resolver.call_count == 2


@pytest.mark.parametrize("host", ["127.1", "0x7f000001"])
async def test_shorthand(resolver, host):
    with pytest.raises(ValueError, match="Non-public target blocked"):
        await targets.check_target(httpx.URL(f"http://{host}"))
    resolver.assert_not_called()


async def test_metadata(resolver, monkeypatch):
    monkeypatch.setenv("TESTFLOW_ALLOW_PRIVATE_TARGETS", "1")
    with pytest.raises(ValueError, match="Metadata target blocked"):
        await targets.check_target(httpx.URL("http://metadata.google.internal"))
    resolver.assert_not_called()
    resolver.return_value = answer("169.254.169.254")
    for _ in range(2):
        with pytest.raises(ValueError, match="Metadata target blocked"):
            await targets.check_target(URL)
    resolver.assert_called_once()


@pytest.mark.parametrize("mode", ["cancel_first", "cancel_on_failure", "timeout_first"])
async def test_waiter_isolation(resolver, monkeypatch, mode):
    loop = asyncio.get_running_loop()
    previous = loop.get_exception_handler()
    errors = []
    started = asyncio.Event()
    release = threading.Event()

    def resolve(*args):
        loop.call_soon_threadsafe(started.set)
        assert release.wait(3)
        if mode == "cancel_on_failure":
            raise socket.gaierror(socket.EAI_NONAME, "unknown")
        return answer()

    resolver.side_effect = resolve
    loop.set_exception_handler(lambda _, context: errors.append(context))
    try:
        if mode == "timeout_first":
            monkeypatch.setattr(targets, "_DNS_WAITER_TIMEOUT", 0.05)
        first = asyncio.create_task(targets.check_target(URL))
        await asyncio.wait_for(started.wait(), 2)
        monkeypatch.setattr(targets, "_DNS_WAITER_TIMEOUT", 3)
        second = asyncio.create_task(targets.check_target(URL))
        await asyncio.sleep(0)
        if mode == "timeout_first":
            with pytest.raises(ValueError, match="DNS timeout .* waiting for resolution"):
                await first
        else:
            cancelled = second if mode == "cancel_on_failure" else first
            cancelled.cancel()
            with pytest.raises(asyncio.CancelledError):
                await cancelled
        release.set()
        if mode == "cancel_on_failure":
            with pytest.raises(ValueError, match="DNS resolution failed"):
                await first
        else:
            await second
        resolver.assert_called_once()
        assert not targets._pending
        del first, second
        await asyncio.sleep(0)
        gc.collect()
        assert not errors
    finally:
        release.set()
        loop.set_exception_handler(previous)


async def test_transient_exhaustion_not_cached(resolver):
    resolver.side_effect = [socket.gaierror(socket.EAI_AGAIN, "temporary") for _ in range(2)] + [answer()]
    with pytest.raises(ValueError, match="DNS resolution failed for example.test: .*temporary"):
        await targets.check_target(URL)
    assert resolver.call_count == 2
    await targets.check_target(URL)
    assert resolver.call_count == 3


async def test_timeout_then_success(resolver, monkeypatch):
    release = threading.Event()
    monkeypatch.setattr(targets, "_DNS_TIMEOUT", 0.1)

    def resolve(*args):
        if resolver.call_count == 1:
            release.wait(2)
        return answer()

    resolver.side_effect = resolve
    try:
        await targets.check_target(URL)
        assert resolver.call_count == 2
    finally:
        release.set()


async def test_worker_base_exception(resolver):
    resolver.side_effect = [BaseException(), answer()]
    with pytest.raises(ValueError, match="DNS resolution failed"):
        await targets.check_target(URL)
    assert not targets._pending
    await targets.check_target(URL)


async def test_error_format(resolver):
    resolver.side_effect = OSError()
    with pytest.raises(ValueError) as error:
        await targets._resolve("a\r\nb" + "x" * 300)
    assert str(error.value) == "DNS resolution failed for a b" + "x" * 197


async def test_retry_namespaces(resolver, monkeypatch):
    monkeypatch.setattr(socket, "EAI_AGAIN", -999, raising=False)
    resolver.side_effect = [
        socket.gaierror(errno.EAGAIN, "socket error"),
        OSError(-999, "system error"),
        OSError(errno.EAGAIN, "temporary"),
        answer(),
    ]
    for detail in ("socket error", "system error"):
        with pytest.raises(ValueError, match=detail):
            await targets.check_target(URL)
    await targets.check_target(URL)
    assert resolver.call_count == 4
