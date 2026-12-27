"""Run a functional case in an isolated browser and return only evidence fields."""
import asyncio
import logging
from contextvars import ContextVar
import re
from contextlib import asynccontextmanager, suppress
from time import monotonic
from urllib.parse import urlsplit

import httpx
from playwright.async_api import TimeoutError as PlaywrightTimeout, async_playwright, expect

from .browser_runtime import clean, error_detail, run_browser
from .db import utc_now
from . import healing, vault, failure_taxonomy as taxonomy
from .functional import FILL_ERROR, invalid_fill, mask_secrets, AutomationStep, FunctionalCase, HealingEvent, expectation_parts, origin, safe_selector
from .plugins.builtin import ARTIFACTS_DIR, PlaywrightUIExecutorPlugin
from .targets import check_target, guarded_client


# HTTPX logs complete request URLs, including query strings on form submits.
_private_request = ContextVar("private_request", default=False)
for logger in ("httpx", "httpcore", "httpcore.http11", "httpcore.http2", "httpcore.connection", "httpcore.proxy"):
    logging.getLogger(logger).addFilter(lambda record: not _private_request.get())
MISSING_PASSWORD = "未保存测试密码，请在被测对象中保存后重试"


def check_destination(url, allowed, navigation, method="GET"):
    destination = origin(url)
    if navigation and destination != allowed:
        raise ValueError("禁止跨源导航，目标与会话地址不同源")
    path = urlsplit(url).path
    return (destination == allowed and destination[1] in {"localhost", "127.0.0.1", "::1"}
            and method in {"GET", "HEAD"} and path.startswith("/demo/")
            and ".." not in path and "%" not in path and "\\" not in path
            and not any(c.isspace() for c in url.split("?", 1)[0]))


async def check_navigation(url, allowed, method):
    if not check_destination(url, allowed, True, method):
        await check_target(httpx.URL(url))


async def guard_documents(context, page, allowed, blocked):
    # Playwright routing can skip later redirect hops. Chromium pauses each
    # document request here, including hops following a fulfilled redirect.
    session = await context.new_cdp_session(page)
    main_id = (await session.send("Page.getFrameTree"))["frameTree"]["frame"]["id"]

    async def inspect_document(event):
        params = {"requestId": event["requestId"]}
        request = event["request"]
        try:
            await check_navigation(request["url"], allowed, request["method"])
        except Exception as exc:
            if event.get("frameId") == main_id and not blocked:
                blocked.append(error_detail(exc))
            with suppress(Exception):
                await session.send("Fetch.failRequest", {**params, "errorReason": "BlockedByClient"})
        else:
            with suppress(Exception):
                await session.send("Fetch.continueRequest", params)

    session.on("Fetch.requestPaused", inspect_document)
    await session.send("Fetch.enable", {"patterns": [{"resourceType": "Document"}]})


async def proxy(route, allowed, guarded, direct):
    req = route.request
    request = httpx.Request(
        req.method, req.url, content=req.post_data_buffer,
        headers={k: v for k, v in req.headers.items() if k.lower() not in ("host", "content-length")},
    )
    navigation = req.is_navigation_request()
    url = req.url
    for _ in range(6):
        demo = check_destination(url, allowed, navigation, request.method)
        response = await (direct if demo else guarded).send(request)
        if response.next_request is None:
            break
        request = response.next_request
        url = str(request.url)
        if navigation:
            await check_navigation(url, allowed, request.method)
            break
    else:
        raise ValueError("重定向次数过多")
    headers = {k: v for k, v in response.headers.items()
               if k.lower() not in ("content-encoding", "content-length", "connection",
                                    "transfer-encoding", "location")}
    if navigation and response.next_request is not None:
        headers["location"] = url
    await route.fulfill(status=response.status_code, headers=headers,
                        body=response.content[:10 * 1024 * 1024])


GOTO_TIMEOUT_MS = 12_000


def action_timeout(action, step_timeout):
    # Preserve the headed slow-motion allowance and leave Playwright time to report errors.
    return step_timeout + (GOTO_TIMEOUT_MS / 1000 - 4.8) if action == "goto" else step_timeout


