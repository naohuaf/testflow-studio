import json
from io import BytesIO
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient
from openpyxl import Workbook, load_workbook

from app import functional, main, workbench
from app.plugins.base import ExecutionContext
from app.db import Database
from app.engine.dag import DAGRunner
from app.engine.events import EventBus
from app.llm import LLMClient
from app.models import LLMConfig, WorkflowDefinition, WorkflowNode, WorkflowEdge
from app.templates import default_qa_workflow

ROOT = "/api/functional/sessions"
TARGET = {"system_name": "预订中心", "target_url": "https://hotel.example/book", "environment": "UAT",
          "version_build": "v2.5", "test_account": "tester", "browser_device": "Chrome", "test_password": ""}
EMPTY_TARGET = dict.fromkeys(TARGET, "")
REQUEST = {"title": "酒店", "requirement_text": "酒店预订、取消和入住", "llm_config": {"mock_mode": True}}
HEADERS = "模块,测试点,用例标题,优先级,类型,前置条件,测试数据,操作步骤,预期结果,实际结果,执行结果,备注"
LEGACY_HEADERS = "模块,测试点,用例标题,优先级,类型,前置条件,操作步骤,预期结果,实际结果,执行结果,备注"


@pytest.fixture
def api(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "db", Database(tmp_path / "db.sqlite"))
    return TestClient(main.app)


@pytest.fixture
def url(api):
    return ROOT + "/" + api.post(ROOT, json=REQUEST).json()["session"]["id"]


def test_breakdown(api, url):
    data = api.get(url).json()
    assert data["session"]["used_mock"]
    assert len(data["cases"]) >= 8
    assert {c["case_type"] for c in data["cases"]} == {"正常", "异常", "边界", "状态流转"}
    assert sum(p["case_count"] for p in data["test_points"]) == len(data["cases"])
    for c in data["cases"]:
        assert c["precondition"] and c["expected"] and "\n2. " in c["steps"]
        assert c["session_id"] == data["session"]["id"]
    assert data["stats"]["pass_rate"] is None
    other = api.post(ROOT, json={**REQUEST, "requirement_text": "搜索：按名称查询\n收藏：保存商品"}).json()
    assert {p["module"] for p in other["test_points"]} == {"搜索", "收藏"}
    assert api.get(ROOT).json() == [{k: d[k] for k in ("session", "stats")} for d in (other, data)]


def test_manual_execution_and_review(api, url):
    path = url + "/cases"
    added = api.post(path, json={"title": "房型错误", "steps": "打开订单\n核对房型", "expected": "大床房"}).json()
    item = path + "/" + added["id"]
    response = api.patch(item, json={"actual": "双床房", "note": "截图", "result": "失败"}).json()
    assert response["stats"]["failed"] == 1
    rows = [{"id": added["id"], "module": "预订"}, {"result": "通过"}, {"result": "阻塞"},
            {"id": ""}, {"result": "失败", "enabled": False}]
    data = api.put(path, json={"cases": rows}).json()
    assert data["cases"][0]["note"] == "截图"
    assert data["stats"] == api.get(url + "/stats").json() == {
        "total": 5, "enabled": 4, "executed": 3, "passed": 1, "failed": 1, "blocked": 1,
        "unexecuted": 1, "pass_rate": 33.3, "target": EMPTY_TARGET}
    draft, = api.get(url + "/defect-drafts").json()
    assert draft["case_id"] == added["id"]
    assert all(t in draft["body"] for t in ("# 打开订单", "大床房", "双床房", "环境"))
    assert api.delete(item).json()["stats"]["failed"] == 0
    assert api.get(url + "/defect-drafts").json() == []
    assert api.put(path, json={"cases": []}).json()["stats"]["pass_rate"] is None


def test_spreadsheets(api, url):
    api.post(url + "/cases", json={"title": "=1+1", "actual": "异常", "result": "失败"})
    before = api.get(url).json()["cases"]
    content = api.get(url + "/export/cases.xlsx").content
    sheet = load_workbook(BytesIO(content)).active
    assert [c.value for c in sheet[1]] == HEADERS.split(",")
    assert sheet.cell(sheet.max_row, 3).data_type == "s"
    after = api.post(url + "/import", files={"file": ("cases.xlsx", content)}).json()["cases"]
    assert len(after) == len(before) * 2
    for a, b in zip(before, after[len(before):]):
        assert a["id"] != b["id"]
        # The manual spreadsheet has no column for executable steps.
        assert b["automation_steps"] == []
        assert all(a[k] == b[k] for k in a if k not in ("id", "sort_order", "automation_steps"))
    csv = HEADERS + "\n取消,校验,撤销,P2,正常,已提交,order_id=1001,点击,成功,,未执行,"
    imported = api.post(url + "/import", files={"file": ("a.csv", csv.encode())}).json()["cases"][-1]
    assert imported["title"] == "撤销" and imported["test_data"] == {"order_id": "1001"}
    legacy_csv = LEGACY_HEADERS + "\n取消,校验,旧格式撤销,P2,正常,已提交,点击,成功,,未执行,"
    legacy_case = api.post(url + "/import", files={"file": ("legacy.csv", legacy_csv.encode())}).json()["cases"][-1]
    assert legacy_case["title"] == "旧格式撤销" and legacy_case["test_data"] == {}


