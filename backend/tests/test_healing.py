from unittest.mock import AsyncMock

import pytest

from app import automation, healing, functional as fn
from app.models import LLMConfig


def test_old_and_merge():
    old = fn.FunctionalCase.model_validate({"title": "old"})
    assert old.automation_healing_events == old.automation_healed_steps == []
    old.automation_diagnosis = "failed"
    updated = fn.merge(old, fn.FunctionalCase(automation_steps=[dict(action="click", selector="#save")]))
    assert updated.automation_diagnosis == "" and updated.automation_healed_steps == []


def test_fuzzy():
    step = fn.AutomationStep(action="fill", selector="#old-userName", value="demo")
    rows = [dict(tag="input", id="user-name"), dict(tag="input", id="password")]
    assert healing.winner(healing.candidates(step, rows)) == "#user-name"
    rows.append(dict(tag="input", name="userName"))
    assert not healing.winner(healing.candidates(step, rows))


@pytest.mark.parametrize("action,error,kind", [
    ("click", "Locator.wait_for: Timeout", "元素定位"),
    ("click", "TimeoutError", "超时"),
    ("assert_text", "AssertionError", "断言不符"),
    ("goto", "禁止跨源导航", "导航"),
    ("goto", "DNS failure", "网络"),
])
def test_classify(action, error, kind):
    assert healing.classify(action, error) == kind


@pytest.mark.asyncio
async def test_retry_once(monkeypatch):
    action = AsyncMock(side_effect=[TimeoutError(), None])
    monkeypatch.setattr(automation, "located", action)
    step = fn.AutomationStep(action="click", selector="#save")
    events = []
    assert await automation.repair_locator(None, step, None, None, events, 1) == step
    assert action.await_count == 2 and events[0].kind == "retry"


@pytest.mark.asyncio
async def test_mask_and_redact(monkeypatch):
    chat = AsyncMock(return_value=({"reason": "secret-key"}, False))
    monkeypatch.setattr(healing.LLMClient, "chat_json", chat)
    case = fn.FunctionalCase(automation_steps=[dict(action="fill", selector="#pw", value="my-password")])
    data = await healing.ask(LLMConfig(api_key="secret-key"), case, "check", case.model_dump())
    assert "my-password" not in chat.await_args.args[1]
    assert "secret-key" not in str(data)


@pytest.mark.asyncio
async def test_preview_rejects_off_origin(monkeypatch):
    target = "https://example.org/"
    case = fn.FunctionalCase(automation_failed_step=2, automation_steps=[
        dict(action="goto", url=target), dict(action="assert_text", text="Welcome")])
    invalid = [dict(action="goto", url="https://other.example/"), dict(action="assert_text", text="x")]
    monkeypatch.setattr(healing.LLMClient, "chat_json", AsyncMock(return_value=(
        {"repaired_steps": invalid}, False)))
    result = await healing.preview(target, case, [], LLMConfig(api_key="fake"))
    assert result["used_llm"] and not result["changes"]
    assert result["repaired_steps"] == case.automation_steps


@pytest.mark.asyncio
@pytest.mark.parametrize("choice", ["#outside", "#preferencas"])
async def test_model_selector_must_be_current_candidate(monkeypatch, choice):
    from types import SimpleNamespace
    from app import stepgen

    case = fn.FunctionalCase(automation_steps=[dict(action="click", selector="#preferences")])
    elements = [dict(tag="button", id="preferencas"), dict(tag="button", id="preferencos")]
    monkeypatch.setattr(stepgen, "page_elements", AsyncMock(return_value=elements))
    monkeypatch.setattr(healing.LLMClient, "chat_json", AsyncMock(return_value=({"selector": choice}, False)))
    action = AsyncMock(side_effect=[TimeoutError(), TimeoutError(), None])
    monkeypatch.setattr(automation, "located", action)
    page = SimpleNamespace(locator=lambda _: SimpleNamespace(count=AsyncMock(return_value=0)))
    events = []
    attempt = automation.perform(page, case.automation_steps[0], "", None, case, LLMConfig(api_key="fake"), events)
    if choice == "#outside":
        with pytest.raises(ValueError, match="元素未找到"):
            await attempt
        assert not events and action.await_count == 2
    else:
        assert (await attempt).selector == choice
        assert events[0].kind == "selector" and action.await_count == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("quote", ["Login successful", "Login failed"])
