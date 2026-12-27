import asyncio
import json
from time import perf_counter
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from app import functional as fn, main, stepgen as sg
from app.db import Database

ROOT = "/api/functional/sessions"
URL = "https://example.com/login"
BODY = {"llm_config": {"api_key": "private-token"}}
ELEMENTS = [{"tag": "input", "name": "email"}, {"tag": "input", "id": "field2", "type": "password"},
            {"tag": "button", "data-test": "ok", "text": "登录"}]
VALID = {"automation_steps": [
    {"action": "goto", "url": URL},
    {"action": "fill", "selector": '[name="email"]', "value": "invented"},
    {"action": "fill", "selector": "#field2", "value": "invented"},
    {"action": "assert_text", "text": "成功"},
]}


@pytest.fixture
def setup(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "db", Database(tmp_path / "db.sqlite"))
    api = TestClient(main.app)
    detail = api.post(ROOT, json={"requirement_text": "登录", "target_url": URL,
                                 "llm_config": {"mock_mode": True}}).json()
    url = ROOT + "/" + detail["session"]["id"]
    cases = [{"title": "登录", "expected": "登录成功"}, {"title": "密码错误", "expected": "提示密码错误"},
             {"title": "已有", "automation_steps": [{"action": "click", "selector": "#old"}]},
             {"title": "禁用", "enabled": False}]
    saved = api.put(url + "/cases", json={"cases": cases}).json()["cases"]
    monkeypatch.setattr(sg, "snapshot", AsyncMock(return_value=ELEMENTS))
    monkeypatch.setattr(sg.LLMClient, "chat_json", AsyncMock(return_value=(VALID, False)))
    return api, url, [url + "/cases/" + c["id"] + "/generate-steps" for c in saved]


def test_sanitize():
    fields = {"tag": "INPUT", "id": "a", "value": "secret", "text": "secret",
              "cookies": "secret", "storage": "secret"}
    result = sg.sanitize_elements([fields, {"tag": "button", "text": "a"*90}] + [fields]*130)
    assert len(result) == 120 and result[0] == {"tag": "input", "id": "a"}
    assert len(result[1]["text"]) == 80


def test_repair_preview(setup):
    api, url, paths = setup
    chat = sg.LLMClient.chat_json
    chat.side_effect = [({"automation_steps": [{"action": "invalid"}]}, False), (VALID, False)]
    data = api.post(paths[0], json=BODY).json()
    assert chat.await_count == 2 and "校验" in chat.call_args.args[1]
    assert data["grounded"] and not data["used_mock"] and data["snapshot_elements"] == 3
    assert fn.UNKNOWN_PASSWORD in data["warnings"]
    assert "invented" not in str(data)
    assert not api.get(url).json()["cases"][0]["automation_steps"]


def test_mock_and_wrong_password(setup):
    api, url, paths = setup
    api.patch(url, json={"test_account": "alice"})
    sg.LLMClient.chat_json.return_value = ({}, False)
    data = api.post(paths[0], json=BODY).json()
    assert data["used_mock"] and sg.LLMClient.chat_json.await_count == 2
    steps = data["automation_steps"]
    assert steps[1]["value"] == "alice" and steps[2]["value"] == ""
    assert steps[3]["selector"] == '[data-test="ok"]'
    data = api.post(paths[1], json={"llm_config": {}}).json()
    assert data["automation_steps"][2]["value"] == "wrong-password"
    assert data["automation_steps"][-1]["action"] == "assert_visible"
    assert data["automation_steps"][-1]["selector"] == '[data-test="error"]'
    assert sg.LLMClient.chat_json.await_count == 2


def test_failures(setup):
    api, _, paths = setup
    sg.snapshot.side_effect = sg.LLMClient.chat_json.side_effect = RuntimeError("private-token")
    data = api.post(paths[0], json=BODY).json()
    assert "private-token" not in str(data)
    assert not data["grounded"] and data["used_mock"] and data["warnings"]


