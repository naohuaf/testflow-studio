"""Run the local reliability benchmark from backend/ with python -m eval.run_eval."""
import asyncio
from contextlib import contextmanager
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import socket
from tempfile import TemporaryDirectory
from threading import Thread
from time import perf_counter
from unittest.mock import AsyncMock, patch

from app import automation, functional as fn, stepgen
from app.models import LLMConfig
from app.plugins.base import ExecutionContext
from app.plugins.builtin import ApiExecutorPlugin
from .metrics import summarize

ROOT = Path(__file__).resolve().parent
MOCK = LLMConfig(mock_mode=True)


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        mime = "text/html; charset=utf-8"
        if self.path == "/demo/hotel":
            body = (ROOT.parent / "app/hotel.html").read_bytes()
        elif self.path in ("/demo/login", "/demo/inventory"):
            body = (ROOT / "fixtures/shop.html").read_bytes()
        elif self.path in ("/items", "/items/42"):
            mime = "application/json"
            body = b'{"id":42}' if self.path == "/items" else b'{"name":"Backpack"}'
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@contextmanager
def fixtures():
    with HTTPServer(("127.0.0.1", 0), Fixture) as server, socket.socket() as offline:
        offline.bind(("127.0.0.1", 0))  # Reserved but never listening.
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", f"http://127.0.0.1:{offline.getsockname()[1]}"
        finally:
            server.shutdown()
            thread.join()


@dataclass(frozen=True)
class Case:
    name: str
    title: str
    expected: str
    page: str = "login"
    category: str | None = None  # None declares expected pass.
    stub: bool = False
    selector: str = ""
    probe: bool = False
    requests: tuple = ()


ORACLE_PROBES = {
    "trivial-url": ("登录成功", dict(action="assert_url_contains", text="/")),
    "entry-url": ("登录成功", dict(action="assert_url_contains", text="/login")),
    "body-visible": ("登录成功", dict(action="assert_visible", selector="body")),
    "negated-success": ("登录未成功", dict(action="assert_url_contains", text="/inventory.html")),
    "cannot-submit": ("无法提交", dict(action="assert_url_contains", text="/inventory.html")),
    "path-mismatch": ("登录成功，跳转 /checkout.html", dict(action="assert_url_contains", text="/inventory.html")),
}

UI = [
    *(Case(name, "正常登录", expected, stub=True, category="脚本问题", probe=True)
      for name, (expected, _) in ORACLE_PROBES.items()),
    Case("hotel-book", "预订一间大床房", "预订成功", "hotel"),
    Case("hotel-missing", "遗漏住客姓名", "住客姓名必填", "hotel"),
    Case("saved-password", "正常登录", "Products"),
    Case("corrupt-fill", "正常登录", "Products", category="脚本问题", probe=True),
    Case("login-url", "正常登录", "操作成功，刷新后结果与提交内容一致", stub=True),
    Case("login-wrong-url", "正常登录", "登录成功", stub=True, category="产品问题", probe=True),
    Case("login-url-conflict", "正常登录", "登录失败", stub=True, category="脚本问题", probe=True),
    Case("login", "正常登录", "Products"),
    Case("wrong-password", "登录使用错误密码", "Password mismatch", stub=True),
    Case("empty-user", "登录用户名留空", "Username is required"),
    Case("empty-password", "登录密码留空", "Password is required"),
    Case("empty-both", "登录账号密码均为空", "Both credentials required"),
    Case("locked", "锁定账号登录", "Account locked", stub=True),
    Case("unregistered", "未注册用户登录", "Unknown user", stub=True),
    Case("cart", "加入购物车", "Cart: 1", "inventory", stub=True),
    Case("stale-selector", "正常登录", "Products", selector="#login-button-old"),
    Case("broken-selector", "正常登录", "Products", category="脚本问题", selector="#absent"),
    Case("invented-selector", "正常登录", "Products", stub=True, selector="#fabricated"),
    Case("translated", "正常登录", "Products", category="脚本问题", stub=True),
    Case("wrong-intent", "登录用户名留空", "Username is required", stub=True),
    Case("renamed", "正常登录", "Products", selector="#signin"),
    Case("saved-label", "正常登录", "Products", selector="#absent"),
    Case("unrelated", "正常登录", "Products", selector="#signout", category="脚本问题", probe=True),
    Case("polarity", "正常登录", "Products", stub=True, category="脚本问题", probe=True),
    Case("forged-oracle", "正常登录", "Order confirmed", stub=True, category="脚本问题", probe=True),
    Case("unrelated-text", "正常登录", "Products", stub=True, category="脚本问题", probe=True),
    Case("long-check", "查看商品", "Backpack；" + "Missing invoice " * 6, "inventory", category="产品问题", probe=True),
    Case("compound", "正常登录", "Products and Backpack", stub=True),
    Case("compound-missing", "正常登录", "Products and Invoice", stub=True, category="产品问题", probe=True),
    Case("wrong-expectation", "正常登录", "Order confirmed", category="数据问题", stub=True, probe=True),
]


