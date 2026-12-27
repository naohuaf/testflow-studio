import asyncio
import json
import runpy

import httpx
import pytest
import pytest_asyncio
import yaml

from app import main
from app.db import Database
from app.engine.dag import DAGRunner
from app.engine.events import EventBus
from app.models import LLMConfig
from app.plugins.builtin import PlaywrightUIExecutorPlugin
from app.templates import default_qa_workflow

pytestmark = pytest.mark.asyncio


@pytest_asyncio.fixture
async def client(tmp_path, monkeypatch):
    db = Database(tmp_path / "runs.db")
    bus = EventBus()
    monkeypatch.setattr(main, "db", db)
    monkeypatch.setattr(main, "event_bus", bus)
    monkeypatch.setattr(main, "runner", DAGRunner(db, main.registry, bus))
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=main.app), base_url="http://test/api/"
    ) as api:
        yield api


async def test_api(client):
    for origin in ("http://localhost:5173", "http://127.0.0.1:5173", "https://other.example"):
        response = await client.get("health", headers={"Origin": origin})
        assert response.json() == {"status": "ok"}
        assert response.headers.get("access-control-allow-origin") == (
            origin if origin.endswith(":5173") else None
        )
    assert "human_review" in {p["type"] for p in (await client.get("plugins")).json()}
    for path in ("workflows/x", "workflows/x/export/yaml", "runs/x",
                 "runs/x/export/pytest", "runs/x/stream"):
        assert (await client.get(path)).status_code == 404
    for path in ("workflows/x/run", "runs/x/resume"):
        assert (await client.post(path, json={})).status_code == 404
    assert not main.event_bus._subscribers

    wf = default_qa_workflow().model_dump()
    for name in ("initial", "updated"):
        wf["name"] = name
        assert (await client.put("workflows/x", json=wf)).json()["id"] == "x"
        assert (await client.get("workflows/x")).json()["name"] == name
    assert len((await client.get("workflows")).json()) == 1


@pytest.mark.parametrize("ids,edges,reason", [
    ([], [], "Empty"),
    (["a", "a"], [], "Duplicate"),
    (["a"], [("a", "a")], "Cycle"),
    (["a"], [("missing", "a")], "unknown"),
    (["a"], [("a", "missing")], "unknown"),
])
async def test_invalid_graph(client, ids, edges, reason):
    wf = dict(id="x", name="x", nodes=[
        dict(id=i, type="requirement_input", label=i) for i in ids
    ], edges=[dict(id="e", source=a, target=b) for a, b in edges])
    await client.put("workflows/x", json=wf)
    response = await client.post("workflows/x/run", json={})
    assert response.status_code == 400 and reason in response.text
    assert not main.db.list_runs()


async def test_review_stream_and_exports(client, tmp_path):
    weird = "中文 😀 ' \" \\\nnext"
    case = dict(title=weird, path="/" + weird, enabled=True, payload={weird: [False, None, weird]})
    wf = default_qa_workflow()
    wf.nodes = wf.nodes[:4]
    wf.edges = wf.edges[:4]
    wf.nodes[0].config.update(target_url=weird, example=case)
    wf.nodes[1].config["probe_live_url"] = False
    await client.put("workflows/x", json=wf.model_dump())
    doc = yaml.safe_load((await client.get("workflows/x/export/yaml")).text)
    assert doc["spec"]["nodes"][0]["config"]["example"] == case

    key = "SENTINEL-never-serialize"
    invalid = await client.post("workflows/x/run", json={"llm_config": {"api_key": [key]}})
    assert invalid.status_code == 422 and key not in invalid.text
    start = await client.post("workflows/x/run", json={"llm_config": dict(api_key=key, mock_mode=True)})
    assert key not in start.text
    rid = start.json()["run_id"]
    path = "runs/" + rid
    assert (await main.runner.wait_for_run(rid)).status == "paused"
    stream = await main.stream_run_events(rid)
    snapshot = await anext(stream.body_iterator)
    assert key not in snapshot and json.loads(snapshot[6:])["payload"]["status"] == "paused"
    await stream.body_iterator.aclose()
    assert not main.event_bus._subscribers

    body = {"edited_data": {"test_cases": [case, {"enabled": False}]}}
    first, second = await asyncio.gather(*(client.post(path + "/resume", json=body) for _ in range(2)))
    assert sorted([first.status_code, second.status_code]) == [200, 400]
    assert (await main.runner.wait_for_run(rid)).status == "success"
    assert (await client.post(path + "/resume", json={})).status_code == 400
    export = await client.get(path + "/export/pytest")
    events = await client.get(path + "/stream")
    assert "run_finished" in events.text and not main.event_bus._subscribers
    for response in (first, second, events, export, await client.get(path), await client.get("runs")):
        assert key not in response.text
    with main.db._connect() as conn:
        assert key not in conn.execute("SELECT payload FROM runs").fetchone()[0]
    script = tmp_path / "cases.py"
    script.write_text(export.text, encoding="utf-8")
    module = runpy.run_path(str(script))
    assert module["TEST_CASES"] == [case]
    assert module["BASE_URL"] == weird


