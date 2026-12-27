import asyncio
from contextlib import asynccontextmanager
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi.testclient import TestClient

from app import automation, failure_taxonomy as taxonomy, functional as fn, healing, main, stepgen, vault
from app.db import Database
from app.models import LLMConfig

SESSION = fn.Target(target_url="https://example.com", test_account="standard_user", test_password="secret_sauce")
FIELDS = [dict(tag="input", id="user-name", label="Username"),
          dict(tag="input", id="password", type="password"), dict(tag="button", text="Login")]


@pytest.mark.asyncio
@pytest.mark.parametrize("mock", [True, False])
@pytest.mark.parametrize("title,expected", [("登录", "secret_sauce"), ("密码留空登录", ""), ("错误密码登录", "wrong-password")])
async def test_generation(monkeypatch, mock, title, expected):
    data = dict(automation_steps=[
        dict(action="goto", url=SESSION.target_url),
        dict(action="fill", selector="standard_user", value="standard_user"),
        dict(action="fill", selector="secret_sauce", value="secret_sauce"),
        dict(action="assert_text", text="Products")])
    monkeypatch.setattr(stepgen.LLMClient, "chat_json", AsyncMock(return_value=(data, False)))
    result = await stepgen.generate(SESSION, fn.FunctionalCase(title=title, expected="Products"),
                                    LLMConfig(mock_mode=mock, api_key="stub-key"), FIELDS)
    assert result.used_mock == mock
    assert [(s.selector, s.value) for s in result.automation_steps if s.action == "fill"] == [
        ("#user-name", "standard_user"), ("#password", expected)]


@pytest.mark.asyncio
@pytest.mark.parametrize("elements,selector,value,expected", [
    (FIELDS, "secret_sauce", "secret_sauce", "#password"),
    (FIELDS, "secret_sauce", "wrong-password", "#password"),
    (FIELDS, "standard_user", "", "#user-name"),
    ([dict(tag="input", id="q")], "secret_sauce", "secret_sauce", None),
    (FIELDS + [dict(tag="input", type="password")], "secret_sauce", "secret_sauce", None),
])
async def test_legacy_fill(monkeypatch, elements, selector, value, expected):
    @asynccontextmanager
    async def browser(*args, **kwargs):
        yield MagicMock(), fn.origin(SESSION.target_url)

    located = AsyncMock()
    monkeypatch.setattr(automation, "guarded_page", browser)
    monkeypatch.setattr(automation, "located", located)
    monkeypatch.setattr(stepgen, "page_elements", AsyncMock(return_value=elements))
    case = fn.FunctionalCase(automation_failed_step=1, automation_steps=[
        dict(action="fill", selector=selector, value=value)])
    preview = await healing.preview(SESSION.target_url, case, elements, None,
                                    SESSION.test_account, SESSION.test_password)
    result = await automation.run_case(SESSION.target_url, case, account=SESSION.test_account,
                                       test_password=SESSION.test_password)
    if expected:
        assert result.automation_status == "通过"
        assert preview["repaired_steps"] == result.automation_healed_steps
        assert result.automation_healing_events[0].new == expected
        filled = located.await_args.args[1]
        assert (filled.selector, filled.value) == (expected, value)
    else:
        assert not preview["changes"]
        assert result.automation_status == "失败"
        assert fn.FILL_ERROR in result.automation_error
        assert result.automation_failure_kind == "元素定位"
        assert result.failure_category == "脚本问题"
        located.assert_not_awaited()


@pytest.mark.parametrize("selector", ["bogus", "#secret", "a@example.org"])
def test_reject_without_evidence(selector):
    step = fn.AutomationStep(action="fill", selector=selector, value="")
    with pytest.raises(ValueError, match="选择器"):
        fn.constrain_fills(fn.FunctionalCase(title="登录"), "a@example.org", [step], [], {}, test_password="#secret")


