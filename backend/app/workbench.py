"""Run summaries, human-confirmed draft material and case interchange."""
import csv
import re
from datetime import datetime
from io import BytesIO, StringIO
from zipfile import ZipFile

from openpyxl import Workbook, load_workbook
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE

from .models import WorkflowRun

MAX_BYTES = 5 * 1024 * 1024
FIELDS = "id title category priority preconditions steps expected method path expected_status enabled".split()
HEADERS = "用例ID 标题 类型/方法 优先级 前置条件 步骤 预期结果 接口方法 接口路径 期望状态码 启用".split()


def records(value):
    return [row for row in value if isinstance(row, dict)] if isinstance(value, list) else []


def output(state):
    return state.output if isinstance(state.output, dict) else {}


def cases_for_export(run):
    generated, reviewed = [], []
    for state in run.node_states.values():
        data = output(state)
        if isinstance(data.get("test_cases"), list):
            if state.node_type == "human_review" or data.get("approved") is True:
                reviewed.append(records(data["test_cases"]))
            else:
                generated.append(records(data["test_cases"]))
    return [case for group in (reviewed or generated) for case in group]


def outcome(row):
    if isinstance(row.get("passed"), bool):
        return row["passed"]
    status = str(row.get("status", "")).lower()
    if status in ("pass", "passed", "success"):
        return True
    if status in ("fail", "failed", "error"):
        return False
    return None


def executions(run):
    results, embedded = [], []
    for state in run.node_states.values():
        data = output(state)
        for field in ("results", "execution_results", "test_cases"):
            rows = records(data.get(field))
            if field == "results":
                rows += records(state.output)
            for row in rows:
                passed = outcome(row)
                if passed is not None:
                    (embedded if field == "test_cases" else results).append((state, row, passed))
    # Generated and reviewed definitions are not additional executions.
    executed_ids = {str(row["id"]) for _, row, _ in results if row.get("id")}
    for item in reversed(embedded):
        case_id = item[1].get("id")
        if case_id:
            if str(case_id) in executed_ids:
                continue
            executed_ids.add(str(case_id))
        results.append(item)
    return results


def metrics(run):
    rows = executions(run)
    total = len(rows)
    passed = sum(p for _, _, p in rows)
    return dict(total=total, passed=passed, failed=total - passed,
                pass_rate=round(100 * passed / total, 2) if total else None)


def report(run: WorkflowRun, previous: WorkflowRun | None):
    counts = dict.fromkeys("success failed skipped paused running pending".split(), 0)
    details = []
    for node in run.node_states.values():
        status = "paused" if node.status == "paused_for_review" else node.status.value
        counts[status] += 1
        details.append(dict(node_id=node.node_id, label=node.label, status=status,
                            duration_ms=node.duration_ms))
    cases = metrics(run)
    comparison = duration = None
    if previous:
        before = metrics(previous)["pass_rate"]
        now = cases["pass_rate"]
        delta = round(now - before, 2) if None not in (now, before) else None
        comparison = dict(run_id=previous.run_id, pass_rate=before, pass_rate_delta=delta)
    if run.finished_at:
        elapsed = datetime.fromisoformat(run.finished_at) - datetime.fromisoformat(run.created_at)
        duration = round(elapsed.total_seconds() * 1000)
    return dict(run_id=run.run_id, workflow_id=run.workflow_id, status=run.status,
                created_at=run.created_at, finished_at=run.finished_at, duration_ms=duration,
                nodes=dict(total=len(details), **counts), cases=cases,
                node_details=details, previous=comparison)


def display(value):
    return "\n".join(map(str, value)) if isinstance(value, list) else str(value)


