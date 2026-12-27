import asyncio
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
import subprocess
import sys
from threading import Thread
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from app import main, vault, workbench
from app.api_evidence import mask, public_output
from app.api_scenarios import origin, interpolate, ScenarioError
from app.db import Database
from app.exporters import export_run_to_pytest, export_workflow_to_yaml
from app.models import NodeExecutionState, ResumeReviewRequest, WorkflowRun, strip_api_keys
from app.plugins.base import ExecutionContext
from app.plugins.builtin import ApiExecutorPlugin, AIBugTriagePlugin, AICaseGeneratorPlugin
from app.templates import booker_cases, default_qa_workflow, BOOKER_URL

BASE = "https://8.8.8.8"
OTHER = "https://1.1.1.1"
KEY = "vault-sentinel-75391"
TOKEN = "session-sentinel-10982"
RULE = dict(var="id", source="json", path="rows[0].id")


def context(data, **config):
    return ExecutionContext("run", "node", config, {}, {"input": data}, Mock(model="mock"), AsyncMock())


def review(cases, **config):
    return context(dict(target_url=BASE, test_cases=cases), **config)


def history(cases, out):
    nodes = {}
    for kind, output in [("human_review", dict(test_cases=cases, target_url=BASE)), ("api_executor", out)]:
        nodes[kind] = NodeExecutionState(node_id=kind, node_type=kind, label=kind, output=output)
    return WorkflowRun(run_id="demo", workflow_id="wf", workflow_name="test", created_at="",
                       node_states=nodes, context={k: n.output for k, n in nodes.items()})


@pytest.fixture
def traffic(monkeypatch):
    calls = []
    replies = []

    async def respond(self, request):
        calls.append(request)
        return replies.pop(0)

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", respond)
    return calls, replies


@pytest.mark.parametrize("bad", [dict(scenario=1), dict(extract=None), dict(extract=[RULE, RULE]),
    *[dict(extract=[dict(RULE, **change)]) for change in [
        dict(var="1x"), dict(var="password"), dict(source="cookie"), dict(path="a."),
        dict(source="header", path="bad key")]],
    dict(extract=[dict(RULE, var=f"x{i}") for i in range(21)])])
def test_review_validation(bad):
    with pytest.raises(ValueError, match="场景|提取|变量"):
        ResumeReviewRequest(edited_data=dict(test_cases=[bad]))


@pytest.mark.asyncio
async def test_generation():
    ctx = context({})
    ctx.llm.chat_json = AsyncMock(return_value=(dict(test_cases=[
        dict(scenario=[], extract=[None, RULE, RULE, dict(RULE, var="password")])]), False))
    case, = (await AICaseGeneratorPlugin().execute(ctx))["test_cases"]
    assert case.get("scenario", "") == "" and case["extract"] == [RULE]


@pytest.mark.asyncio
async def test_parallel(monkeypatch):
    barrier = asyncio.Barrier(2)
    seen = []

    async def respond(self, request):
        path = request.url.path
        if path in ("/1", "/2"):
            await asyncio.wait_for(barrier.wait(), 2)
            i = int(path[1:])
            return httpx.Response(200, json={"rows": [{"id": i}], "flag": True},
                                  headers={"Set-Cookie": f"sid={i}; Path=/", "X-Token": f"secret-{i}"})
        seen.append((path, request.headers["Cookie"], request.headers["X-Test"], json.loads(request.content)))
        return httpx.Response(200)

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", respond)
    cases = [dict(scenario=str(i), path=f"/{i}", extract=[
        RULE, dict(var="flag", source="json", path="flag"), dict(var="auth", source="header", path="x-token")])
        for i in (1, 2)]
    cases += [dict(scenario=str(i), method="POST", path="/booking/{{ id }}", headers={"X-Test": "{{auth}}"},
                   payload=["{{id}}", "{{flag}}", "flag={{flag}}"]) for i in (2, 1)]
    out = await ApiExecutorPlugin().execute(review(cases, concurrency=2))
    assert out["passed"] == 4 and "secret-" not in str(out)
    assert [r["scenario"] for r in out["results"]] == ["1", "2", "2", "1"]
    assert sorted(seen) == [(f"/booking/{i}", f"sid={i}", f"secret-{i}", [i, True, "flag=true"]) for i in (1, 2)]