def test_limits_and_validation(api, url):
    assert api.post(ROOT, json={"requirement_text": "  "}).status_code == 422
    assert api.get(ROOT + "/missing").status_code == 404
    path = url + "/cases"
    assert api.delete(path + "/missing").status_code == 404
    assert api.patch(path + "/missing", json={}).status_code == 404
    original = api.get(url).json()
    for field in ("case_type", "result", "priority"):
        assert api.post(path, json={field: "unknown"}).status_code == 422
    assert api.put(path, json={"cases": [{"id": "missing"}]}).status_code == 404
    duplicate = {"id": original["cases"][0]["id"]}
    assert api.put(path, json={"cases": [duplicate, duplicate]}).status_code == 422
    large = (HEADERS + "\n" + "模块,点,标题\n" * 2001).encode()
    assert api.post(url + "/import", files={"file": ("a.csv", large)}).status_code == 422
    assert api.post(url + "/import", files={"file": ("a.csv", b"x" * 5242881)}).status_code == 413
    assert api.get(url).json() == original


@pytest.mark.parametrize("valid", [True, False])
def test_llm_validation_and_redaction(api, monkeypatch, valid):
    key = "private-test-secret"

    async def chat(self, system, prompt, fallback):
        assert key not in prompt
        fallback["cases"][0]["priority"] = "p2" if valid else "bad"
        return fallback, False

    monkeypatch.setattr(LLMClient, "chat_json", chat)
    response = api.post(ROOT, json={"title": key, "requirement_text": "酒店" + key, "llm_config": {"api_key": key}})
    assert response.json()["session"]["used_mock"] is not valid
    assert response.json()["cases"][0]["priority"] == ("P2" if valid else "P0")
    assert key not in response.text and key.encode() not in main.db.db_path.read_bytes()


@pytest.mark.asyncio
@pytest.mark.parametrize("error", ["连接中断", ""])
async def test_triage_after_failure(tmp_path, monkeypatch, error):
    async def fail(ctx):
        raise RuntimeError(error)

    monkeypatch.setattr(main.registry.get("api_executor"), "execute", fail)
    runner = DAGRunner(Database(tmp_path / "run.sqlite"), main.registry, EventBus())
    workflow = WorkflowDefinition(id="wf", name="回归", nodes=[
        WorkflowNode(id="api", type="api_executor", label="接口执行"),
        WorkflowNode(id="ui", type="ui_playwright_executor", label="页面执行"),
        WorkflowNode(id="gate", type="ai_bug_triage", label="归因"),
    ], edges=[WorkflowEdge(id="a", source="api", target="ui"),
              WorkflowEdge(id="b", source="ui", target="gate")])
    run = await runner.start_run(workflow, LLMConfig(mock_mode=True))
    done = await runner.wait_for_run(run.run_id)
    assert done.status == "failed"
    assert done.node_states["ui"].status == "skipped"
    assert done.node_states["gate"].status == "success"
    out = done.context["gate"]
    assert out["gate_status"] == "BLOCK"
    assert out["upstream_issues"][0] == {
        "id": "api", "type": "api_executor", "label": "接口执行", "error": error or "上游节点执行失败", "status": "failed"}
    assert not out["ui_passed"] and out["pass_rate"] == 0
    assert out["upstream_issues"][1]["status"] == "skipped"
    assert out["upstream_issues"][1]["error"] == "上游节点未成功，自动跳过"
    assert len(out["bug_reports"]) == 2
    draft, = workbench.defect_drafts(done)
    assert "api_executor" in draft["labels"]


def test_template_retarget():
    ui = next(n for n in default_qa_workflow().nodes if n.type == "ui_playwright_executor")
    assert ui.config["assert_text"] == "Created" and ui.config["page_path"] == "/ping"


