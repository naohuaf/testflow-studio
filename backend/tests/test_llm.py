import json
from unittest.mock import AsyncMock

import httpx
import pytest

from app import functional, llm, main
from app.db import Database
from app.engine.dag import DAGRunner
from app.engine.events import EventBus
from app.models import LLMConfig, WorkflowDefinition, WorkflowEdge, WorkflowNode
from app.plugins.base import ExecutionContext

pytestmark = pytest.mark.asyncio
KEY = "sk-sentinel-private-752891"
CONFIG = {"api_key": KEY}


@pytest.fixture
def provider(monkeypatch):
    requests = []
    replies = []

    def respond(request):
        requests.append(request)
        reply = replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        if isinstance(reply, str):
            reply = httpx.Response(200, json={"choices": [{"message": {"content": reply}}]})
        return reply

    monkeypatch.setattr(llm, "guarded_client", lambda timeout: httpx.AsyncClient(
        transport=httpx.MockTransport(respond)))
    return replies, requests


def client():
    return llm.LLMClient(LLMConfig(**CONFIG))


@pytest.mark.parametrize("status,kind", [
    (401, "auth"), (402, "balance"), (404, "not_found"), (429, "rate_limit"), (500, "server"),
    (None, "timeout"), (None, "network"),
])
async def test_errors(provider, status, kind):
    replies, requests = provider
    if status:
        replies.append(httpx.Response(status, json={"error": {"message": "problem " + KEY + "x" * 300}}))
    else:
        replies.append(httpx.ReadTimeout(KEY) if kind == "timeout" else httpx.ConnectError(KEY))
    with pytest.raises(llm.LLMError) as caught:
        await client().chat_json("", "", {})
    error = caught.value
    assert (error.kind, error.status) == (kind, status)
    assert KEY not in str(error) and len(requests) == 1
    assert error.diagnosis_zh in str(error)
    if status:
        assert len(error.provider_message) == 200 and "problem" in str(error)


@pytest.mark.parametrize("prefix,suffix", [("~~~\n", "\n~~~"), ("说明", "结束 {}"), ("\x60\x60\x60json\n", "\n\x60\x60\x60")])
async def test_wrappers(provider, prefix, suffix):
    data = {"nested": {"string": 'a"}b'}}
    provider[0].append(prefix + json.dumps(data) + suffix)
    assert await client().chat_json("", "", {}) == (data, False)


@pytest.mark.parametrize("last,kind", [('{"ok":true}', None), ("still bad", "invalid_json"),
                                       ("[]", "invalid_structure")])
async def test_repair(provider, last, kind):
    replies, requests = provider
    replies.extend(["invalid " + "x" * 300, last])
    if kind:
        with pytest.raises(llm.LLMError) as caught:
            await client().chat_json("", "", {})
        assert caught.value.kind == kind and last in str(caught.value)
    else:
        assert await client().chat_json("", "", {}) == ({"ok": True}, False)
    assert len(requests) == 2 and b"invalid_json" in requests[1].content
    messages = json.loads(requests[1].content)["messages"]
    assert [m["role"] for m in messages] == ["system", "user", "assistant", "user"]
    assert messages[2]["content"] == "invalid " + "x" * 192
    assert "所需字段" not in messages[3]["content"]


@pytest.mark.parametrize("content", [json.dumps({"value": KEY}), "invalid " + KEY])
async def test_echo(provider, content):
    provider[0].append(content)
    with pytest.raises(llm.LLMError) as caught:
        await client().chat_json("", "", {})
    assert len(provider[1]) == 1
    assert caught.value.kind == "credential_echo" and KEY not in str(caught.value)


@pytest.mark.parametrize("recover", [True, False])
async def test_case_validation(provider, recover):
    good = dict(id="A", title="check", method=" get ", path=" / ", expected_status="200", priority=" p0 ")
    bad = [None, {}, dict(good, path="https://example.org")]
    provider[0].extend(json.dumps({"test_cases": rows}) for rows in [bad, bad + ([good] if recover else [])])
    ctx = ExecutionContext("run", "gen", {}, {}, {}, client(), AsyncMock())
    generate = main.registry.get("ai_case_generator").execute
    if recover:
        result = await generate(ctx)
        assert [row["id"] for row in result["test_cases"]] == ["A"]
        row = result["test_cases"][0]
        assert (row["method"], row["path"], row["expected_status"], row["priority"]) == ("GET", "/", 200, "P0")
        assert result["mode"] == "live"
    else:
        with pytest.raises(llm.LLMError, match="invalid_structure"):
            await generate(ctx)
    assert "丢弃 6" in str(ctx.log.await_args_list) and len(provider[1]) == 2


