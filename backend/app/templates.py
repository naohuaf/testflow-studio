from __future__ import annotations

from .models import WorkflowDefinition, WorkflowEdge, WorkflowNode


BOOKER_URL = "https://restful-booker.herokuapp.com"
BOOKER_PRD = "预订全链路：POST /auth 登录 → POST /booking 创建 → PUT /booking/{id} 修改姓名 → GET /booking/{id} 回查姓名与价格 → DELETE /booking/{id} 删除"


def booker_cases():
    booking = dict(firstname="Lin", lastname="TestFlow", totalprice=123, depositpaid=True,
                   bookingdates=dict(checkin="2030-05-01", checkout="2030-05-03"), additionalneeds="Breakfast")
    item = "/booking/{{booking_id}}"
    cookie = {"Cookie": "token={{token}}"}

    def case(i, title, method, path, assertions, payload=None, headers=None, extract=None):
        return dict(id=f"TC00{i}", title=title, scenario="预订全链路", enabled=True, priority="P0",
                    category="functional", method=method, path=path, payload=payload, headers=headers,
                    assertions=assertions, extract=extract or [], expected_status=201 if i == 5 else 200)

    updated = dict(path="firstname", op="equals", expected="Mei")
    return [
        case(1, "登录", "POST", "/auth", [dict(path="token", op="exists")],
             dict(username="admin", password="{{password}}"),
             extract=[dict(var="token", source="json", path="token")]),
        case(2, "创建预订", "POST", "/booking", [
            dict(path="bookingid", op="type", expected="number"),
            dict(path="booking.firstname", op="equals", expected="Lin")], booking,
            extract=[dict(var="booking_id", source="json", path="bookingid")]),
        case(3, "修改姓名", "PUT", item, [updated], dict(booking, firstname="Mei"),
             {**cookie, "Content-Type": "application/json", "Accept": "application/json"}),
        case(4, "回查预订", "GET", item, [updated, dict(path="totalprice", op="equals", expected=123)]),
        case(5, "删除预订", "DELETE", item, [], headers=cookie),
    ]


def default_qa_workflow() -> WorkflowDefinition:
    return WorkflowDefinition(
        id="wf_default_qa_pipeline",
        name="AI 辅助软件测试标准工作流",
        description="需求输入 -> REA 灰盒感知 -> DeepSeek 生成用例 -> 人工审核 -> 并发执行 (接口 httpx + UI Playwright) -> AI 失败归因与门禁",
        nodes=[
            WorkflowNode(
                id="node_input",
                type="requirement_input",
                label="1. 需求与目标输入",
                position={"x": 40, "y": 170},
                config={
                    "target_url": BOOKER_URL,
                    "prd_text": BOOKER_PRD,
                    "artifact_path": "",
                },
            ),
            WorkflowNode(
                id="node_scan",
                type="rea_graybox_scan",
                label="2. REA 灰盒接口感知",
                position={"x": 320, "y": 60},
                config={
                    "evidence_json_path": "",
                    "probe_live_url": True,
                },
            ),
            WorkflowNode(
                id="node_ai_gen",
                type="ai_case_generator",
                label="3. DeepSeek AI 用例生成",
                position={"x": 600, "y": 170},
                config={
                    "max_cases": 6,
                    "builtin_scenario": "restful-booker",
                    "include_negative": True,
                },
            ),
            WorkflowNode(
                id="node_review",
                type="human_review",
                label="4. 人工审核把关 (HITL)",
                position={"x": 880, "y": 170},
                config={
                    "require_approval": True,
                    "instruction": "请检查 AI 生成的测试用例，可直接修改期望状态码、路径或取消勾选，确认后点「批准并继续」",
                },
            ),
            WorkflowNode(
                id="node_exec",
                type="api_executor",
                label="5A. 接口并发执行 (httpx)",
                position={"x": 1160, "y": 70},
                config={
                    "timeout_sec": 10.0,
                    "concurrency": 5,
                    "environments": [
                        dict(name="公共环境", base_url=BOOKER_URL, headers={"Accept": "application/json"}),
                        dict(name="本地 Mock", base_url="http://127.0.0.1:8000", headers={}),
                    ],
                    "active_environment": "公共环境",
                },
            ),
            WorkflowNode(
                id="node_ui",
                type="ui_playwright_executor",
                label="5B. Playwright UI 冒烟截图",
                position={"x": 1160, "y": 270},
                config={
                    "page_path": "/ping",
                    "assert_text": "Created",
                    "timeout_ms": 15000,
                },
            ),
            WorkflowNode(
                id="node_triage",
                type="ai_bug_triage",
                label="6. AI 失败归因与质量门禁",
                position={"x": 1460, "y": 170},
                config={},
            ),
        ],
        edges=[
            WorkflowEdge(id="e1", source="node_input", target="node_scan"),
            WorkflowEdge(id="e2", source="node_input", target="node_ai_gen"),
            WorkflowEdge(id="e3", source="node_scan", target="node_ai_gen"),
            WorkflowEdge(id="e4", source="node_ai_gen", target="node_review"),
            WorkflowEdge(id="e5", source="node_review", target="node_exec"),
            WorkflowEdge(id="e6", source="node_review", target="node_ui"),
            WorkflowEdge(id="e7", source="node_exec", target="node_triage"),
            WorkflowEdge(id="e8", source="node_ui", target="node_triage"),
            WorkflowEdge(id="e9", source="node_scan", target="node_triage"),
        ],
    )