def test_batch(setup):
    api, url, _ = setup
    path = url + "/generate-steps"
    data = api.post(path, json=BODY).json()
    assert (data["generated"], data["skipped"]) == (2, 2)
    assert sg.snapshot.await_count == 1
    assert data["detail"]["cases"][2]["automation_steps"][0]["selector"] == "#old"
    assert api.get(url).json() == data["detail"]
    data = api.post(path, json={**BODY, "overwrite": True}).json()
    assert (data["generated"], data["skipped"]) == (3, 1)
    assert data["detail"]["cases"][2]["automation_steps"][0]["action"] == "goto"
    assert data["results"][3]["skipped"]
    assert all(c["automation_status"] == "未运行" for c in data["detail"]["cases"])


def test_unknown_and_missing_target(setup):
    api, url, paths = setup
    api.patch(url, json={"target_url": ""})
    for path in (paths[0], url + "/generate-steps"):
        assert api.post(path, json=BODY).status_code == 422
    for path in (url + "/cases/unknown/generate-steps", ROOT + "/unknown/generate-steps"):
        assert api.post(path, json=BODY).status_code == 404
    sg.snapshot.assert_not_called()


def test_literal_credentials():
    case = fn.FunctionalCase(steps="输入用户名：alice，密码：p@ss123")
    assert fn.credentials(case, "") == ("alice", "p@ss123")


def test_optional_steps():
    rows = [c.model_dump() for c in fn.mock_cases("登录")]
    rows[0].update(VALID)
    rows[1]["automation_steps"] = [{"action": "bad"}]
    cases = fn.generated_cases({"cases": rows}, sg.LLMClient(sg.LLMConfig(mock_mode=True)), target_url=URL)
    assert cases[0].automation_steps and not cases[1].automation_steps


def test_concurrent_edit_and_evidence():
    existing = fn.FunctionalCase(id="a", automation_status="通过", automation_run_at="yesterday",
                                 automation_steps=[{"action": "click", "selector": "#edited"}])
    item = sg.BatchItem(case_id="a", automation_steps=VALID["automation_steps"])
    assert sg.save([item], False, {"a": existing})([existing]) == [existing]
    assert item.skipped
    item = sg.BatchItem(case_id="a", automation_steps=VALID["automation_steps"])
    updated = sg.save([item], True, {"a": existing})([existing])[0]
    assert updated.automation_status == "未运行" and not updated.automation_run_at


def test_batch_partial_failure(setup, monkeypatch):
    api, url, _ = setup
    original = sg.generate

    async def fail_first(session, case, config, elements, cancel_event=None):
        if case.title == "登录":
            raise RuntimeError("private-token")
        return await original(session, case, config, elements)

    monkeypatch.setattr(sg, "generate", fail_first)
    data = api.post(url + "/generate-steps", json=BODY).json()
    assert data["generated"] == 1 and data["results"][0]["error"]
    assert "private-token" not in str(data)


@pytest.mark.parametrize("text", ["Enter password and click", "password empty", "User is registered",
                                  "输入密码为空白", "password: required"])
def test_prose(text):
    assert fn.credentials(fn.FunctionalCase(steps=text), "") == ("", "")


def test_generated_boundaries():
    rows = [c.model_dump() for c in fn.mock_cases("搜索")]
    client = sg.LLMClient(sg.LLMConfig(mock_mode=True))
    start, _, fill, end = VALID["automation_steps"]
    demo = {"action": "goto", "path": "/demo/hotel"}
    for row, steps in zip(rows, [
        [start, fill, end], [start, fill], [fill, end], [start, dict(start, url="https://other.org"), end],
        [dict(start, url=URL + "/other"), end], [demo, end], [start, dict(start, url="https://example.com:443"), end],
    ]):
        row["automation_steps"] = steps
    data = {"cases": rows}
    assert not any(c.automation_steps for c in fn.generated_cases(data, client))
    cases = fn.generated_cases(data, client, target_url=URL)
    assert cases[0].automation_steps[1].value == fill["value"]
    rows[0]["title"] = "登录"
    assert fn.generated_cases(data, client, target_url=URL)[0].automation_steps[1].value == ""
    assert not any(c.automation_steps for c in cases[1:6])
    assert cases[6].automation_steps
    assert fn.generated_cases(data, client, target_url="http://localhost/demo/hotel")[5].automation_steps