@pytest.mark.asyncio
async def test_password_that_looks_like_css():
    session = SESSION.model_copy(update={"test_password": "#password"})
    result = await stepgen.generate(session, fn.FunctionalCase(title="登录"), LLMConfig(mock_mode=True), FIELDS)
    fill = result.automation_steps[2]
    assert fill.selector == '[id="password"]' and fill.value == "#password"


def test_unique_saved_label_disambiguates_password_inputs():
    step = fn.AutomationStep(action="fill", selector="bad_locator", value="bad_locator",
                             metadata=fn.ControlMetadata(role="textbox", label="PIN"))
    fields = FIELDS + [dict(tag="input", type="password", id="pin", label="PIN")]
    assert stepgen.repair_fill(step, fields).selector == "#pin"


# --- Finding 1: repair_fill positive evidence, no fail-open, OTHER_PASSWORD, ghost case ---

@pytest.mark.parametrize("elements", [
    [dict(tag="input", id="password", type="password")],
    [dict(tag="input", id="user-name", label="Username")],
    FIELDS,
])
def test_repair_fill_rejects_zero_evidence(elements):
    step = fn.AutomationStep(action="fill", selector="bogus", value="foo")
    with pytest.raises(ValueError, match="选择器"):
        stepgen.repair_fill(step, elements)


@pytest.mark.parametrize("step,expected", [
    (fn.AutomationStep(action="fill", selector="password_box", value="foo"), "#password"),
    (fn.AutomationStep(action="fill", selector="username_box", value="foo"), "#user-name"),
    (fn.AutomationStep(action="fill", selector="bogus", value="wrong-password"), "#password"),
    (fn.AutomationStep(action="fill", selector="bogus", value="locked_out_user"), "#user-name"),
    (fn.AutomationStep(action="fill", selector="bogus", value="foo",
                       metadata=fn.ControlMetadata(role="textbox", label="Username")), "#user-name"),
])
def test_repair_fill_positive_evidence_keywords_and_metadata(step, expected):
    assert stepgen.repair_fill(step, FIELDS).selector == expected


def test_repair_fill_non_matching_metadata_label_no_fallback():
    step = fn.AutomationStep(action="fill", selector="secret_sauce", value="secret_sauce",
                             metadata=fn.ControlMetadata(role="textbox", label="NonMatching"))
    with pytest.raises(ValueError, match="选择器"):
        stepgen.repair_fill(step, FIELDS, SESSION.test_account, SESSION.test_password)


@pytest.mark.parametrize("label", ["Confirm Password", "确认密码", "New Password", "新密码", "原密码"])
def test_repair_fill_other_password_never_heals_into_main_password(label):
    step = fn.AutomationStep(action="fill", selector="bad_locator", value="secret_sauce",
                             metadata=fn.ControlMetadata(role="textbox", label=label))
    with pytest.raises(ValueError, match="选择器"):
        stepgen.repair_fill(step, FIELDS, SESSION.test_account, SESSION.test_password)
    sel_step = fn.AutomationStep(action="fill", selector="confirm_password", value="secret_sauce")
    with pytest.raises(ValueError, match="选择器"):
        stepgen.repair_fill(sel_step, FIELDS, SESSION.test_account, SESSION.test_password)


@pytest.mark.parametrize("selector,value", [
    ("ghost", "ghost"),
    ("standard_user", "standard_user"),
])
def test_repair_fill_anonymous_username_ghost_fails_truthfully(selector, value):
    elements = [dict(tag="input", id="q"), dict(tag="input", id="password", type="password")]
    step = fn.AutomationStep(action="fill", selector=selector, value=value)
    with pytest.raises(ValueError, match="选择器"):
        stepgen.repair_fill(step, elements, SESSION.test_account, SESSION.test_password)


# --- Finding 2: Private / vault safety ---

