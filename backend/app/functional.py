"""Functional test design, manual execution and spreadsheet interchange."""
from collections import Counter
from datetime import date, timedelta
from io import BytesIO
import re
import logging
from typing import Literal
from urllib.parse import urlsplit
from uuid import uuid4

from openpyxl import Workbook
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE, WriteOnlyCell
from pydantic import BaseModel, Field, field_validator, model_validator

from .db import utc_now
from .llm import LLMClient, LLMError
from .models import LLMConfig
from .workbench import read_spreadsheet


class Target(BaseModel):
    system_name: str = Field(default="", max_length=200)
    target_url: str = Field(default="", max_length=2000)
    environment: str = Field(default="", max_length=100)
    version_build: str = Field(default="", max_length=200)
    test_account: str = Field(default="", max_length=200)
    test_password: str = Field(default="", max_length=1024, pattern=r"^[^\x00-\x1f\x7f-\x9f\u2028\u2029]*$")
    browser_device: str = Field(default="", max_length=200)

    @field_validator("target_url")
    @classmethod
    def validate_url(cls, value):
        if value:
            if re.search(r"[\s\x00-\x1f\x7f-\x9f]", value):
                raise ValueError("网页地址不能含空白字符")
            parts = urlsplit(value)
            if (not value.lower().startswith(("http://", "https://")) or not parts.hostname
                    or parts.username is not None or "\\" in value):
                raise ValueError("请输入含主机名且不含凭据的 HTTP 或 HTTPS 地址")
            _ = parts.port  # Validate the port without normalizing the stored URL.
        return value

    def rows(self):
        return [("被测系统", self.system_name), ("网页地址", self.target_url),
                ("环境", self.environment), ("版本/构建", self.version_build),
                ("测试账号", self.test_account), ("浏览器/设备", self.browser_device)]


class UpdateSession(Target, extra="forbid"):
    title: str = Field(default="", max_length=500)

    @field_validator("*")
    @classmethod
    def valid_text(cls, value):
        if isinstance(value, str) and ILLEGAL_CHARACTERS_RE.search(value):
            raise ValueError("包含无效字符")
        return value


class CreateSession(UpdateSession):
    requirement_text: str = Field(max_length=50000)
    llm_config: LLMConfig = Field(default_factory=LLMConfig)

    @field_validator("requirement_text")
    @classmethod
    def nonempty(cls, value):
        if not value.strip() or ILLEGAL_CHARACTERS_RE.search(value):
            raise ValueError("需求不能为空")
        return value.strip()


class FunctionalSession(Target):
    id: str
    title: str
    requirement_text: str
    created_at: str
    updated_at: str
    used_mock: bool


class Oracle(BaseModel, extra="forbid"):
    # Operator and scope are fixed by the enclosing assertion.
    text: str = Field(min_length=1, max_length=2000, pattern=r"^[^\x00-\x1f\x7f-\x9f\u2028\u2029]+$")

    @model_validator(mode="after")
    def nonempty(self):
        if not self.text.strip() or "{{" in self.text:
            raise ValueError("无效断言预期")
        return self


class ControlMetadata(BaseModel, extra="forbid"):
    role: str = Field(default="", max_length=64)
    label: str = Field(default="", max_length=200)
    text: str = Field(default="", max_length=80)


class AutomationStep(BaseModel, extra="forbid"):
    action: Literal["goto", "click", "fill", "select", "assert_text",
                    "assert_visible", "assert_url_contains", "wait_ms"]
    selector: str = Field(default="", max_length=500)
    value: str = Field(default="", max_length=2000)
    text: str = Field(default="", max_length=2000)
    path: str = Field(default="", max_length=2000)
    url: str = Field(default="", max_length=2000)
    oracle: Oracle | None = None
    metadata: ControlMetadata | None = None
    ms: int = Field(default=0, ge=0, le=5000, strict=True)

    @model_validator(mode="after")
    def validate_step(self):
        allowed = {
            "goto": {"path", "url"}, "click": {"selector"}, "fill": {"selector", "value"},
            "select": {"selector", "value"}, "assert_visible": {"selector"},
            "assert_text": {"selector", "text"}, "assert_url_contains": {"text"}, "wait_ms": {"ms"},
        }
        if self.action in {"assert_text", "assert_url_contains", "assert_visible"}:
            allowed[self.action].add("oracle")
        if self.action in {"click", "fill", "select"}:
            allowed[self.action].add("metadata")
        for key, value in self:
            if key != "action" and value and key not in allowed[self.action]:
                raise ValueError(f"{self.action} 不支持 {key}")
            if isinstance(value, str) and re.search(r"[\x00-\x1f\x7f-\x9f\u2028\u2029]", value):
                raise ValueError("步骤包含无效字符")
        if self.action == "wait_ms" and "ms" not in self.model_fields_set:
            raise ValueError("缺少 ms")
        if re.search(r"\s", self.path + self.url) or "\\" in self.path:
            raise ValueError("地址包含无效字符")
        if self.path and not self.path.startswith("/"):
            raise ValueError("path 必须以 / 开头")
        if self.url:
            Target.validate_url(self.url)
        if self.action == "goto" and bool(self.path) == bool(self.url):
            raise ValueError("goto 需要 path 或 url 二选一")
        if self.action in ("click", "fill", "select", "assert_visible") and not self.selector.strip():
            raise ValueError("缺少 selector")
        if self.action == "fill" and "value" not in self.model_fields_set:
            raise ValueError("缺少 value")
        if self.action == "select" and not self.value:
            raise ValueError("缺少 value")
        if self.action in ("assert_text", "assert_url_contains") and not self.text.strip():
            raise ValueError("缺少 text")
        return self


class HealingEvent(BaseModel):
    step: int = Field(ge=1, le=50)
    kind: Literal["selector", "wait", "assert", "retry"]
    old: str = Field(default="", max_length=2600)
    new: str = Field(default="", max_length=2600)
    reason: str = Field(default="", max_length=500)
    phase: Literal["pre_run", "runtime"] = "runtime"


TEST_DATA_CONTROLS = r"[\x00-\x1f\x7f-\x9f\u2028\u2029]"