async def test_failure_propagation(client):
    wf = default_qa_workflow()
    wf.nodes[1].type = "missing"
    wf.edges = [edge for edge in wf.edges if edge.target != "node_ui"]
    wf.nodes[5].type = "requirement_input"
    run = await main.runner.start_run(wf, LLMConfig(mock_mode=True))
    await main.runner.wait_for_run(run.run_id)
    assert run.status == "failed"
    assert run.node_states["node_scan"].status == "failed"
    assert run.node_states["node_ai_gen"].status == "skipped"
    assert run.node_states["node_triage"].status == "skipped"
    assert run.node_states["node_ui"].status == "success"


async def test_default_demo(client, monkeypatch):
    async def respond(self, request):
        assert request.url.host == "restful-booker.herokuapp.com"
        if request.url.path == "/auth":
            assert json.loads(request.content)["password"] == "demo-test-only"
            return httpx.Response(200, json={"token": "mock-session"})
        if request.url.path == "/booking":
            return httpx.Response(200, json={"bookingid": 42, "booking": json.loads(request.content)})
        if request.url.path == "/booking/42":
            if request.method in ("PUT", "DELETE"):
                assert request.headers["Cookie"] == "token=mock-session"
            return httpx.Response(201 if request.method == "DELETE" else 200,
                                  json={"firstname": "Mei", "totalprice": 123})
        return httpx.Response(200, json={})

    saved = await client.post("api-executor/credential",
                              json=dict(base_url="https://restful-booker.herokuapp.com", password="demo-test-only"))
    assert saved.status_code == 200

    async def fake_ui(self, ctx):
        return {"ui_passed": True}

    def resolve(*args, **kwargs):
        return [(2, 1, 6, "", ("8.8.8.8", 0))]

    monkeypatch.setattr("socket.getaddrinfo", resolve)
    monkeypatch.setattr("app.targets._cache", {})
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", respond)
    monkeypatch.setattr(PlaywrightUIExecutorPlugin, "execute", fake_ui)
    run = await main.runner.start_run(default_qa_workflow(), LLMConfig(mock_mode=True))
    assert (await main.runner.wait_for_run(run.run_id)).status == "paused"
    assert run.context["node_ai_gen"]["mode"] == "builtin"
    await main.runner.resume_run(run.run_id, True)
    assert (await main.runner.wait_for_run(run.run_id)).status == "success"
    assert run.context["node_exec"]["passed"] == 5
    assert run.context["node_exec"]["failed"] == 0


def store_run(rid, day, outputs, workflow="x", finished=True):
    from app.models import WorkflowRun, NodeExecutionState

    states = {name: NodeExecutionState(
        node_id=name, node_type=name, label=name, output=data, status=status,
        duration_ms=13,
    ) for name, status, data in outputs}
    return main.db.save_run(WorkflowRun(
        run_id=rid, workflow_id=workflow, workflow_name=workflow,
        created_at=f"2026-01-{day:02d}T00:00:00+00:00",
        finished_at=f"2026-01-{day:02d}T00:00:01.250+00:00" if finished else None,
        status="success" if finished else "paused", node_states=states,
    ))