def test_additive_migration(tmp_path):
    import sqlite3
    from app.models import WorkflowRun

    path = tmp_path / "legacy.sqlite"
    workflow = default_qa_workflow()
    run = WorkflowRun(run_id="old", workflow_id=workflow.id, workflow_name=workflow.name,
                      created_at="2025-01-01")
    with sqlite3.connect(path) as conn:
        conn.executescript("""
            CREATE TABLE workflows (id TEXT PRIMARY KEY, name TEXT, description TEXT,
                                    payload TEXT, updated_at TEXT);
            CREATE TABLE runs (run_id TEXT PRIMARY KEY, workflow_id TEXT, status TEXT,
                               payload TEXT, created_at TEXT);
        """)
        conn.execute("INSERT INTO workflows VALUES (?,?,?,?,?)",
                     (workflow.id, workflow.name, "", workflow.model_dump_json(), ""))
        conn.execute("INSERT INTO runs VALUES (?,?,?,?,?)",
                     ("old", workflow.id, "pending", run.model_dump_json(), run.created_at))
    for _ in range(2):
        db = Database(path)
        assert db.get_run("old") == run
        assert db.get_workflow(workflow.id) == workflow
        assert main.FunctionalStore(db).summaries() == []


def test_patch_writes_one_case(api, url):
    with main.db._connect() as conn:
        conn.executescript("""
            CREATE TABLE changes (id TEXT);
            CREATE TRIGGER record_update AFTER UPDATE ON functional_cases
            BEGIN INSERT INTO changes VALUES (NEW.id); END;
        """)
    cid = api.get(url).json()["cases"][0]["id"]
    assert api.patch(url + "/cases/" + cid, json={"result": "通过"}).status_code == 200
    with main.db._connect() as conn:
        assert [r[0] for r in conn.execute("SELECT id FROM changes")] == [cid]


@pytest.mark.parametrize("extension", ["csv", "xlsx"])
def test_import_padded_cells(api, url, extension):
    rows = [[" " + h + " " for h in HEADERS.split(",")] + ["  ", ""],
            [" 模块 ", "", " 标题 ", " p2 ", " 正常 ", "", "", "", "", "", " 通过 ", " 备注 ", " ", ""]]
    if extension == "csv":
        content = "\n".join(",".join(row) for row in rows).encode()
    else:
        book = Workbook()
        for i, row in enumerate(rows, 1):
            book.active.append(row[:-1])
            book.active.cell(i, len(row)).number_format = "0.00"
        stream = BytesIO()
        book.save(stream)
        content = stream.getvalue()
    response = api.post(url + "/import", files={"file": ("cases." + extension, content)})
    case = response.json()["cases"][-1]
    assert (case["module"], case["title"], case["priority"], case["note"]) == ("模块", "标题", "P2", "备注")


@pytest.mark.parametrize("row", [0, 1])
def test_import_extra_column(api, url, row):
    rows = [HEADERS, "模块,点,标题,P1,正常,,,,,,通过,备注"]
    rows[row] += ", ,0,"
    assert api.post(url + "/import", files={"file": ("a.csv", "\n".join(rows).encode())}).status_code == 422


@pytest.mark.parametrize("title, expected", [("登录失败", "登录失败"), ("", "未命名缺陷")])
def test_draft_without_module(api, url, title, expected):
    api.post(url + "/cases", json={"title": title, "result": "失败"})
    draft, = api.get(url + "/defect-drafts").json()
    assert draft["title"] == expected
    assert draft["body"].startswith("h3. " + expected + "\n")


@pytest.mark.asyncio
@pytest.mark.parametrize("reports", [None, [], ["bad"], [{}], [{"bug_title": "ok"}, {"bug_title": 1}],
                                     [{"bug_title": "valid"}]])
async def test_triage_reports(monkeypatch, reports):
    async def chat(self, system, prompt, fallback):
        return {"bug_reports": reports}, False

    async def log(message):
        pass

    monkeypatch.setattr(LLMClient, "chat_json", chat)
    ctx = ExecutionContext("run", "gate", {}, {}, {"ui": {"ui_passed": False}},
                           LLMClient(LLMConfig(mock_mode=True)), log)
    out = await main.registry.get("ai_bug_triage").execute(ctx)
    report, = out["bug_reports"]
    if reports == [{"bug_title": "valid"}]:
        assert report["bug_title"] == "valid"
    else:
        assert report["bug_title"].startswith("[UI-SMOKE]")


