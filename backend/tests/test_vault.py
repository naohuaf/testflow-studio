import base64
import json
import os
from contextlib import asynccontextmanager
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from zipfile import ZipFile

import pytest
from fastapi.testclient import TestClient

from app import automation, healing, functional as fn, main, stepgen, vault
from app.db import Database
from app.models import LLMConfig, WorkflowRun

SECRET = "Sentinel-Pass-8297!"
ROOT = "/api/functional/sessions"
URL = "https://example.com/login"


ORIGIN = fn.origin(URL)


@pytest.fixture
def session(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "db", Database(tmp_path / "test.db"))
    api = TestClient(main.app)
    data = api.post(ROOT, json=dict(requirement_text="登录", target_url=URL,
                                    test_account="alice", llm_config=dict(mock_mode=True))).json()
    return api, ROOT + "/" + data["session"]["id"]


def test_ciphertext(tmp_path):
    vault.save("a", SECRET, ORIGIN)
    assert vault.read("a", ORIGIN) == SECRET and vault.read("b", ORIGIN) is None
    for path in (tmp_path / "vault").iterdir():
        assert SECRET.encode() not in path.read_bytes()
        if os.name == "posix":
            assert path.stat().st_mode & 0o777 == 0o600
    vault._record("b").write_bytes(vault._record("a").read_bytes())
    assert vault.read("b", ORIGIN) is None
    (tmp_path / "vault" / ".credential-vault.key").write_bytes(os.urandom(32))
    assert vault.read("a", ORIGIN) is None


def test_api(session):
    api, url = session
    path = url + "/credential"
    empty = dict(saved=False, storage="none")
    assert api.get(path + "/status").json() == empty
    for value in ("", "   ", SECRET * 100, {"nested": SECRET}):
        response = api.post(path, json=dict(password=value))
        assert response.status_code == 422 and SECRET not in response.text
    saved = dict(saved=True, storage="encrypted-file")
    assert api.post(path, json=dict(password=SECRET)).json() == saved
    assert api.get(path + "/status").json() == saved
    assert api.delete(path).json() == empty
    assert api.get(path + "/status").json() == empty
    unknown = ROOT + "/unknown/credential"
    assert api.post(unknown, json=dict(password=SECRET)).status_code == 404
    assert api.get(unknown + "/status").status_code == api.delete(unknown).status_code == 404


def test_backend(monkeypatch):
    backend = MagicMock()
    monkeypatch.setattr(vault, "_backend", lambda: backend)
    backend.get_password.side_effect = lambda *_: backend.set_password.call_args.args[2]
    assert vault.save("a", SECRET, ORIGIN)["storage"] == "keyring"
    assert vault.read("a", ORIGIN) == SECRET
    vault.clear("a")
    backend.delete_password.assert_called_once_with(*backend.set_password.call_args.args[:2])
    backend.set_password.side_effect = RuntimeError(SECRET)
    assert vault.save("b", SECRET, ORIGIN)["storage"] == "encrypted-file"


@pytest.mark.asyncio
@pytest.mark.parametrize("title,value", [("正常登录", SECRET), ("密码错误", "wrong-password"), ("密码为空", "")])
async def test_generation(title, value, monkeypatch):
    session = SimpleNamespace(id="a", test_password=SECRET, test_account="alice", target_url=URL)
    case = fn.FunctionalCase(title=title, expected="登录")
    assert stepgen.heuristic(session, case, {}, [])[2].value == value
    raw = {"automation_steps": [dict(action="goto", url=URL),
            dict(action="fill", selector="#password", value="invented"),
            dict(action="assert_visible", selector="body")]}
    chat = AsyncMock(return_value=(raw, False))
    monkeypatch.setattr(stepgen.LLMClient, "chat_json", chat)
    result = await stepgen.generate(session, case, LLMConfig(api_key="token", mock_mode=False), [])
    assert not result.used_mock and result.automation_steps[1].value == value
    assert SECRET not in str(chat.call_args)