async def test_reports_and_drafts(client):
    for suffix in ("report", "defect-drafts", "export/cases.xlsx"):
        assert (await client.get("runs/unknown/" + suffix)).status_code == 404
    store_run("old", 1, [("a", "success", {"test_cases": [None, {"status": "passed"}]})])
    store_run("different", 2, [], workflow="y")
    store_run("waiting", 3, [("human_review", "paused_for_review", {"test_cases": [{"title": "draft"}]})],
              finished=False)
    paused = (await client.get("runs/waiting/report")).json()
    assert paused["duration_ms"] is None and paused["nodes"]["paused"] == 1
    assert paused["cases"] == dict(total=0, passed=0, failed=0, pass_rate=None)
    assert (await client.get("runs/old/report")).json()["previous"] is None
    assert (await client.get("runs/old/defect-drafts")).json() == []
    store_run("now", 4, [
        ("human_review", "success", {"test_cases": [dict(id="t", steps=["click"], priority="P1")]}),
        ("api", "success", {"results": [None, {}, {"passed": True}, dict(
            id="t", title="broken", passed=False, actual_status=503, duration_ms=0, expected_status=200)]}),
        ("ui", "failed", None), ("end", "skipped", None),
    ])
    store_run("future", 5, [])
    report = (await client.get("runs/now/report")).json()
    assert report["duration_ms"] == 1250
    assert report["nodes"] == dict(total=4, success=2, failed=1, skipped=1, paused=0, running=0, pending=0)
    assert report["node_details"][1]["duration_ms"] == 13
    assert report["cases"] == dict(total=2, passed=1, failed=1, pass_rate=50.0)
    assert report["previous"] == dict(run_id="old", pass_rate=100.0, pass_rate_delta=-50.0)
    drafts = (await client.get("runs/now/defect-drafts")).json()
    assert len(drafts) == 2 and drafts[0]["priority"] == "P1"
    description = drafts[0]["description_jira"]
    for heading in ("前置条件", "复现步骤", "预期结果", "实际结果", "环境与证据"):
        assert "h3. " + heading in description
    assert all(term in description for term in ("now", "api", "503", "duration_ms=0", "click"))


async def test_excel_roundtrip(client):
    from io import BytesIO
    from openpyxl import load_workbook

    case = dict(id="007", title="=1+1", category="功能", priority="P2", preconditions="登录",
                steps="一\n二", expected="成功", method="GET", path="/x", expected_status=204, enabled=False)
    store_run("r", 1, [
        ("human_review", "success", {"test_cases": [case]}),
        ("generator", "success", {"test_cases": [{"title": "stale"}]}),
    ])
    response = await client.get("runs/r/export/cases.xlsx")
    assert "attachment" in response.headers["content-disposition"]
    sheet = load_workbook(BytesIO(response.content))["用例"]
    assert [cell.value for cell in sheet[1]] == "用例ID 标题 类型/方法 优先级 前置条件 步骤 预期结果 接口方法 接口路径 期望状态码 启用".split()
    assert sheet["B2"].data_type == "s"
    imported = await client.post("cases/import", files={"file": ("cases.xlsx", response.content)})
    assert imported.json() == {"count": 1, "cases": [case]}


async def test_csv(client):
    csv = '\ufeffCase ID,Title,HTTP Method,Expected Status Code,Enabled\n001,"a,b",GET,201,否'
    response = await client.post("cases/import", files={"file": ("cases.csv", csv.encode())})
    case = response.json()["cases"][0]
    assert case["id"] == "001" and case["title"] == "a,b"
    assert case["method"] == "GET" and case["expected_status"] == 201 and not case["enabled"]


@pytest.mark.parametrize("name,data", [
    ("bad.xlsx", b"invalid"), ("bad.csv", b"unknown"), ("bad.csv", b"title\n\xff"),
    ("bad.xls", b"title"), ("big.csv", b"title\n" + b"x\n" * 2001),
    ("large.csv", b"x" * (5 * 1024 * 1024 + 1)),
], ids=["xlsx", "headers", "encoding", "extension", "rows", "size"])
async def test_import_errors(client, name, data):
    response = await client.post("cases/import", files={"file": (name, data)})
    assert response.status_code == 400 and response.json()["detail"]


async def test_targets(monkeypatch):
    from app.targets import check_target, guarded_client

    monkeypatch.delenv("TESTFLOW_ALLOW_PRIVATE_TARGETS", raising=False)
    for url in ("file:///etc", "http://127.1", "http://[::ffff:127.0.0.1]", "http://10.1.2.3"):
        with pytest.raises(ValueError):
            await check_target(httpx.URL(url))

    async def redirect(self, request):
        assert request.url.host == "8.8.8.8"
        return httpx.Response(302, headers={"location": "http://127.0.0.1"})

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", redirect)
    async with guarded_client(1, follow_redirects=True) as api:
        with pytest.raises(ValueError, match="Non-public"):
            await api.get("https://8.8.8.8")
    monkeypatch.setenv("TESTFLOW_ALLOW_PRIVATE_TARGETS", "1")
    await check_target(httpx.URL("http://127.0.0.1"))
    with pytest.raises(ValueError, match="Metadata"):
        await check_target(httpx.URL("http://169.254.169.254"))


