from __future__ import annotations

import asyncio
import anyio
from collections import Counter
import json
import os
import shutil
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from time import monotonic
from urllib.parse import quote
from uuid import uuid4
from typing import AsyncGenerator

from pydantic import BaseModel, StrictBool, SecretStr, Field
from fastapi import Depends, Request, FastAPI, HTTPException, Response, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, PlainTextResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from . import vault, automation, functional as fn, healing, stepgen, workbench
from .db import Database, FunctionalStore
from .engine.dag import DAGRunner, DAGValidationError
from .engine.events import EventBus
from .exporters import export_run_to_pytest, export_workflow_to_yaml
from .api_scenarios import origin as api_origin
from .api_evidence import mask_text
from .llm import LLMClient, LLMError
from .models import (
    LLMConfig,
    ResumeReviewRequest,
    RunWorkflowRequest,
    WorkflowDefinition,
)
from .plugins.builtin import ARTIFACTS_DIR, build_default_registry
from .templates import default_qa_workflow

db = Database()
registry = build_default_registry()
event_bus = EventBus()
runner = DAGRunner(db=db, registry=registry, event_bus=event_bus)

ARTIFACTS_DIR.mkdir(parents=True, exist_ok=True)


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncGenerator[None, None]:
    if not db.list_workflows():
        db.save_workflow(default_qa_workflow())
    else:
        db.migrate_default_ui_assertion()
    yield


app = FastAPI(title="TestFlow Studio API", version="0.2.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        origin.strip() for origin in os.getenv(
            "TESTFLOW_CORS_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173"
        ).split(",") if origin.strip() not in ("", "*")
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.exception_handler(RequestValidationError)
async def validation_error(request, exc: RequestValidationError):
    if request.url.path.rstrip("/").endswith("/credential"):
        return JSONResponse(status_code=422, content={"detail": "测试密码无效"})
    # FastAPI includes raw input (potentially the entire LLM config) by default.
    return JSONResponse(status_code=422, content={"detail": [
        {key: error[key] for key in ("loc", "type", "msg")} for error in exc.errors()
    ]})


@app.middleware("http")
async def cap_case_import_size(request, call_next):
    # Reject oversized imports before multipart parsing spools them to disk.
    if request.method == "POST" and request.url.path.rstrip("/").endswith("/import"):
        length = request.headers.get("content-length")
        if length and length.isdigit() and int(length) > workbench.MAX_BYTES + 65536:
            return JSONResponse(status_code=413, content={"detail": "Maximum file size is 5 MB"})
    return await call_next(request)


app.mount("/api/artifacts", StaticFiles(directory=str(ARTIFACTS_DIR)), name="artifacts")


@app.get("/api/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/plugins")
async def list_plugins() -> list[dict]:
    return registry.list_meta()


@app.get("/api/workflows")
async def list_workflows() -> list[WorkflowDefinition]:
    return db.list_workflows()


@app.get("/api/workflows/{workflow_id}")
async def get_workflow(workflow_id: str) -> WorkflowDefinition:
    wf = db.get_workflow(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="Workflow not found")
    return wf


@app.put("/api/workflows/{workflow_id}")
async def save_workflow(workflow_id: str, workflow: WorkflowDefinition) -> WorkflowDefinition:
    workflow.id = workflow_id
    return db.save_workflow(workflow)


@app.get("/api/workflows/{workflow_id}/export/yaml")
async def export_yaml(workflow_id: str) -> PlainTextResponse:
    wf = db.get_workflow(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="Workflow not found")
    return PlainTextResponse(
        content=export_workflow_to_yaml(wf),
        media_type="application/x-yaml",
        headers={"Content-Disposition": f'attachment; filename="{quote(workflow_id, safe="")}.yaml"'},
    )


class ConnectionRequest(BaseModel):
    llm_config: LLMConfig


