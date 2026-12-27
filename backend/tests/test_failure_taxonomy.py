from unittest.mock import AsyncMock

import pytest

from app import automation, failure_taxonomy as taxonomy, functional as fn
from app.models import LLMConfig
from app.plugins.base import ExecutionContext
from app.plugins.builtin import ApiExecutorPlugin


@pytest.mark.parametrize("error,category", [
    ("变量未定义", "数据问题"), ("元素未找到", "脚本问题"),
    ("ConnectError", "环境问题"), ("浏览器启动失败", "环境问题"), ("unexpected", "未知问题"),
])
def test_category(error, category):
    result = taxonomy.classify(error)
    assert result["failure_category"] == category
    assert result["failure_diagnosis"] and result["failure_suggestion"]


def test_assertion_evidence():
    def classify(text, final_step=True, expected="Payment complete"):
        return taxonomy.classify("mismatch", kind="断言不符", action="assert_text",
                                 expected=expected, text=text, final_step=final_step)
    assert classify("支付完成")["failure_category"] == "脚本问题"
    assert classify("支付完成", final_step=False)["failure_category"] == "产品问题"
    assert classify("支付完成", expected="Paid；Done")["failure_category"] == "产品问题"
    result = classify("PAYMENT  complete")
    assert result["failure_category"] == "产品问题"
    assert "若预期本身写错则为数据问题" in result["failure_diagnosis"]


@pytest.mark.asyncio
@pytest.mark.parametrize("change,category", [
    ({"selector": ""}, "脚本问题"), ({"action": "bogus"}, "脚本问题"),
    ({"value": "{{unbound}}"}, "数据问题"),
])
async def test_preflight(monkeypatch, change, category):
    browser = AsyncMock()
    monkeypatch.setattr(automation, "run_browser", browser)
    case = fn.FunctionalCase(automation_steps=[dict(action="fill", selector="#q", value="")])
    case.automation_steps[0] = case.automation_steps[0].model_copy(update=change)
    result = await automation.run_case("https://example.org", case)
    browser.assert_not_awaited()
    assert result.failure_category == category and result.failure_diagnosis and result.failure_suggestion
    assert result.automation_status == "失败"


@pytest.mark.asyncio
async def test_oracle_repair_before_browser(monkeypatch):
    browser = AsyncMock()
    monkeypatch.setattr(automation, "run_browser", browser)
    case = fn.FunctionalCase(expected="Payment complete", automation_steps=[
        dict(action="fill", selector="#q", value="{{username}}{{password}}"),
        dict(action="assert_text", text="支付完成")])
    result = await automation.run_case("https://example.org", case)
    browser.assert_awaited_once()
    assert result.automation_healed_steps[-1].text == case.expected
    assert case.automation_steps[-1].text == "支付完成"
    assert result.automation_healing_events[0].kind == "assert"
    assert result.failure_category is result.failure_diagnosis is result.failure_suggestion is None


@pytest.mark.asyncio
async def test_api_data_failure():
    source = dict(target_url="https://example.org", test_cases=[dict(path="/{{unknown}}")])
    ctx = ExecutionContext("test", "api", {}, {}, {"input": source}, LLMConfig(mock_mode=True), AsyncMock())
    row = (await ApiExecutorPlugin().execute(ctx))["results"][0]
    assert row["failure_category"] == "数据问题"
    assert row["failure_diagnosis"] and row["failure_suggestion"]


@pytest.mark.asyncio
async def test_explicit_oracle_cannot_be_replaced_by_generic_error(monkeypatch):
    from types import SimpleNamespace

    case = fn.FunctionalCase(expected="Invalid email", case_type="异常")
    step = fn.AutomationStep(action="assert_text", text=case.expected)
    loc = SimpleNamespace(inner_text=AsyncMock(return_value="Invalid password"),
                          count=AsyncMock(return_value=1), is_visible=AsyncMock(return_value=True))
    page = SimpleNamespace(locator=lambda _: loc)
    monkeypatch.setattr(automation, "expect", lambda _: SimpleNamespace(
        to_contain_text=AsyncMock(side_effect=AssertionError())))
    with pytest.raises(AssertionError, match="Invalid email"):
        await automation.repair_text(page, step, case, None, [], 1)
    loc.is_visible.assert_not_awaited()