def validate_test_data(value):
    if not isinstance(value, dict):
        raise ValueError('测试数据 test_data 必须为键值对对象（如 {"username": "standard_user"}）')
    if len(value) > 50:
        raise ValueError("测试数据最多包含 50 个字段")
    cleaned = {}
    for raw_k, raw_v in value.items():
        if not isinstance(raw_k, str):
            raise ValueError("测试数据的键必须为字符串")
        key = raw_k.strip()
        if not key:
            raise ValueError("测试数据的键不能为空")
        if len(key) > 200:
            raise ValueError("测试数据的键长度不能超过 200 个字符")
        if "=" in key or re.search(TEST_DATA_CONTROLS, key) or ILLEGAL_CHARACTERS_RE.search(key):
            raise ValueError("测试数据的键不能包含等号、换行符或控制字符")
        if key in cleaned:
            raise ValueError(f"测试数据存在重复键：{key}")
        if not isinstance(raw_v, str):
            raise ValueError(f"测试数据键「{key}」的值必须为字符串")
        if len(raw_v) > 2000:
            raise ValueError(f"测试数据键「{key}」的值长度不能超过 2000 个字符")
        if re.search(TEST_DATA_CONTROLS, raw_v) or ILLEGAL_CHARACTERS_RE.search(raw_v):
            raise ValueError(f"测试数据键「{key}」的值不能包含换行符或控制字符")
        cleaned[key] = raw_v
    return cleaned


def format_test_data(data):
    if not data:
        return ""
    return "\n".join(f"{key}={value}" for key, value in data.items())


def parse_test_data_text(text):
    if not text or not text.strip():
        return {}
    parsed = {}
    for index, line in enumerate(text.splitlines(), 1):
        if not line.strip():
            continue
        if "=" not in line:
            raise ValueError(f"测试数据第 {index} 行缺少等号（应为 key=value 格式）")
        raw_key, raw_value = line.split("=", 1)
        key = raw_key.strip()
        if not key:
            raise ValueError(f"测试数据第 {index} 行的键不能为空")
        if key in parsed:
            raise ValueError(f"测试数据存在重复键：{key}")
        parsed[key] = raw_value
    return validate_test_data(parsed)


class FunctionalCase(BaseModel):
    failure_category: Literal["数据问题", "产品问题", "脚本问题", "环境问题", "未知问题"] | None = None
    failure_diagnosis: str | None = None
    failure_suggestion: str | None = None
    automation_healing_events: list[HealingEvent] = Field(default_factory=list, max_length=100)
    automation_healed_steps: list[AutomationStep] = Field(default_factory=list, max_length=50)
    automation_failure_kind: Literal["", "元素定位", "超时", "断言不符", "导航", "网络", "未知"] = ""
    automation_diagnosis: str = Field(default="", max_length=2000)
    id: str = Field(default="", max_length=128)
    session_id: str = ""
    module: str = Field(default="", max_length=200)
    test_point: str = Field(default="", max_length=500)
    title: str = Field(default="", max_length=500)
    priority: Literal["P0", "P1", "P2"] = "P1"
    case_type: Literal["正常", "异常", "边界", "状态流转"] = "正常"
    precondition: str = Field(default="", max_length=4000)
    test_data: dict[str, str] = Field(default_factory=dict)
    steps: str = Field(default="", max_length=12000)
    expected: str = Field(default="", max_length=4000)
    actual: str = Field(default="", max_length=4000)
    result: Literal["未执行", "通过", "失败", "阻塞"] = "未执行"
    note: str = Field(default="", max_length=4000)
    automation_steps: list[AutomationStep] = Field(default_factory=list, max_length=50)
    automation_status: Literal["未运行", "通过", "失败"] = "未运行"
    automation_screenshot_url: str = Field(default="", max_length=500)
    automation_duration_ms: int | None = Field(default=None, ge=0)
    automation_failed_step: int | None = Field(default=None, ge=1)
    automation_error: str = Field(default="", max_length=2000)
    automation_run_at: str = Field(default="", max_length=64)
    enabled: bool = True
    sort_order: int = Field(default=0, ge=0, le=2147483647)

    @field_validator("test_data", mode="before")
    @classmethod
    def check_test_data(cls, value):
        return validate_test_data(value)

    @field_validator("*", mode="before")
    @classmethod
    def clean(cls, value, info):
        if info.field_name == "test_data":
            return value
        if isinstance(value, str):
            if ILLEGAL_CHARACTERS_RE.search(value):
                raise ValueError("包含无效字符")
            if info.field_name == "steps":
                lines = [line.strip() for line in value.splitlines() if line.strip()]
                return "\n".join(f"{i}. " + re.sub(r"^\d+[.、)）]\s*", "", line)
                                 for i, line in enumerate(lines, 1))
        return value


class Review(BaseModel):
    cases: list[FunctionalCase]

    @field_validator("cases")
    @classmethod
    def unique_ids(cls, cases):
        ids = [case.id for case in cases if case.id]
        if len(ids) != len(set(ids)):
            raise ValueError("用例 ID 重复")
        return cases


class TestPoint(BaseModel):
    module: str
    test_point: str
    case_count: int


class Stats(BaseModel):
    target: Target
    total: int
    enabled: int
    executed: int
    passed: int
    failed: int
    blocked: int
    unexecuted: int
    pass_rate: float | None


class SessionSummary(BaseModel):
    session: FunctionalSession
    stats: Stats


class SessionDetail(SessionSummary):
    automation_cancelled: bool = False
    automation_completed: int = 0
    automation_pending: int = 0
    test_points: list[TestPoint]
    cases: list[FunctionalCase]


class DefectDraft(BaseModel):
    target: Target
    case_id: str
    title: str
    body: str


def stats(session, cases):
    target = Target(**session.model_dump(include=set(Target.model_fields)))
    counts = Counter(c.result for c in cases if c.enabled)
    executed = counts["通过"] + counts["失败"] + counts["阻塞"]
    return Stats(target=target, total=len(cases), enabled=sum(counts.values()), executed=executed,
                 passed=counts["通过"], failed=counts["失败"], blocked=counts["阻塞"],
                 unexecuted=counts["未执行"],
                 pass_rate=round(counts["通过"] * 100 / executed, 1) if executed else None)


def detail(session, cases):
    groups = Counter((c.module, c.test_point) for c in cases)
    points = [TestPoint(module=m, test_point=p, case_count=n) for (m, p), n in groups.items()]
    return SessionDetail(session=session, cases=cases, stats=stats(session, cases), test_points=points)


def draft(c, target):
    title = c.title.strip() or "未命名缺陷"
    if c.module.strip():
        title = f"[{c.module.strip()}] {title}"
    steps = re.sub(r"^\d+\. ", "# ", c.steps, flags=re.M)
    info = "".join(f"*{label}*：{' '.join(value.split()) or '待填写'}\n" for label, value in target.rows())
    data_block = f"h4. 测试数据\n{format_test_data(c.test_data)}\n" if c.test_data else ""
    body = (f"h3. {title}\n{info}"
            f"*前置条件*：{c.precondition}\n{data_block}h4. 操作步骤\n{steps}\n"
            f"h4. 预期结果\n{c.expected}\nh4. 实际结果\n{c.actual or '待补充'}\n*备注*：{c.note}")
    return DefectDraft(target=target.model_copy(update={"test_password": ""}), case_id=c.id, title=title, body=body)