def check_stop(cancel_event):
    if cancel_event is not None and cancel_event.is_set():
        raise AutomationCancelled


async def perform(page, step, base, allowed, case=None, config=None, events=None, index=1, deadline=None, *,
                  account="", password="", cancel_event=None):
    if events is None:
        events = []
    if case is None:
        case = FunctionalCase(automation_steps=[step])
    if step.action in healing.LOCATED:
        return await repair_locator(page, step, case, config, events, index, deadline,
                                    account=account, password=password, cancel_event=cancel_event)
    if step.action == "assert_text":
        return await repair_text(page, step, case, config, events, index, deadline,
                                 account=account, password=password, cancel_event=cancel_event)
    action = step.action
    if action == "goto":
        url = step.url or base + step.path
        check_destination(url, allowed, True)
        started = monotonic()
        await page.goto(url, wait_until="domcontentloaded", timeout=GOTO_TIMEOUT_MS)
        remaining = 11.9 - (monotonic() - started)
        if remaining > 0 and hasattr(page, "wait_for_load_state"):
            with suppress(PlaywrightTimeout, TimeoutError):
                await page.wait_for_load_state("networkidle", timeout=min(2000, remaining * 1000))
    elif action == "assert_url_contains":
        await expect(page).to_have_url(re.compile(re.escape(step.text)), timeout=4800)
    elif action == "wait_ms":
        # The browser can run on a different event loop on Windows.
        end = monotonic() + step.ms / 1000
        while True:
            check_stop(cancel_event)
            delay = end - monotonic()
            if delay <= 0:
                break
            await asyncio.sleep(min(delay, .05) if cancel_event is not None else delay)
    return step


def remaining(deadline, cap):
    seconds = deadline - monotonic()
    if seconds < .001:
        raise TimeoutError("自愈步骤超时")
    return min(cap, seconds)


async def located(page, step, timeout):
    deadline = monotonic() + timeout / 1000

    def left():
        return remaining(deadline, timeout / 1000) * 1000

    loc = page.locator(step.selector)
    await loc.wait_for(state="visible", timeout=left())
    if step.action == "assert_visible":
        return
    await expect(loc).to_be_enabled(timeout=left())
    if step.action == "click":
        await loc.scroll_into_view_if_needed(timeout=left())
        await loc.click(timeout=left())
    elif step.action == "fill":
        await loc.fill(step.value, timeout=left())
    else:
        await loc.select_option(value=step.value, timeout=left())