def test_objects():
    assert interpolate("{{obj}}", {"obj": {"id": 1}}, True) == {"id": 1}
    assert interpolate("v={{v}}", {"v": None}) == "v=null"
    with pytest.raises(ScenarioError, match="obj"):
        interpolate("value={{obj}}", {"obj": []})


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["/{{missing}}", "/{{missing", "/{{bad-name}}", "/{{password}}"])
async def test_preflight(traffic, path):
    calls, replies = traffic
    replies.append(httpx.Response(200))
    out = await ApiExecutorPlugin().execute(review([dict(id="login", scenario="a", path=path), {},
                                                    dict(scenario="a")]))
    first, other, skip = out["results"]
    assert len(calls) == 1 and other["passed"] and out["failed"] == 2 and out["skipped"] == 1
    assert first["error"] and skip["status"] == "skipped" and "login" in skip["error"]
    assert skip["duration_ms"] == 0 and skip["actual_status"] is None


@pytest.mark.asyncio
@pytest.mark.parametrize("body", ["{}", "oops", '{"rows":[{"id":null}]}', '{"rows":[{"id":""}]}'])
async def test_extract_failure(traffic, body):
    calls, replies = traffic
    replies.append(httpx.Response(200, text=body))
    out = await ApiExecutorPlugin().execute(review([dict(scenario="a", extract=[
        RULE, dict(var="h", source="header", path="X-Id")]), dict(scenario="a")]))
    error = out["results"][0]["error"]
    assert "变量提取失败：id ← json rows[0].id" in error and "h ← header X-Id" in error
    assert len(calls) == out["skipped"] == 1


@pytest.mark.asyncio
async def test_environment(traffic):
    calls, replies = traffic
    envs = [dict(name="one", base_url=BASE), dict(name="two", base_url=OTHER,
            headers={"X": "default", "Y": "keep"})]
    for name, url in [("two", OTHER), ("one", BASE)]:
        replies.append(httpx.Response(200))
        out = await ApiExecutorPlugin().execute(review([dict(headers={"x": "case"})],
                                                      environments=envs, active_environment=name))
        assert out["environment"]["base_url"] == url
        assert calls[-1].url.host == origin(url)[1] and calls[-1].headers["X"] == "case"
    assert calls[0].headers["Y"] == "keep"
    for change in [dict(name="none"), dict(name="one"), dict(base_url="ftp://demo"),
                   dict(base_url="https://a:b@example.org"), dict(headers={"X": "\n"}), dict(base_url=None)]:
        out = await ApiExecutorPlugin().execute(review([dict(scenario="a")]*2,
            environments=[envs[0], dict(envs[1], **change)], active_environment="two"))
        assert all("配置错误" in r["error"] for r in out["results"])
    assert len(calls) == 2


@pytest.mark.asyncio
async def test_vault_and_evidence(traffic, caplog):
    calls, replies = traffic
    path = "/api/api-executor/credential"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://test") as client:
        bad = await client.post(path, json=dict(base_url="https://a@b", password=KEY))
        assert bad.status_code == 422 and KEY not in bad.text
        saved = await client.post(path, json=dict(base_url=BASE + "/app", password=KEY))
        assert saved.json()["saved"] and KEY not in saved.text
        assert (await client.get(path + "/status", params=dict(base_url=BASE))).json()["saved"]
        assert not (await client.get(path + "/status", params=dict(base_url=OTHER))).json()["saved"]
        cases = [dict(id="login", scenario="s", method="POST", payload={"value": "{{password}}"},
                      extract=[dict(var="token", source="json", path="value")]),
                 dict(id="bad", scenario="s", path="/{{token}}/{{password}}", headers={"X": "{{token}}"}),
                 dict(id="skip", scenario="s")]
        replies.extend([httpx.Response(200, json=dict(value=TOKEN, echo=KEY)),
                        httpx.Response(400, text=TOKEN + KEY)])
        ctx = review(cases, environments=[dict(name="a", base_url=BASE, headers={"X-Key": "{{password}}"})],
                     active_environment="a")
        out = await ApiExecutorPlugin().execute(ctx)
        assert calls[0].headers["X-Key"] == json.loads(calls[0].content)["value"] == KEY
        assert calls[1].headers["X"] == TOKEN and calls[1].url.path == f"/{TOKEN}/{KEY}"
        run = history(cases, out)
        drafts = workbench.defect_drafts(run)
        assert len(drafts) == 1
        gate = context(out)
        gate.llm.chat_json = AsyncMock(side_effect=RuntimeError)
        await AIBugTriagePlugin().execute(gate)
        wf = default_qa_workflow()
        wf.nodes[4].config = ctx.config
        evidence = str((out, caplog.text, ctx.log.await_args_list, run.model_dump_json(), drafts,
                        export_run_to_pytest(run), export_workflow_to_yaml(wf), gate.llm.chat_json.await_args))
        assert KEY not in evidence and TOKEN not in evidence
        foreign = await ApiExecutorPlugin().execute(review([dict(path=OTHER + "/{{password}}")]))
        assert "保存" in foreign["results"][0]["error"] and len(calls) == 2
        assert not (await client.delete(path, params=dict(base_url=BASE))).json()["saved"]