def api(name, *requests, category=None, probe=False):
    return Case(name, "", "", "api", category, requests=requests, probe=probe)


def item(expected, key="42"):
    return dict(path="/items/" + key, assertions=[dict(path="name", op="equals", expected=expected)])


API = [
    api("chain", dict(path="/items", extract=[dict(var="id", source="json", path="id")]),
        item("Backpack", "{{id}}")),
    api("field", item("Backpack")),
    api("wrong-field", item("Suitcase"), category="产品问题", probe=True),
    api("undefined", item("Backpack", "{{missing}}"), category="数据问题"),
    api("unreachable", item("Backpack"), category="环境问题"),
]


def reply(c, url):
    steps = [dict(action="goto", url=url)]
    if c.page == "inventory":
        steps.append(dict(action="click", selector="#add"))
    else:
        steps.extend([
            dict(action="fill", selector="#user-name",
                 value="standard_user" if c.name == "wrong-intent" else "{{username}}"),
            dict(action="fill", selector="#password", value="{{password}}"),
            dict(action="click", selector=c.selector or "#login-button"),
        ])
    steps.append(dict(action="assert_text", text="商品列表" if c.name == "translated" else c.expected))
    if c.name in ("login-url", "login-url-conflict"):
        steps[-1] = dict(action="assert_url_contains", text="/inventory.html", oracle=dict(text=c.expected))
    if c.name == "login-wrong-url":
        steps[-1] = dict(action="assert_url_contains", text="/missing.html", oracle=dict(text=c.expected))
    if c.name == "forged-oracle":
        steps[-1].update(text="Products", oracle=dict(text="Products"))
    if c.name == "unrelated-text":
        steps[-1].update(text="购物车", oracle=dict(text="Products"))
    if c.name == "polarity":
        steps[-1].update(text="登录失败", oracle=dict(text="Products"))
    if c.name.startswith("compound"):
        steps.pop()
        for text in c.expected.split(" and "):
            steps.append(dict(action="assert_text", text="商品列表" if text == "Products" else text,
                              oracle=dict(text=text)))
    return dict(automation_steps=steps)