async def repair_locator(page, step, case, config, events, index, deadline=None, *,
                         account="", password="", private=False, raw_value=None, allow_fill_repair=False, cancel_event=None):
    from .stepgen import page_elements, repair_fill

    deadline = deadline if deadline is not None else monotonic() + 5
    if invalid_fill(step, account, password):
        if private and not allow_fill_repair:
            raise ValueError(FILL_ERROR)
        # Never query a credential as CSS or send it to fuzzy/model matching.
        check_stop(cancel_event)
        try:
            elements = await page_elements(page)
        except Exception as exc:
            raise ValueError(FILL_ERROR) from exc
        repaired = repair_fill(step, elements, account, password, raw_value=raw_value)
        validate_saved(repaired, password)
        check_stop(cancel_event)
        await located(page, repaired, remaining(deadline, 5) * 1000)
        events.append(HealingEvent(step=index, kind="selector", old="[REDACTED]",
                                   new=repaired.selector, reason="按页面登录输入框修正无效填值选择器"))
        return repaired
    if private:
        await located(page, step, remaining(deadline, 5) * 1000)
        return step
    # Use extra headed time for multi-call retries and the repaired action.
    extra = max(0, deadline - monotonic() - 5) / 3

    for attempt, wait in enumerate(((2.0 if config else 3.1), .55)):
        if attempt:
            check_stop(cancel_event)
            await asyncio.sleep(.12)
        try:
            check_stop(cancel_event)
            await located(page, step, 1000 * remaining(deadline, wait + extra))
        except Exception as exc:
            if not isinstance(exc, (PlaywrightTimeout, TimeoutError, AssertionError)) and not re.search(
                    "timeout|intercept|not found", str(exc), re.I):
                raise
            # Playwright already polled throughout the long visibility wait.
            # Preserve retries for short model waits and controls still settling.
            if not attempt and (config or step.action == "assert_visible"
                                or not isinstance(exc, PlaywrightTimeout)
                                or await page.locator(step.selector).count()):
                continue
            if step.action == "assert_visible" or await page.locator(step.selector).count():
                raise
            failure = exc
            break
        if attempt:
            events.append(HealingEvent(step=index, kind="retry", reason="等待控件可操作后重试成功"))
        return step

    check_stop(cancel_event)
    rows = healing.candidates(step, await page_elements(page))[:12]
    selector = healing.winner(rows)
    reason = "页面中存在唯一高相似度控件"
    if not selector and rows and rows[0][0] >= healing.MODEL_FLOOR and config:
        check_stop(cancel_event)
        answer = await healing.ask(config, case, "从候选中选同一控件，返回 selector。",
                                   dict(action=step.action, old=step.selector, candidates=rows),
                                   remaining(deadline - .75 - extra, 1.55),
                                   account=account, password=password)
        selector = next((sel for score, sel, _ in rows if score >= healing.MODEL_FLOOR and sel == answer.get("selector")), None)
        reason = healing.model_reason(answer, "AI 从当前页面候选中匹配控件")
    if not selector or selector not in [row[1] for row in rows] or not safe_selector(selector):
        raise ValueError(f"元素未找到：{step.selector}") from failure
    repaired = AutomationStep(**{**step.model_dump(), "selector": selector})
    if invalid_fill(repaired, account, password):
        raise ValueError(FILL_ERROR)
    check_stop(cancel_event)
    await located(page, repaired, 1000 * remaining(deadline, .7 + extra))
    events.append(HealingEvent(step=index, kind="selector", old=step.selector, new=selector, reason=reason))
    return repaired


async def repair_text(page, step, case, config, events, index, deadline=None, *,
                      account="", password="", cancel_event=None):
    deadline = deadline if deadline is not None else monotonic() + 5
    scope = step.selector.strip() or "body"
    loc = page.locator(scope)
    try:
        await expect(loc).to_contain_text(step.text, use_inner_text=True, timeout=1000 * remaining(deadline, 2.6 if config else 3.9))
        return step
    except (AssertionError, PlaywrightTimeout):
        pass
    if step.selector.strip() and not await loc.count():
        raise ValueError(f"元素未找到：{step.selector}")
    actual = ""
    with suppress(Exception):
        actual = (await loc.inner_text(timeout=1000 * remaining(deadline, .15)))[:3000]
    # Explicit oracles cannot be relaxed to page text or a generic alert.
    if step.oracle or case.expected.strip():
        raise AssertionError(f"预期「{step.text[:180]}」，实际「{clean(actual)[:250] or '未读取到可见文本'}」")
    repaired = None
    if healing.negative(case, step):
        for selector in healing.ERRORS if scope == "body" else (scope,):
            error = page.locator(selector)
            if await error.count() == 1 and await error.is_visible():
                message = (await error.inner_text(timeout=1000 * remaining(deadline, .15))).strip()
                if not healing.error_message(message, step.text):
                    continue
                repaired = AutomationStep(action="assert_visible", selector=selector)
                check_stop(cancel_event)
                await located(page, repaired, 1000 * remaining(deadline, .25))
                reason = "异常用例的提示语言或形式不同，已验证错误提示可见：" + clean(message)[:160]
                break
    if not repaired and config and actual and not healing.CRASH.search(actual) and await loc.is_visible():
        check_stop(cancel_event)
        data = await healing.ask(config, case,
            "仅当实际文本明确表达预期的完整含义时返回 JSON satisfied=true、reason 和实际原文 quote。禁止推断成功。",
            dict(expected=step.text, actual=actual), remaining(deadline - .25, 1.6),
            account=account, password=password)
        quote, why = data.get("quote"), data.get("reason")
        if (data.get("satisfied") is True and isinstance(why, str) and why.strip()
                and isinstance(quote, str) and quote.strip() and quote in actual and len(quote) <= 2000 and quote.isprintable()
                and not healing.CRASH.search(quote)
                and all(not pattern.search(step.text) or pattern.search(quote)
                        for pattern in (healing.SUCCESS, healing.FAILURE))
                and not (healing.SUCCESS.search(step.text) and healing.FAILURE.search(quote))
                and not (healing.FAILURE.search(step.text) and healing.SUCCESS.search(quote))):
            repaired = AutomationStep(action="assert_text", selector=step.selector, text=quote)
            check_stop(cancel_event)
            await expect(loc).to_contain_text(quote, use_inner_text=True, timeout=1000 * remaining(deadline, .2))
            reason = "AI 确认等义：" + clean(why)[:400]
    if not repaired:
        raise AssertionError(f"预期「{step.text[:180]}」，实际「{clean(actual)[:250] or '未读取到可见文本'}」")
    events.append(HealingEvent(step=index, kind="assert", old=healing.describe(step),
                               new=healing.describe(repaired), reason=reason))
    return repaired


