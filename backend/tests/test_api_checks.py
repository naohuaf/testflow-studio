import json
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from app.api_checks import evaluate
from app.db import Database
from app.engine.dag import DAGRunner
from app.engine.events import EventBus
from app.exporters import export_run_to_pytest
from app.models import LLMConfig, ResumeReviewRequest, WorkflowDefinition, WorkflowEdge, WorkflowNode
from app.plugins.base import ExecutionContext
from app.plugins.builtin import AIBugTriagePlugin, AICaseGeneratorPlugin, ApiExecutorPlugin, build_default_registry


def rule(path, op, expected=None):
    return dict(path=path, op=op, expected=expected)


def test_strict_json_operations():
    body = {"items": [True, None, "abc", {"n": 2}]}
    rows = evaluate(body, [
        rule("$", "contains", "items"), rule("items", "type", "array"),
        rule("items[1]", "exists"), rule("items[1]", "type", "null"),
        rule("items[2]", "contains", "bc"), rule("items", "contains", {"n": 2}),
        rule("items[0]", "type", "boolean"), rule("items[3].n", "type", "number"),
        rule("items[0]", "type", "number"), rule("items[0]", "equals", 1),
        rule("items", "contains", 1), rule("items[3].n", "equals", "2"),
        rule("$", "equals", {"items": [1, None, "abc", {"n": 2}]}),
        rule("items[8]", "equals", None),
    ])
    assert [row["passed"] for row in rows] == [True] * 8 + [False] * 6
    assert rows[-1]["actual"] is None and "不存在" in rows[-1]["message"]
    assert evaluate([1], [rule("$[0]", "equals", 1)])[0]["passed"]


def context(data):
    return ExecutionContext("run", "node", {}, {}, {"input": data}, Mock(model="mock"), AsyncMock())


@pytest.mark.asyncio
async def test_evidence_and_business_failure(monkeypatch, caplog):
    caplog.set_level("INFO", logger="httpx")
    secret = "SENTINEL-982734"
    case = dict(id="A", title="price", method="POST", path="/orders?token=" + secret,
                headers={"Authorization": "Bearer " + secret, "X-API-Key": secret, "X-Test": "yes"},
                payload={"nested": [{"Password": secret}]},
                assertions=[rule("data.items[0].price", "equals", 20), rule("accessToken", "equals", secret)])
    seen = []

    async def respond(self, request):
        seen.append(request)
        return httpx.Response(200, headers={"Set-Cookie": secret},
                              json={"accessToken": secret, "echo": secret, "data": {"items": [{"price": 21}]}, "long": "x"*3000})

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", respond)
    ctx = context(dict(target_url="https://8.8.8.8", test_cases=[case]))
    out = await ApiExecutorPlugin().execute(ctx)
    assert seen[0].headers["X-API-Key"] == secret
    assert json.loads(seen[0].content) == case["payload"]
    row = out["results"][0]
    assert out["verdict"] == "fail" and not row["passed"] and row["actual_status"] == 200
    assert all(s in row["error"] for s in ("data.items[0].price", "20", "21"))
    assert row["assertions"][1]["passed"] and row["assertions"][1]["actual"] == "***"
    assert len(row["response_evidence"]["body"]) == 2000
    assert "X-Test: yes" in row["curl"] and "***" in row["curl"]
    gate = context(out)
    gate.llm.chat_json = AsyncMock(side_effect=RuntimeError)
    result = await AIBugTriagePlugin().execute(gate)
    assert result["gate_status"] == "BLOCK" and "threshold" not in result
    assert secret not in caplog.text
    assert secret not in str((out, ctx.log.await_args_list, gate.llm.chat_json.await_args, result))
    assert gate.llm.chat_json.await_count == 1


@pytest.mark.asyncio
async def test_non_json_and_legacy(monkeypatch):
    async def respond(self, request):
        return httpx.Response(200, text="token=sentinel")

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", respond)
    ctx = context(dict(target_url="https://8.8.8.8", test_cases=[
        {"assertions": [rule("$", "exists"), rule("code", "equals", 0)]}, {}]))
    out = await ApiExecutorPlugin().execute(ctx)
    bad, old = out["results"]
    assert not bad["passed"] and all("JSON" in r["message"] for r in bad["assertions"])
    assert old["passed"] and old["assertions"] == [] and "sentinel" not in str(out)


@pytest.mark.asyncio
async def test_generator_filters_invalid_rules():
    ctx = context({})
    good = rule("code", "equals", 0)
    case = dict(headers={"X": "ok", "bad": [], "x": "a\nb"}, assertions=[
        good, None, rule("a.", "exists"), rule("a", "type", "int"), rule("$", "bad"),
        {"path": "a", "op": "equals"}])
    ctx.llm.chat_json = AsyncMock(return_value=({"test_cases": [case]}, False))
    out = await AICaseGeneratorPlugin().execute(ctx)
    assert out["test_cases"] == [{"headers": {"X": "ok"}, "assertions": [good]}]