@pytest.mark.parametrize("workflow_id, target, assertion, expected", [
    ("wf_default_qa_pipeline", "example.org", "JSONPlaceholder", ""),
    ("wf_default_qa_pipeline", "jsonplaceholder.typicode.com", "JSONPlaceholder", "JSONPlaceholder"),
    ("wf_default_qa_pipeline", "example.org", "Custom", "Custom"),
    ("custom", "example.org", "JSONPlaceholder", "JSONPlaceholder"),
])
def test_startup_migration(api, workflow_id, target, assertion, expected):
    workflow = default_qa_workflow()
    workflow.id = workflow_id
    configs = {node.id: node.config for node in workflow.nodes}
    configs["node_input"]["target_url"] = "https://" + target
    configs["node_ui"].update(assert_text=assertion, custom=True)
    main.db.save_workflow(workflow)
    configs["node_ui"]["assert_text"] = expected
    with api:
        assert main.db.list_workflows() == [workflow]


def test_legacy_session_payload(api, url):
    session = api.get(url).json()["session"]
    legacy = {k: v for k, v in session.items() if k not in TARGET}
    with main.db._connect() as conn:
        conn.execute("UPDATE functional_sessions SET payload=? WHERE id=?", (json.dumps(legacy), session["id"]))
    for detail in (api.get(url).json(), api.get(ROOT).json()[0]):
        assert detail["session"] == {**legacy, **EMPTY_TARGET}
        assert detail["stats"]["target"] == EMPTY_TARGET


@pytest.mark.parametrize("address", [
    "hotel.example", "ftp://example.org", "https:///book", "http://:80",
    "http://exa\nmple.com", "http://example.com\r\n伪造行", "http://example.com/a b",
    "https://example.com/?q=a\tb", "https://example.com/#a\u3000b", "http://example.com ",
])
def test_invalid_target_url(api, url, address):
    assert api.post(ROOT, json={**REQUEST, "target_url": address}).status_code == 422
    assert api.patch(url, json={"target_url": address}).status_code == 422


@pytest.mark.parametrize("key", ["password", "testPassword"])
def test_reject_session_password(api, url, key):
    assert api.post(ROOT, json={**REQUEST, key: "secret"}).status_code == 422
    assert api.patch(url, json={key: "secret", "title": "changed"}).status_code == 422
    with main.db._connect() as conn:
        row, = conn.execute("SELECT payload FROM functional_sessions")
        assert "secret" not in row["payload"]
        assert json.loads(row["payload"])["title"] == REQUEST["title"]


def test_patch_session_target(api, url):
    before = api.patch(url, json=TARGET).json()
    assert before["stats"]["target"] == TARGET
    after = api.patch(url, json={"title": "新版", "target_url": "", "environment": "SIT"}).json()
    assert after["session"]["title"] == "新版"
    assert after["stats"]["target"] == {**TARGET, "target_url": "", "environment": "SIT"}
    assert after["cases"] == before["cases"]
    assert api.get(url).json() == after
    assert api.patch(ROOT + "/missing", json={}).status_code == 404


def test_target_stats_and_defect(api):
    detail = api.post(ROOT, json={**REQUEST, **TARGET}).json()
    url = ROOT + "/" + detail["session"]["id"]
    summary, = api.get(ROOT).json()
    assert {k: summary["session"][k] for k in TARGET} == TARGET
    assert summary["stats"]["target"] == api.get(url + "/stats").json()["target"] == TARGET
    api.post(url + "/cases", json={"title": "无法下单", "result": "失败"})
    draft, = api.get(url + "/defect-drafts").json()
    assert draft["target"] == TARGET
    assert all(value in draft["body"] for value in TARGET.values())


def test_target_sheet_roundtrip(api, url):
    target = {**TARGET, "system_name": "=1+1"}
    before = api.patch(url, json=target).json()
    content = api.get(url + "/export/cases.xlsx").content
    book = load_workbook(BytesIO(content))
    assert book.sheetnames == ["用例", "被测对象"]
    sheet = book["被测对象"]
    header, *rows = sheet.values
    assert header == ("字段名", "值")
    assert [value for _, value in rows] == [v for k, v in target.items() if k != "test_password"]
    assert sheet["B2"].data_type == "s"
    after = api.post(url + "/import", files={"file": ("cases.xlsx", content)}).json()
    assert len(after["cases"]) == 2 * len(before["cases"])
    assert after["stats"]["target"] == target


def test_stats_target_excludes_session_fields(api, url):
    data = api.patch(url, json=TARGET).json()
    session = functional.FunctionalSession.model_validate(data["session"])
    target = functional.stats(session, []).target
    assert type(target) is functional.Target
    assert target.model_dump() == TARGET