@pytest.mark.asyncio
async def test_no_semantic_candidate_even_with_model(monkeypatch):
    from types import SimpleNamespace
    from app import healing, stepgen

    step = fn.AutomationStep(action="click", selector="#archive")
    page = SimpleNamespace(locator=lambda _: SimpleNamespace(count=AsyncMock(return_value=0)))
    monkeypatch.setattr(stepgen, "page_elements", AsyncMock(return_value=[dict(tag="button", id="buy")]))
    monkeypatch.setattr(automation, "located", AsyncMock(side_effect=TimeoutError()))
    monkeypatch.setattr(healing, "ask", AsyncMock(return_value={"selector": "#buy"}))
    with pytest.raises(ValueError, match="元素未找到"):
        await automation.repair_locator(page, step, fn.FunctionalCase(), LLMConfig(api_key="stub"), [], 1)
    healing.ask.assert_not_awaited()


@pytest.mark.parametrize("error,category", [
    ("Timeout: element hidden", "产品问题"), ("not visible", "产品问题"),
    ("selector not found", "脚本问题"), ("TargetClosedError", "环境问题"),
    ("target closed", "环境问题"), ("browser closed", "环境问题"),
])
def test_visibility_failure(error, category):
    assert taxonomy.classify(error, action="assert_visible")["failure_category"] == category


@pytest.mark.asyncio
@pytest.mark.parametrize("saved,expected,repair", [
    ("Cart: 1", "Backpack", False), ("商品列表", "Products", True),
    ("Products", "商品列表", True), ("商品列表", "Products are available", False),
    ("商品列表", "Products shown.", False), ("商品列表", "Show products", False),
    ("商品列表", "ProductsAndAccessories", False), ("商品列表", "One two three", False),
])
async def test_pre_run_gate(monkeypatch, saved, expected, repair):
    browser = AsyncMock()
    monkeypatch.setattr(automation, "run_browser", browser)
    case = fn.FunctionalCase(expected=expected, automation_steps=[dict(action="assert_text", text=saved)])
    result = await automation.run_case("https://example.org", case)
    browser.assert_awaited_once()
    assert case.automation_steps[-1].text == saved
    if repair:
        event, = result.automation_healing_events
        assert event.phase == "pre_run" and event.kind == "assert"
        assert result.automation_healed_steps[-1].text == expected
    else:
        assert not result.automation_healing_events and not result.automation_healed_steps


async def api_result(monkeypatch, send, **options):
    monkeypatch.setattr("app.plugins.builtin.scenarios.send", send)
    source = dict(target_url="https://example.org", test_cases=[dict(path="/", **options)])
    ctx = ExecutionContext("test", "api", {}, {}, {"input": source}, LLMConfig(mock_mode=True), AsyncMock())
    return (await ApiExecutorPlugin().execute(ctx))["results"][0]


@pytest.mark.asyncio
@pytest.mark.parametrize("message", ["DNS resolution failed for", "Non-public target blocked",
                                     "Metadata target blocked", "Invalid numeric target blocked"])
async def test_api_target_redaction(monkeypatch, message):
    send = AsyncMock(side_effect=ValueError(f"{message} private.invalid fake-secret"))
    row = await api_result(monkeypatch, send)
    send.assert_awaited_once()
    assert row["failure_category"] == "环境问题"
    assert row["error"] == "接口执行异常 (ValueError)"
    assert "private.invalid" not in str(row) and "fake-secret" not in str(row)


@pytest.mark.asyncio
@pytest.mark.parametrize("actual,expected,op,category", [
    (503, 200, "equals", "环境问题"), (401, 200, "equals", "数据问题"),
    (503, 503, "equals", "产品问题"), (200, 503, "equals", "产品问题"),
    (503, 200, "invalid", "脚本问题"),
])
async def test_api_status_and_rule(monkeypatch, actual, expected, op, category):
    import httpx

    send = AsyncMock(return_value=httpx.Response(actual, json={"name": "a"}))
    row = await api_result(monkeypatch, send, expected_status=expected,
                           assertions=[dict(path="name", op=op, expected="b")])
    assert row["actual_status"] == actual
    assert row["failure_category"] == category