async def test_plugin_secret(client, monkeypatch, caplog):
    secret = "fake-SENTINEL-credential"

    async def fail(ctx):
        await ctx.log(ctx.llm.api_key)
        raise RuntimeError(ctx.llm.api_key)

    wf = default_qa_workflow()
    monkeypatch.setattr(main.registry.get(wf.nodes[0].type), "execute", fail)
    run = await main.runner.start_run(wf, LLMConfig(mock_mode=True, api_key=secret))
    await main.runner.wait_for_run(run.run_id)
    assert run.status == "failed"
    assert secret not in (await client.get(f"runs/{run.run_id}/stream")).text + caplog.text
    assert secret not in main.db.db_path.read_bytes().decode(errors="ignore")


async def test_review_waits_for_sibling_and_rejects_stale_resume(client, monkeypatch):
    wf = default_qa_workflow()
    wf.nodes = wf.nodes[:4]
    wf.nodes[1].config["probe_live_url"] = False
    wf.edges = wf.edges[:4]
    sibling = wf.nodes[0].model_copy(update={"id": "sibling", "type": "ui_playwright_executor"})
    wf.nodes.append(sibling)
    review = wf.nodes[3].id
    for edge in list(wf.edges):
        if edge.target == review:
            wf.edges.append(edge.model_copy(update={"id": edge.id + "_copy", "target": sibling.id}))
    started, release = asyncio.Event(), asyncio.Event()

    async def slow(ctx):
        started.set()
        await release.wait()
        return {"ui_passed": True}

    monkeypatch.setattr(main.registry.get(sibling.type), "execute", slow)
    run = await main.runner.start_run(wf, LLMConfig(mock_mode=True))
    await asyncio.wait_for(started.wait(), 2)
    path = f"runs/{run.run_id}/resume"
    assert run.node_states[review].status == "paused_for_review"
    assert (await client.post(path, json={})).status_code == 400
    release.set()
    await main.runner.wait_for_run(run.run_id)
    stale = DAGRunner(main.db, main.registry, EventBus())
    stale._active_runs[run.run_id] = (wf, main.db.get_run(run.run_id))
    assert (await client.post(path, json={"approved": False})).status_code == 200
    with pytest.raises(ValueError, match="already resolved"):
        await stale.resume_run(run.run_id, True)
    assert main.db.get_run(run.run_id).status == "failed"
    assert (await client.post(path, json={})).status_code == 400


async def test_nested_key_and_credential_url(client):
    secret = "fake-key-sentinel"
    wf = default_qa_workflow().model_dump()
    wf["nodes"][0]["config"]["llm"] = {"api_key": secret}
    saved = await client.put("workflows/x", json=wf)
    assert saved.status_code == 200 and secret not in saved.text
    assert secret not in (await client.get("workflows/x/export/yaml")).text
    bad = await client.post("workflows/x/run", json={"llm_config": dict(
        api_key=secret, base_url="https://example.invalid/" + secret, mock_mode=True)})
    assert bad.status_code == 400 and secret not in bad.text
    assert secret.encode() not in main.db.db_path.read_bytes()


async def test_mixed_results(client):
    store_run("mixed", 1, [
        ("a", "success", {"results": [{"id": "1", "passed": True}]}),
        ("b", "success", {"test_cases": [{"id": "1", "passed": True}, {"id": "2", "passed": False}]}),
        ("c", "success", {"test_cases": "invalid", "results": [None, {"passed": "unknown"}]}),
    ])
    assert (await client.get("runs/mixed/report")).json()["cases"]["total"] == 2


async def test_resume_rejects_invalid_headers_without_echo(client):
    response = await client.post("runs/x/resume", json={"edited_data": {
        "test_cases": [{"headers": {"Authorization": "SENTINEL\r\ninvalid"}}]}})
    assert response.status_code == 422
    assert "请求头" in response.text and "SENTINEL" not in response.text