@pytest.mark.parametrize("selector", ["text=Go >> input", "xpath=//input", "//input", "css=input"])
def test_selector_engines(selector):
    start, _, fill, end = VALID["automation_steps"]
    with pytest.raises(ValueError):
        sg.validate({"automation_steps": [start, dict(fill, selector=selector), end]},
                    fn.Target(target_url=URL), fn.FunctionalCase(), [], {}, [])


def test_snapshot_options():
    for text in ["Go >> input", 'Go "now"', "Go 'now'"]:
        el, = sg.sanitize_elements([dict(tag="a", href="/?key=secret#token", text=text)])
        assert "href" not in el
        assert list(sg.selectors(el)) == ["a"]


def test_credential_controls():
    first = dict(tag="input", id="one", type="TEXT", name="identity")
    others = [dict(tag="input", id="password" + kind, type=kind)
              for kind in "checkbox radio button submit hidden file date".split()]
    roles, preferred = sg.controls([first, dict(tag="input", id="two"), ELEMENTS[1], *others])
    assert preferred["username"] == "#one"
    assert all(roles[key] == "username" for key in sg.selectors(first) if key != "input")
    assert roles["#two"] is None
    assert all(roles["#" + el["id"]] not in ("password", "username") for el in others)


@pytest.mark.parametrize("changes", [{"title": "changed"}, {"automation_steps": []}])
def test_overwrite_races(changes):
    old = fn.FunctionalCase(automation_steps=[{"action": "click", "selector": "#old"}])
    current = old.model_copy(update=changes)
    item = sg.BatchItem(case_id=old.id, automation_steps=VALID["automation_steps"])
    assert sg.save([item], True, {old.id: old})([current]) == [current]
    assert item.skipped and not item.automation_steps


def test_target_race(setup, monkeypatch):
    api, url, _ = setup
    original = sg.batch

    async def change(detail, body, lock):
        results = await original(detail, body, lock)
        main.functional_detail(detail.session.id, patch={"target_url": URL + "/new"})
        return results

    monkeypatch.setattr(sg, "batch", change)
    data = api.post(url + "/generate-steps", json=BODY).json()
    assert data["generated"] == 0 and data["skipped"] == 4
    assert not data["detail"]["cases"][0]["automation_steps"]


def test_snapshot_lock(setup):
    api, url, paths = setup
    locks = []

    async def capture(url):
        locks.append(main.automation_lock.locked())
        return ELEMENTS

    sg.snapshot.side_effect = capture
    for path in (paths[0], url + "/generate-steps"):
        assert api.post(path, json=BODY).status_code == 200
    assert locks == [True]  # Batch reuses the preview snapshot.


@pytest.mark.asyncio
async def test_heuristic_validation():
    session = fn.Target(target_url=URL, test_account="a\nb")
    case = fn.FunctionalCase(title="登录", expected='提示“   ”', steps="password='a\tb'")
    result = await sg.generate(session, case, sg.LLMConfig(), [])
    assert [s.value for s in result.automation_steps[1:3]] == ["ab", "ab"]
    assert result.automation_steps[-1].text.strip()
    result = await sg.generate(session, case, sg.LLMConfig(), [dict(tag="button", name="x"*501)])
    assert result.automation_steps[-1].selector == "body"


def test_demo_only():
    case = fn.FunctionalCase(title="预订一间大床房")
    for host in ("example.com", "127.0.0.1"):
        session = fn.Target(target_url=f"http://{host}/demo/hotel")
        steps = sg.heuristic(session, case, {}, [])
        assert bool(steps[0].path) == (host == "127.0.0.1")