HOTEL = [
    ("预订", "创建订单", "正常", "预订一间大床房", "明晚有大床房",
     "选择明天入住、后天离店\n填写住客姓名和手机号\n提交并打开订单详情", "仅生成一笔预订，房型、日期和总价与确认页一致"),
    ("预订", "必填校验", "异常", "遗漏住客姓名", "已选有房日期和房型",
     "填写有效手机号，姓名留空\n提交预订", "姓名旁提示必填，订单列表无新增记录"),
    ("预订", "日期边界", "边界", "入住和离店同日", "已打开日期选择器",
     "选择明天入住\n尝试选择明天离店", "同日不可选或提示离店日期须晚于入住日期，无法提交"),
    ("预订", "日期边界", "边界", "跨月预订一晚", "下月末有空房",
     "选择下月最后一天入住\n选择次月一日离店\n查看费用明细", "显示一晚，按入住当晚房价计费"),
    ("取消", "取消订单", "状态流转", "取消可免费取消的订单", "订单已确认且在免费取消期内",
     "打开订单点击取消\n确认取消并刷新", "状态变为已取消，不再显示取消入口"),
    ("取消", "取消订单", "正常", "放弃取消", "已确认订单允许取消",
     "点击取消订单\n关闭确认弹窗并刷新", "订单仍为已确认，预订信息保持不变"),
    ("入住", "办理入住", "状态流转", "已确认订单办理入住", "今日到店，前台已核验证件",
     "按订单号检索并分配空房\n确认入住后重新查询", "订单显示已入住，房号正确，对应房间标记为在住"),
    ("入住", "办理入住", "异常", "已取消订单禁止入住", "存在今日到店的已取消订单",
     "按订单号检索\n尝试办理入住", "入住操作不可用或提示订单已取消，未占用客房"),
]

SCENARIOS = [
    ("正常", "有效数据提交", "已准备符合规则的数据", "填写有效数据并确认\n刷新查看结果", "操作成功，刷新后结果与提交内容一致"),
    ("异常", "遗漏必填项", "已填写其余必填项", "清空首个必填项\n点击确认", "标出缺失项，原数据未改变"),
    ("边界", "最小允许值", "已确认输入下限", "输入允许的最小值\n提交并核对", "接受该值，无截断或偏移"),
    ("状态流转", "重复确认", "操作尚未提交", "连续两次点击确认\n刷新查看记录", "仅生效一次，状态与首次成功结果一致"),
    ("正常", "取消编辑", "已有可编辑记录", "修改一项内容\n取消并重新打开", "显示修改前的内容"),
    ("异常", "无权限访问", "已复制功能页地址", "切换到无权限账号\n直接打开地址", "提示无权限，不展示受限数据"),
    ("边界", "超过上限", "已确认输入上限", "输入超过上限一个单位的值\n尝试提交", "限制输入或提示超限，未保存非法值"),
    ("状态流转", "失败后重试", "已填写有效数据", "断网提交\n恢复网络后重试", "首次提示失败，重试成功且没有重复记录"),
]


def hotel_test_data(title):
    today = date.today()
    tomorrow = str(today + timedelta(days=1))
    day_after = str(today + timedelta(days=2))
    if title == "预订一间大床房":
        return {"room_type": "大床房", "checkin": tomorrow, "checkout": day_after,
                "guest_name": "测试住客", "phone": "13800000000"}
    if title == "遗漏住客姓名":
        return {"room_type": "大床房", "checkin": tomorrow, "checkout": day_after,
                "guest_name": "", "phone": "13800000000"}
    if title == "入住和离店同日":
        return {"checkin": tomorrow, "checkout": tomorrow}
    if title == "跨月预订一晚":
        return {"room_type": "大床房", "nights": "1"}
    if title == "已确认订单办理入住":
        return {"order_no": "ORD-20260101-001", "room_no": "801"}
    if title == "已取消订单禁止入住":
        return {"order_no": "ORD-CANCELLED-001"}
    return {}


def hotel_steps(title, test_data=None):
    if title not in ("预订一间大床房", "遗漏住客姓名"):
        return []
    missing = title == "遗漏住客姓名"
    today = date.today()
    td = test_data or {}
    room_type = td.get("room_type") or td.get("房型") or "大床房"
    checkin = td.get("checkin") or td.get("入住日期") or str(today + timedelta(days=1))
    checkout = td.get("checkout") or td.get("离店日期") or str(today + timedelta(days=2))
    guest_name = "" if missing else (td["guest_name"] if "guest_name" in td else td.get("住客姓名", "测试住客"))
    phone = td["phone"] if "phone" in td else td.get("手机号", "13800000000")
    return [
        AutomationStep(action="goto", path="/demo/hotel"),
        AutomationStep(action="select", selector="#room-type", value=room_type),
        AutomationStep(action="fill", selector="#checkin", value=checkin),
        AutomationStep(action="fill", selector="#checkout", value=checkout),
        AutomationStep(action="fill", selector="#guest-name", value=guest_name),
        AutomationStep(action="fill", selector="#phone", value=phone),
        AutomationStep(action="click", selector="#submit-booking"),
        AutomationStep(action="assert_text", selector="#name-error" if missing else "#booking-result",
                       text="住客姓名必填" if missing else "预订成功"),
    ]


def scenario_test_data(text, name, *, test_account="", test_password=""):
    if name in ("重复确认", "取消编辑", "无权限访问"):
        return {}
    if re.search(r"登录|login|密码|password|账号|username", text, re.I):
        account = test_account.strip() or "standard_user"
        password = test_password or "secret_sauce"
        if name in ("有效数据提交", "失败后重试"):
            return {"username": account, "password": password}
        if name == "遗漏必填项":
            return {"username": account, "password": ""}
        if name == "最小允许值":
            return {"username": "a", "password": "1"}
        if name == "超过上限":
            return {"username": "user_" + "x" * 64, "password": password}
    if re.search(r"支付|金额|充值|转账|退款|价格|费用|付款|余额|下单|订单|amount|price|pay", text, re.I):
        if name in ("有效数据提交", "失败后重试"):
            return {"amount": "100.00"}
        if name == "遗漏必填项":
            return {"amount": ""}
        if name == "最小允许值":
            return {"amount": "0.01"}
        if name == "超过上限":
            return {"amount": "999999.99"}
    if name in ("有效数据提交", "失败后重试"):
        return {"input": "测试数据"}
    if name == "遗漏必填项":
        return {"input": ""}
    if name == "最小允许值":
        return {"input": "1"}
    if name == "超过上限":
        return {"input": "x" * 64}
    return {}