@app.post("/api/llm/test-connection")
async def test_connection(req: ConnectionRequest):
    client = LLMClient(req.llm_config)
    start = monotonic()
    try:
        status = await client.test_connection()
        kind = "mock" if client.mock_mode else "ok"
        message = "Mock 模式，未请求外部服务" if client.mock_mode else "连接成功，模型可用"
        ok = True
    except LLMError as exc:
        ok, kind, status, message = False, exc.kind, exc.status, str(exc)
    if client.model_migrated_from:
        message += (f"。{client.model_migrated_from} 已下线，本次已自动切换到 {client.model}"
                    + ("，请将配置更新为 " + client.model if ok else "，但连接仍失败，请按上方原因排查"))
    return dict(ok=ok, kind=kind, status=status, message_zh=mask_text(client.redact(message)),
                model_migrated_from=client.redact(client.model_migrated_from),
                model=mask_text(client.redact(client.model)), latency_ms=round((monotonic() - start) * 1000))


@app.post("/api/workflows/{workflow_id}/run")
async def run_workflow(workflow_id: str, req: RunWorkflowRequest) -> dict:
    wf = db.get_workflow(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="Workflow not found")
    try:
        config = req.llm_config.model_copy(update={"mock_mode": True}) if req.force_mock_llm else req.llm_config
        run = await runner.start_run(wf, config)
        return run.model_dump()
    except DAGValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/runs")
async def list_runs(workflow_id: str | None = None) -> list[dict]:
    return [r.model_dump() for r in db.list_runs(workflow_id=workflow_id)]


@app.get("/api/runs/{run_id}")
async def get_run(run_id: str) -> dict:
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(status_code=404, detail="Run not found")
    return run.model_dump()


@app.get("/api/runs/{run_id}/export/pytest")
async def export_pytest(run_id: str) -> PlainTextResponse:
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(status_code=404, detail="Run not found")
    return PlainTextResponse(
        content=export_run_to_pytest(run),
        media_type="text/x-python",
        headers={"Content-Disposition": f'attachment; filename="test_{run_id}.py"'},
    )


@app.post("/api/runs/{run_id}/resume")
async def resume_run(run_id: str, req: ResumeReviewRequest) -> dict:
    try:
        run = await runner.resume_run(
            run_id=run_id,
            approved=req.approved,
            edited_data=req.edited_data,
            comment=req.comment,
        )
        return run.model_dump()
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/runs/{run_id}/stream")
async def stream_run_events(run_id: str) -> StreamingResponse:
    if not db.get_run(run_id):
        raise HTTPException(status_code=404, detail="Run not found")

    async def event_generator() -> AsyncGenerator[str, None]:
        queue = event_bus.subscribe(run_id)
        try:
            snapshot = db.get_run(run_id)
            if snapshot:
                yield f"data: {json.dumps({'type': 'snapshot', 'payload': snapshot.model_dump()}, ensure_ascii=False)}\n\n"
                if snapshot.status in ("success", "failed"):
                    yield f"data: {json.dumps({'type': 'run_finished', 'payload': {'status': snapshot.status, 'verdict': snapshot.verdict}})}\n\n"
                    return
            while True:
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=15.0)
                    yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"
                    if event.get("type") == "run_finished":
                        break
                except asyncio.TimeoutError:
                    yield ": keep-alive\n\n"
        finally:
            event_bus.unsubscribe(run_id, queue)

    return StreamingResponse(event_generator(), media_type="text/event-stream")


def require_run(run_id: str):
    run = db.get_run(run_id)
    if run is None:
        raise HTTPException(404, "Run not found")
    # Legacy records may predate masking. Workbench reads raw model attributes.
    return type(run).model_validate(run.model_dump())


@app.get("/api/runs/{run_id}/report")
def run_report(run_id: str):
    run = require_run(run_id)
    return workbench.report(run, db.previous_finished(run))


@app.get("/api/runs/{run_id}/defect-drafts")
def run_drafts(run_id: str):
    return workbench.defect_drafts(require_run(run_id))