def test_draft_target_fields_stay_on_one_line(api, url):
    fields = {**TARGET, "system_name": "  \t\u3000", "environment": " QA\r\n环境 ",
              "version_build": "v2\n构建", "browser_device": "Chrome\u2028手机"}
    assert api.patch(url, json=fields).status_code == 200
    api.post(url + "/cases", json={"title": "无法下单", "result": "失败"})
    draft, = api.get(url + "/defect-drafts").json()
    assert draft["target"] == fields
    assert draft["body"].splitlines()[1:8] == [
        "*被测系统*：待填写", "*网页地址*：https://hotel.example/book", "*环境*：QA 环境",
        "*版本/构建*：v2 构建", "*测试账号*：tester", "*浏览器/设备*：Chrome 手机", "*前置条件*：",
    ]


@pytest.mark.parametrize("step", [
    {"action": "run"}, {"action": "click"}, {"action": "assert_visible"},
    {"action": "fill", "selector": "#x"}, {"action": "select", "selector": "#x", "value": ""},
    {"action": "assert_text"}, {"action": "assert_url_contains"},
    {"action": "click", "selector": "x" * 501}, {"action": "assert_text", "text": "x" * 2001},
    {"action": "wait_ms", "ms": 5001}, {"action": "wait_ms", "ms": -1},
    {"action": "wait_ms"}, {"action": "click", "selector": "#x", "ms": 1},
    {"action": "goto", "path": "/foo bar"}, {"action": "goto", "path": "/foo\r\n"},
    {"action": "assert_text", "text": "hi\x00"}, {"action": "goto", "url": "https://user@example.org"},
    {"action": "wait_ms", "other": 1}, {"action": "goto", "path": "relative"},
    {"action": "goto", "url": "https://user@example.org"},
    {"action": "goto", "url": "file:///etc"}, {"action": "goto", "path": "/", "url": "https://x.com"},
])
def test_invalid_automation_step(api, url, step):
    assert api.post(url + "/cases", json={"automation_steps": [step]}).status_code == 422


def test_automation_defaults_and_errors(api, url):
    old = functional.FunctionalCase.model_validate_json('{"title":"旧用例"}')
    assert old.automation_steps == [] and old.automation_status == "未运行"
    assert old.automation_failed_step is old.automation_duration_ms is None
    assert api.post(url + "/cases", json={"automation_steps": [{"action": "wait_ms", "ms": 0}] * 51}).status_code == 422
    case = api.get(url).json()["cases"][0]
    path = url + "/cases/" + case["id"] + "/run-automation"
    assert api.post(path).status_code == 422
    assert api.post(url + "/run-automation").status_code == 422
    assert api.post(url + "/cases/unknown/run-automation").status_code == 404
    assert api.post(ROOT + "/unknown/run-automation").status_code == 404
    api.patch(url, json=TARGET)
    empty = api.post(url + "/cases", json={}).json()
    assert api.post(url + "/cases/" + empty["id"] + "/run-automation").status_code == 422


def test_launch_error(api, url, monkeypatch):
    monkeypatch.setattr(main.automation, "check_target", AsyncMock())

    async def unavailable(playwright, *, headed):
        raise RuntimeError("浏览器不可用")

    monkeypatch.setattr(main.automation.PlaywrightUIExecutorPlugin, "_launch_browser", unavailable)
    case = api.patch(url, json=TARGET).json()["cases"][0]
    data = api.post(url + "/cases/" + case["id"] + "/run-automation").json()["case"]
    assert data["automation_failed_step"] == 1
    assert data["automation_error"] == "RuntimeError: 浏览器不可用"
    assert data["automation_status"] == data["result"] == "失败"


@pytest.fixture
def hotel_server(api):
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from threading import Thread

    response = api.get("/demo/hotel")
    assert response.status_code == 200
    for element in ("room-type", "checkin", "checkout", "guest-name", "phone",
                    "submit-booking", "booking-result", "name-error"):
        assert f'id="{element}"' in response.text

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/demo/login-error":
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.end_headers()
                self.wfile.write(b"""<button id="login">Login</button>
                    <div data-test="error">Epic sadface: Username and password do not match any user in this service</div>""")
                return
            if self.path == "/demo/chain":
                self.send_response(302)
                self.send_header("Location", "/demo/redirect")
                self.end_headers()
                return
            if self.path == "/demo/start":
                self.send_response(302)
                self.send_header("Location", "/demo/end")
                self.send_header("Set-Cookie", "test=ok; Path=/")
                self.end_headers()
                return
            if self.path == "/demo/end":
                self.send_response(200)
                self.send_header("Content-Type", "text/html")
                self.end_headers()
                self.wfile.write(b"""<iframe src="https://other.example/"></iframe>
                    <script>document.write(document.cookie);
                    setTimeout(() => location.hash='ready', 400);
                    throw Error('page_exception')</script>""")
                return
            if self.path == "/demo/redirect":
                self.send_response(302)
                self.send_header("Location", "https://other.example/")
                self.end_headers()
                return
            assert self.path == "/demo/hotel"
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(response.content)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/demo/hotel"
        finally:
            server.shutdown()
            thread.join()