@pytest.mark.asyncio
async def test_redirect(traffic):
    calls, replies = traffic
    vault.save(vault.api_sid(origin(BASE)), KEY, origin(BASE))
    headers = {"Cookie": "a=abc", "Authorization": "Bearer {{password}}", "X-Api-Key": "{{password}}",
               "Custom": "value={{password}}", "Keep": "ok"}
    replies.extend([httpx.Response(307, headers={"location": "/same"}),
                    httpx.Response(302, headers={"location": OTHER}),
                    httpx.Response(200)])
    out = await ApiExecutorPlugin().execute(review([dict(method="POST", headers=headers, payload={"x": 1})]))
    assert out["passed"] == 1
    assert calls[1].content == calls[0].content and calls[1].method == "POST"
    for name in headers.keys() - {"Keep"}:
        assert calls[1].headers[name] == calls[0].headers[name] and name not in calls[2].headers
    assert calls[2].headers["Keep"] == "ok" and calls[2].method == "GET" and not calls[2].content
    replies.append(httpx.Response(302, headers={"location": "http://127.0.0.1"}))
    blocked = await ApiExecutorPlugin().execute(review([{}]))
    assert blocked["failed"] == 1 and len(calls) == 4


@pytest.mark.asyncio
async def test_booker_missing_id(traffic):
    calls, replies = traffic
    vault.save(vault.api_sid(origin(BASE)), KEY, origin(BASE))
    replies.extend([httpx.Response(200, json={"token": TOKEN}),
                    httpx.Response(200, json={"booking": {"firstname": "Lin"}})])
    out = await ApiExecutorPlugin().execute(review(booker_cases()))
    assert len(calls) == 2 and out["skipped"] == 3 and "变量提取失败" in out["results"][1]["error"]
    assert TOKEN not in str(out)


@pytest.mark.parametrize("value", ["{{password}}", "Bearer {{token}}", "token={{token}}"])
def test_placeholder(value):
    data = {"X-Api-Key": value}
    assert mask(data) == strip_api_keys(data) == public_output(data) == data
    mixed = {"X-Api-Key": KEY + value}
    assert mask(mixed)["X-Api-Key"] == "***" and not strip_api_keys(mixed)["X-Api-Key"]


@pytest.mark.parametrize("custom", [False, True])
def test_migration(tmp_path, custom):
    db = Database(tmp_path / "legacy.db")
    wf = default_qa_workflow()
    wf.nodes[0].config["target_url"] = BASE if custom else "https://jsonplaceholder.typicode.com"
    wf.nodes[2].config.pop("builtin_scenario")
    wf.nodes[4].config.pop("environments")
    db.save_workflow(wf)
    db.migrate_default_ui_assertion()
    saved = db.get_workflow(wf.id)
    assert saved.nodes[0].config["target_url"] == (BASE if custom else BOOKER_URL)
    assert saved.nodes[2].config.get("builtin_scenario") == (None if custom else "restful-booker")


def test_query_placeholder():
    path = "/search?token={{ token }}&n=1"
    assert public_output({"test_cases": [{"path": path}]})["test_cases"][0]["path"] == path


