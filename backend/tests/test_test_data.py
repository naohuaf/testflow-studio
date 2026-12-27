import json
from io import BytesIO
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook

from app import functional as fn, main, stepgen as sg
from app.db import Database
from app.llm import LLMClient
from app.models import LLMConfig

ROOT = "/api/functional/sessions"
URL = "https://example.com/login"
HEADERS = "模块,测试点,用例标题,优先级,类型,前置条件,测试数据,操作步骤,预期结果,实际结果,执行结果,备注"
LEGACY_HEADERS = "模块,测试点,用例标题,优先级,类型,前置条件,操作步骤,预期结果,实际结果,执行结果,备注"

LOGIN_ELEMENTS = [
    {"tag": "input", "id": "user-name", "name": "username", "label": "Username"},
    {"tag": "input", "id": "password", "name": "password", "type": "password"},
    {"tag": "button", "id": "login-button", "type": "submit", "text": "Login"},
    {"tag": "div", "data-test": "error"},
]

PAY_ELEMENTS = [
    {"tag": "input", "id": "amount", "name": "amount", "label": "支付金额"},
    {"tag": "input", "id": "coupon", "name": "coupon", "label": "优惠券"},
    {"tag": "button", "id": "pay-btn", "type": "submit", "text": "立即支付"},
]


@pytest.fixture
def api(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "db", Database(tmp_path / "db.sqlite"))
    return TestClient(main.app)


def test_test_data_persistence_patch_and_legacy_db_compat(api):
    detail = api.post(ROOT, json={
        "title": "登录测试",
        "requirement_text": "用户登录功能",
        "target_url": URL,
        "test_account": "standard_user",
        "llm_config": {"mock_mode": True},
    }).json()
    sid = detail["session"]["id"]
    url = f"{ROOT}/{sid}"

    # Create case with structured test_data (preserving leading/trailing spaces and empty values)
    created = api.post(url + "/cases", json={
        "title": "边界登录",
        "test_data": {"username": "  Alice ", "password": "", "note_tag": "a=b=c"},
    }).json()
    assert created["test_data"] == {"username": "  Alice ", "password": "", "note_tag": "a=b=c"}

    # Roundtrip GET from DB
    fetched = next(c for c in api.get(url).json()["cases"] if c["id"] == created["id"])
    assert fetched["test_data"] == {"username": "  Alice ", "password": "", "note_tag": "a=b=c"}

    # PATCH unrelated field preserves test_data
    patched = api.patch(f"{url}/cases/{created['id']}", json={"note": "已复核"}).json()["case"]
    assert patched["note"] == "已复核"
    assert patched["test_data"] == {"username": "  Alice ", "password": "", "note_tag": "a=b=c"}

    # PATCH updates test_data
    updated = api.patch(f"{url}/cases/{created['id']}", json={
        "test_data": {"username": "bob", "password": "pw2"},
    }).json()["case"]
    assert updated["test_data"] == {"username": "bob", "password": "pw2"}

    # PATCH clears test_data to {}
    cleared = api.patch(f"{url}/cases/{created['id']}", json={"test_data": {}}).json()["case"]
    assert cleared["test_data"] == {}

    # PUT review roundtrip persists test_data
    reviewed = api.put(url + "/cases", json={"cases": [
        {"id": created["id"], "title": "边界登录", "test_data": {"username": "carol"}},
        {"title": "无输入用例", "test_data": {}},
    ]}).json()["cases"]
    assert reviewed[0]["test_data"] == {"username": "carol"}
    assert reviewed[1]["test_data"] == {}

    # Simulate legacy DB payload without test_data key -> defaults to {}
    with main.db._connect() as conn:
        row = conn.execute(
            "SELECT payload FROM functional_cases WHERE session_id=? AND id=?",
            (sid, created["id"]),
        ).fetchone()
        legacy = json.loads(row["payload"])
        legacy.pop("test_data", None)
        conn.execute(
            "UPDATE functional_cases SET payload=? WHERE session_id=? AND id=?",
            (json.dumps(legacy), sid, created["id"]),
        )
    loaded = next(c for c in api.get(url).json()["cases"] if c["id"] == created["id"])
    assert loaded["test_data"] == {}