@app.get("/api/runs/{run_id}/export/cases.xlsx")
def export_cases(run_id: str):
    return Response(
        workbench.spreadsheet(require_run(run_id)),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": 'attachment; filename="cases.xlsx"'},
    )


@app.post("/api/cases/import")
async def upload_cases(file: UploadFile):
    content = await file.read(workbench.MAX_BYTES + 1)
    try:
        return await run_in_threadpool(workbench.import_cases, file.filename or "", content)
    except UnicodeError:
        raise HTTPException(400, "Expected UTF-8 CSV") from None
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from None
    except Exception:
        raise HTTPException(400, "Cannot parse XLSX or CSV case file") from None


@app.get("/demo/hotel")
def demo_hotel():
    return FileResponse(Path(__file__).with_name("hotel.html"), media_type="text/html")


SESSIONS = "/api/functional/sessions"
SESSION = SESSIONS + "/{sid}"


def functional_detail(sid, edit=None, patch=None, expected_target=None):
    try:
        return FunctionalStore(db).load(sid, edit, patch=patch, expected_target=expected_target)
    except KeyError:
        raise HTTPException(404, "Session or case not found") from None


class CredentialRequest(BaseModel, extra="forbid"):
    password: SecretStr = Field(min_length=1, max_length=1024)


class ApiCredentialRequest(CredentialRequest):
    base_url: str


def api_credential(base_url, operation, *args):
    try:
        site = api_origin(base_url)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None
    sid = vault.api_sid(site)
    try:
        if operation is vault.clear:
            return operation(sid)
        return operation(sid, *args, origin=site)
    except Exception:
        raise HTTPException(503, "本地凭据库不可用") from None


@app.post("/api/api-executor/credential")
def save_api_password(body: ApiCredentialRequest):
    password = body.password.get_secret_value()
    if not password.strip() or "\x00" in password:
        raise HTTPException(422, "测试密码无效")
    return api_credential(body.base_url, vault.save, password)


@app.get("/api/api-executor/credential/status")
def api_password_status(base_url: str = ""):
    return api_credential(base_url, vault.status)


@app.delete("/api/api-executor/credential")
def clear_api_password(base_url: str = ""):
    return api_credential(base_url, vault.clear)


def credential_operation(sid, operation, *args):
    target = functional_detail(sid).session.target_url
    try:
        origin = fn.origin(target)
    except ValueError:
        if operation is vault.save:
            raise HTTPException(422, "请先填写被测网页地址再保存测试密码") from None
        origin = None
    try:
        if operation in (vault.save, vault.status):
            return operation(sid, *args, origin=origin)
        return operation(sid, *args)
    except Exception:
        raise HTTPException(503, "本地凭据库不可用") from None


@app.post(SESSION + "/credential")
def save_credential(sid: str, body: CredentialRequest):
    password = body.password.get_secret_value()
    if not password.strip() or "\x00" in password:
        raise HTTPException(422, "测试密码无效")
    return credential_operation(sid, vault.save, password)


@app.get(SESSION + "/credential/status")
def credential_status(sid: str):
    return credential_operation(sid, vault.status)


@app.delete(SESSION + "/credential")
def clear_credential(sid: str):
    return credential_operation(sid, vault.clear)


@app.post(SESSIONS)
async def create_session(body: fn.CreateSession) -> fn.SessionDetail:
    try:
        session, cases = await fn.generate(body)
    except LLMError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    await capture_controls(cases, target=session.target_url)
    fn.append_cases(session.id, [], cases)
    return await run_in_threadpool(FunctionalStore(db).load, session.id, new=(session, cases))


@app.get(SESSIONS)
def functional_sessions() -> list[fn.SessionSummary]:
    return FunctionalStore(db).summaries()


@app.get(SESSION)
def get_session(sid: str) -> fn.SessionDetail:
    return functional_detail(sid)