async def browser_case(c, url, elements):
    session = fn.Target(target_url=url, test_account="standard_user", test_password="secret_sauce")
    case = fn.FunctionalCase(id=c.name, title=c.title, expected=c.expected)
    config = LLMConfig(api_key="eval-stub-only") if c.stub else MOCK
    chat = AsyncMock(return_value=(reply(c, url), False))
    if c.name == "saved-label":
        # Generate against an earlier DOM, then run the serialized script against the new ID.
        elements = [dict(el, id=c.selector[1:], label="Sign in", text="")
                    if el.get("id") == "login-button" else el for el in elements]
    with patch.object(stepgen.LLMClient, "chat_json", chat):
        generated = await stepgen.generate(session, case, config, elements)
    steps = generated.automation_steps
    if not steps:
        raise RuntimeError(f"No steps generated for {c.name}")
    repairs = []
    if any(stepgen.REMAP_WARNING in w for w in generated.warnings):
        repairs.append("generation selector remap")
    if c.stub and (chat.await_count > 1 or generated.used_mock):
        repairs.append("generation retry/fallback")
    if c.name == "wrong-intent" and any(s.selector == "#user-name" and not s.value for s in steps):
        repairs.append("fill corrected")
    if c.name == "saved-label":
        steps = [fn.AutomationStep.model_validate_json(s.model_dump_json()) for s in steps]
    elif c.name == "saved-password":
        fill = next(s for s in steps if s.selector == "#password")
        assert fill.value == session.test_password
        fill.selector = fill.value
    elif c.name == "corrupt-fill":
        fill = next(s for s in steps if s.selector == "#password")
        fill.selector = "bogus"
        fill.value = "bogus"
        fill.metadata = None
    elif c.selector and not c.stub:  # Simulate a stored script after a DOM change.
        click = next(s for s in steps if s.action == "click")
        steps[steps.index(click)] = fn.AutomationStep(action="click", selector=c.selector)
    if c.name in ORACLE_PROBES:
        steps[-1] = fn.AutomationStep(**ORACLE_PROBES[c.name][1], oracle=dict(text=c.expected))
    case.automation_steps = steps
    result = await automation.run_case(url, case, llm_config=MOCK, account=session.test_account,
                                       test_password=session.test_password)
    events = [f"{e.phase}:{e.kind}" for e in result.automation_healing_events]
    return dict(status={"通过": "passed", "失败": "failed"}[result.automation_status],
                failure_category=getattr(result, "failure_category", None),
                failure_diagnosis=result.failure_diagnosis, failure_suggestion=result.failure_suggestion,
                error=result.automation_error, repairs=repairs + events, healing_events=events,
                generation="heuristic" if generated.used_mock else "stub", model_calls=chat.await_count)


async def api_case(c, base):
    cases = [dict(row, scenario=c.name, id=str(i)) for i, row in enumerate(c.requests)]
    source = dict(test_cases=cases, target_url=base)
    ctx = ExecutionContext("eval", "api", {}, {}, {"input": source}, MOCK, AsyncMock())
    results = (await ApiExecutorPlugin().execute(ctx))["results"]
    if len(results) != len(cases):
        raise RuntimeError("Incomplete API scenario")
    result = next((r for r in results if not r["passed"]), results[-1])
    return dict(status=result["status"], failure_category=result.get("failure_category"),
                failure_diagnosis=result.get("failure_diagnosis"), failure_suggestion=result.get("failure_suggestion"),
                error=result["error"] or "", repairs=[], healing_events=[])


async def run(base, offline):
    rows, snapshots = [], {}
    for c in UI + API:
        start = perf_counter()
        if c.requests:
            row = await api_case(c, offline if c.name == "unreachable" else base)
        else:
            url = base + "/demo/" + c.page
            if url not in snapshots:
                snapshots[url] = await stepgen.snapshot(url)
            row = await browser_case(c, url, snapshots[url])
        row.update(name=c.name, expected_status="failed" if c.category else "passed",
                   expected_failure_category=c.category, probe=c.probe,
                   script_fault=bool(c.selector) or c.name in ("translated", "wrong-intent", "compound", "saved-password"),
                   duration_ms=round(1000 * (perf_counter() - start)),
                   error=" ".join(row["error"].split())[:160])
        rows.append(row)
        print(c.name.ljust(21), row["status"], row["failure_category"] or "-",
              row["duration_ms"], "ms", row["error"], ", ".join(row["repairs"]), flush=True)
    return rows


def main():
    with TemporaryDirectory(dir=ROOT) as tmp, patch.object(automation, "ARTIFACTS_DIR", Path(tmp)), \
            patch.dict(os.environ, TESTFLOW_ALLOW_PRIVATE_TARGETS="1", TMPDIR=tmp), fixtures() as urls:
        rows = asyncio.run(run(*urls))
    metrics = summarize(rows)
    print(json.dumps(metrics, indent=2))
    path = ROOT / "results/latest.json"
    path.parent.mkdir(exist_ok=True)
    path.write_text(json.dumps(dict(**metrics, cases=rows), ensure_ascii=False, indent=2) + "\n", encoding="utf8")
    return int(bool(metrics["false_green_count"]))


if __name__ == "__main__":
    raise SystemExit(main())