@pytest.mark.asyncio
async def test_private_after_vault_login_does_not_scrape_or_overwrite_masked_error(monkeypatch):
    vault.save("priv-after", "Vault-Secret-999!", fn.origin(SESSION.target_url))

    @asynccontextmanager
    async def browser(*args, **kwargs):
        page = MagicMock()
        page.screenshot = AsyncMock()
        yield page, fn.origin(SESSION.target_url)

    located = AsyncMock()
    scraped = AsyncMock(return_value=[dict(tag="input", id="auth-secret-input", type="password")])
    monkeypatch.setattr(automation, "guarded_page", browser)
    monkeypatch.setattr(automation, "located", located)
    monkeypatch.setattr(stepgen, "page_elements", scraped)
    case = fn.FunctionalCase(session_id="priv-after", automation_steps=[
        dict(action="fill", selector="#password", value="{{password}}"),
        dict(action="fill", selector="bogus", value="wrong-password"),
    ])
    result = await automation.run_case(SESSION.target_url, case, account=SESSION.test_account)
    assert result.automation_status == "失败"
    assert result.automation_failed_step == 2
    assert result.automation_error == "凭据填写或后续操作失败，已隐藏页面详情"
    assert fn.FILL_ERROR not in result.automation_error
    assert "auth-secret-input" not in str(result.model_dump())
    assert "Vault-Secret-999!" not in str(result.model_dump())
    scraped.assert_not_awaited()
    assert located.await_count == 1


@pytest.mark.asyncio
async def test_corrupt_selector_on_password_placeholder_repairs_from_login_page(monkeypatch):
    vault.save("priv-login", "Vault-Secret-777!", fn.origin(SESSION.target_url))

    @asynccontextmanager
    async def browser(*args, **kwargs):
        yield MagicMock(), fn.origin(SESSION.target_url)

    located = AsyncMock()
    monkeypatch.setattr(automation, "guarded_page", browser)
    monkeypatch.setattr(automation, "located", located)
    monkeypatch.setattr(stepgen, "page_elements", AsyncMock(return_value=FIELDS))
    case = fn.FunctionalCase(session_id="priv-login", automation_steps=[
        dict(action="fill", selector="bogus", value="{{password}}"),
    ])
    result = await automation.run_case(SESSION.target_url, case, account=SESSION.test_account)
    assert result.automation_status == "通过"
    assert result.automation_healed_steps[0].selector == "#password"
    assert result.automation_healed_steps[0].value == "{{password}}"
    assert located.await_args.args[1].value == "Vault-Secret-777!"
    assert "Vault-Secret-777!" not in str(result.model_dump())


@pytest.mark.asyncio
async def test_unrepairable_corrupt_password_placeholder_stays_masked(monkeypatch):
    vault.save("priv-fail", "Vault-Secret-555!", fn.origin(SESSION.target_url))

    @asynccontextmanager
    async def browser(*args, **kwargs):
        yield MagicMock(), fn.origin(SESSION.target_url)

    monkeypatch.setattr(automation, "guarded_page", browser)
    monkeypatch.setattr(automation, "located", AsyncMock())
    monkeypatch.setattr(stepgen, "page_elements", AsyncMock(return_value=[]))
    case = fn.FunctionalCase(session_id="priv-fail", automation_steps=[
        dict(action="fill", selector="bogus", value="{{password}}"),
    ])
    result = await automation.run_case(SESSION.target_url, case, account=SESSION.test_account)
    assert result.automation_status == "失败"
    assert result.automation_error == "凭据填写或后续操作失败，已隐藏页面详情"
    assert fn.FILL_ERROR not in result.automation_error
    assert "Vault-Secret-555!" not in str(result.model_dump())


# --- Finding 3: main.execute_case always passes account ---

def test_execute_case_always_passes_account(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "db", Database(tmp_path / "exec.sqlite"))
    monkeypatch.setattr(stepgen, "read_page", AsyncMock(return_value=None))
    run = AsyncMock(return_value=fn.FunctionalCase(automation_status="通过"))
    monkeypatch.setattr(main.automation, "run_case", run)
    api = TestClient(main.app)
    sid = api.post("/api/functional/sessions", json=dict(
        requirement_text="登录", target_url=SESSION.target_url,
        test_account="standard_user", llm_config=dict(mock_mode=True),
    )).json()["session"]["id"]
    case = api.post(f"/api/functional/sessions/{sid}/cases", json={
        "automation_steps": [dict(action="fill", selector="standard_user", value="")],
    }).json()
    resp = api.post(f"/api/functional/sessions/{sid}/cases/{case['id']}/run-automation")
    assert resp.status_code == 200
    assert run.await_args.kwargs["account"] == "standard_user"