@app.patch(SESSION)
def update_session(sid: str, body: fn.UpdateSession) -> fn.SessionDetail:
    patch = body.model_dump(exclude_unset=True)
    edit = None
    if "test_password" in patch:
        old_password = functional_detail(sid).session.test_password
        new_password = patch["test_password"]
        if new_password != old_password:
            edit = lambda cases: fn.sync_session_password_data(cases, old_password, new_password)
    return functional_detail(sid, edit=edit, patch=patch)


async def capture_controls(cases, *, sid=None, target=None, case_id=None):
    detail = functional_detail(sid) if sid else None
    existing = {case.id: case for case in detail.cases} if detail else {}
    pending = []
    invalid = []
    for case in cases:
        previous = existing.get(case_id or case.id)
        prev_fills = Counter(
            (old.action, old.selector, old.value)
            for old in (previous.automation_steps if previous else [])
            if old.action == "fill"
        )
        for index, step in enumerate(case.automation_steps, 1):
            if detail and fn.invalid_fill(step, detail.session.test_account, detail.session.test_password):
                key = (step.action, step.selector, step.value)
                if prev_fills[key] > 0:
                    prev_fills[key] -= 1
                    changed = False
                else:
                    changed = True
                invalid.append((index, step, changed))
            if step.action not in {"click", "fill", "select"}:
                continue
            if step.metadata and previous and any(
                old.action == step.action and old.selector == step.selector and old.metadata == step.metadata
                for old in previous.automation_steps
            ):
                continue
            step.metadata = None
            pending.append(step)
    if not pending and not invalid:
        return
    if target is None:
        target = detail.session.target_url
    elements = None
    if target and not automation_lock.locked():
        try:
            async with automation_lock:
                elements = await asyncio.wait_for(stepgen.read_page(target), 3)
        except TimeoutError:
            pass
    if elements is not None:
        for index, step, changed in invalid:
            try:
                fixed = stepgen.repair_fill(step, elements, detail.session.test_account, detail.session.test_password)
            except ValueError:
                if changed:
                    raise HTTPException(422, f"第 {index} 步{fn.FILL_ERROR}") from None
                continue
            step.selector = fixed.selector
            if step not in pending:
                step.metadata = None
                pending.append(step)
    stepgen.annotate(pending, elements)


@app.put(SESSION + "/cases")
async def review_cases(sid: str, body: fn.Review) -> fn.SessionDetail:
    await capture_controls(body.cases, sid=sid)
    return functional_detail(sid, lambda cases: fn.replace_cases(sid, cases, body.cases))


@app.post(SESSION + "/cases")
async def add_case(sid: str, body: fn.FunctionalCase) -> fn.FunctionalCase:
    await capture_controls([body], sid=sid)
    body = body.model_copy(update=fn.evidence_defaults())
    functional_detail(sid, lambda cases: fn.append_cases(sid, cases, [body]))
    return body


def edit_case(sid, case_id, changes=None):
    def edit(cases):
        for i, case in enumerate(cases):
            if case.id == case_id:
                if changes is None:
                    cases.pop(i)
                else:
                    cases[i] = fn.merge(case, changes)
                return cases
        raise KeyError(case_id)

    return functional_detail(sid, edit)


@app.patch(SESSION + "/cases/{case_id}")
async def save_case(sid: str, case_id: str, body: fn.FunctionalCase):
    await capture_controls([body], sid=sid, case_id=case_id)
    return record_case(sid, case_id, body)


def record_case(sid: str, case_id: str, body: fn.FunctionalCase):
    detail = edit_case(sid, case_id, body)
    return {"case": next(c for c in detail.cases if c.id == case_id), "stats": detail.stats}


automation_lock = asyncio.Lock()
session_registration_lock = asyncio.Lock()
active_runs: dict[str, set[asyncio.Event]] = {}


@asynccontextmanager
async def automation_run(sid: str):
    event = asyncio.Event()
    async with session_registration_lock:
        events = active_runs.setdefault(sid, set())
        events.add(event)
    try:
        async with automation_lock:
            yield event
    finally:
        events.remove(event)
        if not events:
            del active_runs[sid]