async def test_functional_partial(provider):
    good = functional.mock_cases("酒店")[0].model_dump()
    provider[0].extend(['{"cases":[]}', json.dumps({"cases": [None, good]})])
    session, cases = await functional.generate(functional.CreateSession(requirement_text="酒店", llm_config=CONFIG))
    assert not session.used_mock and len(cases) == 1 and cases[0].title == good["title"]


async def test_connection_api(provider):
    replies, requests = provider
    replies.extend([httpx.Response(200, json={"data": [{"id": "deepseek-flash"}]}),
                    httpx.Response(401, text=KEY)])
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://test") as api:
        for kind, status in [("ok", 200), ("auth", 401), ("mock", None)]:
            response = await api.post("/api/llm/test-connection", json={
                "llm_config": dict(CONFIG, mock_mode=kind == "mock")})
            data = response.json()
            assert KEY not in response.text and data["ok"] == (kind != "auth")
            assert data["kind"] == kind and data["status"] == status
            assert data["message_zh"] and data["latency_ms"] >= 0 and data["model"] == "deepseek-flash"
    assert len(requests) == 2 and requests[0].url.path == "/v1/models"


async def test_workflow_rerun(provider, tmp_path, monkeypatch):
    db = Database(tmp_path / "runs.sqlite")
    runner = DAGRunner(db, main.registry, EventBus())
    monkeypatch.setattr(main, "db", db)
    monkeypatch.setattr(main, "runner", runner)
    db.save_workflow(WorkflowDefinition(id="wf", name="test", nodes=[
        WorkflowNode(id="gen", type="ai_case_generator", label="生成"),
        WorkflowNode(id="gate", type="ai_bug_triage", label="归因")],
        edges=[WorkflowEdge(id="a", source="gen", target="gate")]))
    provider[0].append(httpx.Response(402, text=KEY))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://test") as api:
        for force in (False, True):
            response = await api.post("/api/workflows/wf/run", json={"llm_config": CONFIG, "force_mock_llm": force})
            done = await runner.wait_for_run(response.json()["run_id"])
            assert KEY not in response.text + done.model_dump_json()
            node = done.node_states["gen"]
            if force:
                assert node.status == "success" and node.output["mode"] == "mock" and node.output["test_cases"]
            else:
                assert node.status == "failed" and "balance" in node.error and "402" in node.error
                assert node.error in done.context["gate"]["gate_reason"] and node.error in str(node.logs)
    assert len(provider[1]) == 1


async def test_live_without_credentials(provider, monkeypatch):
    monkeypatch.delenv("DEEPSEEK_API_KEY", raising=False)
    live = llm.LLMClient(LLMConfig())
    with pytest.raises(llm.LLMError, match="auth"):
        await live.chat_json("", "", {})
    with pytest.raises(llm.LLMError, match="auth"):
        await live.test_connection()
    assert not provider[1]


@pytest.mark.parametrize("prefix", ["使用 {{password}} 和 {", "示例 {}\n```json\n"])
async def test_leading_braces(prefix):
    assert client()._extract_json(prefix + '{"ok":true}\n```') == {"ok": True}


async def test_connection_private_target(monkeypatch):
    monkeypatch.delenv("TESTFLOW_ALLOW_PRIVATE_TARGETS", raising=False)
    send = AsyncMock()
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", send)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://test") as api:
        response = await api.post("/api/llm/test-connection", json={
            "llm_config": dict(CONFIG, base_url="http://127.0.0.1/v1")})
    assert response.json()["kind"] == "network"
    send.assert_not_called()