def mock_cases(text, *, test_account="", test_password=""):
    rows = []
    is_hotel = bool(re.search(r"酒店|客房|入住|订房|hotel", text, re.I))
    if is_hotel:
        rows = [(m, p, k, t, pre, s, e, hotel_test_data(t)) for m, p, k, t, pre, s, e in HOTEL]
    else:
        lines = [s.strip()[:120] for s in re.split(r"[\n。；;]+", text) if s.strip()][:20] or ["需求"]
        for line in lines:
            parts = re.split(r"[:：]", line, maxsplit=1)
            module, point = parts[0][:40] or "功能", parts[-1] or line
            for kind, name, pre, steps, expected in SCENARIOS[:8 if len(lines) == 1 else 4]:
                td = scenario_test_data(line + " " + text, name,
                                        test_account=test_account, test_password=test_password)
                rows.append((module, point, kind, f"{point} - {name}", pre,
                             f"进入「{module}」，定位「{point}」\n{steps}", expected, td))
    return [FunctionalCase(module=m, test_point=p, title=t, case_type=k, precondition=pre,
                           test_data=td,
                           automation_steps=hotel_steps(t, td) if is_hotel else [],
                           steps=s, expected=e, priority="P0" if k in ("正常", "状态流转") else "P1")
            for m, p, k, t, pre, s, e, td in rows]


DESIGN = ("module", "test_point", "title", "priority", "case_type", "precondition", "steps", "expected")


STEP_PROMPT = (
    'automation_steps 为 2-50 个对象，每个含 action 和对应参数，仅允许 '
    'goto(url 或 path), click(selector), fill(selector,value), select(selector,value), '
    'assert_text(text,可选 selector), assert_visible(selector), assert_url_contains(text), '
    'wait_ms(ms 整数 0-5000)。首步 goto(url=target_url)，末步断言预期结果。'
    '多项预期每项独立断言，assert_text 和 assert_url_contains 加 oracle: {"text":"该步预期原文"}。'
    'assert_text 的 text 必须逐字复制页面可见文本，保留页面原语言，禁止翻译或编造；'
    '不确定确切原文时，优先用 assert_visible 断言错误元素，如 [data-test="error"] '
    '或 .error-message-container。'
    '若用例包含 test_data，必须以 test_data 中的键值对作为表单填值的权威数据，原样保留大小写和前后空格；'
    '未在 test_data 或用例中指定时才使用测试账号。'
    '逐字段判断留空、不输入、empty、blank，均为空时两项都填空字符串。'
    '错误密码、未注册用户、锁定账号必须使用对应测试值，禁止替换为正常凭据。不得编造账号密码，未知值留空。'
)
PASSWORD = r"password|passwd|passcode|pwd|密码|\bpass\b"
USERNAME = r"username|user|account|email|login|用户名|账号|帐号|邮箱|手机"
OTHER_PASSWORD = r"确认|新密码|原密码|旧密码|confirm|(?:new|old)[ _-]?(?:pass|pwd)|(?:password|pwd)[ _-]?(?:new|old)"
UNKNOWN_PASSWORD = "密码未知，已留空，请审核时填写测试密码"


USER_FIELD = r"(?:用户名|账号|帐号|邮箱|手机|\b(?:user(?:[ -]?name)?|account|email|login)\b)"
PASS_FIELD = rf"(?:{PASSWORD})"
EMPTY = r"(?:留空|[未不]填(?:写)?|[未不]输入|置空|清空|为空白?|是空白?|空白|empty\b|blank\b)"
FIELD_SUFFIX = r"[ \t]*(?:输入框|字段|框|field|box)?[ \t]*"
PAIR = rf"(?:{USER_FIELD}[ \t]*(?:和|与|及|、|and)[ \t]*{PASS_FIELD}|{PASS_FIELD}[ \t]*(?:和|与|及|、|and)[ \t]*{USER_FIELD})"
WRONG = r"错误的?密码|密码(?:输入)?(?:错误|不正确)|(?:wrong|incorrect|invalid) password"
MISSING_USER = r"未注册|不存在的?(?:用户|账号|帐号)|(?:用户(?:名)?|账号|帐号)不存在|unregistered|non[- ]?existent"
LOCKED = r"锁定|\blocked\b|locked_out_user"


def empty_field(label, text):
    after = rf"{FIELD_SUFFIX}(?:[:：=]|(?:is|are)[ \t]+left|is|are|left|均|都)?[ \t]*(?:{EMPTY}|空(?!格)|[\"“‘'][\"”’'])"
    before = r"(?:留空|清空|[未不]输入|[未不]填(?:写)?|(?<![留为置清非])空|\bempty|\bblank|do not (?:enter|fill))"
    return bool(re.search(rf"{label}{after}|{before}[ \t]*{label}", text, re.I))


def literal(label, text):
    # Only accept assigned or quoted values. Keep whitespace inside quotes intact.
    pattern = (rf"{label}{FIELD_SUFFIX}"
               r"(?:(?:输入|填写)(?:为|[:：=])?[ \t]*|(?:为|是|[:：=])[ \t]*|(?<=[ \t])(?=[A-Za-z0-9._@+-]*[_@0-9])|(?=[‘“\"'「`]))"
               r"(?:[‘“\"'「`]([^’”\"'」`\n]+)[’”\"'」`]|([^\s/、，。；,;‘’“”\"'「」`]+))")
    for match in re.finditer(pattern, text, re.I):
        value = match[1] or match[2]
        if not match[1] and re.search(r"[一-龥]", value) and (
                not re.search(r"[0-9@_]", value) or re.search(r"必填|默认|配置|手动|组合|字母|数字|请|位", value)):
            continue
        if not match[1] and (value.lower() in (
                "正确", "错误", "未知", "为空", "空", "空白", "输入", "填写", "正确密码", "错误密码",
                "and", "empty", "is", "field", "input", "box", "required", "correct", "wrong",
                "valid", "invalid", "incorrect", "non-empty") or re.search(r"留空|[未不]输入|正确|错误|未注册|不存在|锁定|空格", value)):
            continue
        if len(value) <= 2000:
            return value
    return ""


def action_text(case):
    return "\n".join((case.steps, case.title, case.test_point))


def login_case(case):
    description = action_text(case)
    if re.search(r"(?<!未)注册|(?:修改|更改|重置|找回)密码|\bregister\b|sign[ -]?up|registration|(?:change|reset) password",
                 description, re.I):
        return False
    return re.search(rf"登录|密码|login|password|用户名|username|{MISSING_USER}|{LOCKED}", description, re.I)