def test_browser_automation(api, url, hotel_server, tmp_path, monkeypatch):
    monkeypatch.setattr(main.automation, "ARTIFACTS_DIR", tmp_path)
    cases = api.patch(url, json={"target_url": hotel_server}).json()["cases"]
    path = url + "/cases"
    disabled = api.post(path, json={"enabled": False, "automation_steps": cases[0]["automation_steps"]}).json()
    assert api.post(path + "/" + disabled["id"] + "/run-automation").status_code == 422
    data = api.post(url + "/run-automation").json()
    assert data["cases"][2:] == cases[2:] + [disabled]
    for case in data["cases"][:2]:
        assert case["automation_status"] == case["result"] == "通过", case["actual"]
        assert case["automation_run_at"] and case["automation_duration_ms"] > 0
        relative = f'functional/{case["session_id"]}/{case["id"]}.png'
        assert case["automation_screenshot_url"] == "/api/artifacts/" + relative
        assert (tmp_path / relative).read_bytes().startswith(b"\x89PNG")
    assert data["stats"]["passed"] == 2
    item = path + "/" + case["id"]
    booking = cases[0]["automation_steps"]
    broken = [dict(s, selector="#old-submit-booking") if s["selector"] == "#submit-booking" else s
              for s in booking]
    saved = api.patch(item, json={"automation_steps": broken}).json()["case"]["automation_steps"]
    assert saved[1]["metadata"]["role"] == "combobox"
    assert saved[-2]["metadata"] is None
    healed = api.post(item + "/run-automation").json()["case"]
    assert healed["result"] == "通过", healed["actual"]
    assert healed["automation_healed_steps"] == [
        dict(step, metadata=stored["metadata"]) for step, stored in zip(booking, saved, strict=True)
    ]
    steps = booking + [
        {"action": "assert_text", "text": "总价 ¥398"},
        {"action": "assert_visible", "selector": "#booking-result"},
        {"action": "assert_url_contains", "text": "/demo/hotel"},
        {"action": "fill", "selector": "#checkout", "value": booking[2]["value"]},
        {"action": "click", "selector": "#submit-booking"},
        {"action": "assert_text", "text": "离店日期须晚于入住日期"},
    ]
    api.patch(item, json={"automation_steps": steps})
    assert api.post(item + "/run-automation").json()["case"]["result"] == "通过"
    for destination in ({"url": "https://other.example/"}, {"path": "/demo/redirect"}, {"path": "/demo/chain"}):
        steps = [case["automation_steps"][0], {"action": "goto", **destination}]
        api.patch(item, json={"automation_steps": steps})
        failed = api.post(item + "/run-automation").json()
        assert failed["stats"]["failed"] == 1
        evidence = failed["case"]
        assert evidence["automation_failed_step"] == 2
        assert "跨源" in evidence["automation_error"]
        assert evidence["automation_screenshot_url"]
        assert "第 2 步失败" in evidence["actual"]
    reviewed = api.put(path, json={"cases": [{"id": case["id"]}]}).json()["cases"][0]
    assert reviewed == {**evidence, "sort_order": 0}
    manual = api.patch(item, json={"result": "通过", "actual": "人工确认"}).json()["case"]
    assert manual["actual"] == "人工确认" and manual["result"] == "通过"
    assert manual["automation_status"] == "失败"


def test_redirect_and_iframe(api, url, hotel_server, tmp_path, monkeypatch):
    monkeypatch.setattr(main.automation, "ARTIFACTS_DIR", tmp_path)
    api.patch(url, json={"target_url": hotel_server})
    case = api.post(url + "/cases", json={"automation_steps": [
        {"action": "goto", "path": "/demo/start"},
        {"action": "assert_url_contains", "text": "/demo/end#ready"},
        {"action": "assert_text", "selector": "  ", "text": "test=ok"},
    ]}).json()
    result = api.post(url + "/cases/" + case["id"] + "/run-automation").json()["case"]
    assert result["automation_status"] == "通过", result["actual"]
    assert "page_exception" in result["actual"]


