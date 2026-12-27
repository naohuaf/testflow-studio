import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from threading import Event
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from app import automation, functional, main
from app.db import Database, FunctionalStore

ROOT = "/api/functional/sessions"
RUN = "/run-automation"
STEPS = [{"action": "wait_ms", "ms": 1}]


@pytest.fixture
def api(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "db", Database(tmp_path / "db.sqlite"))
    monkeypatch.setattr(main, "ARTIFACTS_DIR", tmp_path / "artifacts")
    monkeypatch.setattr(main.vault, "clear", Mock(side_effect=RuntimeError))
    with TestClient(main.app) as client:
        yield client


@pytest.fixture
def url(api):
    body = {"title": "酒店", "requirement_text": "酒店预订、取消和入住", "llm_config": {"mock_mode": True}}
    url = ROOT + "/" + api.post(ROOT, json=body).json()["session"]["id"]
    api.patch(url, json={"target_url": "https://hotel.example/book"}).raise_for_status()
    cases = [{"title": str(i), "automation_steps": STEPS} for i in range(3)]
    api.put(url + "/cases", json={"cases": cases}).raise_for_status()
    return url


@pytest.mark.parametrize("batch", [True, False])
def test_stop_active_run(api, url, monkeypatch, batch):
    before = api.get(url).json()
    cases = before["cases"]
    started = Event()
    calls = []

    async def run(target, snapshot, *, cancel_event, **kwargs):
        calls.append(snapshot.id)
        if batch and len(calls) == 1:
            return functional.FunctionalCase(automation_status="通过", result="通过")
        started.set()
        await asyncio.wait_for(cancel_event.wait(), 5)
        raise automation.AutomationCancelled

    monkeypatch.setattr(automation, "run_case", run)
    path = url if batch else url + "/cases/" + cases[0]["id"]
    with ThreadPoolExecutor(1) as pool:
        response = pool.submit(api.post, path + RUN)
        assert started.wait(5)
        blocked = api.delete(url)
        assert blocked.status_code == 409
        assert blocked.json()["detail"] == "请先停止执行再删除"
        assert api.post(url + RUN + "/cancel").json() == {"ok": True, "cancelled": True}
        result = response.result(timeout=5).json()
    after = api.get(url).json()
    if batch:
        assert calls == [c["id"] for c in cases[:2]]
        assert result["automation_cancelled"] is True
        assert result["automation_completed"] == 1
        assert result["automation_pending"] == 2
        assert result["cases"] == after["cases"]
        assert after["cases"][0]["automation_status"] == "通过"
        assert after["cases"][1:] == cases[1:]
    else:
        assert result == {"cancelled": True, "case": cases[0], "stats": before["stats"]}
        assert after == before
    assert api.post(url + RUN + "/cancel").json() == {"ok": True, "cancelled": False}


def test_normal_completion(api, url, monkeypatch):
    async def run(*args, **kwargs):
        return functional.FunctionalCase(automation_status="通过")

    monkeypatch.setattr(automation, "run_case", run)
    result = api.post(url + RUN).json()
    assert result["automation_completed"] == 3
    assert result["automation_pending"] == 0
    assert result["automation_cancelled"] is False
    assert api.post(url + "/cases/" + result["cases"][0]["id"] + RUN).json()["cancelled"] is False


def test_delete(api, url):
    sid = url.split("/")[-1]
    directory = main.ARTIFACTS_DIR / "functional" / sid
    directory.mkdir(parents=True)
    (directory / "case.png").write_bytes(b"test")
    assert api.delete(url).json() == {"ok": True}
    main.vault.clear.assert_called_with(sid)
    assert not directory.exists()
    assert api.get(url).status_code == 404
    assert api.get(ROOT).json() == []
    with main.db._connect() as conn:
        assert FunctionalStore.cases(conn, sid) == []
    assert api.delete(url).status_code == 404


def test_delete_skips_symlink(api, url, tmp_path):
    directory = main.ARTIFACTS_DIR / "functional" / url.split("/")[-1]
    directory.parent.mkdir(parents=True)
    outside = tmp_path / "outside"
    outside.mkdir()
    directory.symlink_to(outside, target_is_directory=True)
    assert api.delete(url).status_code == 200
    assert outside.exists()


def test_cancel_after_wait(monkeypatch):
    event = asyncio.Event()

    @asynccontextmanager
    async def page(*args, **kwargs):
        yield Mock(), set()

    async def perform(*args, **kwargs):
        event.set()

    monkeypatch.setattr(automation, "guarded_page", page)
    monkeypatch.setattr(automation, "perform", perform)
    case = functional.FunctionalCase(automation_steps=STEPS)
    with pytest.raises(automation.AutomationCancelled):
        asyncio.run(automation.run_case("https://hotel.example", case, cancel_event=event))