def test_execution_and_exports(session, monkeypatch, caplog):
    api, url = session
    page = MagicMock()
    page.screenshot = AsyncMock()

    @asynccontextmanager
    async def browser(*args, **kwargs):
        yield page, fn.origin(URL)

    seen = []
    retry = [True]

    async def located(page, step, timeout):
        if step.value == "alice" and retry:
            retry.pop()
            raise TimeoutError
        seen.append(step.value)
        if step.action == "click":
            raise RuntimeError(SECRET)

    monkeypatch.setattr(automation, "guarded_page", browser)
    monkeypatch.setattr(automation, "located", located)
    steps = [dict(action="fill", selector="#user", value="{{username}}"),
             dict(action="fill", selector="#password", value="{{password}}"),
             dict(action="click", selector="#submit")]
    row = api.put(url + "/cases", json={"cases": [dict(title="登录", automation_steps=steps)]}).json()["cases"][0]
    run = url + "/cases/" + row["id"] + "/run-automation"
    saved = api.post(url + "/credential", json=dict(password=SECRET))
    assert saved.status_code == 200
    result = api.post(run).json()
    assert seen == ["alice", SECRET, ""]
    assert result["case"]["automation_steps"][0]["value"] == "{{username}}"
    assert result["case"]["result"] == "失败" and SECRET not in str(result) + caplog.text
    page.screenshot.assert_not_awaited()
    for suffix in ("", "/credential/status", "/stats", "/defect-drafts", "/export/cases.xlsx"):
        response = api.get(url + suffix)
        assert response.status_code == 200 and SECRET.encode() not in response.content
        if suffix.endswith("xlsx"):
            with ZipFile(BytesIO(response.content)) as book:
                assert all(SECRET.encode() not in book.read(name) for name in book.namelist())
    assert api.get(url + "/defect-drafts").json()
    assert SECRET.encode() not in main.db.db_path.read_bytes()
    monkeypatch.setattr(stepgen, "read_page", AsyncMock(return_value=[]))
    chat = AsyncMock(return_value=({}, False))
    monkeypatch.setattr(stepgen.LLMClient, "chat_json", chat)
    repair = api.post(run.replace("run-automation", "repair-preview"),
                      json={"llm_config": {"api_key": "example", "mock_mode": False}})
    assert repair.status_code == 200 and "{{password}}" in repair.text
    assert not chat.await_count and SECRET not in repair.text + str(chat.call_args)
    main.db.save_run(WorkflowRun(run_id="vault", workflow_id="example", workflow_name="example",
                                 created_at="2026-01-01T00:00:00Z", context=result))
    report = api.get("/api/runs/vault/report")
    assert report.status_code == 200 and SECRET not in report.text
    api.patch(url, json={"target_url": "https://different.example/"})
    changed = api.post(run).json()["case"]
    assert changed["automation_failed_step"] == 2
    assert changed["automation_diagnosis"] == "被测地址已变更，请重新保存测试密码"
    assert seen.pop() == "alice"
    api.delete(url + "/credential")
    failed = api.post(run).json()["case"]
    assert failed["automation_failed_step"] == 2
    assert failed["automation_diagnosis"] == automation.MISSING_PASSWORD
    assert seen == ["alice", SECRET, "", "alice"]


def test_binding_and_recovery(session, monkeypatch):
    api, url = session
    sid = url.split("/")[-1]
    path = url + "/credential"
    status = path + "/status"
    empty = {"saved": False, "storage": "none"}
    assert api.delete(path).json() == empty
    api.patch(url, json={"target_url": ""})
    response = api.post(path, json={"password": SECRET})
    assert response.status_code == 422 and "请先填写被测网页地址" in response.text
    api.patch(url, json={"target_url": URL})
    assert api.post(path, json={"password": SECRET}).json()["saved"]
    record = vault._record(sid)
    record.write_text("{")
    assert api.get(status).json() == empty
    assert api.post(path, json={"password": SECRET}).json()["saved"]
    monkeypatch.setattr(vault, "_crypto", MagicMock(side_effect=AssertionError))
    assert api.get(status).json()["saved"]
    other = "https://other.example"
    api.patch(url, json={"target_url": other})
    assert api.get(status).json() == empty
    case = fn.FunctionalCase(title="正常登录", expected="登录")
    changed = SimpleNamespace(id=sid, test_password="", target_url=other, test_account="alice")
    assert stepgen.heuristic(changed, case, {}, [])[2].value == ""
    vault._crypto.assert_not_called()
    record.write_text("{")
    assert api.delete(path).json() == api.delete(path).json() == empty
    assert not record.exists()


