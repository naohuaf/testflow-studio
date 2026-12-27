from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from app import automation, functional as fn, healing, main, stepgen
from app.db import Database


@pytest.mark.asyncio
async def test_scoped_oracle_survives_serialization_and_corrects_only_its_step(monkeypatch):
    case = fn.FunctionalCase(expected="Welcome, customer! and Done", automation_steps=[
        dict(action="assert_text", selector="#first", text="欢迎", oracle={"text": "Welcome, customer!"}),
        dict(action="assert_text", selector="#last", text="Done", oracle={"text": "Done"}),
    ])
    monkeypatch.setattr(automation, "run_browser", AsyncMock())
    saved = fn.FunctionalCase.model_validate_json(case.model_dump_json())
    result = await automation.run_case("https://example.org", saved)
    first, last = result.automation_healed_steps
    assert first.selector == "#first" and first.text == "Welcome, customer!"
    assert last == case.automation_steps[1] and saved == case
    assert [event.step for event in result.automation_healing_events] == [1]


@pytest.mark.asyncio
@pytest.mark.parametrize("old,new", [("成功", "Failed"), ("数量 2", "Quantity 1"),
                                     ("Invalid password", "Invalid"), ("valid", "invalid")])
async def test_conflicting_oracles_fail_before_browser(monkeypatch, old, new):
    browser = AsyncMock()
    monkeypatch.setattr(automation, "run_browser", browser)
    case = fn.FunctionalCase(automation_steps=[dict(action="assert_text", text=old, oracle={"text": new})])
    result = await automation.run_case("https://example.org", case)
    browser.assert_not_awaited()
    assert result.failure_category == "脚本问题" and not result.automation_healed_steps


@pytest.mark.asyncio
async def test_oracle_blocks_generic_alert_preview():
    case = fn.FunctionalCase(case_type="异常", automation_failed_step=1, automation_failure_kind="断言不符",
                             automation_steps=[dict(action="assert_text", text="Invalid email",
                                                    oracle={"text": "Invalid email"})])
    result = await healing.preview("", case, [dict(tag="div", role="alert", text="Invalid password")], None)
    assert not result["changes"]


def test_role_and_label_are_both_required_for_opaque_id():
    step = fn.AutomationStep(action="click", selector="#absent", metadata={"role": "button", "label": "Sign in"})
    button = dict(tag="button", id="login-button", text="Login")
    others = [dict(tag="a", id="link", text="Login"), dict(tag="button", id="out", text="Logout")]
    assert not healing.candidates(step, others)
    assert healing.winner(healing.candidates(step, others + [button])) == "#login-button"
    assert not healing.candidates(step, [button, dict(button, id="other")])
    assert not healing.candidates(step.model_copy(update={"metadata": None}), [button])


def test_manual_save_captures_metadata_without_values(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "db", Database(tmp_path / "db.sqlite"))
    snapshot = stepgen.sanitize_elements([dict(tag="input", id="x", label="Email", role="textbox",
                                              value="private", text="private")])
    monkeypatch.setattr(stepgen, "read_page", AsyncMock(return_value=snapshot))
    api = TestClient(main.app)
    path = "/api/functional/sessions"
    detail = api.post(path, json=dict(target_url="https://example.org", requirement_text="登录",
                                      llm_config=dict(mock_mode=True))).json()
    path += "/" + detail["session"]["id"]
    case = api.post(path + "/cases", json={"automation_steps": [
        dict(action="fill", selector="#x", value="", metadata=None)]}).json()
    saved = api.get(path).json()["cases"][-1]
    assert saved["id"] == case["id"]
    assert saved["automation_steps"][0]["metadata"] == dict(role="textbox", label="Email", text="")
    assert "private" not in str(saved)
    saved["automation_steps"][0]["selector"] = "#absent"
    response = api.patch(path + "/cases/" + saved["id"], json=saved)
    assert response.status_code == 200
    assert api.get(path).json()["cases"][-1]["automation_steps"][0]["metadata"] is None


def test_aria_only_selector_and_role():
    elements = stepgen.sanitize_elements([{"tag": "button", "aria-label": "Sign in"}])
    step = fn.AutomationStep(action="click", selector='[aria-label="Sign in"]')
    stepgen.annotate([step], elements)
    assert step.metadata == fn.ControlMetadata(role="button", label="Sign in")
    assert healing.winner(healing.candidates(step, [dict(tag="button", id="login-button", text="登录")])) == "#login-button"