# --- Finding 4: Mask known test_password/account everywhere incl selector substring #secret_sauce ---

def test_invalid_fill_rejects_selector_containing_known_password():
    for sel in ("#secret_sauce", '[id="secret_sauce"]', "input.secret_sauce"):
        step = fn.AutomationStep(action="fill", selector=sel, value="wrong-password")
        assert fn.invalid_fill(step, SESSION.test_account, SESSION.test_password)
        assert stepgen.repair_fill(step, FIELDS, SESSION.test_account, SESSION.test_password).selector == "#password"


@pytest.mark.asyncio
async def test_masking_in_healing_ask_preview_and_runtime(monkeypatch):
    # 1. healing.ask masks known password & account in payload and response
    chat = AsyncMock(return_value=({"reason": "saw #secret_sauce for standard_user"}, False))
    monkeypatch.setattr(healing.LLMClient, "chat_json", chat)
    case = fn.FunctionalCase(automation_steps=[dict(action="click", selector="#secret_sauce")])
    data = await healing.ask(
        LLMConfig(api_key="stub-key"), case, "check",
        dict(old="#secret_sauce", account="standard_user", error="missing #secret_sauce standard_user"),
        account="standard_user", password="secret_sauce",
    )
    sent = chat.await_args.args[1]
    assert "secret_sauce" not in sent and "standard_user" not in sent
    assert "secret_sauce" not in data["reason"] and "standard_user" not in data["reason"]

    # 2. healing.preview masks selector substring #secret_sauce & account in diagnosis/changes/repaired_steps
    bad_case = fn.FunctionalCase(
        automation_failed_step=1, automation_diagnosis="元素未找到：#secret_sauce standard_user",
        automation_steps=[dict(action="fill", selector="#secret_sauce", value="wrong-password")],
    )
    repaired_preview = await healing.preview(
        SESSION.target_url, bad_case, FIELDS, None, SESSION.test_account, SESSION.test_password,
    )
    assert repaired_preview["repaired_steps"][0].selector == "#password"
    assert "secret_sauce" not in str(repaired_preview) and "standard_user" not in str(repaired_preview)

    unrepaired_preview = await healing.preview(
        SESSION.target_url, bad_case, [], None, SESSION.test_account, SESSION.test_password,
    )
    assert not unrepaired_preview["changes"]
    assert "secret_sauce" not in str(unrepaired_preview) and "standard_user" not in str(unrepaired_preview)

    # 3. runtime masks known password & account in error, diagnosis, actual, and events
    @asynccontextmanager
    async def browser(*args, **kwargs):
        page = SimpleNamespace(
            locator=lambda _: SimpleNamespace(count=AsyncMock(return_value=0)),
            on=lambda *a, **kw: None,
            screenshot=AsyncMock(),
        )
        yield page, fn.origin(SESSION.target_url)

    monkeypatch.setattr(automation, "guarded_page", browser)
    monkeypatch.setattr(automation, "located", AsyncMock(side_effect=automation.PlaywrightTimeout("timeout")))
    monkeypatch.setattr(stepgen, "page_elements", AsyncMock(return_value=[]))
    for sel in ("#secret_sauce", "#standard_user"):
        click_case = fn.FunctionalCase(automation_steps=[dict(action="click", selector=sel)])
        res = await automation.run_case(SESSION.target_url, click_case,
                                        account=SESSION.test_account, test_password=SESSION.test_password)
        assert res.automation_status == "失败"
        blob = " ".join((res.automation_error, res.actual, res.automation_diagnosis))
        assert "secret_sauce" not in blob and "standard_user" not in blob