def defect_drafts(run):
    definitions = {str(c["id"]): c for c in cases_for_export(run) if c.get("id")}
    failures = [(state, definitions.get(str(row.get("id")), {}) | row)
                for state, row, passed in executions(run) if not passed and row.get("status") != "skipped"]
    covered = {state.node_id for state, _ in failures}
    for state in run.node_states.values():
        data = output(state)
        ui_failed = state.node_type == "ui_playwright_executor" and data.get("ui_passed") is False
        if state.node_id not in covered and (state.status == "failed" or ui_failed):
            failures.append((state, data))

    drafts = []
    for state, row in failures:
        priority = str(row.get("priority", "P2")).upper()
        if priority == "P0":
            priority = "P1"
        request = f"{row.get('method', '')} {row.get('url') or row.get('path') or ''}".strip()
        evidence = [f"run_id={run.run_id}", f"node={state.node_id} ({state.label})"]
        for key in ("actual_status", "status_code", "elapsed_ms", "duration_ms", "screenshot_url"):
            if row.get(key) is not None:
                evidence.append(f"{key}={row[key]}")
        sections = [
            ("前置条件", row.get("preconditions") or "未提供"),
            ("复现步骤", row.get("steps") or request or f"运行节点 {state.label}"),
            ("预期结果", row.get("expected") or (f"HTTP {row['expected_status']}" if row.get("expected_status") else "节点执行成功")),
            ("实际结果", row.get("error") or state.error or row.get("actual") or row.get("actual_status") or "执行失败"),
            ("环境与证据", evidence),
        ]
        drafts.append(dict(title=str(row.get("title") or row.get("id") or state.label),
                           priority=priority if priority in ("P1", "P2", "P3") else "P2",
                           labels=["TestFlow", state.node_type],
                           description_jira="\n\n".join(f"h3. {name}\n{display(value)}" for name, value in sections)))
    return drafts


def spreadsheet(run):
    book = Workbook()
    sheet = book.active
    sheet.title = "用例"
    sheet.append(HEADERS)
    for index, case in enumerate(cases_for_export(run), 2):
        for column, key in enumerate(FIELDS, 1):
            value = case.get(key, True if key == "enabled" else "")
            cell = sheet.cell(index, column)
            if isinstance(value, (bool, int, float)):
                cell.value = value
            else:
                cell.value = ILLEGAL_CHARACTERS_RE.sub("", display(value) if value is not None else "")
                cell.data_type = "s"  # Treat formula-looking user content as literal text.
    stream = BytesIO()
    book.save(stream)
    return stream.getvalue()


def normalize(name):
    return re.sub(r"[\s_/-]", "", str(name)).lower()


ALIASES = {normalize(name): field for field, header in zip(FIELDS, HEADERS) for name in (field, header)}
ALIASES.update(caseid="id", testcaseid="id", name="title", casetitle="title", type="category",
               typemethod="category", precondition="preconditions", teststeps="steps",
               expectedresult="expected", expectedresults="expected", httpmethod="method",
               apimethod="method", apipath="path", url="path", endpoint="path",
               expectedstatuscode="expected_status", statuscode="expected_status", isenabled="enabled")


def parse_rows(rows):
    columns = [ALIASES.get(normalize(h)) for h in next(rows, ())]
    if "title" not in columns:
        raise ValueError("Missing 标题 / title column")
    cases = []
    for index, row in enumerate(rows, 1):
        if index > 2000:
            raise ValueError("Maximum 2000 case rows")
        data = {k: str(v).strip() for k, v in zip(columns, row) if k and v is not None}
        if not any(data.values()):
            continue
        if not data.get("title"):
            raise ValueError(f"Missing title on row {index + 1}")
        case = {key: data.get(key, "") for key in FIELDS}
        try:
            case["expected_status"] = int(case["expected_status"] or 200)
        except ValueError:
            raise ValueError(f"Invalid expected_status on row {index + 1}") from None
        enabled = case["enabled"].lower()
        if enabled in ("0", "false", "no", "off", "否", "禁用", "disabled", "n"):
            case["enabled"] = False
        elif enabled in ("", "1", "true", "yes", "on", "是", "启用", "enabled", "y"):
            case["enabled"] = True
        else:
            raise ValueError(f"Invalid enabled flag on row {index + 1}")
        cases.append(case)
    return dict(cases=cases, count=len(cases))


def import_cases(filename, content):
    return read_spreadsheet(filename, content, parse_rows)


def read_spreadsheet(filename, content, parse):
    if len(content) > MAX_BYTES:
        raise ValueError("Maximum file size is 5 MB")
    if filename.lower().endswith(".csv"):
        return parse(csv.reader(StringIO(content.decode("utf-8-sig")), strict=True))
    if not filename.lower().endswith(".xlsx"):
        raise ValueError("Expected .xlsx or .csv")
    with ZipFile(BytesIO(content)) as archive:
        if sum(item.file_size for item in archive.infolist()) > 40 * 1024 * 1024:
            raise ValueError("Expanded workbook too large")
    book = load_workbook(BytesIO(content), read_only=True, keep_links=False)
    try:
        sheet = book["用例"] if "用例" in book else book.worksheets[0]
        sheet.reset_dimensions()
        return parse(sheet.iter_rows(values_only=True))
    finally:
        book.close()