FIELD_ALIAS_GROUPS = (
    ("guestname", "guest", "住客姓名", "入住人姓名", "入住人", "姓名", "name"),
    ("roomtype", "room", "房型", "房间类型"),
    ("checkin", "checkindate", "入住日期", "入住"),
    ("checkout", "checkoutdate", "离店日期", "离店"),
    ("phone", "mobile", "tel", "telephone", "手机号", "手机", "联系电话", "电话"),
    ("amount", "price", "money", "total", "fee", "金额", "价格", "费用", "充值金额", "支付金额", "转账金额", "退款金额"),
    ("keyword", "query", "search", "q", "关键词", "关键字", "搜索词", "搜索"),
    ("quantity", "qty", "count", "num", "数量"),
    ("orderno", "orderid", "订单号", "订单编号", "单号"),
    ("roomno", "房号", "房间号"),
    ("email", "mail", "邮箱", "电子邮箱"),
    ("coupon", "promo", "promocode", "优惠券", "折扣码"),
    ("remark", "memo", "note", "备注", "说明"),
    ("captcha", "code", "verifycode", "验证码"),
)


def normalize_field_key(value):
    return re.sub(r"[\s_\-]+", "", str(value or "")).lower()


def _alias_group(normalized):
    for idx, group in enumerate(FIELD_ALIAS_GROUPS):
        if normalized in group:
            return idx
    return None


def test_data_key(test_data, role):
    if not test_data:
        return None
    if role == "password":
        for key in ("password", "密码", "passwd", "pwd"):
            if key in test_data:
                return key
        for key in test_data:
            if re.search(OTHER_PASSWORD, key, re.I):
                continue
            if re.search(PASSWORD, key, re.I):
                return key
        return None
    if role == "username":
        for key in ("username", "user_name", "用户名", "账号", "帐号", "account", "email", "user"):
            if key in test_data:
                return key
        for key in test_data:
            if re.search(PASSWORD, key, re.I):
                continue
            if re.search(USERNAME, key, re.I):
                return key
        return None
    return None


def match_test_data_key(selector, test_data, *, element=None, exclude=()):
    if not test_data:
        return None
    candidates_text = []
    if selector:
        # Extract attribute values and id/class identifiers from CSS selector.
        for attr_val in re.findall(r'=\s*["\']([^"\']+)["\']', selector):
            candidates_text.append(attr_val)
        for ident in re.findall(r"#([A-Za-z_][\w-]*)", selector):
            candidates_text.append(ident)
        candidates_text.append(selector)
    if element:
        for attr in ("id", "name", "data-test", "placeholder", "label", "aria-label"):
            if element.get(attr):
                candidates_text.append(element[attr])
    norm_candidates = [normalize_field_key(t) for t in candidates_text if t]
    cand_groups = {_alias_group(c) for c in norm_candidates} - {None}

    is_other_password_target = bool(
        re.search(OTHER_PASSWORD, selector or "", re.I)
        or (element and re.search(OTHER_PASSWORD, " ".join(str(element.get(a, "")) for a in ("id", "name", "data-test", "placeholder", "label", "aria-label")), re.I))
    )

    def _allowed(key):
        if key in exclude:
            return False
        if is_other_password_target and re.search(PASSWORD, key, re.I) and not re.search(OTHER_PASSWORD, key, re.I):
            return False
        return True

    # 1. Exact normalized match
    for key in test_data:
        if not _allowed(key):
            continue
        nk = normalize_field_key(key)
        if nk and nk in norm_candidates:
            return key
    # 2. Alias group match
    for key in test_data:
        if not _allowed(key):
            continue
        nk = normalize_field_key(key)
        grp = _alias_group(nk)
        if grp is not None and grp in cand_groups:
            return key
    # 3. Substring match on explicit identifiers (for composite ids like "pay-amount" vs "amount")
    for key in test_data:
        if not _allowed(key):
            continue
        nk = normalize_field_key(key)
        if len(nk) >= 3 and any(nk in c for c in norm_candidates[:-1] if c):
            return key
    return None


def _intent_text(case):
    text = action_text(case)
    quoted = r"""[‘“"'「`][^’”"'」`\n]+[’”"'」`]"""
    intent = re.sub(quoted, "…", text)
    return re.sub(r"非空|\bnon[ -]?empty\b", "…", intent, flags=re.I)


def _is_negative_password_intent(case):
    intent = _intent_text(case)
    both = empty_field(PAIR, intent) or re.search(
        r"(?:两项登录凭据|两项凭据|账号密码|用户名密码)(?:均|都)?(?:为空|留空)|both credentials (?:are )?(?:empty|blank)",
        intent, re.I)
    if both or empty_field(PASS_FIELD, intent):
        return True
    if re.search(rf"{PASS_FIELD}{FIELD_SUFFIX}(?:输入|为|[:：=])?[ \t]*纯空格|纯空格[ \t]*{PASS_FIELD}", intent, re.I):
        return True
    if re.search(WRONG, intent, re.I):
        return True
    return False


def sync_case_password_data(case, test_password, *, old_password=None):
    """Sync plaintext target test_password into normal login case test_data without overriding intent."""
    if not login_case(case) or _is_negative_password_intent(case):
        return case
    pw_key = test_data_key(case.test_data, "password")
    if old_password is not None:
        # Target PATCH update: only sync existing password entries matching previous target password or placeholder.
        if pw_key is None:
            return case
        current = case.test_data[pw_key]
        if current in (old_password, "{{password}}") or (old_password == "" and current == ""):
            return case.model_copy(update={"test_data": {**case.test_data, pw_key: test_password}})
        return case
    # Generation-time sync when target.test_password is provided.
    if not test_password:
        return case
    if literal(PASS_FIELD, action_text(case)):
        return case
    if pw_key is not None:
        return case.model_copy(update={"test_data": {**case.test_data, pw_key: test_password}})
    if test_data_key(case.test_data, "username") is not None:
        return case.model_copy(update={"test_data": {**case.test_data, "password": test_password}})
    return case


def sync_session_password_data(cases, old_password, new_password):
    if new_password == old_password:
        return cases
    return [sync_case_password_data(case, new_password, old_password=old_password) for case in cases]