@app.post(SESSION + "/run-automation/cancel")
async def cancel_automation(sid: str):
    events = active_runs.get(sid, ())
    for event in events:
        event.set()
    return {"ok": True, "cancelled": bool(events)}


def clear_session_files(sid: str):
    with suppress(Exception):
        vault.clear(sid)
    root = ARTIFACTS_DIR.resolve()
    directory = root / "functional" / sid
    if directory.parent != root / "functional" or directory.name != sid:
        return
    with suppress(OSError):
        if directory.resolve() == directory:
            shutil.rmtree(directory)


@app.delete(SESSION)
async def delete_session(sid: str):
    # A queued run must not load its snapshot while deletion is in flight.
    async with session_registration_lock:
        if sid in active_runs:
            raise HTTPException(409, "请先停止执行再删除")
        if not await run_in_threadpool(FunctionalStore(db).delete, sid):
            raise HTTPException(404, "Session not found")
    await run_in_threadpool(clear_session_files, sid)
    return {"ok": True}


async def execute_case(sid, target, snapshot, *, cancel_event=None, account="", test_password="", headed=False, batch=False, llm_config=None):
    kwargs = {"account": account}
    if llm_config:
        kwargs["llm_config"] = llm_config
    if test_password:
        kwargs["test_password"] = test_password
    changes = await automation.run_case(target, snapshot, headed=headed, cancel_event=cancel_event, **kwargs)
    saved = None

    def write(cases):
        nonlocal saved
        if cancel_event is not None and cancel_event.is_set():
            raise automation.AutomationCancelled
        for i, current in enumerate(cases):
            if current.id == snapshot.id and current.enabled and current.automation_steps == snapshot.automation_steps:
                saved = cases[i] = fn.merge(current, changes, allow_evidence=True)
                break
        return cases

    detail = await run_in_threadpool(FunctionalStore(db).load, sid, write, expected_target=target)
    if not batch and saved is None:
        if cancel_event is not None and cancel_event.is_set():
            raise automation.AutomationCancelled
        raise HTTPException(409, "执行期间用例或目标已更改")
    return detail, saved


class AutomationRequest(BaseModel, extra="forbid"):
    headed: StrictBool = False
    llm_config: LLMConfig | None = None


async def automation_options(request: Request, options: AutomationRequest | None = None) -> AutomationRequest:
    if options is None:
        # FastAPI treats explicit JSON null like an absent body.
        if await request.body():
            raise HTTPException(422, "Expected a JSON object")
        return AutomationRequest()
    return options


@app.post(SESSION + "/cases/{case_id}/run-automation")
async def run_automation(sid: str, case_id: str, options: AutomationRequest = Depends(automation_options)):
    async with automation_run(sid) as event:
        detail = await run_in_threadpool(functional_detail, sid)
        case = next((c for c in detail.cases if c.id == case_id), None)
        if case is None:
            raise HTTPException(404, "Case not found")
        if event.is_set():
            return {"case": case, "stats": detail.stats, "cancelled": True}
        if not case.enabled or not detail.session.target_url or not case.automation_steps:
            raise HTTPException(422, "请启用用例并填写网页地址和自动化步骤")
        try:
            detail, saved = await execute_case(
                sid, detail.session.target_url, case, cancel_event=event,
                account=detail.session.test_account, test_password=detail.session.test_password,
                headed=options.headed, llm_config=options.llm_config)
        except automation.AutomationCancelled:
            current = await run_in_threadpool(functional_detail, sid)
            case = next((c for c in current.cases if c.id == case_id), case)
            return {"case": case, "stats": current.stats, "cancelled": True}
        return {"case": saved, "stats": detail.stats, "cancelled": False}