def test_export_local_server(tmp_path):
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            seen.append((self.path, data, self.headers.get("Cookie"), self.headers.get("X-Common")))
            self.send_response(200)
            self.send_header("Set-Cookie", "sid=abc; Path=/")
            self.end_headers()
            self.wfile.write(b'{"rows":[{"id":42}]}')

    cases = [dict(scenario="s", method="POST", path="/login", payload={"password": "{{password}}"},
                  extract=[RULE]), dict(scenario="s", method="POST", path="/{{id}}", payload={"id": "{{id}}"},
                                        assertions=[dict(path=RULE["path"], op="equals", expected=42)])]
    out = dict(environment=dict(base_url=OTHER, headers={"X-Common": "ok"}))
    script = export_run_to_pytest(history(cases, out))
    assert KEY not in script and OTHER in script
    target = tmp_path / "test_export.py"
    target.write_text(script, encoding="utf-8")
    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            env = dict(os.environ, TESTFLOW_BASE_URL=f"http://127.0.0.1:{server.server_port}",
                       TESTFLOW_API_PASSWORD=KEY)
            result = subprocess.run([sys.executable, "-m", "pytest", "-q", target.name], env=env,
                                    cwd=tmp_path, capture_output=True, timeout=20, text=True)
            assert result.returncode == 0, result.stdout + result.stderr
        finally:
            server.shutdown()
            worker.join()
    assert seen == [("/login", {"password": KEY}, None, "ok"), ("/42", {"id": 42}, "sid=abc", "ok")]


@pytest.mark.asyncio
async def test_sensitive_numeric_and_short_echo(traffic):
    calls, replies = traffic
    replies.extend([httpx.Response(200, json={"data": 873621, "a": "zz"}),
                    httpx.Response(200, json={"echo": [873621, "prefixzz"]})])
    cases = [dict(scenario="s", extract=[dict(var="token", source="json", path="data"),
                                         dict(var="secret", source="json", path="a")]),
             dict(scenario="s", method="POST", payload=["{{token}}", "prefix{{secret}}"])]
    out = await ApiExecutorPlugin().execute(review(cases))
    assert json.loads(calls[1].content) == [873621, "prefixzz"]
    assert out["passed"] == 2 and "873621" not in str(out) and "zz" not in str(out)


def test_export_failures(monkeypatch):
    namespace = {}
    exec(export_run_to_pytest(history([], {})), namespace)
    sent = []

    def reply(self, **kwargs):
        sent.append(kwargs)
        return httpx.Response(200, json={})

    monkeypatch.setattr(httpx.Client, "request", reply)
    monkeypatch.delenv("TESTFLOW_API_PASSWORD", raising=False)
    for case, reason in [(dict(path="/{{password}}"), "TESTFLOW_API_PASSWORD"),
                         (dict(path="/{{unknown}}"), "unknown"), (dict(extract=[RULE]), "变量提取失败")]:
        with pytest.raises(pytest.fail.Exception, match=reason):
            namespace["test_api_case"]([(0, case), (1, {})])
    assert len(sent) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("code", [307, 308])
async def test_private_redirect(traffic, code):
    calls, replies = traffic
    vault.save(vault.api_sid(origin(BASE)), KEY, origin(BASE))
    replies.append(httpx.Response(code, headers={"location": OTHER}))
    case = dict(method="POST", path="/auth", payload={"data": ["{{password}}"]})
    out = await ApiExecutorPlugin().execute(review([case]))
    assert len(calls) == 1 and KEY in calls[0].content.decode()
    assert "跨域重定向" in out["results"][0]["error"] and KEY not in str(out)


@pytest.mark.asyncio
async def test_bad_auth_is_private(traffic):
    cases = [dict(id="bad", headers={"Authorization": "Bearer LITERAL75391{{unclosed"})]
    out = await ApiExecutorPlugin().execute(review(cases))
    run = history(cases, out)
    gate = context(out)
    gate.llm.chat_json = AsyncMock(side_effect=RuntimeError)
    await AIBugTriagePlugin().execute(gate)
    drafts = workbench.defect_drafts(run)
    assert drafts and gate.llm.chat_json.called and not traffic[0]
    assert "格式非法" in out["results"][0]["error"]
    assert "LITERAL75391" not in str((out, run.model_dump_json(), drafts, gate.llm.chat_json.await_args))