# --- Finding 5: Valid selectors pass invalid_fill; selector==value rules ---

@pytest.mark.parametrize("selector", [
    "main input", "section > input", "fieldset input", "header input",
    "dialog input", "td input", "li input", "custom-input", "input",
    "textarea", "id=email", "data-test=username", "placeholder=Username",
    "role=textbox", "*",
])
def test_valid_selectors_pass_invalid_fill(selector):
    step = fn.AutomationStep(action="fill", selector=selector, value="hello")
    assert not fn.invalid_fill(step, SESSION.test_account, SESSION.test_password)


@pytest.mark.parametrize("selector,value,acct,pwd,expected_invalid", [
    ("#search", "#search", "standard_user", "secret_sauce", False),
    ("input", "input", "standard_user", "secret_sauce", False),
    ("bogus", "bogus", "standard_user", "secret_sauce", True),
    ("secret_sauce", "secret_sauce", "standard_user", "secret_sauce", True),
    ("#password", "#password", "standard_user", "#password", True),
    ("#user-name", "#user-name", "#user-name", "secret_sauce", True),
    ("#secret_sauce", "#secret_sauce", "standard_user", "secret_sauce", True),
])
def test_selector_equals_value_rules(selector, value, acct, pwd, expected_invalid):
    step = fn.AutomationStep(action="fill", selector=selector, value=value)
    assert fn.invalid_fill(step, acct, pwd) is expected_invalid


# --- Finding 6: capture_controls rules ---

def test_capture_controls_legacy_lock_timeout_unavailable_and_422(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "db", Database(tmp_path / "cap.sqlite"))
    api = TestClient(main.app)
    sid = api.post("/api/functional/sessions", json=dict(
        requirement_text="登录", target_url=SESSION.target_url,
        test_account="standard_user", test_password="secret_sauce",
        llm_config=dict(mock_mode=True),
    )).json()["session"]["id"]
    base = f"/api/functional/sessions/{sid}"

    # 1. Snapshot unavailable (read_page -> None): no 422, saved for runtime
    monkeypatch.setattr(stepgen, "read_page", AsyncMock(return_value=None))
    bad_step = dict(action="fill", selector="bogus", value="foo")
    created = api.post(base + "/cases", json={"title": "Legacy", "automation_steps": [bad_step]})
    assert created.status_code == 200
    cid = created.json()["id"]
    assert created.json()["automation_steps"][0]["selector"] == "bogus"

    # 2. Unchanged legacy case when snapshot IS obtained ([]) -> NO 422 on PATCH or PUT!
    monkeypatch.setattr(stepgen, "read_page", AsyncMock(return_value=[]))
    patch_unchanged = api.patch(f"{base}/cases/{cid}", json={
        "title": "Renamed", "automation_steps": [bad_step],
    })
    assert patch_unchanged.status_code == 200
    assert patch_unchanged.json()["case"]["automation_steps"][0]["selector"] == "bogus"
    put_unchanged = api.put(base + "/cases", json={"cases": [
        {"id": cid, "title": "Reviewed", "automation_steps": [bad_step]},
    ]})
    assert put_unchanged.status_code == 200

    # 3. Newly changed invalid fill when snapshot IS obtained ([]) -> 422!
    patch_changed = api.patch(f"{base}/cases/{cid}", json={
        "automation_steps": [dict(action="fill", selector="bogus2", value="foo")],
    })
    assert patch_changed.status_code == 422 and fn.FILL_ERROR in patch_changed.text

    # 4. Snapshot timeout -> NO 422, leaves for runtime
    monkeypatch.setattr(stepgen, "read_page", AsyncMock(side_effect=TimeoutError()))
    patch_timeout = api.patch(f"{base}/cases/{cid}", json={
        "automation_steps": [dict(action="fill", selector="bogus3", value="foo")],
    })
    assert patch_timeout.status_code == 200
    assert patch_timeout.json()["case"]["automation_steps"][0]["selector"] == "bogus3"

    # 5. Lock held -> NO 422, leaves for runtime
    monkeypatch.setattr(stepgen, "read_page", AsyncMock(return_value=[]))
    fake_lock = MagicMock()
    fake_lock.locked.return_value = True
    monkeypatch.setattr(main, "automation_lock", fake_lock)
    patch_locked = api.patch(f"{base}/cases/{cid}", json={
        "automation_steps": [dict(action="fill", selector="bogus4", value="foo")],
    })
    assert patch_locked.status_code == 200
    assert patch_locked.json()["case"]["automation_steps"][0]["selector"] == "bogus4"