@pytest.mark.asyncio
@pytest.mark.parametrize("enabled,expected,status,verdict", [
    (False, 0, "success", "no_cases"), (True, 1, "failed", "block"), (True, 0, "success", "pass")])
async def test_review_run_and_export(tmp_path, monkeypatch, enabled, expected, status, verdict):
    db = Database(tmp_path / "api.db")
    runner = DAGRunner(db=db, registry=build_default_registry(), event_bus=EventBus())
    wf = WorkflowDefinition(id="wf", name="review", nodes=[
        WorkflowNode(id="r", type="human_review", label="review"),
        WorkflowNode(id="e", type="api_executor", label="execute")],
        edges=[WorkflowEdge(id="edge", source="r", target="e")])
    secret = "REVIEW-SENTINEL"
    seen = []

    async def respond(self, request):
        seen.append(request.headers["X-Api-Key"])
        return httpx.Response(200, json={"code": 0})

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", respond)
    run = await runner.start_run(wf, LLMConfig(mock_mode=True))
    await runner.wait_for_run(run.run_id)
    case = dict(enabled=enabled, headers={"X-Api-Key": secret}, assertions=[rule("code", "equals", expected)])
    review = ResumeReviewRequest(edited_data=dict(target_url="https://8.8.8.8", test_cases=[case]))
    await runner.resume_run(run.run_id, True, review.edited_data)
    await runner.wait_for_run(run.run_id)
    saved = db.get_run(run.run_id)
    assert saved.status == status and saved.verdict == verdict
    assert secret not in saved.model_dump_json()
    code = export_run_to_pytest(run)
    assert secret not in code
    namespace = {}
    exec(code, namespace)
    if enabled:
        assert seen == [secret]
        assert namespace["TEST_CASES"][0]["assertions"] == case["assertions"]
        def replay(self, method, url, **kwargs):
            assert kwargs["headers"]["X-Api-Key"] == "***"
            return httpx.Response(200, json={"code": 0})

        monkeypatch.setattr(httpx.Client, "request", replay)
        if expected:
            with pytest.raises(pytest.fail.Exception, match="code.*期望 1，实际 0"):
                namespace["test_api_case"](namespace["TEST_CASES"][0])
            monkeypatch.setattr(httpx.Client, "request", lambda *a, **kw: httpx.Response(200, text="oops"))
            with pytest.raises(pytest.fail.Exception, match="响应不是 JSON"):
                namespace["test_api_case"](namespace["TEST_CASES"][0])
        else:
            namespace["test_api_case"](namespace["TEST_CASES"][0])
    else:
        out = saved.context["e"]
        assert out["pass_rate"] is None and out["total"] == 0
        gate = await AIBugTriagePlugin().execute(context(out))
        assert gate["gate_status"] == "BLOCK" and "未执行" in gate["gate_reason"]
        assert gate["pass_rate"] is None


def test_legacy_outputs_logs_and_escaped_credentials():
    from app.api_evidence import mask_text
    from app.models import NodeExecutionState

    line = "[FAIL] A POST https://host/orders?token=*** -> 200 (5ms)"
    curl = """curl -H 'Authorization: ***' --data-raw '{"password": "***"}' -- 'https://host/?token=***'"""
    assert mask_text(line) == line
    assert mask_text(curl) == curl
    state = NodeExecutionState(node_id="u", node_type="ui_playwright_executor", label="UI",
        output={"url": "https://user:SENTINEL@host/?token=SENTINEL",
                "results": [{"response_snippet": r'{"password": "foo\"SENTINEL"}'}],
                "console_errors": [r'\"password\": \"SENTINEL\"', "api key=SENTINEL"]},
        error="Authorization: Basic SENTINEL", logs=["Cookie: a=SENTINEL; b=SENTINEL"])
    assert "SENTINEL" not in state.model_dump_json()


@pytest.mark.asyncio
async def test_echo_and_masked_type(monkeypatch):
    from app.models import WorkflowRun, NodeExecutionState
    values = ["SENTINEL" + str(i) for i in range(6)]
    case = dict(method="POST", path="/verify/" + values[1],
                headers={"Authorization": "Basic " + values[1], "Cookie": f"a={values[2]}; b={values[3]}",
                         "Proxy-Authorization": "Token " + values[4]},
                payload={"auth_secret": {"nested": [values[5]]}, "echo": values},
                assertions=[rule("accessToken", "type", "number"), rule("flagToken", "type", "string")])
    data = dict(target_url=f"https://user:{values[0]}@8.8.8.8", test_cases=[case])

    async def respond(self, request):
        return httpx.Response(200, json={"echo": values, "accessToken": 123, "flagToken": True})

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", respond)
    out = await ApiExecutorPlugin().execute(context(data))
    first, second = out["results"][0]["assertions"]
    assert first["passed"] and "(number)" in first["message"]
    assert not second["passed"] and "(boolean)" in second["message"]
    assert first["actual"] == second["actual"] == "***"
    state = NodeExecutionState(node_id="r", node_type="human_review", label="review", output=data)
    run = WorkflowRun(run_id="1", workflow_id="w", workflow_name="w", created_at="",
                      node_states={"r": state}, context={"r": data})
    assert "SENTINEL" not in str((out, run.model_dump_json(), export_run_to_pytest(run)))


