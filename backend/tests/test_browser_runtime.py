import asyncio
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app import automation, browser_runtime, functional
from app.plugins import builtin


def test_error_detail():
    detail = browser_runtime.error_detail
    assert detail(NotImplementedError()) == "NotImplementedError"
    assert detail(ValueError("bad input")) == "ValueError: bad input"
    assert detail(RuntimeError("\x00bad\x01" + "x" * 900)) == "RuntimeError: bad" + "x" * 783


def test_loop_selection(monkeypatch):
    class Proactor:
        pass

    monkeypatch.setattr(asyncio, "ProactorEventLoop", Proactor, raising=False)
    assert browser_runtime.needs_worker("win32", object())
    assert not browser_runtime.needs_worker("win32", Proactor())
    assert not browser_runtime.needs_worker("linux", object())


@pytest.mark.asyncio
async def test_worker_result_cleanup_and_exception(monkeypatch):
    monkeypatch.setattr(browser_runtime, "needs_worker", lambda *_: True)
    monkeypatch.setattr(asyncio, "ProactorEventLoop", asyncio.new_event_loop, raising=False)
    owner = threading.get_ident()

    async def inspect():
        return threading.get_ident(), asyncio.get_running_loop()

    thread, loop = await browser_runtime.run_browser(inspect)
    assert thread != owner
    assert loop.is_closed()

    async def fail():
        raise NotImplementedError()

    with pytest.raises(NotImplementedError):
        await browser_runtime.run_browser(fail)


def fail_driver():
    raise NotImplementedError()


@pytest.mark.asyncio
async def test_run_case_driver_failure(monkeypatch):
    monkeypatch.setattr(automation, "async_playwright", fail_driver)
    evidence = await automation.run_case("https://example.org", functional.FunctionalCase())
    assert evidence.automation_status == "失败"
    assert evidence.automation_failed_step == 1
    assert evidence.automation_error == "NotImplementedError"
    assert "NotImplementedError" in evidence.actual


@pytest.mark.asyncio
async def test_ui_driver_failure(monkeypatch, tmp_path):
    monkeypatch.setattr("playwright.async_api.async_playwright", fail_driver)
    monkeypatch.setattr(builtin, "check_target", AsyncMock())
    monkeypatch.setattr(builtin, "ARTIFACTS_DIR", tmp_path)
    ctx = SimpleNamespace(all_outputs={}, config={"page_path": "https://example.org"},
                          run_id="run", node_id="ui", log=AsyncMock())
    with pytest.raises(RuntimeError, match="^NotImplementedError$"):
        await builtin.PlaywrightUIExecutorPlugin().execute(ctx)


@pytest.mark.asyncio
async def test_launch_reports_last_failure():
    launch = AsyncMock(side_effect=[ValueError("edge"), ValueError("chrome"), OSError("missing")])
    chromium = SimpleNamespace(launch=launch, executable_path="missing")
    with pytest.raises(RuntimeError, match="OSError: missing"):
        await builtin.PlaywrightUIExecutorPlugin._launch_browser(SimpleNamespace(chromium=chromium))


def test_error_detail_redacts_sensitive_paths_and_urls():
    from pathlib import Path

    message = (f"{Path.home()}/profile https://user:pass@example.org/path?token=secret "
               "http://example.net/?key=private failed")
    assert browser_runtime.error_detail(ValueError(message)) == (
        "ValueError: ~/profile https://***@example.org/path http://example.net/ failed"
    )


@pytest.mark.asyncio
async def test_worker_cancellation_waits_for_cleanup(monkeypatch):
    monkeypatch.setattr(browser_runtime, "needs_worker", lambda *_: True)
    monkeypatch.setattr(asyncio, "ProactorEventLoop", asyncio.new_event_loop, raising=False)
    owner = asyncio.get_running_loop()
    started = asyncio.Event()
    cancelled = asyncio.Event()
    cleaned = threading.Event()

    async def browse():
        owner.call_soon_threadsafe(started.set)
        try:
            await asyncio.sleep(10)
        except asyncio.CancelledError:
            owner.call_soon_threadsafe(cancelled.set)
            await asyncio.sleep(0.1)
            cleaned.set()
            raise

    task = asyncio.create_task(browser_runtime.run_browser(browse))
    await asyncio.wait_for(started.wait(), 2)
    begin = owner.time()
    task.cancel()
    await asyncio.wait_for(cancelled.wait(), 2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert cleaned.is_set()
    assert owner.time() - begin < 2


def test_execution_timeouts():
    assert automation.execution_timeouts(50, headed=False) == (5, 27, 30)
    assert automation.execution_timeouts(10, headed=True) == (5.6, 30, 33)
    for count in (50, 100):
        assert automation.execution_timeouts(count, headed=True) == (5.6, 42, 45)


@pytest.mark.asyncio
async def test_headed_launch_skips_shell_and_reports_channels(monkeypatch):
    from unittest.mock import Mock

    glob = Mock(return_value=["cached-shell"])
    monkeypatch.setattr(builtin.Path, "glob", glob)
    launch = AsyncMock(side_effect=[OSError("Missing X server " + "x" * 900),
                                    OSError("chrome missing"), OSError("chromium missing")])
    chromium = SimpleNamespace(launch=launch, executable_path="/cache/revision/linux/chrome")
    with pytest.raises(RuntimeError) as failure:
        await builtin.PlaywrightUIExecutorPlugin._launch_browser(SimpleNamespace(chromium=chromium), headed=True)
    glob.assert_not_called()
    detail = browser_runtime.error_detail(failure.value)
    for message in ("图形显示", "Missing X server", "chrome missing", "chromium missing"):
        assert message in detail


@pytest.mark.asyncio
async def test_ui_executor_stays_headless(monkeypatch, tmp_path):
    playwright = AsyncMock()
    launch = playwright.__aenter__.return_value.chromium.launch
    launch.return_value.new_context.side_effect = ValueError("stop after launch")
    monkeypatch.setattr("playwright.async_api.async_playwright", lambda: playwright)
    monkeypatch.setattr(builtin, "check_target", AsyncMock())
    monkeypatch.setattr(builtin, "ARTIFACTS_DIR", tmp_path)
    ctx = SimpleNamespace(all_outputs={}, config={"page_path": "https://example.org", "headed": True},
                          run_id="run", node_id="ui", log=AsyncMock())
    with pytest.raises(RuntimeError, match="stop after launch"):
        await builtin.PlaywrightUIExecutorPlugin().execute(ctx)
    launch.assert_awaited_once_with(channel="msedge", headless=True)


@pytest.mark.asyncio
async def test_goto_wait_and_budget():
    page = SimpleNamespace(goto=AsyncMock())
    url = "https://www.saucedemo.com/"
    step = functional.AutomationStep(action="goto", url=url)
    await automation.perform(page, step, url, functional.origin(url))
    page.goto.assert_awaited_once_with(url, wait_until="domcontentloaded", timeout=12000)
    for headed in (False, True):
        generic, _, _ = automation.execution_timeouts(2, headed=headed)
        assert automation.action_timeout("click", generic) == generic
        assert automation.action_timeout("goto", generic) == pytest.approx(12.8 if headed else 12.2)
