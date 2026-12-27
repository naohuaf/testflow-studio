from __future__ import annotations

import asyncio
import json
import re
from concurrent.futures import Future
from contextlib import suppress
from pathlib import Path
from typing import Any
from urllib.parse import urljoin

import httpx

from .. import api_scenarios as scenarios, vault
from .. import failure_taxonomy as taxonomy
from ..templates import BOOKER_URL, BOOKER_PRD, booker_cases
from ..api_checks import MISSING, evaluate, valid
from ..api_evidence import curl, describe, mask, private_request, public_output
from ..browser_runtime import error_detail, run_browser
from ..llm import LLMError
from ..models import case_error
from ..targets import check_target, guarded_client
from .base import BaseNodePlugin, ExecutionContext, NodeMeta, NodeRegistry, PauseForReviewSignal

ARTIFACTS_DIR = Path(__file__).resolve().parent.parent.parent / "artifacts"


class RequirementInputPlugin(BaseNodePlugin):
    meta = NodeMeta(
        type="requirement_input",
        name="需求与目标输入",
        category="input",
        description="录入 PRD 需求描述、被测环境 URL 及可选的构建产物路径",
        default_config={
            "target_url": BOOKER_URL,
            "prd_text": BOOKER_PRD,
            "artifact_path": "",
        },
    )

    async def execute(self, ctx: ExecutionContext) -> dict[str, Any]:
        target_url = str(ctx.config.get("target_url", "")).strip().rstrip("/")
        prd_text = str(ctx.config.get("prd_text", "")).strip()
        artifact_path = str(ctx.config.get("artifact_path", "")).strip()

        await ctx.log(f"加载被测目标: {target_url or '(未填写 URL)'}")
        await ctx.log(f"需求文本长度: {len(prd_text)} 字符")
        if artifact_path:
            await ctx.log(f"关联构建产物路径: {artifact_path}")

        return {
            "target_url": target_url,
            "prd_text": prd_text,
            "artifact_path": artifact_path,
        }


class GrayboxScanPlugin(BaseNodePlugin):
    meta = NodeMeta(
        type="rea_graybox_scan",
        name="REA 灰盒接口感知",
        category="analysis",
        description="从本地构建产物/REA Evidence JSON 或目标站点提取真实 API 端点与发布暴露面",
        default_config={
            "evidence_json_path": "",
            "probe_live_url": True,
        },
    )

    async def execute(self, ctx: ExecutionContext) -> dict[str, Any]:
        req_out = _find_in_outputs(ctx.all_outputs, "target_url")
        target_url = req_out.get("target_url", "")
        prd_text = req_out.get("prd_text", "")
        artifact_path = req_out.get("artifact_path", "")
        evidence_path = str(ctx.config.get("evidence_json_path", "")).strip()

        discovered_endpoints: list[dict[str, str]] = []
        exposure_findings: list[dict[str, str]] = []

        # 1. Parse exported REA evidence JSON if provided
        if evidence_path and Path(evidence_path).is_file():
            await ctx.log(f"读取 REA Evidence 文件: {evidence_path}")
            raw_text = Path(evidence_path).read_text(encoding="utf-8", errors="ignore")
            self._scan_text_for_signals(raw_text, "rea_evidence", discovered_endpoints, exposure_findings)

        # 2. Static scan of local frontend dist / bundle directory or file if artifact_path is provided
        if artifact_path and Path(artifact_path).exists():
            target_p = Path(artifact_path)
            files_to_scan = [target_p] if target_p.is_file() else [
                p for p in target_p.rglob("*")
                if p.is_file() and p.suffix.lower() in {".js", ".mjs", ".ts", ".json", ".html", ".map"}
            ][:80]
            await ctx.log(f"静态扫描本地构建产物: {artifact_path}（共 {len(files_to_scan)} 个文件）")
            for fpath in files_to_scan:
                if fpath.suffix.lower() == ".map":
                    exposure_findings.append(
                        {"severity": "medium", "issue": f"构建产物包含 SourceMap 文件: {fpath.name}", "source": "static_artifact"}
                    )
                    continue
                try:
                    content = fpath.read_text(encoding="utf-8", errors="ignore")[:200_000]
                    self._scan_text_for_signals(content, f"artifact:{fpath.name}", discovered_endpoints, exposure_findings)
                except Exception:
                    continue

        # 3. Extract API paths mentioned in PRD as baseline hints
        for method, path in re.findall(r"\b(GET|POST|PUT|DELETE|PATCH)\s+(/[a-zA-Z0-9_\-/{}.]+)", prd_text):
            discovered_endpoints.append({"method": method, "path": path, "source": "prd_hint"})

        # 4. Lightweight passive probe of target URL headers
        live_status = None
        if ctx.config.get("probe_live_url", True) and target_url:
            await ctx.log(f"探测目标站点响应头与暴露面: {target_url}")
            try:
                async with guarded_client(timeout=8.0, follow_redirects=True) as client:
                    with private_request():
                        resp = await client.get(target_url)
                    live_status = resp.status_code
                    server_hdr = resp.headers.get("server")
                    powered_by = resp.headers.get("x-powered-by")
                    if powered_by:
                        exposure_findings.append(
                            {
                                "severity": "low",
                                "issue": f"响应头暴露技术栈 X-Powered-By: {powered_by}",
                                "source": "live_probe",
                            }
                        )
                    await ctx.log(f"目标响应 HTTP {live_status}" + (f" (Server: {server_hdr})" if server_hdr else ""))
            except Exception as exc:
                await ctx.log(f"目标站点探测未连通（将仅基于静态上下文继续）: {exc}")

        seen = set()
        unique_endpoints = []
        for ep in discovered_endpoints:
            key = (ep["method"], ep["path"])
            if key not in seen:
                seen.add(key)
                unique_endpoints.append(ep)

        await ctx.log(f"灰盒感知完成：识别 {len(unique_endpoints)} 个端点，{len(exposure_findings)} 项暴露面提示")
        return {
            "target_url": target_url,
            "live_status": live_status,
            "endpoints": unique_endpoints,
            "exposure_findings": exposure_findings,
        }

    @staticmethod
    def _scan_text_for_signals(
        text: str,
        source: str,
        endpoints: list[dict[str, str]],
        findings: list[dict[str, str]],
    ) -> None:
        for method, path in re.findall(r"\b(GET|POST|PUT|DELETE|PATCH)\s+(/[a-zA-Z0-9_\-/{}.]+)", text):
            endpoints.append({"method": method, "path": path, "source": source})
        for path in re.findall(r"""['"](/api/[a-zA-Z0-9_\-/{}.]+)['"]""", text):
            endpoints.append({"method": "GET", "path": path, "source": source})
        if "sourceMappingURL=" in text:
            findings.append({"severity": "medium", "issue": f"检测到 sourceMappingURL 引用 ({source})", "source": source})
        if re.search(r"https?://(?:localhost|127\.0\.0\.1|staging\.|test\.)", text, re.IGNORECASE):
            findings.append({"severity": "low", "issue": f"检测到疑似测试/本地环境域名残留 ({source})", "source": source})
        if re.search(r"(?:sk-[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16})", text):
            findings.append({"severity": "high", "issue": f"检测到疑似硬编码密钥特征 ({source})", "source": source})