@pytest.mark.parametrize("bad_data", [
    "username=standard_user",
    ["username=standard_user"],
    None,
    123,
    True,
    {"username": 123},
    {"username": None},
    {"username": ["a"]},
    {"": "val"},
    {"   ": "val"},
    {"bad=key": "val"},
    {"a": "line1\nline2"},
    {"a\nb": "val"},
    {"dup": "1", " dup ": "2"},
    {f"k{i}": "v" for i in range(51)},
])
def test_malformed_test_data_returns_422_chinese(api, bad_data):
    detail = api.post(ROOT, json={
        "requirement_text": "登录",
        "llm_config": {"mock_mode": True},
    }).json()
    sid = detail["session"]["id"]
    cid = detail["cases"][0]["id"]
    url = f"{ROOT}/{sid}/cases"

    for method, target, payload in (
        ("post", url, {"title": "非法数据", "test_data": bad_data}),
        ("patch", f"{url}/{cid}", {"test_data": bad_data}),
        ("put", url, {"cases": [{"id": cid, "test_data": bad_data}]}),
    ):
        resp = getattr(api, method)(target, json=payload)
        assert resp.status_code == 422
        assert "测试数据" in resp.text


def test_excel_and_csv_test_data_roundtrip_and_defect_draft(api):
    detail = api.post(ROOT, json={
        "title": "支付回归",
        "requirement_text": "支付金额校验",
        "llm_config": {"mock_mode": True},
    }).json()
    sid = detail["session"]["id"]
    url = f"{ROOT}/{sid}"

    with_data = api.post(url + "/cases", json={
        "module": "支付",
        "test_point": "金额输入",
        "title": "异常金额支付失败",
        "test_data": {"amount": "999999.99", "currency": "CNY", "remark": "  space "},
        "steps": "输入金额并支付",
        "expected": "提示超限",
        "actual": "系统直接扣款",
        "result": "失败",
    }).json()
    without_data = api.post(url + "/cases", json={
        "module": "支付",
        "test_point": "取消操作",
        "title": "无输入点击取消失败",
        "test_data": {},
        "steps": "点击取消",
        "expected": "返回列表",
        "actual": "无响应",
        "result": "失败",
    }).json()

    # Defect drafts include 测试数据 when present and omit when empty
    drafts = {d["case_id"]: d for d in api.get(url + "/defect-drafts").json()}
    assert "h4. 测试数据" in drafts[with_data["id"]]["body"]
    assert "amount=999999.99" in drafts[with_data["id"]]["body"]
    assert "currency=CNY" in drafts[with_data["id"]]["body"]
    assert "h4. 测试数据" not in drafts[without_data["id"]]["body"]

    # Excel export includes 测试数据 column as key=value lines
    xlsx = api.get(url + "/export/cases.xlsx").content
    sheet = load_workbook(BytesIO(xlsx))["用例"]
    headers = [c.value for c in sheet[1]]
    assert headers == HEADERS.split(",")
    td_col = headers.index("测试数据") + 1
    values = [sheet.cell(r, td_col).value for r in range(2, sheet.max_row + 1)]
    assert "amount=999999.99\ncurrency=CNY\nremark=  space " in values

    # Excel import roundtrips test_data verbatim (including spaces)
    before_len = len(api.get(url).json()["cases"])
    after = api.post(url + "/import", files={"file": ("cases.xlsx", xlsx)}).json()["cases"]
    assert len(after) == before_len * 2
    imported_with = next(c for c in after[before_len:] if c["title"] == "异常金额支付失败")
    imported_without = next(c for c in after[before_len:] if c["title"] == "无输入点击取消失败")
    assert imported_with["test_data"] == {"amount": "999999.99", "currency": "CNY", "remark": "  space "}
    assert imported_without["test_data"] == {}

    # CSV import with malformed 测试数据 (missing =) rejected with 422 Chinese message
    bad_csv = HEADERS + "\n支付,金额,错误格式,P1,正常,,not_a_kv_line,步骤,预期,,未执行,"
    resp = api.post(url + "/import", files={"file": ("bad.csv", bad_csv.encode())})
    assert resp.status_code == 422
    assert "测试数据" in resp.text and "等号" in resp.text

    # Legacy 11-column CSV still imports cleanly with test_data={}
    legacy_csv = LEGACY_HEADERS + "\n支付,旧表,兼容旧表,P1,正常,,步骤,预期,,未执行,"
    ok = api.post(url + "/import", files={"file": ("legacy.csv", legacy_csv.encode())})
    assert ok.status_code == 200
    assert ok.json()["cases"][-1]["test_data"] == {}