@app.post(SESSION + "/run-automation")
async def run_all_automation(sid: str, options: AutomationRequest = Depends(automation_options)) -> fn.SessionDetail:
    async with automation_run(sid) as event:
        detail = await run_in_threadpool(functional_detail, sid)
        target = detail.session.target_url
        runnable = [case for case in detail.cases if case.enabled and case.automation_steps]
        if event.is_set():
            detail.automation_cancelled = True
            detail.automation_pending = len(runnable)
            return detail
        if not target:
            raise HTTPException(422, "请填写网页地址")
        completed = 0
        aborted_at = None
        for index, case in enumerate(runnable):
            if detail.session.target_url != target:
                break
            if case not in detail.cases:
                continue
            if event.is_set():
                aborted_at = index
                break
            try:
                detail, saved = await execute_case(
                    sid, target, case, cancel_event=event,
                    account=detail.session.test_account, test_password=detail.session.test_password,
                    headed=options.headed, llm_config=options.llm_config, batch=True)
            except automation.AutomationCancelled:
                aborted_at = index
                break
            if saved is not None:
                completed += 1
        if aborted_at is not None:
            detail = await run_in_threadpool(functional_detail, sid)
            detail.automation_cancelled = True
            detail.automation_pending = sum(case in detail.cases for case in runnable[aborted_at:])
        detail.automation_completed = completed
        return detail



@app.post(SESSION + "/cases/{case_id}/save-healed-steps")
async def save_healed_steps(sid: str, case_id: str):
    def apply(cases):
        for i, case in enumerate(cases):
            if case.id == case_id:
                if not case.automation_healed_steps:
                    raise HTTPException(422, "没有可保存的修复步骤")
                try:
                    fn.check_fills(case.automation_healed_steps, session.test_account, session.test_password)
                except ValueError as exc:
                    raise HTTPException(422, str(exc)) from None
                cases[i] = fn.merge(case, fn.FunctionalCase(automation_steps=case.automation_healed_steps))
                return cases
        raise KeyError(case_id)

    async with automation_lock:
        session = (await run_in_threadpool(functional_detail, sid)).session
        detail = await run_in_threadpool(functional_detail, sid, apply)
    return {"case": next(c for c in detail.cases if c.id == case_id), "stats": detail.stats}


@app.post(SESSION + "/cases/{case_id}/repair-preview")
async def repair_preview(sid: str, case_id: str, body: stepgen.Request):
    detail = await run_in_threadpool(functional_detail, sid)
    case = next((c for c in detail.cases if c.id == case_id), None)
    if case is None:
        raise HTTPException(404, "Case not found")
    require_target(detail)
    target = detail.session.target_url
    elements = None
    if 1 <= (case.automation_failed_step or 0) <= len(case.automation_steps):
        async with automation_lock:
            elements = await stepgen.read_page(target)
    return await healing.preview(target, case, elements, body.llm_config, detail.session.test_account, detail.session.test_password)


@app.delete(SESSION + "/cases/{case_id}")
def delete_case(sid: str, case_id: str):
    return {"stats": edit_case(sid, case_id).stats}


@app.get(SESSION + "/stats")
def session_stats(sid: str) -> fn.Stats:
    return functional_detail(sid).stats


@app.get(SESSION + "/defect-drafts")
def defect_drafts(sid: str) -> list[fn.DefectDraft]:
    detail = functional_detail(sid)
    return [fn.draft(c, detail.stats.target) for c in detail.cases if c.enabled and c.result == "失败"]