@pytest.mark.parametrize("value, missing", [("登录失败", True), ("Login failed", True), ("Login", False)])
def test_snapshot_language(setup, value, missing):
    api, _, paths = setup
    sg.snapshot.return_value = [*ELEMENTS[:2], {"tag": "button", "text": "Login"}]
    sg.LLMClient.chat_json.return_value = ({"automation_steps": [
        *VALID["automation_steps"][:-1], {"action": "assert_text", "text": value}
    ]}, False)
    result = api.post(paths[1], json=BODY).json()
    system = sg.LLMClient.chat_json.call_args.args[0]
    assert "逐字复制" in system and "禁止翻译或编造" in system and "assert_visible" in system
    assert not result["used_mock"]
    assert any("assert_text" in w for w in result["warnings"]) == missing
    if value == "登录失败":
        assert "快照无中文" in str(result["warnings"])


@pytest.mark.parametrize("attrs, selector", [
    ({"class": "error-message-container"}, ".error-message-container"),
    ({"data-test": "error"}, '[data-test="error"]'),
    ({"role": "alert"}, '[role="alert"]'),
])
def test_mock_error_container(setup, attrs, selector):
    api, _, paths = setup
    sg.snapshot.return_value = sg.sanitize_elements([*ELEMENTS, {"tag": "div", **attrs}])
    result = api.post(paths[1], json={"llm_config": {}}).json()
    last = result["automation_steps"][-1]
    assert last["action"] == "assert_visible" and last["selector"] == selector


@pytest.mark.parametrize("title,steps,user,password", [
    ("用户名和密码均为空时登录失败", "用户名输入框留空 / 密码输入框留空", "", ""),
    ("登录", "用户名为空", "", "Secret@123"),
    ("登录", "不输入密码", "standard_user", ""),
    ("登录", "leave username blank", "", "Secret@123"),
    ("登录", "username and password are empty", "", ""),
    ("错误密码登录", "输入错误密码：Wrong@123", "standard_user", "Wrong@123"),
    ("wrong password", "", "standard_user", "wrong-password"),
    ("未注册用户登录", "用户名：Ghost_123", "Ghost_123", "Secret@123"),
    ("不存在的用户名登录", "", "nonexistent_user", "Secret@123"),
    ("锁定账号登录", "", "locked_out_user", "Secret@123"),
    ("登录带前后空格", "用户名输入“  Alice ”，密码=' Pass '", "  Alice ", " Pass "),
    ("登录大小写", "用户名：Standard_USER", "Standard_USER", "Secret@123"),
    ("正常登录", "", "standard_user", "Secret@123"),
])
def test_login_intent(title, steps, user, password):
    case = fn.FunctionalCase(title=title, steps=steps, precondition="密码：Secret@123")
    warnings = []
    result = sg.heuristic(fn.Target(target_url=URL, test_account="standard_user"), case, {}, warnings)
    assert [s.value for s in result if s.action == "fill"] == [user, password]
    assert fn.UNKNOWN_PASSWORD not in warnings


@pytest.mark.asyncio
@pytest.mark.parametrize("test_point,values,warning", [
    ("用户名和密码都为空", ["", ""], "用户名留空"),
    ("密码错误", ["standard_user", "wrong-password"], "错误密码"),
    ("用户不存在", ["nonexistent_user", "Secret@123"], "未注册用户"),
])
async def test_llm_intent_repair(monkeypatch, test_point, values, warning):
    monkeypatch.setattr(sg.LLMClient, "chat_json", AsyncMock(return_value=(VALID, False)))
    case = fn.FunctionalCase(title="登录", test_point=test_point, precondition="密码：Secret@123")
    result = await sg.generate(fn.Target(target_url=URL, test_account="standard_user"), case,
                               sg.LLMConfig(api_key="private-token"), ELEMENTS)
    assert not result.used_mock
    assert [s.value for s in result.automation_steps if s.action == "fill"] == values
    assert warning in "".join(result.warnings)