@pytest.mark.parametrize("text", ["token={{a}}", "Authorization: Bearer {{a}}", "/api?token={{ a }}&x=1"])
def test_literal_suffix(text):
    from app.api_evidence import mask_text
    assert mask_text(text) == text
    mixed = mask_text(text.replace("}}", "}}REAL"))
    assert "***" in mixed and "REAL" not in mixed


@pytest.mark.asyncio
@pytest.mark.parametrize("header,value", [("Authorization", "Bearer " + TOKEN),
                                          ("Set-Cookie", "sid=" + TOKEN + "; Path=/")])
async def test_header_subtokens(traffic, header, value):
    traffic[1].append(httpx.Response(200, headers={header: value}, json={"echo": TOKEN}))
    case = dict(extract=[dict(source="header", path=header, var="session")])
    out = await ApiExecutorPlugin().execute(review([case]))
    assert out["passed"] and TOKEN not in str(out) and "***" in out["results"][0]["response_snippet"]


@pytest.mark.asyncio
@pytest.mark.parametrize("env", [True, False])
async def test_template_base(traffic, env):
    url = BASE + ("/{{x}}" if env else "?x={{x}}")
    ctx = (review([{}], environments=[dict(name="dev", base_url=url)], active_environment="dev")
           if env else context(dict(target_url=url, test_cases=[{}])))
    out = await ApiExecutorPlugin().execute(ctx)
    assert not traffic[0] and "配置错误" in out["results"][0]["error"]


def test_export_runtime_credentials(monkeypatch):
    cases = [dict(scenario="a", extract=[dict(var="session", path="data", source="json")]),
             dict(scenario="a", headers={"Authorization": "Bearer {{session}}", "X": "{{session}}"},
                  assertions=[dict(path="echo", op="equals", expected="other")])]
    run = history(cases, {})
    run.node_states["generated"] = NodeExecutionState(node_id="gen", node_type="ai_case_generator",
                                                      label="gen", output=dict(test_cases=[{}]))
    ns = {}
    exec(export_run_to_pytest(run), ns)
    calls = []
    replies = [httpx.Response(200, json={"data": TOKEN}), httpx.Response(307, headers={"location": OTHER}),
               httpx.Response(200, json={"echo": TOKEN})]

    def send(client, request):
        calls.append(request)
        return replies.pop(0)

    ns["send"] = send
    with pytest.raises(pytest.fail.Exception) as exc:
        ns["test_api_case"](ns["groups"](ns["TEST_CASES"])[0])
    assert calls[1]["headers"]["X"] == TOKEN and "X" not in calls[2]["headers"]
    assert TOKEN not in str(exc.value) and "***" in str(exc.value)
    monkeypatch.setenv("TESTFLOW_API_PASSWORD", KEY)
    replies.append(httpx.Response(307, headers={"location": OTHER}))
    with pytest.raises(pytest.fail.Exception, match="跨域重定向"):
        ns["test_api_case"](dict(method="POST", payload={"x": "{{password}}"}))
    for rules in (None, 42):
        with pytest.raises(pytest.fail.Exception, match="提取"):
            ns["test_api_case"](dict(extract=rules))
    assert len(calls) == 4


@pytest.mark.parametrize("change", ["environment", "node", "path", "generator"])
def test_preserve_custom_pipeline(tmp_path, change):
    db = Database(tmp_path / "custom.db")
    wf = default_qa_workflow()
    wf.nodes[0].config["target_url"] = "https://jsonplaceholder.typicode.com/" + ("api" if change == "path" else "")
    if change != "generator":
        wf.nodes[2].config.pop("builtin_scenario")
    if change != "environment":
        wf.nodes[4].config.pop("environments")
    if change == "node":
        wf.nodes[-1].id = "custom"
    db.save_workflow(wf)
    db.migrate_default_ui_assertion()
    assert db.get_workflow(wf.id).nodes == wf.nodes


@pytest.mark.asyncio
async def test_environment_and_short_secret(traffic):
    env = dict(name="dev", base_url=BASE, headers={"Authorization": "Bearer xyz", "X": "xyz"})
    traffic[1].append(httpx.Response(200))
    out = await ApiExecutorPlugin().execute(review([dict(title="beforexyzafter")],
                                                  environments=[env], active_environment="dev"))
    assert "xyz" not in str(out)