def credential_intents(case, account, *, test_password=""):
    text = action_text(case)
    intent = _intent_text(case)
    both = empty_field(PAIR, intent) or re.search(
        r"(?:两项登录凭据|两项凭据|账号密码|用户名密码)(?:均|都)?(?:为空|留空)|both credentials (?:are )?(?:empty|blank)",
        intent, re.I)

    user_key = test_data_key(case.test_data, "username")
    pass_key = test_data_key(case.test_data, "password")
    has_td_user = user_key is not None
    td_user = case.test_data[user_key] if has_td_user else ""
    has_td_pass = pass_key is not None
    td_pass = case.test_data[pass_key] if has_td_pass else ""

    def resolve(label, name, scenarios, default, has_td, td_val, *, valid_secret=""):
        if both or empty_field(label, intent):
            return "", f"用例要求{name}留空，已将自动化步骤中的{name}清空"
        if re.search(rf"{label}{FIELD_SUFFIX}(?:输入|为|[:：=])?[ \t]*纯空格|纯空格[ \t]*{label}", intent, re.I):
            space_val = td_val if has_td and td_val and not td_val.strip() else " "
            return space_val, f"用例要求{name}仅含空格"
        for pattern, fallback, reason in scenarios:
            if re.search(pattern, intent, re.I):
                if has_td and td_val and td_val != "{{password}}":
                    is_same_valid_secret = bool(valid_secret and td_val == valid_secret)
                    is_same_normal_account = bool(
                        pattern in (MISSING_USER, LOCKED) and account.strip() and td_val == account.strip()
                    )
                    if not is_same_valid_secret and not is_same_normal_account:
                        return td_val, f"用例要求{reason}，已使用测试数据中的{name}"
                value = literal(rf"(?:{pattern})(?:的?{label})?", text) or literal(label, text)
                if not value or (pattern == MISSING_USER and value == account.strip()) or (
                    valid_secret and value == valid_secret
                ):
                    return fallback, f"用例要求{reason}，已使用占位值 {fallback}，请审核"
                return value, f"用例要求{reason}，已修正自动化步骤中的{name}"
        if has_td:
            return td_val, ""
        return literal(label, text) or literal(label, case.precondition) or default, ""

    user = resolve(USER_FIELD, "用户名", [
        (MISSING_USER, "nonexistent_user", "未注册用户"),
        (LOCKED, "locked_out_user", "锁定账号"),
    ], account.strip(), has_td_user, td_user)
    password = resolve(PASS_FIELD, "密码", [(WRONG, "wrong-password", "错误密码")], "",
                       has_td_pass, td_pass, valid_secret=test_password)
    if not password[1] and test_password and (
        (not has_td_pass and password[0] in ("", "{{password}}"))
        or (has_td_pass and password[0] == "{{password}}")
    ):
        password = (test_password, "")
    elif "{{password}}" in password[0]:
        password = ("wrong-password" if password[1] else "", password[1])
    controls = r"[\x00-\x1f\x7f-\x9f\u2028\u2029]"
    return {role: (re.sub(controls, "", value), warning)
            for role, (value, warning) in (("username", user), ("password", password))}


def credentials(case, account):
    intents = credential_intents(case, account)
    return intents["username"][0], intents["password"][0]


FILL_ERROR = "填值选择器无效或误用了凭据，未能唯一定位用户名或密码输入框"
HTML_TAGS = (
    r"(?i:a|article|aside|blockquote|body|button|dd|details|dialog|div|dl|dt|"
    r"fieldset|figcaption|figure|footer|form|h[1-6]|header|html|input|label|"
    r"legend|li|main|menu|nav|ol|p|pre|search|section|select|slot|span|summary|"
    r"table|tbody|td|textarea|tfoot|th|thead|tr|ul)"
)
CUSTOM_TAG = r"[a-z][a-z0-9]*-[a-z0-9-]+"


def selector_syntax(selector):
    s = selector.strip()
    if not s or s in {"#", ".", "[]"} or (s.startswith("[") and "]" not in s):
        return False
    if s == "*":
        return True
    if re.match(r"^(?:text|id|role|placeholder|name|label|title|alt|aria-label|data-[a-z0-9-]+)=.+", s, re.I):
        return True
    if "@" in re.sub(r"\[[^\]]*\]", "", s):
        return False
    if re.search(r"(?:^|[\s>+~*(,])(?:#[\w\\-]+|\.[a-zA-Z_-][\w-]*|\[[^\]]+\]|:[a-zA-Z-]+)", s):
        return True
    if re.search(rf"(?:{HTML_TAGS}|{CUSTOM_TAG})(?:#[\w\\-]+|\.[a-zA-Z_-][\w-]*|\[[^\]]+\]|:[a-zA-Z-]+)", s):
        return True
    part = rf"(?:\*|{HTML_TAGS}|{CUSTOM_TAG})"
    if re.fullmatch(rf"{part}(?:\s*(?:[>+~,]|\s)\s*{part})*", s):
        return s != "wrong-password"
    return False


def mask_secrets(value, secrets, replacement="[REDACTED]"):
    items = sorted({s for raw in secrets if raw for s in (raw, raw.strip()) if len(s) >= 4},
                   key=len, reverse=True)
    if not items:
        return value
    if isinstance(value, str):
        for secret in items:
            value = value.replace(secret, replacement)
        return value
    if isinstance(value, (list, tuple)):
        return [mask_secrets(item, items, replacement) for item in value]
    if isinstance(value, dict):
        return {k: mask_secrets(v, items, replacement) for k, v in value.items()}
    return value


def invalid_fill(step, account="", password=""):
    if step.action != "fill":
        return False
    selector = step.selector.strip()
    if not selector:
        return True
    acct = (account or "").strip()
    pwd = (password or "").strip()
    if selector in {v for v in (acct, pwd) if v}:
        return True
    if len(pwd) >= 4 and pwd in selector:
        return True
    return not selector_syntax(selector)


def check_fills(steps, account="", password=""):
    for index, step in enumerate(steps, 1):
        if invalid_fill(step, account, password):
            raise ValueError(f"第 {index} 步{FILL_ERROR}")


def _apply_non_login_test_data(case, step, *, element=None, exclude=()):
    if not case.test_data or step.action not in ("fill", "select"):
        return False
    td_key = match_test_data_key(step.selector, case.test_data, element=element, exclude=exclude)
    if td_key is None:
        return False
    value = case.test_data[td_key]
    intent = _intent_text(case)
    # Respect explicit empty-field intent on matched field when filling.
    if step.action == "fill":
        alias_patterns = [re.escape(td_key)]
        grp = _alias_group(normalize_field_key(td_key))
        if grp is not None:
            alias_patterns.extend(re.escape(alias) for alias in FIELD_ALIAS_GROUPS[grp] if len(alias) >= 2)
        if empty_field("(?:" + "|".join(dict.fromkeys(alias_patterns)) + ")", intent):
            value = ""
    if step.action == "select" and not value:
        return False
    if step.action == "fill" and value and step.selector.strip() == value.strip():
        raise ValueError(FILL_ERROR)
    step.value = value
    return True