@pytest.mark.asyncio
async def test_malformed_cases_isolated(monkeypatch):
    async def respond(self, request):
        return httpx.Response(200, json={"code": 42})

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", respond)
    invalid = [{"headers": v} for v in [["bad"], {"X": 1}, {"X": "a\rb"}, {"X": "中"}]]
    invalid.append({"expected_status": "bad"})
    for case in invalid:
        with pytest.raises(ValueError, match="请求头|状态码"):
            ResumeReviewRequest(edited_data={"test_cases": [case]})
    cases = invalid + [{"assertions": 1}, {"assertions": [{"op": "bad"}]}, {}]
    out = await ApiExecutorPlugin().execute(context(dict(target_url="https://8.8.8.8", test_cases=cases)))
    assert out["passed"] == 1 and out["failed"] == len(cases) - 1
    for row in out["results"][-3:-1]:
        assert "无效的字段断言" in row["error"]
        assert "42" in row["response_evidence"]["body"]


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [None, "bad", ["bad", {}]])
async def test_malformed_generation(cases):
    ctx = context({})
    ctx.llm.chat_json = AsyncMock(return_value=({"test_cases": cases}, False))
    out = await AICaseGeneratorPlugin().execute(ctx)
    assert isinstance(out["test_cases"], list)
    assert all(isinstance(c, dict) for c in out["test_cases"])


@pytest.mark.asyncio
async def test_approve_masked_cases(tmp_path, monkeypatch):
    from app.plugins.builtin import HumanReviewPlugin
    from app.plugins.base import PauseForReviewSignal

    db = Database(tmp_path / "review.db")
    runner = DAGRunner(db=db, registry=build_default_registry(), event_bus=EventBus())
    wf = WorkflowDefinition(id="wf", name="review", nodes=[
        WorkflowNode(id="r", type="human_review", label="review"),
        WorkflowNode(id="e", type="api_executor", label="execute")],
        edges=[WorkflowEdge(id="edge", source="r", target="e")])

    async def pause(self, ctx):
        cases = [dict(id=i, method="POST", path="/" + i, headers={"Authorization": "Bearer SENTINEL" + i},
                      payload={"nested": [{"password": "SENTINEL" + i}]}) for i in "abc"]
        raise PauseForReviewSignal(review_payload=dict(target_url="https://8.8.8.8", test_cases=cases),
                                   message="review")

    seen = {}

    async def respond(self, request):
        seen[request.url.path] = (request.headers.get("Authorization"), json.loads(request.content))
        return httpx.Response(200, json={})

    monkeypatch.setattr(HumanReviewPlugin, "execute", pause)
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", respond)
    run = await runner.start_run(wf, LLMConfig(mock_mode=True))
    await runner.wait_for_run(run.run_id)
    edits = run.node_states["r"].model_dump()["output"]
    assert "SENTINEL" not in str(edits)
    a, b, c = edits["test_cases"]
    assert a["headers"]["Authorization"] == "***"
    b["headers"]["Authorization"] = "Bearer SENTINELnew"
    b["payload"]["nested"][0]["password"] = "SENTINELnew"
    del c["headers"]["Authorization"]
    del c["payload"]["nested"][0]["password"]
    edits["test_cases"].reverse()
    await runner.resume_run(run.run_id, True, ResumeReviewRequest(edited_data=edits).edited_data,
                            comment="api key=SENTINEL")
    await runner.wait_for_run(run.run_id)
    assert seen == {"/a": ("Bearer SENTINELa", {"nested": [{"password": "SENTINELa"}]}),
                    "/b": ("Bearer SENTINELnew", {"nested": [{"password": "SENTINELnew"}]}),
                    "/c": (None, {"nested": [{}]})}
    assert "SENTINEL" not in run.model_dump_json()
    assert "SENTINEL" not in str(db.get_run(run.run_id).context)


def test_default_threshold_migration(tmp_path):
    from app.templates import default_qa_workflow

    db = Database(tmp_path / "legacy.db")
    workflow = default_qa_workflow()
    gate = next(n for n in workflow.nodes if n.type == "ai_bug_triage")
    gate.config.update(pass_rate_threshold=95, keep=True)
    db.save_workflow(workflow)
    db.migrate_default_ui_assertion()
    saved = db.get_workflow(workflow.id)
    assert next(n.config for n in saved.nodes if n.id == gate.id) == {"keep": True}