@pytest.mark.parametrize("title,steps,expected,pre,user", [
    ("用户名为空登录失败", "用户名留空，点击登录", "页面提示用户名或密码为空", "", ""),
    ("正常登录", "输入测试账号和密码点击登录", "", "打开登录页，用户名和密码输入框初始均为空", "standard_user"),
    ("未注册用户登录", "输入未注册用户名 ghost_123，点击登录", "提示用户名或密码错误", "", "ghost_123"),
    ("正常登录", "", "", "测试账号状态正常、未锁定", "standard_user"),
    ("锁定账号登录", "使用锁定账号登录", "", "正常账号：standard_user", "locked_out_user"),
    ("未注册用户登录", "", "", "系统已注册账号：alice", "nonexistent_user"),
    ("正常登录", "", "未注册用户，账号锁定，密码错误", "账号为普通用户", "standard_user"),
])
def test_credential_sources(title, steps, expected, pre, user):
    case = fn.FunctionalCase(title=title, steps=steps, expected=expected, precondition=pre + "；密码：Secret@123")
    assert fn.credentials(case, "standard_user") == (user, "Secret@123")


@pytest.mark.parametrize("steps,user,password", [
    ("用户不输入密码", "standard_user", ""),
    ("用户留空密码框", "standard_user", ""),
    ("用户清空密码", "standard_user", ""),
    ("登录后起始日期和结束日期均为空，点击查询", "standard_user", "Secret@123"),
    ("输入非空用户名和非空密码", "standard_user", "Secret@123"),
    ("Enter non-empty username and non-empty password", "standard_user", "Secret@123"),
    ("用户名置空 密码输入Secret@123", "", "Secret@123"),
    ("未输入用户名", "", "Secret@123"),
    ("未填写密码", "standard_user", ""),
    ("username is left empty", "", "Secret@123"),
    ("do not fill password", "standard_user", ""),
    ("用户名输入：“empty password”", "empty password", "Secret@123"),
    ("用户名输入：“留空密码”", "留空密码", "Secret@123"),
    ("用户名输入纯空格", " ", "Secret@123"),
    ("用户名：alice/密码：P1、点击登录", "alice", "P1"),
])
def test_field_scope(steps, user, password):
    case = fn.FunctionalCase(title="登录", steps=steps, precondition="密码：Secret@123")
    assert fn.credentials(case, "standard_user") == (user, password)


@pytest.mark.parametrize("pre", ["密码为必填项", "密码为8位字母数字组合", "密码为默认配置", "密码：请手动填写",
                                 "password: incorrect"])
def test_password_description(pre):
    assert fn.credentials(fn.FunctionalCase(precondition=pre), "alice") == ("alice", "")


@pytest.mark.parametrize("title,selector,value", [
    ("锁定账号登录", "#username", "locked_out_user"),
    ("未注册用户登录", "#username", "nonexistent_user"),
    ("错误密码登录", "#password", "wrong-password"),
])
def test_matching_placeholder_warning(title, selector, value):
    warnings = []
    step = fn.AutomationStep(action="fill", selector=selector, value=value)
    fn.constrain_fills(fn.FunctionalCase(title=title), "alice", [step], warnings, {})
    assert step.value == value and "占位" in "".join(warnings)


@pytest.mark.parametrize("title,selector", [
    ("酒店预订", "#guest-name"), ("搜索用户", "#user-search"),
    ("注册用户名和密码", "#nickname"), ("注册用户名和密码", "#captcha"),
    ("注册用户名和密码", "#confirm-password"), ("修改密码", "#new-password"),
    ("登录", "#confirm-password"), ("登录", "#old-password"), ("登录", "#new-password"),
])
def test_generated_form_values(title, selector):
    rows = [c.model_dump() for c in fn.mock_cases("登录")]
    rows[0].update(title=title, test_point=title, steps=title, precondition="密码：Secret@123",
                   automation_steps=[VALID["automation_steps"][0],
                                     {"action": "fill", "selector": selector, "value": "张三"},
                                     VALID["automation_steps"][-1]])
    cases = fn.generated_cases({"cases": rows}, sg.LLMClient(sg.LLMConfig(mock_mode=True)), "alice", URL)
    assert cases[0].automation_steps[1].value == "张三"


@pytest.mark.parametrize("placeholder", ["确认密码", "新密码", "原密码"])
def test_password_label_protection(placeholder):
    roles, _ = sg.controls([{"tag": "input", "id": "field", "type": "password", "placeholder": placeholder}])
    step = fn.AutomationStep(action="fill", selector="#field", value="original")
    fn.constrain_fills(fn.FunctionalCase(title="登录", precondition="密码：Secret@123"), "alice", [step], [], roles)
    assert step.value == "original"