def constrain_fills(case, account, steps, warnings, roles, *, blank_unknown=False, test_password="", elements=None):
    check_fills(steps, account, test_password)
    element_by_selector = {}
    if elements:
        from .stepgen import selectors as element_selectors
        for el in elements:
            for sel in element_selectors(el):
                element_by_selector[sel] = el if sel not in element_by_selector else None
    if not login_case(case):
        for step in steps:
            if step.action == "fill" and "{{password}}" in step.value:
                step.value = ""
                if "无法识别登录字段，已留空，请审核" not in warnings:
                    warnings.append("无法识别登录字段，已留空，请审核")
                continue
            _apply_non_login_test_data(case, step, element=element_by_selector.get(step.selector))
        return steps

    intents = credential_intents(case, account, test_password=test_password)
    user_key = test_data_key(case.test_data, "username")
    pass_key = test_data_key(case.test_data, "password")
    login_keys = tuple(k for k in (user_key, pass_key) if k is not None)
    login = True
    for step in steps:
        if step.action == "select":
            _apply_non_login_test_data(case, step, element=element_by_selector.get(step.selector), exclude=login_keys)
            continue
        if step.action != "fill":
            continue
        role = roles.get(step.selector)
        if role == "other_password" or re.search(OTHER_PASSWORD, step.selector, re.I):
            _apply_non_login_test_data(case, step, element=element_by_selector.get(step.selector), exclude=login_keys)
            continue
        if not role:
            if re.search(PASSWORD, step.selector, re.I):
                role = "password"
            elif re.search(USERNAME, step.selector, re.I):
                role = "username"
        if role in intents:
            value, warning = intents[role]
            if warning and warning not in warnings:
                warnings.append(warning)
            has_explicit_empty = (role == "password" and pass_key is not None and case.test_data[pass_key] == "") or (
                role == "username" and user_key is not None and case.test_data[user_key] == ""
            )
            if not value and not warning and not has_explicit_empty:
                warnings.append(UNKNOWN_PASSWORD if role == "password" else "账号未知，已留空，请审核时填写测试账号")
            if invalid_fill(step.model_copy(update={"value": value}), account, test_password):
                raise ValueError(FILL_ERROR)
            step.value = value
        elif _apply_non_login_test_data(case, step, element=element_by_selector.get(step.selector), exclude=login_keys):
            continue
        elif blank_unknown or (login and not role) or "{{password}}" in step.value:
            step.value = ""
            warnings.append("无法识别登录字段，已留空，请审核")
    return steps


def origin(url):
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username is not None:
        raise ValueError("仅允许无凭据的 HTTP(S) 地址")
    default = 443 if parts.scheme == "https" else 80
    return parts.scheme, parts.hostname, parts.port if parts.port is not None else default


def local_demo(url):
    parts = urlsplit(url)
    return (parts.hostname in {"localhost", "127.0.0.1", "::1"}
            and parts.path.startswith("/demo/") and ".." not in parts.path and "%" not in parts.path)


def safe_selector(selector):
    return ">>" not in selector and not re.match(r"\s*(?:(?:xpath|css)\s*=|\(*//|\.\.)", selector, re.I)


def validate_generated_steps(steps, target, *, allow_demo_path=False):
    if not target or not steps or steps[0].action != "goto":
        raise ValueError("缺少目标或首步 goto")
    first = steps[0]
    if first.url != target and not (allow_demo_path and local_demo(target)
                                    and first.path == urlsplit(target).path):
        raise ValueError("首步必须 goto 到 target_url")
    if not steps[-1].action.startswith("assert_"):
        raise ValueError("末步必须断言")
    allowed = origin(target)
    check_fills(steps)
    for step in steps:
        if step.url and origin(step.url) != allowed or step.path.startswith("//"):
            raise ValueError("禁止跨源导航")
        if not safe_selector(step.selector):
            raise ValueError("不支持此选择器")


def generated_cases(data, client, account="", target_url="", test_password=""):
    rows = data["cases"]
    if not isinstance(rows, list) or not 8 <= len(rows) <= 100:
        raise ValueError
    cases = []
    for row in rows:
        cases.append(_generated_case(row, client, account, target_url, test_password))
    if len({c.case_type for c in cases}) != 4:
        raise ValueError
    return cases


def expectation_parts(expected):
    return [part.strip() for part in re.split(r"[；;，、。\n]|\s+and\s+", expected, flags=re.I)
            if part.strip()]


def attach_oracles(steps, expected, *, model_generated=True):
    """Bind generated assertions to case text, never to model-provided evidence."""
    checks = [s for s in steps if s.action in {"assert_text", "assert_url_contains"}
              or (s.action == "assert_visible" and s.oracle)]
    parts = expectation_parts(expected)
    for index, step in enumerate(checks):
        step.oracle = None
        if len(parts) == len(checks) > 1:
            target = parts[index]
        elif step.text in parts or step.text == expected.strip():
            target = step.text
        elif model_generated:
            target = expected.strip()
        else:
            continue
        if target and len(target) <= 2000 and "{{" not in target and target.isprintable():
            step.oracle = Oracle(text=target)


def sanitize_llm_test_data(raw, client):
    """Keep valid string key=value pairs from LLM output; drop malformed entries."""
    if not isinstance(raw, dict):
        return {}
    cleaned = {}
    for raw_k, raw_v in raw.items():
        if len(cleaned) >= 50:
            break
        if not isinstance(raw_k, str) or not isinstance(raw_v, str):
            continue
        key = raw_k.strip()
        if not key or len(key) > 200 or len(raw_v) > 2000:
            continue
        if "=" in key or re.search(TEST_DATA_CONTROLS, key) or ILLEGAL_CHARACTERS_RE.search(key):
            continue
        if re.search(TEST_DATA_CONTROLS, raw_v) or ILLEGAL_CHARACTERS_RE.search(raw_v):
            continue
        if client.redact(key) != key or client.redact(raw_v) != raw_v:
            continue
        if key not in cleaned:
            cleaned[key] = raw_v
    return cleaned


def _generated_case(row, client, account, target_url, test_password):
    fields = {}
    for key in DESIGN:
        value = row[key]
        if not isinstance(value, str) or not value.strip() or client.redact(value) != value:
            raise ValueError
        fields[key] = value.strip()
    fields["priority"] = fields["priority"].upper()
    fields["test_data"] = sanitize_llm_test_data(row.get("test_data"), client)
    case = FunctionalCase(**fields)
    case = sync_case_password_data(case, test_password)
    raw = row.get("automation_steps")
    if target_url and raw and client.redact(raw) == raw:
        try:
            steps = FunctionalCase(automation_steps=raw).automation_steps
            validate_generated_steps(steps, target_url, allow_demo_path=True)
            for step in steps:
                if "metadata" in step.model_fields_set:
                    step.metadata = None
                    step.model_fields_set.discard("metadata")
            attach_oracles(steps, case.expected)
            case.automation_steps = constrain_fills(case, account, steps, [], {}, blank_unknown=True, test_password=test_password)
        except ValueError as exc:
            if FILL_ERROR in str(exc):
                case.note = FILL_ERROR + "，已丢弃自动化步骤，请重新生成"
    return case