@asynccontextmanager
async def guarded_page(target_url, blocked, timeout, headed=False, cancel_event=None):
    async def handle(route):
        try:
            token = _private_request.set(True)
            try:
                await proxy(route, allowed, guarded, direct)
            finally:
                _private_request.reset(token)
        except Exception as exc:
            with suppress(Exception):
                if (route.request.is_navigation_request() and route.request.frame == page.main_frame
                        and not blocked):
                    blocked.append(error_detail(exc))
            with suppress(Exception):
                await route.abort()

    allowed = origin(target_url)
    async with (asyncio.timeout(timeout), async_playwright() as playwright,
                guarded_client(timeout=4) as guarded,
                httpx.AsyncClient(timeout=4, trust_env=False) as direct):
        # Warm DNS before the step budget, preserving the local demo exception.
        await check_navigation(target_url, allowed, "GET")
        check_stop(cancel_event)
        browser = await asyncio.wait_for(PlaywrightUIExecutorPlugin._launch_browser(playwright, headed=headed), 8)
        try:
            context = await browser.new_context(service_workers="block")
            context.set_default_timeout(4800)
            await context.route("**/*", handle)
            await context.route_web_socket("**/*", lambda ws: ws.close())
            page = await context.new_page()
            await guard_documents(context, page, allowed, blocked)
            yield page, allowed
        finally:
            with suppress(Exception):
                await asyncio.wait_for(browser.close(), 1)


def execution_timeouts(step_count: int, *, headed: bool) -> tuple[float, float, float]:
    """Seconds for one action, all steps and the entire case."""
    if not headed:
        return 5, 27, 30
    delay = PlaywrightUIExecutorPlugin.SLOW_MO_MS / 1000
    allowance = min(step_count, 50) * delay
    return 5 + delay + 0.3, 27 + allowance, 30 + allowance


def validate_saved(step, password):
    for key in ("value", "text", "selector", "path", "url"):
        value = getattr(step, key)
        if key == "value" and step.action == "fill":
            if password:
                if value == password:
                    continue
                value = value.replace(password, "")
            value = value.replace("{{username}}", "").replace("{{password}}", "")
        if re.search(r"{{[^{}]*}}", value):
            raise ValueError("变量未解析，请检查测试数据")
    try:
        AutomationStep.model_validate(step.model_dump(exclude_unset=True))
    except ValueError:
        raise ValueError("步骤无效，请检查动作和参数") from None
    selector = step.selector.strip()
    if selector in {"#", ".", "[]"} or (selector.startswith("[") and "]" not in selector):
        raise ValueError("定位器格式错误")


# Only known equivalent UI phrases may be substituted automatically.
TRANSLATIONS = {
    ("商品列表", "products"), ("产品列表", "products"), ("产品", "products"),
    ("支付完成", "payment complete"), ("欢迎", "welcome"),
    ("欢迎", "welcome, customer!"), ("登录成功", "login successful"),
    ("购物车", "cart"), ("订单已确认", "order confirmed"),
}