@pytest.mark.asyncio
@pytest.mark.parametrize("ids,remapped", [
    (["save"], True), (["save-a", "save-b"], False), (["cancel"], False),
])
async def test_ground_missing_model_selector(monkeypatch, ids, remapped):
    data = {"automation_steps": [
        {"action": "goto", "url": URL},
        {"action": "click", "selector": "#save-old"},
        {"action": "assert_text", "text": "Saved"},
    ]}
    chat = AsyncMock(return_value=(data, False))
    monkeypatch.setattr(sg.LLMClient, "chat_json", chat)
    result = await sg.generate(fn.Target(target_url=URL), fn.FunctionalCase(expected="Saved"),
                               sg.LLMConfig(api_key="fake"),
                               [dict(tag="button", id=i) for i in ids])
    assert chat.await_count == (1 if remapped else 2)
    assert result.used_mock is not remapped
    assert any(sg.REMAP_WARNING in w for w in result.warnings) == remapped
    if remapped:
        assert result.automation_steps[1].selector == "#save"


@pytest.mark.parametrize("expected", ["Products；Cart", "Products\nCart", object()])
def test_drift_warning_preserves_generated_assertion(expected):
    case = fn.FunctionalCase().model_copy(update={"expected": expected})
    warnings = []
    steps = sg.validate(VALID, fn.Target(target_url=URL), case, [], {}, warnings)
    assert steps[-1].text == "成功"
    assert any("末步断言" in warning for warning in warnings)


def test_save_credential_selector(setup, monkeypatch):
    api, url, endpoints = setup
    api.patch(url, json={"test_password": "secret_sauce"}).raise_for_status()
    case_url = endpoints[0].removesuffix("/generate-steps")
    body = {"automation_steps": [dict(action="fill", selector="secret_sauce", value="wrong-password")]}
    saved = api.patch(case_url, json=body).json()["case"]["automation_steps"][0]
    assert (saved["selector"], saved["value"]) == ("#field2", "wrong-password")
    monkeypatch.setattr(sg, "snapshot", AsyncMock(return_value=[]))
    response = api.patch(case_url, json=body)
    assert response.status_code == 422 and fn.FILL_ERROR in response.text


def test_generated_cases_reject_credential_selector():
    row = {key: "登录" for key in fn.DESIGN}
    row.update(priority="P1", automation_steps=[
        dict(action="goto", url=URL), dict(action="fill", selector="secret_sauce", value="secret_sauce"),
        dict(action="assert_text", text="登录")])
    client = sg.LLMClient(sg.LLMConfig(mock_mode=True))
    rows = [dict(row, case_type=kind) for kind in ("正常", "异常", "边界", "状态流转") * 2]
    cases = fn.generated_cases({"cases": rows}, client, target_url=URL, test_password="secret_sauce")
    assert all(not case.automation_steps and fn.FILL_ERROR in case.note for case in cases)


@pytest.mark.asyncio
async def test_page_cache(monkeypatch):
    now = 0
    monkeypatch.setattr(sg, "monotonic", lambda: now)
    monkeypatch.setattr(sg, "_pages", {})

    async def capture(url):
        await asyncio.sleep(0)
        return [{"id": "a"}]

    snapshot = AsyncMock(side_effect=capture)
    monkeypatch.setattr(sg, "snapshot", snapshot)
    key = (URL, "sid", "alice")
    first, second = await asyncio.gather(sg.read_page(*key), sg.read_page(*key))
    first[0]["id"] = "changed"
    assert second == await sg.read_page(*key) == [{"id": "a"}]
    assert snapshot.await_count == 1
    await sg.read_page(URL, "other", "alice")
    await sg.read_page(URL, "sid", "bob")
    await sg.read_page(URL + "/other", "sid", "alice")
    assert snapshot.await_count == 4
    now = 120
    snapshot.side_effect = [None, RuntimeError(), []]
    assert await sg.read_page(*key) is None
    assert await sg.read_page(*key) is None
    assert await sg.read_page(*key) == await sg.read_page(*key) == []
    assert snapshot.await_count == 7