async def generate(request):
    validated = []

    def validate(data):
        rows = data.get("cases")
        if not isinstance(rows, list):
            return False
        for row in rows[:100]:
            try:
                validated.append(_generated_case(row, client, client.redact(request.test_account), request.target_url, request.test_password))
            except (KeyError, ValueError, TypeError):
                continue
        if len(rows) != len(validated):
            logging.getLogger(__name__).warning("已丢弃 %d 条无效或超限功能用例", len(rows) - len(validated))
        return bool(validated)

    client = LLMClient(request.llm_config, validate=validate)
    text = client.redact(request.requirement_text)
    title = client.redact(request.title.strip()) or text[:60]
    fallback = mock_cases(text, test_account=client.redact(request.test_account),
                          test_password=client.redact(request.test_password))
    prompt = ('按需求拆解模块和测试点，输出 JSON {"cases":[...]}，8至100条人工功能用例。'
              '每条必须包含非空字符串字段 ' + ", ".join(DESIGN) +
              '，以及可选对象字段 test_data（键和值均为字符串的键值对，如 {"username":"standard_user","password":"secret_sauce"} 或 {"amount":"100.00"}；无需输入数据的用例设为 {}）。'
              'priority 取 P0/P1/P2，case_type 需覆盖正常、异常、边界、状态流转。'
              'steps 按行编号，给出具体数据和可观察的预期结果。')
    if request.target_url:
        prompt += "每条用例必须包含 " + STEP_PROMPT + " target_url=" + client.redact(request.target_url)
    try:
        data, used_mock = await client.chat_json(prompt, text, {"cases": [
            c.model_dump(include=set(DESIGN) | {"test_data"}) for c in fallback
        ]})
        cases = fallback if used_mock else validated or generated_cases(
            data, client, client.redact(request.test_account), request.target_url, request.test_password)
    except LLMError:
        raise
    except (RuntimeError, ValueError, TypeError, KeyError):
        cases, used_mock = fallback, True
    now = utc_now()
    session = FunctionalSession(id=uuid4().hex, title=title, requirement_text=text,
                                created_at=now, updated_at=now, used_mock=used_mock,
                                **request.model_dump(include=set(Target.model_fields)))
    return session, cases


HEADERS = "模块 测试点 用例标题 优先级 类型 前置条件 测试数据 操作步骤 预期结果 实际结果 执行结果 备注".split()
COLUMNS = ("module", "test_point", "title", "priority", "case_type", "precondition", "test_data",
           "steps", "expected", "actual", "result", "note")
LEGACY_HEADERS = "模块 测试点 用例标题 优先级 类型 前置条件 操作步骤 预期结果 实际结果 执行结果 备注".split()
LEGACY_COLUMNS = DESIGN + ("actual", "result", "note")


def export_cases(cases, target):
    book = Workbook(write_only=True)
    sheet = book.create_sheet("用例")
    sheet.freeze_panes = "A2"
    sheet.append(HEADERS)
    for c in cases:
        row = [WriteOnlyCell(sheet, value=format_test_data(c.test_data) if key == "test_data" else getattr(c, key))
               for key in COLUMNS]
        for cell in row:
            cell.data_type = "s"  # Never interpret a tester's input as a formula.
        sheet.append(row)
    sheet = book.create_sheet("被测对象")
    sheet.append(["字段名", "值"])
    for label, value in target.rows():
        cell = WriteOnlyCell(sheet, value=value)
        cell.data_type = "s"
        sheet.append([label, cell])
    stream = BytesIO()
    book.save(stream)
    return stream.getvalue()


def clean_row(row):
    cells = ["" if value is None else str(value).strip() for value in row]
    while cells and not cells[-1]:
        cells.pop()
    return cells


def parse_rows(rows):
    header = clean_row(next(rows, ()))
    if header == HEADERS:
        columns = COLUMNS
    elif header == LEGACY_HEADERS:
        columns = LEGACY_COLUMNS
    else:
        raise ValueError
    cases = []
    for index, raw_row in enumerate(rows):
        cells = ["" if value is None else str(value) for value in raw_row]
        while cells and not cells[-1].strip():
            cells.pop()
        if index >= 2000 or len(cells) > len(columns):
            raise ValueError
        fields = {}
        for key, raw_value in zip(columns, cells):
            if key == "test_data":
                if raw_value.strip():
                    fields["test_data"] = parse_test_data_text(raw_value)
            else:
                cleaned = raw_value.strip()
                if cleaned:
                    fields[key] = cleaned
        if "priority" in fields:
            fields["priority"] = fields["priority"].upper()
        if fields:
            cases.append(FunctionalCase(**fields))
    if not cases:
        raise ValueError
    return cases


def import_cases(filename, content):
    return read_spreadsheet(filename, content, parse_rows)


def append_cases(sid, existing, additions):
    order = max((c.sort_order for c in existing), default=-1) + 1
    for i, c in enumerate(additions, order):
        c.id = uuid4().hex
        c.session_id = sid
        if "sort_order" not in c.model_fields_set:
            c.sort_order = min(i, 2147483647)
        existing.append(c)
    return existing


EVIDENCE_DEFAULTS = {
    name: field.get_default(call_default_factory=True) for name, field in FunctionalCase.model_fields.items()
    if name.startswith(("automation_", "failure_")) and name != "automation_steps"
}


def evidence_defaults():
    # model_copy(update=...) assigns by reference, so each case needs fresh lists.
    return {k: v.copy() if isinstance(v, list) else v for k, v in EVIDENCE_DEFAULTS.items()}


def merge(original, changes, *, allow_evidence=False):
    fields = {key: getattr(changes, key) for key in changes.model_fields_set - {"id", "session_id"}}
    if not allow_evidence:
        for key in EVIDENCE_DEFAULTS:
            fields.pop(key, None)
        if "automation_steps" in fields and changes.automation_steps != original.automation_steps:
            fields.update(evidence_defaults())
    return original.model_copy(update=fields)


def replace_cases(sid, existing, reviewed):
    by_id = {c.id: c for c in existing}
    saved = []
    for i, c in enumerate(reviewed):
        if "sort_order" not in c.model_fields_set:
            c.sort_order = i
        if c.id:
            saved.append(merge(by_id.pop(c.id), c))
        else:
            c.id = uuid4().hex
            c.session_id = sid
            saved.append(c.model_copy(update=evidence_defaults()))
    return saved
