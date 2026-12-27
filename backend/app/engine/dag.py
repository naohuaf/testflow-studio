from __future__ import annotations

import asyncio
from copy import deepcopy
import time
import uuid
from collections import defaultdict, deque
from typing import Any

from ..api_evidence import mask_text, public_output
from ..db import Database, utc_now
from ..llm import LLMClient
from ..models import (
    LLMConfig,
    NodeExecutionState,
    NodeStatus,
    RunStatus,
    WorkflowDefinition,
    WorkflowEdge,
    WorkflowNode,
    WorkflowRun,
)
from ..plugins.base import ExecutionContext, NodeRegistry, PauseForReviewSignal
from .events import EventBus


def restore_review(original, edits):
    """Compare only submitted paths against the exact public view of the paused cases."""
    def restore(raw, visible, edited):
        if isinstance(edited, str) and edited == visible:
            return raw
        if isinstance(edited, dict) and isinstance(visible, dict):
            return {k: restore(raw[k], visible[k], v) if k in visible else v
                    for k, v in edited.items()}
        if isinstance(edited, list) and isinstance(visible, list):
            return [restore(raw[i], visible[i], v) if i < len(visible) else v
                    for i, v in enumerate(edited)]
        return edited

    cases = original.get("test_cases", [])
    visible = public_output(original).get("test_cases", [])
    by_id = {}
    for i, item in enumerate(cases):
        if isinstance(item, dict) and item.get("id"):
            key = str(item["id"])
            by_id[key] = i if key not in by_id else None
    for index, case in enumerate(edits.get("test_cases", [])):
        pos = by_id.get(str(case["id"])) if case.get("id") else index
        if pos is None:
            pos = index
        if pos >= len(cases) or not isinstance(cases[pos], dict) or cases[pos].get("id") != case.get("id"):
            continue
        for key in ("headers", "payload", "path", "assertions"):
            if key in case and key in cases[pos]:
                case[key] = restore(cases[pos][key], visible[pos][key], case[key])


class DAGValidationError(ValueError):
    pass


def compute_dag_layers(nodes: list[WorkflowNode], edges: list[WorkflowEdge]) -> list[list[WorkflowNode]]:
    """Kahn topological sort grouped by execution layers; detects cycles."""
    node_map = {n.id: n for n in nodes}
    if not nodes:
        raise DAGValidationError("Empty workflow")
    if any(not nid.strip() or "/" in nid or "\\" in nid or "\0" in nid for nid in node_map):
        raise DAGValidationError("Invalid node ID")
    if len(node_map) != len(nodes):
        raise DAGValidationError("Duplicate node ID")
    in_degree: dict[str, int] = {n.id: 0 for n in nodes}
    adj: dict[str, list[str]] = defaultdict(list)

    for edge in edges:
        if edge.source not in node_map or edge.target not in node_map:
            raise DAGValidationError("Edge references unknown node")
        adj[edge.source].append(edge.target)
        in_degree[edge.target] += 1

    queue = deque([nid for nid, deg in in_degree.items() if deg == 0])
    layers: list[list[WorkflowNode]] = []
    visited = 0

    while queue:
        layer_size = len(queue)
        current_layer: list[WorkflowNode] = []
        for _ in range(layer_size):
            nid = queue.popleft()
            visited += 1
            current_layer.append(node_map[nid])
            for nxt in adj[nid]:
                in_degree[nxt] -= 1
                if in_degree[nxt] == 0:
                    queue.append(nxt)
        layers.append(current_layer)

    if visited != len(nodes):
        raise DAGValidationError("工作流存在循环依赖（Cycle），无法按 DAG 调度执行")

    return layers