def test_target_change_does_not_count_unsaved_case(api, url, monkeypatch):
    calls = []

    async def run(target, snapshot, **kwargs):
        calls.append(snapshot.id)
        if len(calls) == 2:
            FunctionalStore(main.db).load(snapshot.session_id, patch={"target_url": "https://other.example"})
        return functional.FunctionalCase(automation_status="通过")

    monkeypatch.setattr(automation, "run_case", run)
    result = api.post(url + RUN).json()
    assert len(calls) == 2
    assert result["automation_completed"] == 1
    assert result["automation_pending"] == 0
    assert result["automation_cancelled"] is False
    assert result["cases"][1]["automation_status"] == "未运行"


def test_cancel_queued_runs(api, url, monkeypatch):
    sid = url.split("/")[-1]
    before = api.get(url).json()
    case = before["cases"][0]
    release = asyncio.Event()
    started = Event()
    calls = []

    async def run(*args, **kwargs):
        calls.append(args)
        raise AssertionError("queued run executed")

    async def hold_lock():
        async with main.automation_run("other"):
            started.set()
            await asyncio.wait_for(release.wait(), 5)

    async def queued():
        async with asyncio.timeout(3):
            while len(main.active_runs.get(sid, ())) != 2:
                await asyncio.sleep(.01)

    monkeypatch.setattr(main, "automation_lock", asyncio.Lock())
    monkeypatch.setattr(automation, "run_case", run)
    holder = api.portal.start_task_soon(hold_lock)
    assert started.wait(3)
    with ThreadPoolExecutor(2) as pool:
        batch = pool.submit(api.post, url + RUN)
        single = pool.submit(api.post, url + "/cases/" + case["id"] + RUN)
        try:
            api.portal.call(queued)
            assert api.delete(url).status_code == 409
            assert api.post(url + RUN + "/cancel").json()["cancelled"]
        finally:
            api.portal.call(release.set)
        holder.result(5)
        result = batch.result(5).json()
        assert result["automation_cancelled"] is True
        assert result["automation_completed"] == 0
        assert result["automation_pending"] == 3
        assert single.result(5).json() == {"cancelled": True, "case": case, "stats": before["stats"]}
    assert not calls
    assert sid not in main.active_runs


@pytest.mark.asyncio
async def test_interrupt_wait():
    event = asyncio.Event()
    step = functional.AutomationStep(action="wait_ms", ms=5000)
    asyncio.get_running_loop().call_later(.02, event.set)
    with pytest.raises(automation.AutomationCancelled):
        await asyncio.wait_for(automation.perform(None, step, "", set(), cancel_event=event), 1)


def test_late_cancel(api, url, monkeypatch):
    execute = main.execute_case
    last = api.get(url).json()["cases"][-1]["id"]

    async def run(*args, **kwargs):
        return functional.FunctionalCase(automation_status="通过")

    async def finish(sid, target, case, **kwargs):
        result = await execute(sid, target, case, **kwargs)
        if case.id == last:
            kwargs["cancel_event"].set()
        return result

    monkeypatch.setattr(automation, "run_case", run)
    monkeypatch.setattr(main, "execute_case", finish)
    result = api.post(url + RUN).json()
    assert result["automation_completed"] == 3
    assert result["automation_pending"] == 0
    assert result["automation_cancelled"] is False


def test_cancel_after_skipped_case(api, url, monkeypatch):
    cases = api.get(url).json()["cases"]

    async def run(target, case, **kwargs):
        if case.id == cases[0]["id"]:
            def edit(rows):
                rows[1] = rows[1].model_copy(update={"enabled": False})
                return rows

            FunctionalStore(main.db).load(case.session_id, edit)
            return functional.FunctionalCase(automation_status="通过")
        assert case.id == cases[2]["id"]
        kwargs["cancel_event"].set()
        raise automation.AutomationCancelled

    monkeypatch.setattr(automation, "run_case", run)
    result = api.post(url + RUN).json()
    assert result["automation_completed"] == result["automation_pending"] == 1
    assert result["automation_cancelled"] is True


def test_delete_locked_files(api, url, monkeypatch):
    monkeypatch.setattr(main.shutil, "rmtree", Mock(side_effect=PermissionError))
    assert api.delete(url).status_code == 200
    assert api.get(url).status_code == 404


def test_cancel_wins_target_conflict_with_fresh_case(api, url, monkeypatch):
    async def run(target, case, cancel_event, **kwargs):
        def edit(rows):
            rows[0] = rows[0].model_copy(update={"note": "manual", "result": "阻塞"})
            return rows

        store = FunctionalStore(main.db)
        store.load(case.session_id, edit)
        store.load(case.session_id, patch={"target_url": "https://other.example"})
        cancel_event.set()
        return functional.FunctionalCase(automation_status="通过")

    monkeypatch.setattr(automation, "run_case", run)
    case = api.get(url).json()["cases"][0]
    result = api.post(url + "/cases/" + case["id"] + RUN).json()
    current = api.get(url).json()
    assert current["cases"][0]["note"] == "manual"
    assert result == {"cancelled": True, "case": current["cases"][0], "stats": current["stats"]}