def test_mock_generation_populates_test_data_for_inputs_and_empty_for_no_input(api):
    # Login requirement
    login_cases = api.post(ROOT, json={
        "requirement_text": "用户登录校验",
        "test_account": "standard_user",
        "test_password": "secret_sauce",
        "llm_config": {"mock_mode": True},
    }).json()["cases"]
    by_title = {c["title"]: c for c in login_cases}
    valid_case = next(c for t, c in by_title.items() if "有效数据提交" in t)
    no_input_case = next(c for t, c in by_title.items() if "取消编辑" in t)
    assert valid_case["test_data"] == {"username": "standard_user", "password": "secret_sauce"}
    assert no_input_case["test_data"] == {}

    # Payment / amount requirement
    pay_cases = api.post(ROOT, json={
        "requirement_text": "订单支付金额校验",
        "llm_config": {"mock_mode": True},
    }).json()["cases"]
    pay_valid = next(c for c in pay_cases if "有效数据提交" in c["title"])
    pay_boundary = next(c for c in pay_cases if "最小允许值" in c["title"])
    pay_no_input = next(c for c in pay_cases if "重复确认" in c["title"])
    assert "amount" in pay_valid["test_data"] and pay_valid["test_data"]["amount"] == "100.00"
    assert pay_boundary["test_data"] == {"amount": "0.01"}
    assert pay_no_input["test_data"] == {}

    # Hotel requirement
    hotel_cases = api.post(ROOT, json={
        "requirement_text": "酒店预订与取消",
        "llm_config": {"mock_mode": True},
    }).json()["cases"]
    hotel_book = next(c for c in hotel_cases if c["title"] == "预订一间大床房")
    hotel_cancel = next(c for c in hotel_cases if c["title"] == "放弃取消")
    assert hotel_book["test_data"]["room_type"] == "大床房"
    assert hotel_book["test_data"]["guest_name"] == "测试住客"
    assert hotel_cancel["test_data"] == {}


def test_llm_generation_populates_test_data_and_drops_malformed_entries(api, monkeypatch):
    base = [c.model_dump(include=set(fn.DESIGN)) for c in fn.mock_cases("用户登录")]
    base[0]["test_data"] = {
        "username": "standard_user",
        "password": "llm_placeholder_password",
        "bad=key": "drop_me",
        "": "drop_empty_key",
        "bad_num": 42,
        "bad_obj": {"nested": "no"},
        "bad_nl": "a\nb",
        "extra": "keep_me",
    }
    base[1]["test_data"] = "not-a-dict-should-drop"
    base[2]["test_data"] = {}
    base[3]["test_data"] = {"amount": "88.50"}

    async def fake_chat(self, system, prompt, fallback):
        assert "test_data" in system
        return {"cases": base}, False

    monkeypatch.setattr(LLMClient, "chat_json", fake_chat)
    resp = api.post(ROOT, json={
        "requirement_text": "用户登录",
        "test_account": "standard_user",
        "test_password": "real_target_pw",
        "llm_config": {"api_key": "test-key", "mock_mode": False},
    })
    assert resp.status_code == 200
    data = resp.json()
    assert not data["session"]["used_mock"]
    # Normal login case keeps valid entries, drops malformed ones, and syncs plaintext test_password
    assert data["cases"][0]["test_data"] == {
        "username": "standard_user",
        "password": "real_target_pw",
        "extra": "keep_me",
    }
    # Non-dict test_data dropped cleanly to {} without rejecting the case
    assert data["cases"][1]["test_data"] == {}
    assert data["cases"][2]["test_data"] == {}
    assert data["cases"][3]["test_data"] == {"amount": "88.50"}


def test_target_password_patch_syncs_normal_login_cases_only(api):
    detail = api.post(ROOT, json={
        "requirement_text": "登录",
        "target_url": URL,
        "test_account": "standard_user",
        "test_password": "pw_v1",
        "llm_config": {"mock_mode": True},
    }).json()
    sid = detail["session"]["id"]
    url = f"{ROOT}/{sid}"
    api.put(url + "/cases", json={"cases": [
        {"title": "正常登录", "test_data": {"username": "standard_user", "password": "pw_v1"}},
        {"title": "错误密码登录", "test_data": {"username": "standard_user", "password": "wrong_123"}},
        {"title": "密码留空登录", "test_data": {"username": "standard_user", "password": ""}},
        {"title": "自定义密码登录", "test_data": {"username": "other", "password": "custom_edited"}},
        {"title": "取消操作", "test_data": {}},
    ]}).raise_for_status()

    updated = api.patch(url, json={"test_password": "pw_v2"}).json()
    by_title = {c["title"]: c["test_data"] for c in updated["cases"]}
    assert by_title["正常登录"] == {"username": "standard_user", "password": "pw_v2"}
    assert by_title["错误密码登录"] == {"username": "standard_user", "password": "wrong_123"}
    assert by_title["密码留空登录"] == {"username": "standard_user", "password": ""}
    assert by_title["自定义密码登录"] == {"username": "other", "password": "custom_edited"}
    assert by_title["取消操作"] == {}