async def test_semantic_recheck(monkeypatch, quote):
    from types import SimpleNamespace

    loc = SimpleNamespace(inner_text=AsyncMock(return_value=quote), is_visible=AsyncMock(return_value=True))
    page = SimpleNamespace(locator=lambda _: loc)
    check = AsyncMock(side_effect=[AssertionError(), None])
    monkeypatch.setattr(automation, "expect", lambda _: SimpleNamespace(to_contain_text=check))
    answer = {"satisfied": True, "quote": quote, "reason": "等义翻译"}
    monkeypatch.setattr(healing.LLMClient, "chat_json", AsyncMock(return_value=(answer, False)))
    step = fn.AutomationStep(action="assert_text", text="登录成功")
    attempt = automation.perform(page, step, "", None, config=LLMConfig(api_key="fake"))
    if quote == "Login failed":
        with pytest.raises(AssertionError, match="登录成功"):
            await attempt
    else:
        assert (await attempt).text == quote
        assert check.await_count == 2


@pytest.mark.asyncio
async def test_overlap_and_short_fill(monkeypatch):
    import json

    chat = AsyncMock(return_value=({}, False))
    monkeypatch.setattr(healing.LLMClient, "chat_json", chat)
    case = fn.FunctionalCase(automation_steps=[
        dict(action="fill", selector="#account", value=v) for v in ("a", "pass", "pass-private")])
    await healing.ask(LLMConfig(api_key="private-key"), case, "check",
                      dict(steps=[s.model_dump() for s in case.automation_steps], error="pass-private private-key"))
    payload = json.loads(chat.await_args.args[1])
    assert payload["error"] == "*** [REDACTED]"
    assert all(s["value"] == "***" and s["selector"] == "#account" for s in payload["steps"])


@pytest.mark.asyncio
async def test_visible_never_substitutes_button(monkeypatch):
    step = fn.AutomationStep(action="assert_visible", selector="#checkout")
    case = fn.FunctionalCase(automation_steps=[step], automation_failed_step=1, automation_failure_kind="元素定位")
    rows = [dict(tag="button", id="checkout-button")]
    assert not (await healing.preview("", case, rows, None))["changes"]
    action = AsyncMock(side_effect=TimeoutError())
    monkeypatch.setattr(automation, "located", action)
    with pytest.raises(TimeoutError):
        await automation.perform(None, step, "", None, case)
    assert action.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("text", ["", "Please wait", "500 error", "Application crashed: invalid input", "Success"])
async def test_reject_bad_error_content(text):
    case = fn.FunctionalCase(title="显示提示", automation_failed_step=1,
                             automation_steps=[dict(action="assert_text", text="登录失败")])
    assert not healing.negative(case, case.automation_steps[0])
    case.case_type = "异常"
    for attr in ({"class": "error-message-container"}, {"data-test": "error"}, {"role": "alert"}):
        assert not (await healing.preview("", case, [dict(tag="div", text=text, **attr)], None))["changes"]


@pytest.mark.asyncio
async def test_scoped_text_does_not_use_other_alert(monkeypatch):
    from types import SimpleNamespace

    case = fn.FunctionalCase(title="密码错误", automation_steps=[
        dict(action="assert_text", selector="#login", text="登录失败")])
    loc = SimpleNamespace(count=AsyncMock(return_value=1), is_visible=AsyncMock(return_value=True),
                          inner_text=AsyncMock(return_value="Please wait"))
    def locator(selector):
        assert selector == "#login"
        return loc

    monkeypatch.setattr(automation, "expect", lambda _: SimpleNamespace(
        to_contain_text=AsyncMock(side_effect=AssertionError())))
    with pytest.raises(AssertionError, match="登录失败"):
        await automation.perform(SimpleNamespace(locator=locator), case.automation_steps[0], "", None, case)