@pytest.mark.asyncio
async def test_batch_speed_order_progress(monkeypatch):
    cases = [fn.FunctionalCase(id=str(i), title=str(i)) for i in range(20)]
    cases.extend([fn.FunctionalCase(id="disabled", enabled=False),
                  fn.FunctionalCase(id="existing", automation_steps=[{"action": "click", "selector": "#old"}])])
    detail = SimpleNamespace(session=SimpleNamespace(id="perf", target_url=URL, test_account=""), cases=cases)
    monkeypatch.setattr(sg, "snapshot", AsyncMock(return_value=[]))
    active = 0

    async def generate(session, case, config, elements, cancel_event=None):
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0.03 if case.id == "0" else 0.02)
        active -= 1
        return sg.Result(case_id=case.id)

    monkeypatch.setattr(sg, "generate", generate)
    times = []
    for limit in (1, 5):
        monkeypatch.setattr(sg, "_pages", {})
        peak = 0
        events = []
        monkeypatch.setenv("TESTFLOW_STEPGEN_CONCURRENCY", str(limit))
        start = perf_counter()
        items = await sg.batch(detail, sg.BatchRequest(**BODY), asyncio.Lock(), events.append)
        times.append(perf_counter() - start)
        assert peak == limit
        assert [r.case_id for r in items] == [c.id for c in cases]
        assert all(r.skipped for r in items[-2:])
        assert [e["completed"] for e in events] == list(range(21))
        assert events[-1]["generated"] == events[-1]["total"] == 20
    assert events[1]["current_case_id"] != "0"
    print("1 vs 5 seconds", times)
    assert times[0] > times[1] * 2.5


@pytest.mark.parametrize("cancel", [False, True])
def test_stream_steps(setup, monkeypatch, cancel):
    api, url, _ = setup
    path = url + "/generate-steps"
    monkeypatch.setenv("TESTFLOW_STEPGEN_CONCURRENCY", "1")
    original = sg.generate
    starts = []

    async def generate(*args):
        starts.append(args[1].id)
        if cancel:
            sid, job = next(iter(main._step_jobs))
            assert url.endswith(sid)
            response = await asyncio.to_thread(api.post, path + "/cancel", json={"job_id": job})
            assert response.json() == {"ok": True}
        return await original(*args)

    monkeypatch.setattr(sg, "generate", generate)
    response = api.post(path, json={**BODY, "stream": True})
    assert response.headers["content-type"] == "application/x-ndjson"
    lines = [json.loads(line) for line in response.iter_lines()]
    assert [line["type"] for line in lines] == ["started", "progress", "progress", "progress", "done"]
    assert lines[0]["total"] == 2
    assert [line["completed"] for line in lines[1:-1]] == [0, 1, 2]
    batch = lines[-1]["batch"]
    assert lines[-1]["cancelled"] == batch["cancelled"] == cancel
    assert batch["generated"] == len(starts) == (1 if cancel else 2)
    assert batch["skipped"] == (3 if cancel else 2)
    assert batch["detail"] == api.get(url).json()
    assert batch["detail"]["cases"][0]["automation_steps"]
    assert batch["results"][1]["cancelled"] == cancel
    assert batch["results"][1]["skipped"] == cancel
    assert not batch["results"][1]["error"]
    assert not batch["results"][2]["cancelled"]
    assert api.post(path + "/cancel", json={"job_id": lines[0]["job_id"]}).status_code == 404


@pytest.mark.parametrize("kind,attempts", [("rate_limit", 3), ("auth", 1), ("server", 3)])
def test_step_retries(setup, monkeypatch, kind, attempts):
    api, _, paths = setup
    sleep = AsyncMock()
    monkeypatch.setattr(sg, "_retry_sleep", sleep)
    chat = sg.LLMClient.chat_json
    failure = sg.LLMError(kind, provider_message="secret-provider-message")
    chat.side_effect = [failure, failure, (VALID, False) if kind == "rate_limit" else failure]
    data = api.post(paths[0], json=BODY).json()
    assert chat.await_count == attempts
    assert sleep.await_count == attempts - 1
    for i, call in enumerate(sleep.await_args_list):
        assert 2 ** i <= call.args[0] <= 2 ** i + 0.5
    assert data["used_mock"] == (kind != "rate_limit")
    if data["used_mock"]:
        assert kind in str(data["warnings"])
    assert "secret-provider-message" not in str(data)