def test_tamper():
    vault.save("a", SECRET, ORIGIN)
    path = vault._record("a")
    record = json.loads(path.read_bytes())
    path.write_text(json.dumps({k: v for k, v in record.items() if k != "token"}))
    assert not vault.status("a", ORIGIN)["saved"]
    other = fn.origin("https://other.example")
    for origin in (None, other):
        path.write_text(json.dumps(dict(record, origin=origin)))
        assert vault.read("a", origin or ORIGIN) is None
    token = bytearray(base64.b64decode(record["token"]))
    token[-1] ^= 1
    record["token"] = base64.b64encode(token).decode()
    path.write_text(json.dumps(record))
    assert vault.read("a", ORIGIN) is None


@pytest.mark.parametrize("value", ["12345", " Pass ", "pASS", "   ", ""])
def test_literal(value):
    case = fn.FunctionalCase(title="登录", steps=f"password='{value}'")
    assert fn.credential_intents(case, "", test_password=SECRET)["password"][0] == value


@pytest.mark.parametrize("action,kind", [("assert_visible", "断言不符"), ("assert_text", "断言不符"),
                                         ("goto", "导航"), ("click", "未知")])
def test_private_failure(action, kind):
    assert healing.classify(action, "凭据填写或后续操作失败，已隐藏页面详情") == kind


def test_keyring_recovery(monkeypatch):
    backend = MagicMock()
    store = {}
    backend.set_password.side_effect = lambda service, key, value: store.update({key: value})
    backend.get_password.side_effect = lambda service, key: store.get(key)
    backend.delete_password.side_effect = lambda service, key: store.pop(key)
    monkeypatch.setattr(vault, "_backend", lambda: backend)
    vault.save("a", SECRET, ORIGIN)
    monkeypatch.setattr(vault, "_write", MagicMock(side_effect=OSError))
    with pytest.raises(OSError):
        vault.save("a", "new", ORIGIN)
    assert len(store) == 1 and vault.read("a", ORIGIN) == SECRET
    path = vault._record("a")
    other = fn.origin("https://other.example")
    path.write_text(json.dumps(dict(json.loads(path.read_bytes()), origin=other)))
    assert vault.read("a", other) is None
    monkeypatch.setattr(vault, "_backend", lambda: None)
    assert not vault.status("a", other)["saved"]
    vault.clear("a")
    assert not path.exists()


def test_chainer_and_large_payload(monkeypatch):
    import sys
    chain = type("ChainerBackend", (), {"__module__": "keyring.backends.chainer"})()
    os_backend = type("WinVaultKeyring", (), {"__module__": "keyring.backends.Windows",
                                               "priority": 5, "set_password": MagicMock()})()
    module = SimpleNamespace(get_keyring=lambda: chain,
                             backend=SimpleNamespace(get_all_keyring=lambda: [chain, os_backend]))
    monkeypatch.setitem(sys.modules, "keyring", module)
    monkeypatch.delenv("TESTFLOW_VAULT_BACKEND")
    assert vault._backend() is os_backend
    password = "😀" * 601
    assert vault.save("a", password, ORIGIN)["storage"] == "encrypted-file"
    os_backend.set_password.assert_not_called()
    assert vault.read("a", ORIGIN) == password

@pytest.mark.parametrize("value", ["{{password}}", SECRET])
def test_session_password_execution(session, monkeypatch, value):
    api, url = session
    api.patch(url, json={"test_password": SECRET})

    @asynccontextmanager
    async def browser(*args, **kwargs):
        yield MagicMock(), ORIGIN

    located = AsyncMock()
    monkeypatch.setattr(automation, "guarded_page", browser)
    monkeypatch.setattr(automation, "located", located)
    steps = [dict(action="fill", selector="#password", value=value)]
    row = api.put(url + "/cases", json={"cases": [dict(title="登录", automation_steps=steps)]}).json()["cases"][0]
    result = api.post(url + "/cases/" + row["id"] + "/run-automation").json()
    assert result["case"]["result"] == "通过"
    assert located.await_args.args[1].value == SECRET
    assert result["case"]["automation_steps"][0]["value"] == value