@pytest.mark.asyncio
async def test_snapshot_password_is_masked_before_generation(monkeypatch):
    target = fn.Target(target_url="https://example.org", test_password="secret-value")
    chat = AsyncMock(return_value=({}, True))
    monkeypatch.setattr(stepgen.LLMClient, "chat_json", chat)
    await stepgen.generate(target, fn.FunctionalCase(title="登录"), stepgen.LLMConfig(api_key="stub"),
                           [dict(tag="button", id="submit", label="secret-value")])
    chat.assert_awaited_once()
    assert target.test_password not in str(chat.await_args)


@pytest.mark.parametrize("old,new", [
    ("无效", "Valid"), ("已取消", "Confirmed"), ("订单已取消", "Order confirmed"),
    ("账号已锁定", "Products"), ("已启用", "Disabled"), ("已售罄", "In stock"),
    ("购物车", "Products"), ("已确认", "Cancelled"),
])
def test_unsafe_translation(old, new):
    assert not automation.translated_text(old, new)
    assert not automation.translated_text(new, old)


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["assert_text", "assert_url_contains"])
async def test_unresolved_assertion(action):
    case = fn.FunctionalCase(automation_steps=[dict(action=action, text="{{missing}}")])
    result = await automation.run_case("https://example.org", case)
    assert result.failure_category == "数据问题"


@pytest.mark.asyncio
async def test_forged_oracles(monkeypatch):
    target = fn.Target(target_url="https://example.org")
    case = fn.FunctionalCase(expected="Payment complete and Order confirmed")
    warnings = []
    case.automation_steps = stepgen.validate(dict(automation_steps=[
        dict(action="goto", url=target.target_url),
        dict(action="assert_text", text="Wrong", oracle=dict(text="Wrong")),
        dict(action="assert_text", text="Welcome", oracle=dict(text="Welcome")),
    ]), target, case, [], {}, warnings)
    assert [s.oracle.text for s in case.automation_steps[1:]] == ["Payment complete", "Order confirmed"]
    assert sum("偏离" in w for w in warnings) == 2
    browser = AsyncMock()
    monkeypatch.setattr(automation, "run_browser", browser)
    result = await automation.run_case(target.target_url, case)
    assert result.failure_category == "脚本问题"
    browser.assert_not_awaited()


@pytest.mark.parametrize("title", ["登录", "查看商品"])
def test_long_expectation(title):
    case = fn.FunctionalCase(title=title, expected="Products；" + "Invoice " * 12)
    steps = stepgen.heuristic(fn.Target(target_url="https://example.org"), case, {}, [])
    assert [s.text for s in steps if s.action == "assert_text"] == ["Products", ("Invoice " * 12).strip()]


def test_low_evidence_excluded_from_model():
    step = fn.AutomationStep(action="click", selector="#save")
    assert not healing.candidates(step, [dict(tag="button", id="saved")])
    step = fn.AutomationStep(action="click", selector="#absent", metadata=dict(label="Sign in"))
    assert not healing.candidates(step, [dict(tag="a", id="login-link", text="Sign in")])


def test_short_password_preserves_prompt():
    assert stepgen.mask_password(["login", "#signin"], "in") == ["login", "#signin"]


@pytest.mark.asyncio
@pytest.mark.parametrize("expected,text", [("Cart: 1", "购物车：1"), ("Order confirmed", "Welcome")])
async def test_saved_self_oracle_cannot_override_expected(monkeypatch, expected, text):
    browser = AsyncMock()
    monkeypatch.setattr(automation, "run_browser", browser)
    case = fn.FunctionalCase(expected=expected, automation_steps=[
        dict(action="assert_text", text=text, oracle=dict(text=text))])
    result = await automation.run_case("https://example.org", case)
    browser.assert_not_awaited()
    assert result.failure_category == "脚本问题"


@pytest.mark.asyncio
async def test_short_password_preserves_assertion_kind(monkeypatch):
    monkeypatch.setattr(automation, "run_browser", AsyncMock(side_effect=AssertionError("missing")))
    case = fn.FunctionalCase(expected="Saved", automation_steps=[dict(action="assert_text", text="Saved")])
    result = await automation.run_case("https://example.org", case, test_password="or")
    assert result.automation_failure_kind == "断言不符"


def test_case_generation_replaces_model_oracle():
    url = "https://example.org"
    case = fn.FunctionalCase(title="Checkout", module="Store", test_point="Pay",
                             precondition="Cart", steps="Pay", expected="Order confirmed")
    row = case.model_dump(include=set(fn.DESIGN))
    row["automation_steps"] = [
        dict(action="goto", url=url),
        dict(action="assert_text", text="Welcome", oracle=dict(text="Welcome")),
    ]
    generated = fn._generated_case(row, stepgen.LLMClient(stepgen.LLMConfig()), "", url, "")
    assert generated.automation_steps[-1].oracle.text == case.expected