class DAGRunner:
    def __init__(self, db: Database, registry: NodeRegistry, event_bus: EventBus) -> None:
        self.db = db
        self.registry = registry
        self.event_bus = event_bus
        self._active_runs: dict[str, tuple[WorkflowDefinition, WorkflowRun]] = {}
        self._tasks: dict[str, asyncio.Task[None]] = {}

    async def start_run(self, workflow: WorkflowDefinition, llm_config: LLMConfig) -> WorkflowRun:
        # Validate DAG upfront before creating a run
        compute_dag_layers(workflow.nodes, workflow.edges)

        key = llm_config.api_key.strip()
        if len(key) >= 12 and any(key in field for field in (llm_config.base_url, llm_config.provider, llm_config.model)):
            raise DAGValidationError("Keep credentials only in the API key field")

        run_id = f"run_{uuid.uuid4().hex[:10]}"
        node_states = {
            node.id: NodeExecutionState(
                node_id=node.id,
                node_type=node.type,
                label=node.label,
                status=NodeStatus.PENDING,
            )
            for node in workflow.nodes
        }
        run = WorkflowRun(
            run_id=run_id,
            workflow_id=workflow.id,
            workflow_name=workflow.name,
            status=RunStatus.RUNNING,
            created_at=utc_now(),
            node_states=node_states,
            context={},
            llm_config=llm_config.model_copy(),
        )
        self.db.save_run(run)
        self._active_runs[run_id] = (workflow, run)

        task = asyncio.create_task(self._execute_from_current_state(workflow, run))
        self._tasks[run_id] = task
        return run

    async def resume_run(
        self,
        run_id: str,
        approved: bool,
        edited_data: Any = None,
        comment: str = "",
    ) -> WorkflowRun:
        if run_id in self._active_runs:
            workflow, run = self._active_runs[run_id]
        else:
            stored_run = self.db.get_run(run_id)
            if not stored_run:
                raise KeyError(f"Run not found: {run_id}")
            stored_wf = self.db.get_workflow(stored_run.workflow_id)
            if not stored_wf:
                raise KeyError(f"Workflow not found: {stored_run.workflow_id}")
            workflow, run = stored_wf, stored_run
            self._active_runs[run_id] = (workflow, run)

        if run.status != RunStatus.PAUSED or not run.paused_node_id:
            raise ValueError("当前运行实例未处于等待审核暂停状态")

        node_id = run.paused_node_id
        state = run.node_states[node_id]

        client = LLMClient(run.llm_config)
        comment = mask_text(client.redact(comment))
        edited_data = deepcopy(client.redact(edited_data))
        if approved:
            merged_output = dict(state.output or {}) if isinstance(state.output, dict) else {}
            if isinstance(edited_data, dict):
                restore_review(merged_output, edited_data)
                merged_output.update(edited_data)
            elif edited_data is not None:
                merged_output["edited_data"] = edited_data
            merged_output["approved"] = True
            merged_output["comment"] = comment

            state.status = NodeStatus.SUCCESS
            state.finished_at = utc_now()
            state.output = merged_output
            state.logs.append(f"人工审核已批准并放行{f'（备注: {comment}）' if comment else ''}")
            run.context[node_id] = merged_output
            run.paused_node_id = None
            run.status = RunStatus.RUNNING
        else:
            state.status = NodeStatus.FAILED
            state.finished_at = utc_now()
            state.error = comment or "人工审核拒绝放行"
            state.logs.append(f"人工审核已拒绝: {state.error}")
            run.paused_node_id = None
            # Mark remaining pending nodes as skipped
            for other in run.node_states.values():
                if other.status in (NodeStatus.PENDING, NodeStatus.PAUSED_FOR_REVIEW):
                    other.status = NodeStatus.SKIPPED

            run.status = RunStatus.FAILED
            run.finished_at = utc_now()
            run.llm_config.api_key = ""

        try:
            committed = self.db.commit_review(run, node_id)
        except Exception:
            # In-memory state was already mutated; drop it so a retry reloads
            # the still-paused run from the database instead of wedging.
            self._active_runs.pop(run_id, None)
            raise
        if not committed:
            self._active_runs.pop(run_id, None)
            raise ValueError("Review already resolved")
        await self.event_bus.publish(run_id, "node_update", state.model_dump())
        if approved:
            self._tasks[run_id] = asyncio.create_task(self._execute_from_current_state(workflow, run))
        else:
            for other in run.node_states.values():
                if other.status == NodeStatus.SKIPPED:
                    await self.event_bus.publish(run_id, "node_update", other.model_dump())
            await self.event_bus.publish(run_id, "run_finished", {"status": run.status.value, "verdict": run.verdict})

        return run

    async def wait_for_run(self, run_id: str) -> WorkflowRun:
        task = self._tasks.get(run_id)
        if task:
            await task
        if run_id in self._active_runs:
            return self._active_runs[run_id][1]
        run = self.db.get_run(run_id)
        if not run:
            raise KeyError(f"Run not found: {run_id}")
        return run

    async def _execute_from_current_state(self, workflow: WorkflowDefinition, run: WorkflowRun) -> None:
        if await self._publish_pause(run):
            return
        layers = compute_dag_layers(workflow.nodes, workflow.edges)
        parents_map: dict[str, list[str]] = defaultdict(list)
        for edge in workflow.edges:
            parents_map[edge.target].append(edge.source)

        llm_client = LLMClient(run.llm_config)

        for layer in layers:
            pending_nodes = [n for n in layer if run.node_states[n.id].status == NodeStatus.PENDING]
            if not pending_nodes:
                continue

            await asyncio.gather(
                *(self._run_single_node(node, parents_map, run, llm_client) for node in pending_nodes)
            )
            if await self._publish_pause(run):
                return

        any_failed = any(s.status == NodeStatus.FAILED for s in run.node_states.values())
        api = [s.output for s in run.node_states.values()
               if s.node_type == "api_executor" and isinstance(s.output, dict)]
        gates = [s.output.get("gate_status") for s in run.node_states.values()
                 if s.node_type == "ai_bug_triage" and isinstance(s.output, dict)]
        if "BLOCK" in gates or any(out.get("failed") or out.get("verdict") == "fail" for out in api):
            run.verdict = "block"
        elif any(out.get("verdict") == "no_cases" or out.get("total") == 0 for out in api):
            run.verdict = "no_cases"
        elif not any_failed and ("PASS" in gates or any(out.get("total") for out in api)):
            run.verdict = "pass"
        run.status = RunStatus.FAILED if any_failed or run.verdict == "block" else RunStatus.SUCCESS
        run.finished_at = utc_now()
        run.llm_config.api_key = ""
        self.db.save_run(run)
        await self.event_bus.publish(run.run_id, "run_finished", {"status": run.status.value, "verdict": run.verdict})

    async def _publish_pause(self, run: WorkflowRun) -> bool:
        # Only expose a resumable run after every sibling has settled.
        for state in run.node_states.values():
            if state.status == NodeStatus.PAUSED_FOR_REVIEW:
                run.status = RunStatus.PAUSED
                run.paused_node_id = state.node_id
                self.db.save_run(run)
                await self.event_bus.publish(run.run_id, "run_paused", {
                    "node_id": state.node_id, "review_payload": state.model_dump()["output"],
                })
                return True
        return False

    async def _run_single_node(
        self,
        node: WorkflowNode,
        parents_map: dict[str, list[str]],
        run: WorkflowRun,
        llm_client: LLMClient,
    ) -> str:
        state = run.node_states[node.id]

        parent_ids = parents_map[node.id]
        tolerate = self.registry.allows_failed_upstream(node.type)
        ancestors = set(parent_ids)
        if tolerate:
            pending = list(parent_ids)
            while pending:
                for parent in parents_map[pending.pop()]:
                    if parent not in ancestors:
                        ancestors.add(parent)
                        pending.append(parent)
        issues = [
            {"id": pid, "label": upstream.label, "status": upstream.status.value,
             "type": upstream.node_type,
             "error": upstream.error or ("上游节点执行失败" if upstream.status == NodeStatus.FAILED
                                         else "上游节点未成功，自动跳过")}
            for pid in sorted(ancestors)
            if (upstream := run.node_states[pid]).status in (NodeStatus.FAILED, NodeStatus.SKIPPED)
        ]
        # An unknown plugin is a graph configuration error, not a test outcome.
        invalid_graph = any(
            issue["status"] == NodeStatus.FAILED.value
            and not self.registry.registered(issue["type"])
            for issue in issues
        )
        if issues and (not tolerate or invalid_graph):
            state.status = NodeStatus.SKIPPED
            state.logs.append("上游节点未成功，自动跳过当前节点")
            self.db.save_run(run)
            await self.event_bus.publish(run.run_id, "node_update", state.model_dump())
            return "skipped"

        state.status = NodeStatus.RUNNING
        state.started_at = utc_now()
        self.db.save_run(run)
        await self.event_bus.publish(run.run_id, "node_update", state.model_dump())

        async def log_fn(msg: str) -> None:
            msg = mask_text(llm_client.redact(msg))
            state.logs.append(msg)
            await self.event_bus.publish(run.run_id, "node_log", {"node_id": node.id, "message": msg})

        upstream_outputs = {pid: run.context.get(pid) for pid in parent_ids}
        ctx = ExecutionContext(
            run_id=run.run_id,
            node_id=node.id,
            config=node.config,
            upstream_outputs=upstream_outputs,
            all_outputs=dict(run.context),
            llm=llm_client,
            log=log_fn,
            upstream_issues=issues,
        )

        t0 = time.perf_counter()
        try:
            plugin = self.registry.get(node.type)
            output = await plugin.execute(ctx)
            state.duration_ms = int((time.perf_counter() - t0) * 1000)
            state.status = NodeStatus.SUCCESS
            state.finished_at = utc_now()
            output = llm_client.redact(output)
            state.output = output
            run.context[node.id] = output
            self.db.save_run(run)
            await self.event_bus.publish(run.run_id, "node_update", state.model_dump())
            return "success"
        except PauseForReviewSignal as sig:
            state.duration_ms = int((time.perf_counter() - t0) * 1000)
            state.status = NodeStatus.PAUSED_FOR_REVIEW
            state.output = llm_client.redact(sig.review_payload)
            self.db.save_run(run)
            await self.event_bus.publish(run.run_id, "node_update", state.model_dump())
            return "paused"
        except Exception as exc:
            state.duration_ms = int((time.perf_counter() - t0) * 1000)
            state.status = NodeStatus.FAILED
            state.finished_at = utc_now()
            state.error = mask_text(llm_client.redact(str(exc)))
            state.logs.append(f"执行异常: {state.error}")
            self.db.save_run(run)
            await self.event_bus.publish(run.run_id, "node_update", state.model_dump())
            return "failed"