@app.get(SESSION + "/export/cases.xlsx")
def export_functional(sid: str):
    detail = functional_detail(sid)
    return Response(fn.export_cases(detail.cases, detail.stats.target),
                    media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": 'attachment; filename="cases.xlsx"'})


@app.post(SESSION + "/import")
def import_functional(sid: str, file: UploadFile) -> fn.SessionDetail:
    content = file.file.read(workbench.MAX_BYTES + 1)
    if len(content) > workbench.MAX_BYTES:
        raise HTTPException(413, "Maximum file size is 5 MB")
    try:
        additions = fn.import_cases(file.filename or "", content)
    except ValueError as exc:
        msg = str(exc).strip()
        raise HTTPException(
            422,
            msg if msg.startswith("测试数据") else "请检查 XLSX 或 UTF-8 CSV 的表头、字段和行数（最多 2000 行）",
        ) from None
    except Exception:
        raise HTTPException(422, "请检查 XLSX 或 UTF-8 CSV 的表头、字段和行数（最多 2000 行）") from None
    return functional_detail(sid, lambda cases: fn.append_cases(sid, cases, additions))


def require_target(detail):
    if not detail.session.target_url:
        raise HTTPException(422, "请先设置网页地址")


@app.post(SESSION + "/cases/{case_id}/generate-steps")
async def preview_steps(sid: str, case_id: str, body: stepgen.Request) -> stepgen.Preview:
    detail = await run_in_threadpool(functional_detail, sid)
    case = next((c for c in detail.cases if c.id == case_id), None)
    if case is None:
        raise HTTPException(404, "Case not found")
    require_target(detail)
    session = detail.session
    elements = await stepgen.read_page(session.target_url, sid, session.test_account, lock=automation_lock)
    result = await stepgen.generate(detail.session, case, body.llm_config, elements)
    return stepgen.Preview(**result.model_dump(), snapshot_elements=len(elements or []))


_step_jobs: dict[tuple[str, str], asyncio.Event] = {}


class CancelSteps(BaseModel):
    job_id: str


@app.post(SESSION + "/generate-steps/cancel")
async def cancel_steps(sid: str, body: CancelSteps):
    event = _step_jobs.get((sid, body.job_id))
    if event is None:
        raise HTTPException(404, "Job not found")
    event.set()
    return {"ok": True}


@app.post(SESSION + "/generate-steps", response_model=stepgen.Batch)
async def generate_steps(sid: str, body: stepgen.BatchRequest):
    detail = await run_in_threadpool(functional_detail, sid)
    require_target(detail)
    if not body.stream:
        results = await stepgen.batch(detail, body, automation_lock)
        return await _save_steps(sid, detail, body, results)

    async def events():
        job_id = uuid4().hex
        cancel = asyncio.Event()
        queue = asyncio.Queue()

        async def produce():
            try:
                results = await stepgen.batch(detail, body, automation_lock, queue.put_nowait, cancel)
                _step_jobs.pop((sid, job_id), None)
                batch = await _save_steps(sid, detail, body, results)
                queue.put_nowait(dict(type="done", cancelled=batch.cancelled, batch=batch.model_dump(mode="json")))
            except Exception as exc:
                status = exc.status_code if isinstance(exc, HTTPException) else 500
                queue.put_nowait(dict(type="error", status=status, detail="生成或保存步骤失败"))
            finally:
                _step_jobs.pop((sid, job_id), None)
                queue.put_nowait(None)

        _step_jobs[sid, job_id] = cancel
        task = asyncio.create_task(produce())
        try:
            yield json.dumps(dict(type="started", job_id=job_id,
                                  total=len(stepgen.eligible_cases(detail, body)))) + "\n"
            while (event := await queue.get()) is not None:
                yield json.dumps(event, ensure_ascii=False) + "\n"
        finally:
            _step_jobs.pop((sid, job_id), None)
            cancel.set()
            task.cancel()
            with anyio.CancelScope(shield=True):
                await asyncio.shield(asyncio.gather(task, return_exceptions=True))

    return StreamingResponse(events(), media_type="application/x-ndjson")


async def _save_steps(sid, detail, body, results):
    generated = sum(not r.skipped and not r.error for r in results)
    if generated:
        target = detail.session.target_url
        edit = stepgen.save(results, body.overwrite, {c.id: c for c in detail.cases})
        detail = await run_in_threadpool(functional_detail, sid, edit, expected_target=target)
        if detail.session.target_url != target:
            stepgen.skip(results)
    else:
        detail = await run_in_threadpool(functional_detail, sid)
    return stepgen.Batch(cancelled=any(r.cancelled for r in results),
                         detail=detail, results=results, skipped=sum(r.skipped for r in results),
                         generated=sum(not r.skipped and not r.error for r in results))