LOGIN_SUCCESS = "操作成功，刷新后结果与提交内容一致"


@pytest.mark.asyncio
@pytest.mark.parametrize("check", [
    dict(action="assert_url_contains", text="/inventory.html"),
    dict(action="assert_visible", selector="#inventory-container"),
    dict(action="assert_text", text="Products"),
])
async def test_descriptive_oracle_preserves_executable_check(monkeypatch, check):
    browser = AsyncMock()
    monkeypatch.setattr(automation, "run_browser", browser)
    case = fn.FunctionalCase(expected=LOGIN_SUCCESS, automation_steps=[
        dict(**check, oracle=dict(text=LOGIN_SUCCESS))])
    result = await automation.run_case("https://example.org", case)
    browser.assert_awaited_once()
    assert not result.automation_healed_steps
    assert not result.automation_healing_events
    assert case.automation_steps[0].oracle.text == LOGIN_SUCCESS


@pytest.mark.asyncio
@pytest.mark.parametrize("expected,check", [
    (LOGIN_SUCCESS, dict(action="assert_url_contains", text="/error.html")),
    (LOGIN_SUCCESS, dict(action="assert_visible", selector='[data-test="error"]')),
    ("登录失败", dict(action="assert_url_contains", text="/inventory.html")),
    ("登录失败", dict(action="assert_visible", selector=".success")),
    ("/checkout.html", dict(action="assert_url_contains", text="/inventory.html")),
    (LOGIN_SUCCESS, dict(action="assert_text", text="Login failed")),
    *(("登录成功", dict(action="assert_url_contains", text=value))
      for value in ("/", "https://", "/login", "/login.html", "/signin", "/auth")),
    *(("登录成功", dict(action="assert_visible", selector=value))
      for value in ("body", "html", "main", "form", "#root", "#user-name", "#password", "#email", "input[type=email]")),
    ("登录失败", dict(action="assert_visible", selector="#result")),
    ("登录失败", dict(action="assert_url_contains", text="/account")),
    ("未成功", dict(action="assert_url_contains", text="/inventory.html")),
    ("无法提交", dict(action="assert_visible", selector=".success")),
    ("登录成功，跳转 /orders", dict(action="assert_url_contains", text="/orders-old")),
    ("成功 2", dict(action="assert_visible", selector="#success-12")),
    ('登录成功，显示 "Welcome"', dict(action="assert_visible", selector=".success")),
])
async def test_conflict_blocks_execution(monkeypatch, expected, check):
    browser = AsyncMock()
    monkeypatch.setattr(automation, "run_browser", browser)
    case = fn.FunctionalCase(expected=expected, automation_steps=[
        dict(**check, oracle=dict(text=expected))])
    result = await automation.run_case("https://example.org", case)
    browser.assert_not_awaited()
    assert result.failure_category == "脚本问题"
    assert not result.automation_healed_steps


def test_generated_visibility_oracle_uses_case_expectation():
    step = fn.AutomationStep(action="assert_visible", selector=".success", oracle=dict(text="成功"))
    fn.attach_oracles([step], "登录失败")
    assert step.oracle.text == "登录失败"


@pytest.mark.parametrize("target,check", [
    ("登录成功，跳转 /orders", dict(action="assert_url_contains", text="/orders")),
    ("未成功", dict(action="assert_url_contains", text="/error")),
    ("无法提交", dict(action="assert_visible", selector=".error-message")),
    ('成功，显示 “Order 2”', dict(action="assert_visible", selector='[title="Order 2"]')),
])
def test_specific_evidence(target, check):
    step = fn.AutomationStep(**check, oracle=dict(text=target))
    assert automation.compatible_oracle(step, target)
    assert not healing.valid_change(step, step.model_copy(update={"oracle": None}), "", [], [], [])


@pytest.mark.asyncio
async def test_neutral_route_already_on_entry_page(monkeypatch):
    browser = AsyncMock()
    monkeypatch.setattr(automation, "run_browser", browser)
    case = fn.FunctionalCase(expected="登录成功", automation_steps=[
        dict(action="goto", path="/account"),
        dict(action="assert_url_contains", text="/account", oracle=dict(text="登录成功")),
    ])
    result = await automation.run_case("https://example.org", case)
    browser.assert_not_awaited()
    assert result.failure_category == "脚本问题"