@pytest.mark.parametrize("status", [409, 500])
def test_stream_error(setup, monkeypatch, status):
    api, url, _ = setup
    error = RuntimeError("private-token") if status == 500 else main.HTTPException(status, "private-token")
    monkeypatch.setattr(main, "_save_steps", AsyncMock(side_effect=error))
    response = api.post(url + "/generate-steps", json={**BODY, "stream": True})
    events = [json.loads(line) for line in response.iter_lines()]
    assert events[0]["type"] == "started"
    assert events[-1] == dict(type="error", status=status, detail="生成或保存步骤失败")
    assert "private-token" not in response.text
    assert not main._step_jobs


@pytest.mark.asyncio
async def test_snapshot_follower_takes_over(monkeypatch):
    monkeypatch.setattr(sg, "_pages", {})
    entered = asyncio.Event()

    async def capture(url):
        if not entered.is_set():
            entered.set()
            await asyncio.Event().wait()
        return ELEMENTS

    monkeypatch.setattr(sg, "snapshot", capture)
    leader = asyncio.create_task(sg.read_page(URL, "takeover"))
    await entered.wait()
    follower = asyncio.create_task(sg.read_page(URL, "takeover"))
    await asyncio.sleep(0)
    leader.cancel()
    with pytest.raises(asyncio.CancelledError):
        await leader
    assert await asyncio.wait_for(follower, 1) == ELEMENTS
    assert ("takeover", URL, "") not in sg._flights


def test_late_cancel(setup, monkeypatch):
    api, url, _ = setup
    original = sg.batch

    async def batch(*args):
        results = await original(*args)
        args[-1].set()
        return results

    save = main._save_steps

    async def saving(*args):
        assert not main._step_jobs
        return await save(*args)

    monkeypatch.setattr(sg, "batch", batch)
    monkeypatch.setattr(main, "_save_steps", saving)
    response = api.post(url + "/generate-steps", json={**BODY, "stream": True})
    event = json.loads(response.text.splitlines()[-1])
    assert event["type"] == "done"
    assert event["batch"]["generated"] == 2
    assert event["cancelled"] is event["batch"]["cancelled"] is False


@pytest.mark.asyncio
async def test_cancel_snapshot_wait(monkeypatch):
    cancel = asyncio.Event()
    stopped = asyncio.Event()

    async def capture(url):
        cancel.set()
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()

    monkeypatch.setattr(sg, "snapshot", capture)
    session = SimpleNamespace(id="waiting", target_url=URL, test_account="")
    detail = SimpleNamespace(session=session, cases=[fn.FunctionalCase(id="one")])
    work = sg.batch(detail, sg.BatchRequest(**BODY), None, cancel_event=cancel)
    item, = await asyncio.wait_for(work, 1)
    assert stopped.is_set() and item.cancelled and item.skipped


@pytest.mark.asyncio
@pytest.mark.parametrize("transient", [True, False])
async def test_cancel_before_retry(monkeypatch, transient):
    cancel = asyncio.Event()

    async def request(*args):
        cancel.set()
        if transient:
            raise sg.LLMError("timeout")
        return {}, False

    chat = AsyncMock(side_effect=request)
    sleep = AsyncMock()
    monkeypatch.setattr(sg.LLMClient, "chat_json", chat)
    monkeypatch.setattr(sg, "_retry_sleep", sleep)
    with pytest.raises(sg._GenerationCancelled):
        await sg.generate(fn.Target(target_url=URL), fn.FunctionalCase(),
                          sg.LLMConfig(api_key="fake"), [], cancel)
    chat.assert_awaited_once()
    sleep.assert_not_awaited()