def translated_text(text, label):
    a, b = text.strip().casefold(), label.strip().casefold()
    return (a, b) in TRANSLATIONS or (b, a) in TRANSLATIONS


def outcome(value):
    if re.search(r"无法提交|(?:不|未)(?:登录|提交)?成功|unsuccessful|not successful|mismatch|locked|forbidden|alert|unauthorized|异常", value, re.I):
        return -1
    if healing.FAILURE.search(value):
        return -1
    if healing.SUCCESS.search(value) or re.search(r"inventory|products|dashboard|logged[ _-]in|商品列表|产品列表", value, re.I):
        return 1
    return 0


def matches_literals(target, evidence):
    paths = re.findall(r"/[\w./~%-]+", target)
    numbers = re.findall(r"\d+(?:\.\d+)?", evidence)
    quotes = re.findall(r'''"([^"]+)"|'([^']+)'|“([^”]+)”|‘([^’]+)’|`([^`]+)`''', target)
    return (all(re.search(re.escape(path) + r"(?![\w./~-])", evidence) for path in paths)
            and all(n in numbers for n in re.findall(r"\d+(?:\.\d+)?", target))
            and all("".join(group) in evidence for group in quotes))


def compatible_route(value, expected, entry_url):
    value = value.strip()
    path = urlsplit(value).path
    # A substring already present before the action cannot prove navigation.
    if not re.search(r"\w{2}", path) or value in entry_url or path in urlsplit(entry_url).path:
        return False
    if expected < 0:
        return outcome(path) < 0
    if re.search(r"(?:^|/)(?:log[-_]?in|sign[-_]?in|auth|index)(?:[./_-]|$)", path, re.I):
        return False
    return outcome(path) >= 0 and (path.startswith("/") or outcome(path) > 0)


def compatible_selector(selector, expected):
    selector = selector.strip()
    if not re.search(r"[.#][\w-]+|\[[^]]+=.+\]|text=|:has-text", selector):
        return False
    # Exclude page shells, alternative selectors and login controls.
    generic = (r",|:not\(|#(?:root|app)\b|\binput\b|user[-_]?name|password|login[-_]?(?:button|form)"
               r"|\b(?:email|user|passwd|pwd|submit)\b")
    if re.search(generic, selector, re.I):
        return False
    return (outcome(selector) < 0) == (expected < 0)


def compatible_oracle(step, target, entry_url=""):
    evidence = step.selector if step.action == "assert_visible" else step.text
    if not matches_literals(target, evidence):
        return False
    if not re.search(r"成功|失败|无法提交|显示错误|提示错误|\b(?:success(?:ful(?:ly)?)?|failed|failure)\b", target, re.I):
        return False
    expected = outcome(target)
    if step.action == "assert_url_contains":
        return compatible_route(evidence, expected, entry_url)
    if step.action == "assert_visible":
        return compatible_selector(evidence, expected)
    actual = outcome(evidence)
    # Equal polarity alone cannot make two specific UI messages equivalent.
    generic = r"(?:操作|登录|登入)?(?:成功|失败)|(?:(?:login|operation) )?(?:success(?:ful)?|failed|failure)"
    label = expectation_parts(target)[0]
    if actual != expected or not re.fullmatch(generic, label, re.I):
        return False
    return bool(re.fullmatch(generic + r"|products|dashboard|welcome|欢迎|商品列表|产品列表", evidence, re.I))


def short_language_drift(text, expected):
    label = expected.strip()
    if (not 1 <= len(label) <= 20 or taxonomy.composite(label)
            or not re.fullmatch(r"[\w-]+(?: [\w-]+)?", label)
            or re.search(r"\b(?:should|must|shows?|displays?|appears?|contains?|is|are|was|will)\b|显示|应当|应该|出现|包含|跳转|提示",
                         label, re.I)):
        return False
    return translated_text(text, label)


class AutomationCancelled(Exception):
    pass