@pytest.mark.asyncio
@pytest.mark.parametrize("edit", ["other", "flip", "absent", "body", "url", "valid"])
async def test_preview_model_limits(monkeypatch, edit):
    target = "https://example.org/"
    last = (dict(action="assert_url_contains", text="/checkout") if edit == "url"
            else dict(action="assert_text", text="登录成功"))
    case = fn.FunctionalCase(automation_failed_step=3, automation_failure_kind="断言不符",
                             automation_steps=[dict(action="goto", url=target),
                                               dict(action="fill", selector="#user", value="demo"), last])
    raw = [s.model_dump() for s in case.automation_steps]
    raw[1].update(value="***", selector="#other" if edit == "other" else "#user")
    raw[2]["text"] = {"flip": "Failure", "absent": "Welcome", "url": "/"}.get(edit, "Success")
    if edit == "body":
        raw[2] = dict(action="assert_visible", selector="body")
    raw.insert(2, dict(action="wait_ms", ms=100))
    monkeypatch.setattr(healing, "ask", AsyncMock(return_value=dict(repaired_steps=raw, reason="ok\nnow")))
    result = await healing.preview(target, case, [dict(tag="div", text="Success Failure")], LLMConfig(api_key="fake"))
    if edit == "valid":
        assert result["diagnosis"] == "ok now"
        assert [c["new"] for c in result["changes"]] == ["wait_ms 100", "assert_text「Success」"]
        assert result["repaired_steps"][1].value == "demo"
    else:
        assert not result["changes"] and result["repaired_steps"] == case.automation_steps


def test_candidate_filters():
    step = fn.AutomationStep(action="fill", selector="#old-user", value="demo")
    for typ in ("Button", "RESET", "Image", "Hidden"):
        assert not healing.candidates(step, [dict(tag="input", type=typ, id="user")])
    assert not healing.winner(healing.candidates(fn.AutomationStep(action="click", selector="#div"),
                                                 [dict(tag="div", id="unrelated")]))
    assert healing.classify("click", "Locator resolved to hidden element") == "超时"


@pytest.mark.asyncio
async def test_located_shares_deadline(monkeypatch):
    from types import SimpleNamespace

    times = iter([0, .1, .3, .6, .9])
    monkeypatch.setattr(automation, "monotonic", lambda: next(times))
    loc = AsyncMock()
    monkeypatch.setattr(automation, "expect", lambda _: loc)
    await automation.located(SimpleNamespace(locator=lambda _: loc), fn.AutomationStep(action="click", selector="#a"), 1000)
    assert [call.kwargs["timeout"] for call in loc.mock_calls] == pytest.approx([900, 700, 400, 100])


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["导航", "网络"])
async def test_no_model_for_navigation_or_network(monkeypatch, kind):
    ask = AsyncMock()
    monkeypatch.setattr(healing, "ask", ask)
    case = fn.FunctionalCase(automation_failed_step=1, automation_failure_kind=kind,
                             automation_steps=[dict(action="click", selector="#login")])
    result = await healing.preview("", case, [], LLMConfig(api_key="fake"))
    assert not result["changes"]
    ask.assert_not_awaited()


def test_healing_preserves_intentional_empty_fill():
    old = fn.AutomationStep(action="fill", selector="#old", value="")
    new = old.model_copy(update={"selector": "#user-name"})
    rows = [(1, new.selector)]
    assert healing.valid_change(old, new, "元素定位", [], [], rows)
    new.value = "standard_user"
    assert not healing.valid_change(old, new, "元素定位", [], [], rows)


@pytest.mark.asyncio
@pytest.mark.parametrize("present,button", [(True, "save"), (False, "save"), (False, "cancel")])
async def test_visibility_timeout_retry_policy(monkeypatch, present, button):
    from types import SimpleNamespace
    from app import stepgen

    step = fn.AutomationStep(action="click", selector="#save-old")
    action = AsyncMock(side_effect=[automation.PlaywrightTimeout("timeout"), None])
    monkeypatch.setattr(automation, "located", action)
    monkeypatch.setattr(stepgen, "page_elements", AsyncMock(return_value=[dict(tag="button", id=button)]))
    page = SimpleNamespace(locator=lambda _: SimpleNamespace(count=AsyncMock(return_value=int(present))))
    events = []
    attempt = automation.repair_locator(page, step, None, None, events, 1)
    if button == "cancel":
        with pytest.raises(ValueError, match="元素未找到"):
            await attempt
        assert action.await_count == 1 and not events
    else:
        assert (await attempt).selector == (step.selector if present else "#save")
        assert events[0].kind == ("retry" if present else "selector")
        assert action.await_count == 2