async def test_connection_missing_model(provider):
    provider[0].append(httpx.Response(200, json={"data": [{"id": "other"}]}))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://test") as api:
        response = await api.post("/api/llm/test-connection", json={
            "llm_config": dict(CONFIG, model=" missing-model " + KEY)})
    data = response.json()
    assert not data["ok"] and data["kind"] == "not_found" and data["status"] is None
    assert "missing-model" in data["message_zh"] and KEY not in response.text


@pytest.mark.parametrize("reply,kind", [(httpx.Response(401), "auth"), ("invalid " + KEY, "credential_echo")])
async def test_functional_error(provider, reply, kind):
    provider[0].append(reply)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://test") as api:
        response = await api.post("/api/functional/sessions", json={
            "requirement_text": "酒店", "llm_config": CONFIG})
    assert response.status_code == 502 and kind in response.json()["detail"]
    assert KEY not in response.text


async def test_triage_logs_diagnosis(provider):
    provider[0].append(httpx.Response(402, text=KEY))
    failed = dict(id="A", title="check", method="GET", url="/", expected_status=200, actual_status=500)
    ctx = ExecutionContext("run", "gate", {}, {}, {"api": {"results": [failed]}}, client(), AsyncMock())
    result = await main.registry.get("ai_bug_triage").execute(ctx)
    assert result["gate_status"] == "BLOCK" and result["bug_reports"]
    logs = str(ctx.log.await_args_list)
    assert llm.DIAGNOSIS["balance"] in logs and KEY not in logs


@pytest.mark.parametrize("old", ["deepseek-chat", "deepseek-reasoner"])
@pytest.mark.parametrize("status,ids,kind", [
    (200, ["deepseek-flash"], "ok"), (200, ["other"], "not_found"), (404, [], "not_found"),
])
async def test_retired_model_connection(provider, old, status, ids, kind):
    provider[0].append(httpx.Response(status, json={"data": [{"id": name} for name in ids]}))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://test") as api:
        response = await api.post("/api/llm/test-connection", json={"llm_config": dict(CONFIG, model=old)})
    data = response.json()
    assert data["kind"] == kind and data["ok"] == (kind == "ok")
    assert data["model_migrated_from"] == old and data["model"] == "deepseek-flash"
    assert old in data["message_zh"] and "deepseek-flash" in data["message_zh"]


@pytest.mark.parametrize("config,expected", [
    ({"model": " "}, "deepseek-flash"),
    ({"model": "deepseek-v4-pro"}, "deepseek-v4-pro"),
    ({"model": "deepseek-v4-flash"}, "deepseek-v4-flash"),
    ({"model": "deepseek-chat", "provider": "openai"}, "deepseek-flash"),
    ({"model": "deepseek-chat", "base_url": "https://api.deepseek.com.example/v1"}, "deepseek-chat"),
    ({"model": "deepseek-chat", "base_url": "https://example.org", "provider": "openai"}, "deepseek-chat"),
    ({"model": "deepseek-reasoner", "base_url": "https://example.org", "provider": "deepseek"}, "deepseek-reasoner"),
])
async def test_chat_model_selection(provider, config, expected):
    replies, requests = provider
    replies.append('{"ok": true}')
    live = llm.LLMClient(LLMConfig(**CONFIG, **config))
    await live.chat_json("system", "prompt", {})
    assert json.loads(requests[0].content)["model"] == expected
    if expected == config["model"]:
        assert live.model_migrated_from is None


async def test_retired_case_variant_and_whitespace_base(provider):
    live = llm.LLMClient(LLMConfig(**CONFIG, model=" DeepSeek-Chat ", base_url=" https://api.deepseek.com/v1 "))
    assert live.model == "deepseek-flash" and live.model_migrated_from == "DeepSeek-Chat"
    assert live.base_url == "https://api.deepseek.com/v1"


async def test_retired_unmapped_not_found_suggests_flash(provider):
    provider[0].append(httpx.Response(200, json={"data": [{"id": "other"}]}))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://test") as api:
        response = await api.post("/api/llm/test-connection", json={
            "llm_config": dict(CONFIG, model="deepseek-chat", base_url="https://example.org/v1")})
    data = response.json()
    assert not data["ok"] and data["model"] == "deepseek-chat" and data["model_migrated_from"] is None
    assert "deepseek-flash" in data["message_zh"] and "下线" in data["message_zh"]