@pytest.mark.asyncio
@pytest.mark.parametrize("mock_mode", [True, False])
async def test_stepgen_authoritative_test_data_and_intent_precedence(monkeypatch, mock_mode):
    session = fn.Target(target_url=URL, test_account="standard_user", test_password="secret_sauce")
    llm_steps = {
        "automation_steps": [
            {"action": "goto", "url": URL},
            {"action": "fill", "selector": "#user-name", "value": "llm_invented_user"},
            {"action": "fill", "selector": "#password", "value": "llm_invented_pass"},
            {"action": "click", "selector": "#login-button"},
            {"action": "assert_text", "text": "Products"},
        ]
    }
    chat = AsyncMock(return_value=(llm_steps, False))
    monkeypatch.setattr(sg.LLMClient, "chat_json", chat)
    cfg = LLMConfig(api_key="stub-key", mock_mode=mock_mode)

    # 1. Authoritative edited test_data overrides steps prose and target defaults
    case_edited = fn.FunctionalCase(
        title="正常登录",
        steps="输入用户名 standard_user 和密码",
        expected="Products",
        test_data={"username": "problem_user", "password": "edited_password"},
    )
    res = await sg.generate(session, case_edited, cfg, LOGIN_ELEMENTS)
    assert [(s.selector, s.value) for s in res.automation_steps if s.action == "fill"] == [
        ("#user-name", "problem_user"),
        ("#password", "edited_password"),
    ]
    if not mock_mode:
        # Target test_password must never be leaked to LLM
        assert "secret_sauce" not in str(chat.call_args)

    # 2. Intent wins: empty stays empty even if test_data has values
    case_empty = fn.FunctionalCase(
        title="密码留空登录",
        steps="输入用户名，密码留空点击登录",
        expected="Password is required",
        test_data={"username": "standard_user", "password": "secret_sauce"},
    )
    res_empty = await sg.generate(session, case_empty, cfg, LOGIN_ELEMENTS)
    assert [(s.selector, s.value) for s in res_empty.automation_steps if s.action == "fill"] == [
        ("#user-name", "standard_user"),
        ("#password", ""),
    ]

    # 3. Intent wins: wrong password uses test_data wrong value, NEVER valid target test_password
    case_wrong_td = fn.FunctionalCase(
        title="错误密码登录",
        steps="输入错误密码点击登录",
        expected="do not match",
        test_data={"username": "standard_user", "password": "my_wrong_pw"},
    )
    res_wrong_td = await sg.generate(session, case_wrong_td, cfg, LOGIN_ELEMENTS)
    assert [(s.selector, s.value) for s in res_wrong_td.automation_steps if s.action == "fill"] == [
        ("#user-name", "standard_user"),
        ("#password", "my_wrong_pw"),
    ]

    case_wrong_same = fn.FunctionalCase(
        title="错误密码登录",
        steps="输入错误密码点击登录",
        expected="do not match",
        test_data={"username": "standard_user", "password": "secret_sauce"},
    )
    res_wrong_same = await sg.generate(session, case_wrong_same, cfg, LOGIN_ELEMENTS)
    assert [(s.selector, s.value) for s in res_wrong_same.automation_steps if s.action == "fill"] == [
        ("#user-name", "standard_user"),
        ("#password", "wrong-password"),
    ]

    # 4. Intent wins: boundary literals (spaces/case) preserved verbatim
    case_boundary = fn.FunctionalCase(
        title="边界值登录",
        case_type="边界",
        steps="输入带前后空格的用户名和密码",
        expected="Products",
        test_data={"username": "  Alice ", "password": " Pass "},
    )
    res_boundary = await sg.generate(session, case_boundary, cfg, LOGIN_ELEMENTS)
    assert [(s.selector, s.value) for s in res_boundary.automation_steps if s.action == "fill"] == [
        ("#user-name", "  Alice "),
        ("#password", " Pass "),
    ]

    # 5. Plaintext password sync when test_data omits password or uses {{password}}
    case_sync = fn.FunctionalCase(
        title="正常登录",
        expected="Products",
        test_data={"username": "standard_user", "password": "{{password}}"},
    )
    res_sync = await sg.generate(session, case_sync, cfg, LOGIN_ELEMENTS)
    assert [(s.selector, s.value) for s in res_sync.automation_steps if s.action == "fill"] == [
        ("#user-name", "standard_user"),
        ("#password", "secret_sauce"),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("mock_mode", [True, False])
async def test_stepgen_non_login_test_data_and_regenerate_uses_edited_values(monkeypatch, mock_mode):
    pay_url = "https://example.com/pay"
    session = fn.Target(target_url=pay_url)
    llm_steps = {
        "automation_steps": [
            {"action": "goto", "url": pay_url},
            {"action": "fill", "selector": "#amount", "value": "10.00"},
            {"action": "fill", "selector": "#coupon", "value": "OLD"},
            {"action": "click", "selector": "#pay-btn"},
            {"action": "assert_text", "text": "支付成功"},
        ]
    }
    monkeypatch.setattr(sg.LLMClient, "chat_json", AsyncMock(return_value=(llm_steps, False)))
    cfg = LLMConfig(api_key="stub-key", mock_mode=mock_mode)

    case_v1 = fn.FunctionalCase(
        title="订单支付",
        steps="填写金额和优惠券并支付",
        expected="支付成功",
        test_data={"amount": "100.00", "coupon": "SAVE10"},
    )
    r1 = await sg.generate(session, case_v1, cfg, PAY_ELEMENTS)
    assert [(s.selector, s.value) for s in r1.automation_steps if s.action == "fill"] == [
        ("#amount", "100.00"),
        ("#coupon", "SAVE10"),
    ]

    # Edit test_data and regenerate -> uses edited values
    case_v2 = case_v1.model_copy(update={"test_data": {"amount": "250.50", "coupon": "VIP20"}})
    r2 = await sg.generate(session, case_v2, cfg, PAY_ELEMENTS)
    assert [(s.selector, s.value) for s in r2.automation_steps if s.action == "fill"] == [
        ("#amount", "250.50"),
        ("#coupon", "VIP20"),
    ]


def test_edited_test_data_regenerate_end_to_end_api(api, monkeypatch):
    monkeypatch.setattr(sg, "snapshot", AsyncMock(return_value=LOGIN_ELEMENTS))
    detail = api.post(ROOT, json={
        "requirement_text": "用户登录",
        "target_url": URL,
        "test_account": "standard_user",
        "test_password": "secret_sauce",
        "llm_config": {"mock_mode": True},
    }).json()
    sid = detail["session"]["id"]
    cid = detail["cases"][0]["id"]
    case_url = f"{ROOT}/{sid}/cases/{cid}"

    # Initial generate uses initial test_data
    first = api.post(case_url + "/generate-steps", json={"llm_config": {"mock_mode": True}}).json()
    assert [(s["selector"], s["value"]) for s in first["automation_steps"] if s["action"] == "fill"] == [
        ("#user-name", "standard_user"),
        ("#password", "secret_sauce"),
    ]

    # Edit test_data via PATCH and regenerate -> uses edited values
    api.patch(case_url, json={"test_data": {"username": "visual_user", "password": "new_pw_999"}}).raise_for_status()
    second = api.post(case_url + "/generate-steps", json={"llm_config": {"mock_mode": True}}).json()
    assert [(s["selector"], s["value"]) for s in second["automation_steps"] if s["action"] == "fill"] == [
        ("#user-name", "visual_user"),
        ("#password", "new_pw_999"),
    ]


@pytest.mark.asyncio
async def test_css_like_password_in_test_data_preserves_selector_fix():
    session = fn.Target(target_url=URL, test_account="standard_user", test_password="")
    case = fn.FunctionalCase(
        title="正常登录",
        expected="Products",
        test_data={"username": "standard_user", "password": "#password"},
    )
    res = await sg.generate(session, case, LLMConfig(mock_mode=True), LOGIN_ELEMENTS)
    fills = [(s.selector, s.value) for s in res.automation_steps if s.action == "fill"]
    assert fills[0] == ("#user-name", "standard_user")
    assert fills[1] == ('[name="password"]', "#password")