async def run_case(target_url: str, case: FunctionalCase, *, headed: bool = False, llm_config=None, account="", test_password="",
                   cancel_event: asyncio.Event | None = None) -> FunctionalCase:
    check_stop(cancel_event)
    events = []
    steps = list(case.automation_steps)
    if llm_config and healing.LLMClient(llm_config).mock_mode:
        llm_config = None
    step_timeout, steps_timeout, case_timeout = execution_timeouts(len(case.automation_steps), headed=headed)
    start = monotonic()
    index = 1
    console, blocked = [], []
    screenshot = error = ""
    private = False
    missing = ""
    known_secrets = [test_password, account]
    relative = f"functional/{case.session_id}/{case.id}.png"

    def log(message):
        if not private and message.type == "error" and len(console) < 5:
            console.append(clean(message.text))

    def page_error(exc):
        if not private and len(console) < 5:
            console.append(error_detail(exc))

    async def execute_step(page, step, base, allowed, deadline):
        nonlocal private, missing
        if step.action == "fill":
            was_private = private
            value = step.value
            password = test_password
            if not password or value != password:
                if "{{password}}" in value:
                    private = True
                    try:
                        password = password or await asyncio.to_thread(
                            vault.read, case.session_id, origin(target_url), diagnose=True)
                    except vault.OriginChanged:
                        missing = "被测地址已变更，请重新保存测试密码"
                        raise
                    if not password:
                        missing = MISSING_PASSWORD
                        raise ValueError(MISSING_PASSWORD)
                    known_secrets.append(password)
                value = re.sub(r"{{(username|password)}}",
                               lambda m: account if m[1] == "username" else password, value)
            # Render only the transient browser copy. Private fills bypass fuzzy/model repair.
            rendered = step.model_copy(update={"value": value})
            try:
                repaired = await repair_locator(page, rendered, case, llm_config, events, index, deadline,
                                                account=account, password=password, private=private,
                                                raw_value=step.value, allow_fill_repair=not was_private,
                                                cancel_event=cancel_event)
            except ValueError as exc:
                if not private and str(exc) == FILL_ERROR:
                    missing = FILL_ERROR
                raise
            return repaired.model_copy(update={"value": step.value})
        if private and step.action in healing.LOCATED:
            await located(page, step, remaining(deadline, 5) * 1000)
            return step
        if private and step.action == "assert_text":
            await expect(page.locator(step.selector.strip() or "body")).to_contain_text(
                step.text, use_inner_text=True, timeout=remaining(deadline, 5) * 1000)
            return step
        return await perform(page, step, base, allowed, case, llm_config, events, index, deadline,
                             account=account, password=test_password, cancel_event=cancel_event)

    async def execute():
        nonlocal index

        parts = urlsplit(target_url)
        base = f"{parts.scheme}://{parts.netloc}"
        async with guarded_page(target_url, blocked, case_timeout, headed=headed,
                                cancel_event=cancel_event) as (page, allowed):
            if not steps:
                raise ValueError("步骤无效，缺少执行步骤")
            page.on("console", log)
            page.on("pageerror", page_error)
            try:
                # Reserve time for evidence and shutdown even on a case timeout.
                async with asyncio.timeout(max(0, steps_timeout - (monotonic() - start))):
                    for index, step in enumerate(steps, 1):
                        check_stop(cancel_event)
                        if step.action == "wait_ms":
                            await perform(page, step, base, allowed, cancel_event=cancel_event)
                        else:
                            budget = action_timeout(step.action, step_timeout)
                            # Headed execution may slow down multiple calls across both retries.
                            if headed and (step.action in healing.LOCATED or step.action == "assert_text"):
                                budget += 8 * PlaywrightUIExecutorPlugin.SLOW_MO_MS / 1000
                            deadline = min(start + steps_timeout, monotonic() + budget) - .1
                            steps[index - 1] = await asyncio.wait_for(
                                execute_step(page, step, base, allowed, deadline), budget)
                        check_stop(cancel_event)
                        if blocked:
                            raise ValueError(blocked[0])
            finally:
                if not private and not (cancel_event and cancel_event.is_set()):
                    await capture(page)

    async def capture(page):
        nonlocal screenshot
        with suppress(Exception):
            path = ARTIFACTS_DIR / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            if cancel_event is not None and cancel_event.is_set():
                return
            await page.screenshot(path=path, timeout=1500)
            screenshot = "/api/artifacts/" + relative
    expected = case.expected.strip()
    anchors = {expected, *expectation_parts(expected)}
    entry_url = target_url
    invalid = True
    assertion = False
    try:
        for index, step in enumerate(steps, 1):
            validate_saved(step, test_password)
            if step.action == "goto":
                entry_url = step.url or step.path
            if step.action not in {"assert_text", "assert_url_contains", "assert_visible"}:
                continue
            target = step.oracle.text if step.oracle else expected
            if step.oracle and expected and target not in anchors:
                raise ValueError("步骤无效，断言预期与用例预期冲突")
            if step.text == target:
                continue
            if not step.oracle and (index != len(steps) or step.action != "assert_text"
                                    or not short_language_drift(step.text, target)):
                continue
            translate = step.action == "assert_text" and translated_text(step.text, target)
            if step.oracle and not translate and compatible_oracle(step, target, entry_url):
                continue
            if not translate:
                # A substring extension can reverse meaning ("valid" to "invalid").
                raise ValueError("步骤无效，断言与该步预期冲突")
            repaired = AutomationStep(**{**step.model_dump(), "text": target})
            validate_saved(repaired, test_password)
            steps[index - 1] = repaired
            events.append(HealingEvent(step=index, kind="assert", old=step.text, new=target,
                                       reason="按断言预期修正", phase="pre_run"))
        index = 1
        invalid = False
        check_stop(cancel_event)
        await run_browser(execute)
        check_stop(cancel_event)
    except AutomationCancelled:
        raise
    except Exception as exc:
        check_stop(cancel_event)
        assertion = bool(steps and isinstance(exc, AssertionError)
                         and steps[index - 1].action.startswith("assert_"))
        error = "凭据填写或后续操作失败，已隐藏页面详情" if private else error_detail(exc)
    if blocked and not private:
        error = blocked[0]
    if missing:
        error = missing
    # Page errors, console messages and healing events also appear in defect drafts.
    exact_secrets = {raw.strip() for raw in known_secrets if raw and raw.strip()}
    error = mask_secrets(error, known_secrets)
    console = [mask_secrets(line, known_secrets) for line in console]
    events = [
        event.model_copy(update={
            "old": "[REDACTED]" if event.old.strip() in exact_secrets else mask_secrets(event.old, known_secrets),
            "new": "[REDACTED]" if event.new.strip() in exact_secrets else mask_secrets(event.new, known_secrets),
            "reason": mask_secrets(event.reason, known_secrets),
        })
        for event in events
    ]
    status = "失败" if error else "通过"
    kind = diagnosis = ""
    if error:
        kind = healing.classify(steps[index - 1].action if steps else "", error)
        diagnosis = mask_secrets(missing or healing.ADVICE[kind], known_secrets)
        if kind == "断言不符":
            diagnosis += " " + error.removeprefix("AssertionError: ")
    summary = f"自动化第 {index} 步失败（{kind}）：{error}" if error else f"自动化通过，共 {index} 步"
    if events:
        summary += f"；自愈 {len(events)} 处：" + "、".join(f"第{e.step}步 {e.kind}" for e in events)
    if console:
        summary += "；控制台错误：" + "；".join(console)
    failed = steps[index - 1] if steps else None
    diagnostics = taxonomy.classify(error, kind=kind, action=failed.action if failed else "",
                                    text=failed.text if failed else "",
                                    expected=case.expected,
                                    final_step=index == len(steps), invalid=invalid, assertion=assertion and not blocked)
    return FunctionalCase(**diagnostics, result=status, actual=summary[:4000], automation_status=status,
                          automation_failed_step=index if error else None, automation_error=error,
                          automation_failure_kind=kind, automation_diagnosis=diagnosis,
                          automation_healing_events=events, automation_healed_steps=steps if steps != case.automation_steps else [],
                          automation_duration_ms=int((monotonic() - start) * 1000),
                          automation_screenshot_url=screenshot, automation_run_at=utc_now())