# --- Finding 7: FILL_ERROR kind and category ---

def test_fill_error_classification():
    kind = healing.classify("fill", fn.FILL_ERROR)
    assert kind == "元素定位"
    assert taxonomy.classify(fn.FILL_ERROR, kind=kind, action="fill")["failure_category"] == "脚本问题"
    assert taxonomy.classify(fn.FILL_ERROR)["failure_category"] == "脚本问题"


# --- Finding 8: Runtime placeholder intent ---

@pytest.mark.asyncio
@pytest.mark.parametrize("value,account,expected_sel,expected_filled", [
    ("{{username}}", "", "#user-name", ""),
    ("prefix-{{password}}", "standard_user", "#password", "prefix-secret_sauce"),
])
async def test_runtime_placeholder_intent(monkeypatch, value, account, expected_sel, expected_filled):
    @asynccontextmanager
    async def browser(*args, **kwargs):
        yield MagicMock(), fn.origin(SESSION.target_url)

    located = AsyncMock()
    monkeypatch.setattr(automation, "guarded_page", browser)
    monkeypatch.setattr(automation, "located", located)
    monkeypatch.setattr(stepgen, "page_elements", AsyncMock(return_value=FIELDS))
    case = fn.FunctionalCase(automation_steps=[dict(action="fill", selector="bogus", value=value)])
    result = await automation.run_case(SESSION.target_url, case, account=account,
                                       test_password=SESSION.test_password)
    assert result.automation_status == "通过"
    assert result.automation_healed_steps[0].selector == expected_sel
    assert result.automation_healed_steps[0].value == value
    filled = located.await_args.args[1]
    assert (filled.selector, filled.value) == (expected_sel, expected_filled)


# --- Finding 9: Heuristic alternate unique selector for account / literal wrong-password ---

@pytest.mark.asyncio
async def test_heuristic_alternate_unique_selector_for_account_and_literal_wrong_password():
    # Account equals preferred #user-name
    session = SESSION.model_copy(update={"test_account": "#user-name"})
    res_acct = await stepgen.generate(session, fn.FunctionalCase(title="登录"), LLMConfig(mock_mode=True), FIELDS)
    fills = [(s.selector, s.value) for s in res_acct.automation_steps if s.action == "fill"]
    assert fills[0] == ('[id="user-name"]', "#user-name")
    assert fills[1] == ("#password", "secret_sauce")

    # Account equals anonymous username selector #u1
    anon_fields = [dict(tag="input", id="u1"), dict(tag="input", id="password", type="password")]
    session_anon = SESSION.model_copy(update={"test_account": "#u1"})
    res_anon = await stepgen.generate(session_anon, fn.FunctionalCase(title="登录"), LLMConfig(mock_mode=True), anon_fields)
    anon_fills = [(s.selector, s.value) for s in res_anon.automation_steps if s.action == "fill"]
    assert anon_fills[0] == ('[id="u1"]', "#u1")

    # Literal wrong-password equals preferred #password
    wrong_case = fn.FunctionalCase(title="错误密码登录", steps='密码输入 "#password"')
    res_wrong = await stepgen.generate(SESSION, wrong_case, LLMConfig(mock_mode=True), FIELDS)
    wrong_fills = [(s.selector, s.value) for s in res_wrong.automation_steps if s.action == "fill"]
    assert wrong_fills == [("#user-name", "standard_user"), ('[id="password"]', "#password")]
