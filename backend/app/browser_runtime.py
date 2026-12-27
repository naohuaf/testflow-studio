"""Keep Playwright subprocesses independent of the Windows server loop."""
import asyncio
import re
import sys
import threading
from pathlib import Path
from collections.abc import Callable, Coroutine
from typing import Any, TypeVar

from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE

T = TypeVar("T")


def clean(message: str) -> str:
    return ILLEGAL_CHARACTERS_RE.sub("", message)[:800]


def error_detail(exc: Exception) -> str:
    message = ILLEGAL_CHARACTERS_RE.sub("", str(exc)).strip()
    message = re.sub(r"(\b[a-zA-Z][\w+.-]*://)[^/\s?#@]+@", r"\1***@", message)
    message = re.sub(r"""(\b[a-zA-Z][\w+.-]*://[^\s?'"<>]*)\?[^\s'"<>]*""", r"\1", message)
    message = message.replace(str(Path.home()), "~")
    name = type(exc).__name__
    return clean(f"{name}: {message}" if message else name)


def needs_worker(platform: str, loop: asyncio.AbstractEventLoop) -> bool:
    return platform == "win32" and not isinstance(loop, asyncio.ProactorEventLoop)


async def run_browser(factory: Callable[[], Coroutine[Any, Any, T]]) -> T:
    if not needs_worker(sys.platform, asyncio.get_running_loop()):
        return await factory()

    lock = threading.Lock()
    inner = None
    cancelled = False

    async def invoke() -> T:
        nonlocal inner
        with lock:
            if cancelled:
                raise asyncio.CancelledError
            inner = asyncio.current_task()
        return await factory()

    def run() -> T:
        # Never change the process-wide policy used by uvicorn.
        with asyncio.Runner(loop_factory=asyncio.ProactorEventLoop) as runner:
            return runner.run(invoke())

    worker = asyncio.create_task(asyncio.to_thread(run))
    try:
        return await asyncio.shield(worker)
    except asyncio.CancelledError:
        # Keep the caller's automation lock until browser cleanup has finished.
        with lock:
            cancelled = True
            if inner is not None:
                loop = inner.get_loop()
                try:
                    loop.call_soon_threadsafe(inner.cancel)
                except RuntimeError:
                    pass  # Runner already closed the loop.
        cleanup = asyncio.gather(worker, return_exceptions=True)
        while not cleanup.done():
            try:
                await asyncio.shield(cleanup)
            except asyncio.CancelledError:
                continue
        raise