class AICaseGeneratorPlugin(BaseNodePlugin):
    meta = NodeMeta(
        type="ai_case_generator",
        name="DeepSeek AI 用例生成",
        category="ai",
        description="结合需求文本与灰盒接口上下文，调用 DeepSeek 自动生成结构化测试点与可执行接口用例",
        default_config={
            "max_cases": 6,
            "include_negative": True,
        },
    )

    async def execute(self, ctx: ExecutionContext) -> dict[str, Any]:
        req_out = _find_in_outputs(ctx.all_outputs, "prd_text")
        scan_out = _find_in_outputs(ctx.all_outputs, "endpoints")

        target_url = req_out.get("target_url", "") or scan_out.get("target_url", "")
        prd_text = req_out.get("prd_text", "")
        endpoints = scan_out.get("endpoints", [])
        if ctx.config.get("builtin_scenario") == "restful-booker":
            await ctx.log("使用内置 restful-booker 预订全链路，不调用 LLM")
            return dict(mode="builtin", target_url=target_url, summary=BOOKER_PRD, test_cases=booker_cases())
        max_cases = int(ctx.config.get("max_cases", 6))

        await ctx.log(f"准备调用 LLM ({ctx.llm.model}) 生成测试用例，上限 {max_cases} 条...")

        fallback_cases = self._build_fallback_cases(target_url, endpoints)
        fallback_data = {
            "summary": "基于需求与灰盒接口分析生成的标准功能及异常边界测试集",
            "test_cases": fallback_cases[:max_cases],
        }

        system_prompt = (
            "你是一名资深软件测试开发工程师。请根据用户的需求描述和已发现的接口端点，"
            "输出严格 JSON 格式的测试用例集，包含字段 summary (string) 和 test_cases (array)。"
            "每条 test_case 必须包含字段：id (如 TC001), title, priority (P0/P1/P2), "
            "category (functional/boundary/negative), method (GET/POST/PUT/DELETE), "
            "path (以 / 开头), payload (object 或 null), expected_status (int), "
            "headers (字符串键值对象或 null，不填写真实凭据), assertions (数组，每项含 path、op、expected)。"
            "path 使用 data.items[0].price 或 $ 表示根；op 为 exists（无需 expected）、"
            "type（expected 为 string/number/boolean/object/array/null 之一）、equals（严格相等）"
            "或 contains（子串、数组元素或对象键）。只在有把握时提供字段断言，不编造字段，否则用 []。"
            "scenario 为场景名，同场景按顺序执行。extract 为最多20条 {var,source,path}，"
            "source 为 json 或 header，path 为字段路径或响应头名，下游用 {{var}} 引用。"
            "凭据只用 {{password}} 占位符，禁止真实凭据，禁止提取到 password。"
            "assertion_hint (string), enabled (boolean, 默认 true)。"
        )
        user_prompt = (
            f"目标站点: {target_url}\n"
            f"需求描述:\n{prd_text}\n\n"
            f"灰盒发现接口:\n{json.dumps(endpoints, ensure_ascii=False)}\n\n"
            f"请生成不超过 {max_cases} 条高质量、可直接执行的测试用例，包含正向与异常场景。"
        )

        dropped = 0

        def validate(data):
            nonlocal dropped
            rows = data.get("test_cases")
            if not isinstance(rows, list):
                return False
            valid_cases = [row for row in rows if self._valid_case(row)]
            dropped += len(rows) - len(valid_cases)
            data["test_cases"] = valid_cases
            return bool(valid_cases)

        try:
            result, used_mock = await ctx.llm.chat_json(
                system_prompt, user_prompt, fallback_data, validate=validate)
        finally:
            if dropped:
                await ctx.log(f"已丢弃 {dropped} 条无效用例")
        rows = result.get("test_cases")
        cases = [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []

        for case in cases:
            headers = case.get("headers")
            case["headers"] = {
                k: v for k, v in headers.items()
                if not case_error({"headers": {k: v}})
            } if isinstance(headers, dict) else None
            if not isinstance(case.get("scenario", ""), str):
                case.pop("scenario")
            if "extract" in case:
                rules = case.pop("extract")
                case["extract"] = []
                for rule in rules if isinstance(rules, list) else []:
                    if not scenarios.extraction_error(case["extract"] + [rule]):
                        case["extract"].append(rule)
            rules = case.get("assertions")
            case["assertions"] = [r for r in rules if valid(r)] if isinstance(rules, list) else []

        mode_label = "Mock 演示模式" if used_mock else f"DeepSeek 实时生成 ({ctx.llm.model})"
        await ctx.log(f"用例生成完成 [{mode_label}]，共 {len(cases)} 条")

        return {
            "mode": "mock" if used_mock else "live",
            "target_url": target_url,
            "summary": result.get("summary", ""),
            "test_cases": cases,
        }

    @staticmethod
    def _valid_case(row):
        if not isinstance(row, dict):
            return False
        if not all(isinstance(row.get(k), str) and row[k].strip() for k in ("id", "title", "method", "path")):
            return False
        for key in ("id", "title", "method", "path"):
            row[key] = row[key].strip()
        if isinstance(row.get("priority"), str):
            row["priority"] = row["priority"].strip().upper()
        row["method"] = row["method"].upper()
        status = row.get("expected_status")
        if isinstance(status, str) and re.fullmatch(r"[1-5][0-9]{2}", status.strip()):
            status = row["expected_status"] = int(status)
        return (row["method"] in ("GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS")
                and row["path"].startswith("/") and not row["path"].startswith("//")
                and isinstance(status, int) and 100 <= status <= 599
                and isinstance(row.get("enabled", True), bool)
                and row.get("priority", "P1") in ("P0", "P1", "P2")
                and (row.get("payload") is None or isinstance(row["payload"], dict)))

    @staticmethod
    def _build_fallback_cases(target_url: str, endpoints: list[dict[str, str]]) -> list[dict[str, Any]]:
        if endpoints:
            cases = []
            for idx, ep in enumerate(endpoints, start=1):
                method = ep.get("method", "GET").upper()
                path = ep.get("path", "/")
                is_404 = "999" in path
                expected = 404 if is_404 else (201 if method == "POST" else 200)
                cases.append(
                    {
                        "id": f"TC{idx:03d}",
                        "title": f"{method} {path} {'异常不存在校验' if is_404 else '正常响应校验'}",
                        "priority": "P0" if idx <= 2 else "P1",
                        "category": "negative" if is_404 else "functional",
                        "method": method,
                        "path": path,
                        "payload": {"title": "testflow", "body": "ai-generated", "userId": 1}
                        if method in ("POST", "PUT", "PATCH")
                        else None,
                        "expected_status": expected,
                        "assertion_hint": f"HTTP 状态码应为 {expected}",
                        "enabled": True,
                    }
                )
            return cases

        return [
            {
                "id": "TC001",
                "title": "首页健康可达性校验",
                "priority": "P0",
                "category": "functional",
                "method": "GET",
                "path": "/",
                "payload": None,
                "expected_status": 200,
                "assertion_hint": "HTTP 状态码为 200",
                "enabled": True,
            }
        ]


class HumanReviewPlugin(BaseNodePlugin):
    meta = NodeMeta(
        type="human_review",
        name="人工审核把关 (HITL)",
        category="control",
        description="暂停工作流，由测试工程师在画布上审核、编辑或勾选 AI 生成的测试用例后再放行执行",
        default_config={
            "require_approval": True,
            "instruction": "请核对 AI 生成的测试用例，可增删改或取消勾选后点击「批准并继续执行」",
        },
    )

    async def execute(self, ctx: ExecutionContext) -> dict[str, Any]:
        gen_out = _find_in_outputs(ctx.all_outputs, "test_cases")
        cases = gen_out.get("test_cases", [])
        target_url = gen_out.get("target_url", "")

        if not ctx.config.get("require_approval", True):
            await ctx.log("已关闭人工审核开关，自动放行全部用例")
            return {"approved": True, "target_url": target_url, "test_cases": cases, "comment": "auto-approved"}

        await ctx.log(f"工作流已挂起：等待测试工程师审核 {len(cases)} 条测试用例...")
        raise PauseForReviewSignal(
            review_payload={
                "instruction": ctx.config.get("instruction", "请审核测试用例"),
                "target_url": target_url,
                "test_cases": cases,
            },
            message="等待人工审核测试用例",
        )


class ApiExecutorPlugin(BaseNodePlugin):
    meta = NodeMeta(
        type="api_executor",
        name="接口并发执行 (httpx)",
        category="execution",
        description="异步并发执行审核通过的接口测试用例，采集状态码、耗时与响应现场",
        default_config={
            "timeout_sec": 10.0,
            "concurrency": 5,
        },
    )

    async def execute(self, ctx: ExecutionContext) -> dict[str, Any]:
        source_out = _find_latest_in_outputs(ctx.all_outputs, "test_cases")
        target_url = source_out.get("target_url") or _find_in_outputs(ctx.all_outputs, "target_url").get("target_url", "")
        raw_cases = source_out.get("test_cases", [])
        enabled_cases = [c for c in raw_cases if c.get("enabled", True)]

        timeout_sec = max(0.1, min(float(ctx.config.get("timeout_sec", 10.0)), 60.0))
        concurrency = max(1, int(ctx.config.get("concurrency", 5)))
        sem = asyncio.Semaphore(concurrency)

        environment = dict(name="", base_url=target_url, headers={})
        config_error = None
        try:
            environments = ctx.config.get("environments", [])
            if not isinstance(environments, list):
                raise scenarios.ScenarioError("环境列表必须为数组")
            if environments:
                choices = {}
                for env in environments:
                    name = env.get("name") if isinstance(env, dict) else None
                    if not isinstance(name, str) or not name.strip() or name in choices:
                        raise scenarios.ScenarioError("环境名称无效或重复")
                    choices[name] = env
                active = ctx.config.get("active_environment")
                if not isinstance(active, str) or active not in choices:
                    raise scenarios.ScenarioError("激活环境不存在")
                env = choices[active]
                scenarios.origin(env.get("base_url"))
                common = env.get("headers", {})
                if not isinstance(common, dict) or case_error(dict(headers=common)):
                    raise scenarios.ScenarioError("环境请求头无效")
                environment = dict(name=active, base_url=env["base_url"], headers=common)
            scenarios.validate_base(environment["base_url"])
        except scenarios.ScenarioError as exc:
            config_error = f"配置错误：{exc}"

        results = [None] * len(enabled_cases)
        await ctx.log(f"开始执行 {len(results)} 条启用用例（并发度={concurrency}）")

        async def run_group(group):
            variables, secrets = {}, set()
            failed = None
            async with sem, guarded_client(timeout=timeout_sec, follow_redirects=False) as client:
                for index, case in group:
                    result = dict(id=case.get("id"), title=case.get("title"), method=str(case.get("method", "GET")).upper(),
                                  scenario=case.get("scenario", ""), status="failed", extracted_vars={},
                                  url="", expected_status=case.get("expected_status", 200), actual_status=None,
                                  passed=False, response_snippet="", assertions=[], request_evidence={},
                                  response_evidence=dict(status=None, headers={}, body=""), curl="", duration_ms=0)
                    if failed is not None and not config_error:
                        result.update(status="skipped", error=f"因上游用例 {failed} 失败而跳过")
                    elif error := config_error or case_error(case):
                        result.update(error=error, **taxonomy.classify(error, invalid=True))
                    else:
                        await run_one(client, case, variables, secrets, result)
                    if "failure_category" not in result:
                        result.update(taxonomy.classify(result["error"] if result["status"] == "failed" else None))
                    if result["status"] == "failed":
                        failed = case.get("id") or case.get("title") or index + 1
                    results[index] = mask(result, sorted(secrets, key=len, reverse=True), runtime=True)
                    results[index]["status"] = result["status"]
                    # Fixed labels must survive a short secret matching part of a category.
                    results[index].update(taxonomy.fields(result["failure_category"]))
                    safe = results[index]
                    await ctx.log(f"[{safe['status'].upper()}] {safe.get('id')} {safe['method']} "
                                  f"{safe['url']} -> {safe['actual_status']} ({safe['duration_ms']}ms)")

        async def run_one(client, case, variables, secrets, result):
            loop = asyncio.get_running_loop()
            start = loop.time()
            try:
                request = scenarios.prepare(case, environment["base_url"], environment["headers"],
                                            variables, secrets, lambda site: vault.read(vault.api_sid(site), site))
                current = request
                with private_request():
                    for hops in range(6):
                        resp = await scenarios.send(client, current)
                        current = scenarios.redirect(resp, current, secrets, hops)
                        if current is None:
                            break
                body, found, errors = scenarios.extract(resp, case.get("extract", []), secrets)
                mismatch = bool(errors)
                variables.update(found)
                hidden = sorted(secrets, key=len, reverse=True)
                evidence = mask(request, hidden, runtime=True)
                text = (mask(resp.text, hidden, runtime=True) if body is MISSING else
                        json.dumps(mask(body, hidden, runtime=True), ensure_ascii=False))
                extracted = mask(found, hidden, runtime=True)
                for rule in case.get("extract", []):
                    if rule["var"] in found and scenarios.SECRET.search(rule["path"]):
                        extracted[rule["var"]] = "***"
                expected = int(case.get("expected_status", 200))
                result.update(actual_status=resp.status_code, expected_status=expected, response_snippet=text[:400],
                              request_evidence=evidence, url=evidence["url"], curl=curl(evidence),
                              extracted_vars=extracted,
                              response_evidence=dict(status=resp.status_code,
                                                     headers=mask(dict(resp.headers), hidden, runtime=True), body=text[:2000]))
                try:
                    rows = describe(evaluate(body, case.get("assertions")), hidden)
                except ValueError as exc:
                    rows = []
                    errors.insert(0, str(exc))
                if resp.status_code != expected:
                    errors.append(f"状态码断言失败: 期望 {expected}, 实际 {resp.status_code}")
                first = next((row for row in rows if not row["passed"]), None)
                if first:
                    errors.append(first["message"])
                result.update(assertions=rows, passed=not errors, error="；".join(errors) or None,
                              status="failed" if errors else "passed",
                              **taxonomy.classify(errors[0] if errors else None,
                                                  actual_status=resp.status_code, expected_status=expected,
                                                  assertion=mismatch or bool(first) or resp.status_code != expected,
                                                  invalid=True))
            except scenarios.ScenarioError as exc:
                result.update(error=str(exc), **taxonomy.classify(str(exc), invalid=True))
            except (httpx.InvalidURL, httpx.LocalProtocolError, httpx.UnsupportedProtocol) as exc:
                result.update(error=f"请求格式无效 ({type(exc).__name__})", **taxonomy.fields("脚本问题"))
            except httpx.TransportError as exc:
                result.update(error=f"接口执行异常 ({type(exc).__name__})", **taxonomy.fields("环境问题"))
            except Exception as exc:
                diagnostics = taxonomy.classify(str(exc))
                result.update(error=f"接口执行异常 ({type(exc).__name__})", **diagnostics)
            result["duration_ms"] = int((loop.time() - start) * 1000)

        await asyncio.gather(*(run_group(group) for group in scenarios.groups(enabled_cases)))
        passed_count = sum(1 for r in results if r["passed"])
        failed_count = len(results) - passed_count
        pass_rate = round((passed_count / len(results) * 100), 1) if results else None

        rate_label = f"{pass_rate}%" if results else "未执行"
        await ctx.log(f"执行完成：通过 {passed_count}/{len(results)}，通过率 {rate_label}")
        first_failure = next((r for r in results if r["status"] == "failed"), None)
        return {
            **taxonomy.fields(first_failure["failure_category"] if first_failure else None),
            "total": len(results),
            "passed": passed_count,
            "failed": failed_count,
            "skipped": sum(r["status"] == "skipped" for r in results),
            "environment": public_output(environment),
            "pass_rate": pass_rate,
            "results": results,
            "verdict": "no_cases" if not results else "fail" if failed_count else "pass",
        }


class PlaywrightUIExecutorPlugin(BaseNodePlugin):
    SLOW_MO_MS = 300
    meta = NodeMeta(
        type="ui_playwright_executor",
        name="Playwright UI 冒烟与现场抓取",
        category="execution",
        description="驱动真实无头浏览器访问目标页面，自动捕获截图、Console 报错与失败网络请求",
        default_config={
            "page_path": "/",
            "assert_text": "",
            "timeout_ms": 15000,
        },
    )

    async def execute(self, ctx: ExecutionContext) -> dict[str, Any]:
        req_out = _find_in_outputs(ctx.all_outputs, "target_url")
        target_url = req_out.get("target_url", "")
        page_path = str(ctx.config.get("page_path", "/")).strip() or "/"
        assert_text = str(ctx.config.get("assert_text", "")).strip()
        timeout_ms = max(100, min(int(ctx.config.get("timeout_ms", 15000)), 60000))

        full_url = urljoin(target_url.rstrip("/") + "/", page_path.lstrip("/")) if target_url else page_path
        if not full_url.startswith(("http://", "https://")):
            await ctx.log("未提供有效 HTTP(S) 页面地址，跳过浏览器执行")
            return {**taxonomy.fields(), "ui_passed": True, "url": full_url, "console_errors": [], "failed_requests": [], "screenshot_url": None}

        await check_target(httpx.URL(full_url))
        try:
            from playwright.async_api import async_playwright
        except ImportError as exc:
            raise RuntimeError("未安装 playwright，请执行 pip install playwright") from exc

        console_errors: list[str] = []
        failed_requests: list[dict[str, Any]] = []
        page_title = ""
        ui_passed = True
        ui_error: str | None = None

        run_dir = ARTIFACTS_DIR / ctx.run_id
        run_dir.mkdir(parents=True, exist_ok=True)
        screenshot_file = run_dir / f"{ctx.node_id}.png"
        screenshot_url: str | None = None

        owner = asyncio.get_running_loop()

        async def log(message):
            current = asyncio.get_running_loop()
            with suppress(Exception):
                if current is owner:
                    await ctx.log(message)
                elif owner.is_running() and not owner.is_closed():
                    pending = Future()

                    async def deliver():
                        with suppress(Exception):
                            await ctx.log(message)
                        if pending.set_running_or_notify_cancel():
                            pending.set_result(None)

                    def submit():
                        # Only create the coroutine once the owner runs this callback.
                        if pending.cancelled():
                            return
                        coro = deliver()
                        try:
                            owner.create_task(coro)
                        except Exception:
                            coro.close()
                            if pending.set_running_or_notify_cancel():
                                pending.set_result(None)

                    owner.call_soon_threadsafe(submit)
                    await asyncio.wait_for(asyncio.wrap_future(pending, loop=current), timeout=1)

        await log(f"启动无头浏览器访问: {full_url}")

        async def browse():
            nonlocal page_title, ui_passed, ui_error, screenshot_url
            async with async_playwright() as p:
                browser = await self._launch_browser(p)
                try:
                    context = await browser.new_context(
                        viewport={"width": 1280, "height": 720}, service_workers="block"
                    )
                    context.set_default_timeout(timeout_ms)

                    navigation_errors = []

                    async def checked_route(route):
                        # Fetch through the guarded client so every redirect hop is
                        # SSRF-checked and legitimate redirects still work.
                        try:
                            req = route.request
                            async with guarded_client(
                                timeout=timeout_ms / 1000, follow_redirects=True
                            ) as client:
                                with private_request():
                                    resp = await client.request(
                                        req.method, req.url,
                                        headers={k: v for k, v in req.headers.items()
                                                 if k.lower() not in ("host", "content-length")},
                                        content=req.post_data_buffer,
                                    )
                            body = resp.content[: 10 * 1024 * 1024]
                            headers = {k: v for k, v in resp.headers.items()
                                       if k.lower() not in ("content-encoding", "content-length",
                                                            "transfer-encoding", "connection")}
                            await route.fulfill(status=resp.status_code, headers=headers, body=body)
                        except Exception as exc:
                            with suppress(Exception):
                                if (not navigation_errors and route.request.is_navigation_request()
                                        and route.request.frame == page.main_frame):
                                    navigation_errors.append(error_detail(exc))
                            with suppress(Exception):
                                await route.abort()

                    await context.route("**/*", checked_route)
                    await context.route_web_socket("**/*", lambda ws: ws.close())
                    page = await context.new_page()
                    page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
                    page.on("pageerror", lambda err: console_errors.append(error_detail(err)))
                    page.on(
                        "response",
                        lambda r: failed_requests.append({"url": r.url, "status": r.status}) if r.status >= 400 else None,
                    )

                    try:
                        resp = await page.goto(full_url, wait_until="domcontentloaded", timeout=timeout_ms)
                    except Exception as exc:
                        if navigation_errors:
                            raise RuntimeError(navigation_errors[0]) from exc
                        raise
                    navigation_errors.clear()
                    status = resp.status if resp else None
                    page_title = await page.title()
                    await log(f"页面加载完成: HTTP {status} | Title: {page_title}")

                    if assert_text:
                        body_text = await page.inner_text("body")
                        if assert_text not in body_text:
                            ui_passed = False
                            ui_error = f"页面文本断言失败：未找到预期文本「{assert_text}」"
                            await log(f"[FAIL] {ui_error}")

                    if console_errors:
                        ui_passed = False
                        ui_error = ui_error or f"捕获到 {len(console_errors)} 条前端 Console 报错"
                        await log(f"[WARN] 捕获 {len(console_errors)} 条 Console Error")

                    await page.screenshot(path=str(screenshot_file), full_page=False)
                    screenshot_url = f"/api/artifacts/{ctx.run_id}/{ctx.node_id}.png"
                    await log(f"已保存页面现场截图: {screenshot_url}")
                finally:
                    await browser.close()

        try:
            await run_browser(browse)
        except Exception as exc:
            detail = error_detail(exc)
            if type(exc) is RuntimeError:
                detail = detail.removeprefix("RuntimeError: ")
                if detail == str(exc):
                    raise
            raise RuntimeError(detail) from exc

        return {
            **taxonomy.classify(ui_error, assertion=True),
            "ui_passed": ui_passed,
            "url": full_url,
            "page_title": page_title,
            "console_errors": console_errors,
            "failed_requests": failed_requests,
            "screenshot_url": screenshot_url,
            "error": ui_error,
        }

    @staticmethod
    async def _launch_browser(p: Any, *, headed: bool = False) -> Any:
        options = {"headless": False, "slow_mo": PlaywrightUIExecutorPlugin.SLOW_MO_MS} if headed else {"headless": True}
        # Prefer pre-installed Windows Edge / Chrome for zero-download fast startup, fallback to bundled Chromium
        errors = []
        for channel in ("msedge", "chrome", None):
            try:
                if channel:
                    return await p.chromium.launch(channel=channel, **options)
                return await p.chromium.launch(**options)
            except Exception as exc:
                errors.append(f"{channel or 'chromium'}: {error_detail(exc)[:165]}")
                last_error = exc
        if not headed:
            # Cloud images may cache a different Linux Chromium revision.
            parents = Path(p.chromium.executable_path).parents
            shells = parents[2].glob("chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell") if len(parents) > 2 else []
            shell_error = None
            for shell in sorted(shells, reverse=True):
                try:
                    return await p.chromium.launch(executable_path=str(shell), headless=True)
                except Exception as exc:
                    shell_error = error_detail(exc)[:165]
                    last_error = exc
            if shell_error:
                errors.append(f"headless shell: {shell_error}")
        hint = "有界面模式需要可用的图形显示环境。" if headed else ""
        raise RuntimeError(
            f"无法启动浏览器。{hint}请运行 playwright install chromium 或确保系统已安装 Edge/Chrome："
            + "；".join(errors)
        ) from last_error


class AIBugTriagePlugin(BaseNodePlugin):
    meta = NodeMeta(
        type="ai_bug_triage",
        allow_failed_upstream=True,
        name="AI 失败归因与质量门禁",
        category="report",
        description="汇总接口与 UI 执行结果及灰盒风险，自动生成 Bug 复现单草稿与发版门禁结论",
        default_config={},
    )

    async def execute(self, ctx: ExecutionContext) -> dict[str, Any]:
        exec_out = _find_latest_in_outputs(ctx.all_outputs, "results")
        ui_out = _find_latest_in_outputs(ctx.all_outputs, "ui_passed")
        scan_out = _find_in_outputs(ctx.all_outputs, "exposure_findings")

        results = exec_out.get("results", [])
        failed_cases = [r for r in results if not r.get("passed")]
        incomplete = {issue["type"] for issue in ctx.upstream_issues}
        total = exec_out.get("total", len(results))
        failed = max(exec_out.get("failed", 0), len(failed_cases))
        pass_rate = exec_out.get("pass_rate", 0.0 if "api_executor" in incomplete else None)
        exposures = scan_out.get("exposure_findings", [])
        ui_passed = ui_out.get("ui_passed", True) and "ui_playwright_executor" not in incomplete
        reasons = []
        if ctx.upstream_issues:
            reasons.append("上游节点执行异常")
            reasons.extend(issue["error"] for issue in ctx.upstream_issues
                           if issue.get("type") == "ai_case_generator" and issue["status"] == "failed")
        if total <= 0:
            reasons.append("未执行任何接口用例，不放行")
        if failed:
            reasons.append(f"接口用例失败 {failed} 条")
        if not ui_passed:
            reasons.append("UI 冒烟未通过")
        gate_passed = not reasons
        gate_reason = "；".join(reasons) or "接口与 UI 检查均通过"
        await ctx.log(gate_reason)

        bug_reports: list[dict[str, Any]] = []
        triage_inputs: list[dict[str, Any]] = list(failed_cases)
        if ui_out and not ui_out.get("ui_passed", True):
            triage_inputs.append(
                {
                    "id": "UI-SMOKE",
                    "title": f"页面 {ui_out.get('url')} UI 冒烟异常",
                    "method": "UI",
                    "url": ui_out.get("url"),
                    "expected_status": "无 Console 报错且断言通过",
                    "actual_status": ui_out.get("error"),
                    "console_errors": ui_out.get("console_errors", []),
                    "failed_requests": ui_out.get("failed_requests", []),
                    "error": ui_out.get("error"),
                }
            )

        triage_inputs = mask(triage_inputs)
        if triage_inputs:
            await ctx.log("检测到失败项，调用 AI 生成标准 Bug 复现单与疑似根因...")
            fallback = {
                "bug_reports": [
                    {
                        "bug_title": f"[{fc['id']}] {fc['title']} 执行失败",
                        "severity": "P1",
                        "repro_steps": [
                            f"访问/请求 {fc['method']} {fc['url']}",
                            f"检查预期结果 ({fc['expected_status']}) 与实际结果 ({fc['actual_status']})",
                        ],
                        "suspected_root_cause": fc.get("error") or "返回结果与预期不一致，请结合日志与抓包排查",
                    }
                    for fc in triage_inputs
                ]
            }
            system_prompt = (
                "你是资深测试架构师。根据失败的接口/UI 测试现场，输出严格 JSON，"
                "包含 bug_reports 数组，每项包含 bug_title, severity (P0/P1/P2), "
                "repro_steps (string 数组), suspected_root_cause (string)。"
            )
            user_prompt = f"失败测试现场数据:\n{json.dumps(triage_inputs, ensure_ascii=False)}"
            try:
                parsed, used_mock = await ctx.llm.chat_json(system_prompt, user_prompt, fallback)
                bug_reports = parsed["bug_reports"]
                if not isinstance(bug_reports, list) or not bug_reports or not all(
                    isinstance(report, dict) and isinstance(report.get("bug_title"), str)
                    for report in bug_reports
                ):
                    raise ValueError
            except (RuntimeError, KeyError, ValueError, TypeError) as exc:
                if isinstance(exc, LLMError):
                    await ctx.log(f"模型归因失败，使用模板：{exc}")
                bug_reports, used_mock = fallback["bug_reports"], True
            await ctx.log(f"已生成 {len(bug_reports)} 份 Bug 复现单草稿 ({'Mock' if used_mock else 'DeepSeek'})")
        elif gate_passed:
            await ctx.log("全部接口与 UI 检查均通过，无失败 Bug 需要归因")

        for issue in ctx.upstream_issues:
            title = f"[{issue['id']}] {issue['label']} {issue['status']}"
            await ctx.log(f"{title}: {issue['error']}")
            bug_reports.append({
                "bug_title": title, "severity": "P1",
                "repro_steps": ["重新运行工作流", f"检查节点 {issue['id']} 的执行日志"],
                "suspected_root_cause": issue["error"],
            })
        gate_status = "PASS" if gate_passed else "BLOCK"
        await ctx.log(f"质量门禁最终结论: {gate_status}")

        return {
            "gate_status": gate_status,
            "upstream_issues": ctx.upstream_issues,
            "pass_rate": pass_rate,
            "gate_reason": gate_reason,
            "total_cases": total,
            "failed_count": failed,
            "ui_passed": ui_passed,
            "ui_screenshot_url": ui_out.get("screenshot_url") if ui_out else None,
            "ui_console_errors": ui_out.get("console_errors", []) if ui_out else [],
            "exposure_count": len(exposures),
            "exposure_findings": exposures,
            "bug_reports": bug_reports,
        }


def _find_in_outputs(all_outputs: dict[str, Any], key: str) -> dict[str, Any]:
    for val in all_outputs.values():
        if isinstance(val, dict) and key in val:
            return val
    return {}


def _find_latest_in_outputs(all_outputs: dict[str, Any], key: str) -> dict[str, Any]:
    found: dict[str, Any] = {}
    for val in all_outputs.values():
        if isinstance(val, dict) and key in val:
            found = val
    return found


def build_default_registry() -> NodeRegistry:
    registry = NodeRegistry()
    for plugin in (
        RequirementInputPlugin(),
        GrayboxScanPlugin(),
        AICaseGeneratorPlugin(),
        HumanReviewPlugin(),
        ApiExecutorPlugin(),
        PlaywrightUIExecutorPlugin(),
        AIBugTriagePlugin(),
    ):
        registry.register(plugin)
    return registry