@pytest.mark.asyncio
async def test_loopback_guard(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    monkeypatch.delenv("TESTFLOW_ALLOW_PRIVATE_TARGETS", raising=False)
    runner = main.automation
    local = "http://127.0.0.1:8123"
    direct = AsyncMock()
    async with runner.guarded_client(timeout=1) as guarded:
        for target, path, method in [
            ("https://example.org", "/demo/x", "GET"), (local, "/private", "GET"),
            (local, "/demo/x", "POST"), (local, "/demo/..;/private", "GET"),
            (local, "/demo/%2e%2e/x", "GET"),
        ]:
            request = SimpleNamespace(method=method, url=local + path, headers={}, post_data_buffer=None,
                                      is_navigation_request=lambda: False)
            with pytest.raises(ValueError, match="Non-public"):
                await runner.proxy(SimpleNamespace(request=request), runner.origin(target), guarded, direct)
    direct.send.assert_not_called()


def test_owned_evidence(api, url, monkeypatch):
    path = url + "/cases"
    api.patch(url, json=TARGET)
    forged = dict(automation_status="失败", automation_failed_step=1, automation_error="forged",
                  automation_run_at="now", automation_duration_ms=100, automation_screenshot_url="/fake")
    steps = [{"action": "wait_ms", "ms": 1}]
    case = api.post(path, json={**forged, "automation_steps": steps}).json()
    assert case == {**case, **functional.EVIDENCE_DEFAULTS}
    item = path + "/" + case["id"]

    async def run(target, snapshot, *, headed, **_):
        return functional.FunctionalCase(**forged)

    monkeypatch.setattr(main.automation, "run_case", run)
    api.post(item + "/run-automation")
    reviewed = api.put(path, json={"cases": [case]}).json()["cases"][0]
    assert reviewed == {**case, **forged}
    assert api.patch(item, json=case).json()["case"] == reviewed
    changed = api.patch(item, json={**forged, "automation_steps": [], "enabled": False}).json()["case"]
    assert changed == {**changed, **functional.EVIDENCE_DEFAULTS}


def test_batch_concurrent_edits(api, url, monkeypatch):
    cases = api.patch(url, json=TARGET).json()["cases"]
    sid = cases[0]["session_id"]
    calls = []

    async def run(target, snapshot, *, headed, **_):
        calls.append(snapshot.id)
        if snapshot.id == cases[0]["id"]:
            main.delete_case(sid, snapshot.id)
        else:
            main.record_case(sid, snapshot.id, functional.FunctionalCase(automation_steps=[]))
        return functional.FunctionalCase(automation_status="通过")

    monkeypatch.setattr(main.automation, "run_case", run)
    saved = api.post(url + "/run-automation").json()["cases"]
    assert calls == [c["id"] for c in cases[:2]]
    assert saved[0]["id"] == cases[1]["id"]
    assert saved[0]["automation_status"] == "未运行"


def test_preflight_failure(api, url, monkeypatch):
    check = AsyncMock(side_effect=ValueError("DNS timeout for hotel.example"))
    launch = AsyncMock()
    monkeypatch.setattr(main.automation, "check_target", check)
    monkeypatch.setattr(main.automation.PlaywrightUIExecutorPlugin, "_launch_browser", launch)
    case = api.patch(url, json=TARGET).json()["cases"][0]
    data = api.post(url + "/cases/" + case["id"] + "/run-automation").json()["case"]
    assert data["automation_error"] == "ValueError: DNS timeout for hotel.example"
    check.assert_awaited_once()
    assert str(check.await_args.args[0]) == TARGET["target_url"]
    launch.assert_not_awaited()


@pytest.mark.parametrize("batch", [False, True])
@pytest.mark.parametrize("headed", [False, True])
def test_automation_browser_mode(api, url, monkeypatch, batch, headed):
    monkeypatch.setattr(main.automation, "check_target", AsyncMock())
    playwright = AsyncMock()
    launch = playwright.__aenter__.return_value.chromium.launch
    launch.side_effect = OSError("launch failed")
    monkeypatch.setattr(main.automation, "async_playwright", lambda: playwright)
    cases = api.patch(url, json=TARGET).json()["cases"]
    path = url if batch else url + "/cases/" + cases[0]["id"]
    response = api.post(path + "/run-automation", **({"json": {"headed": True}} if headed else {}))
    assert response.status_code == 200
    results = response.json()["cases"][:2] if batch else [response.json()["case"]]
    options = {"headless": False, "slow_mo": 300} if headed else {"headless": True}
    assert [call.kwargs for call in launch.await_args_list] == [
        dict(options, channel="msedge"), dict(options, channel="chrome"), options,
    ] * len(results)
    if headed:
        assert all("OSError: launch failed" in case["automation_error"] for case in results)


@pytest.mark.parametrize("batch", [False, True])
def test_automation_request_body(api, url, monkeypatch, batch):
    run = AsyncMock(return_value=functional.FunctionalCase(automation_status="通过"))
    monkeypatch.setattr(main.automation, "run_case", run)
    case = api.patch(url, json=TARGET).json()["cases"][0]
    path = (url if batch else url + "/cases/" + case["id"]) + "/run-automation"
    for body in ({}, {"headed": False}):
        run.reset_mock()
        assert api.post(path, json=body).status_code == 200
        assert run.await_count and all(call.kwargs["headed"] is False for call in run.await_args_list)
    run.reset_mock()
    for body in (False, [], {"headed": "false"}, {"headed": 1}, {"headed": None}, {"head": True}):
        assert api.post(path, json=body).status_code == 422
    for content, media in (("null", "application/json"), ("{", "application/json"), ("junk", "text/plain")):
        assert api.post(path, content=content, headers={"Content-Type": media}).status_code == 422
    run.assert_not_awaited()


def test_healing_browser_and_api(api, url, hotel_server, tmp_path, monkeypatch):
    monkeypatch.setattr(main.automation, "ARTIFACTS_DIR", tmp_path)
    target = hotel_server.replace("/hotel", "/login-error")
    api.patch(url, json={"target_url": target})
    steps = [{"action": "goto", "url": target}, {"action": "click", "selector": "#old-login"},
             {"action": "assert_text", "text": "登录失败"}]
    case = api.post(url + "/cases", json=dict(title="密码错误", automation_steps=steps)).json()
    item = url + "/cases/" + case["id"]
    saved = item + "/save-healed-steps"
    assert api.post(saved).status_code == 422
    result = api.post(item + "/run-automation").json()["case"]
    assert result["result"] == "通过", result["actual"]
    assert [e["kind"] for e in result["automation_healing_events"]] == ["selector", "assert"]
    assert result["automation_steps"] == case["automation_steps"]
    repaired = result["automation_healed_steps"]
    assert repaired[1]["selector"] == "#login"
    assert repaired[2]["action"] == "assert_visible"
    applied = api.post(saved).json()["case"]
    assert applied["automation_steps"] == repaired
    assert all(applied[k] == v for k, v in functional.EVIDENCE_DEFAULTS.items())
    assert api.post(saved).status_code == 422

    steps[1]["selector"] = "#login"
    steps[2]["text"] = "登录成功"
    api.patch(item, json={"automation_steps": steps})
    failure = api.post(item + "/run-automation").json()["case"]
    assert failure["result"] == "失败"
    assert failure["automation_failure_kind"] == "断言不符"
    assert "Epic sadface" in failure["automation_diagnosis"]
    assert not failure["automation_healed_steps"]


def test_healing_preview(api, url, monkeypatch):
    from app import stepgen
    api.patch(url, json=TARGET)
    case = api.post(url + "/cases", json=dict(title="密码错误", automation_steps=[
        dict(action="goto", url=TARGET["target_url"]), dict(action="assert_text", text="登录失败")])).json()
    path = url + "/cases/" + case["id"]
    run = AsyncMock(return_value=functional.FunctionalCase(
        automation_failed_step=2, automation_failure_kind="断言不符", automation_status="失败"))
    monkeypatch.setattr(main.automation, "run_case", run)
    monkeypatch.setattr(stepgen, "read_page", AsyncMock(return_value=[{"tag": "div", "role": "alert"}]))
    preview = api.post(path + "/repair-preview", json={"llm_config": {"mock_mode": True}})
    assert preview.status_code == 200 and not preview.json()["changes"]
    stepgen.read_page.assert_not_awaited()
    api.post(path + "/run-automation", json={"llm_config": {"mock_mode": True}})
    assert run.await_args.kwargs["llm_config"].mock_mode
    before = api.get(url).json()
    data = api.post(path + "/repair-preview", json={"llm_config": {"mock_mode": True}}).json()
    assert not data["used_llm"] and data["changes"][0]["step"] == 2
    assert data["repaired_steps"][1]["selector"] == '[role="alert"]'
    assert api.get(url).json() == before
    run.assert_awaited_once()

def test_plain_test_password(api):
    data = api.post(ROOT, json={**REQUEST, "test_password": " initial "}).json()
    assert data["session"]["test_password"] == " initial "
    url = ROOT + "/" + data["session"]["id"]
    assert api.patch(url, json={"test_password": " changed "}).json()["stats"]["target"]["test_password"] == " changed "
    assert api.get(url).json()["session"]["test_password"] == " changed "
    api.post(url + "/cases", json={"title": "失败", "result": "失败"})
    assert " changed " not in api.get(url + "/defect-drafts").text
    assert api.patch(url, json={"test_password": ""}).json()["session"]["test_password"] == ""
