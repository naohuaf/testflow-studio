from __future__ import annotations

import pytest

from app.db import Database
from app.engine.dag import DAGRunner, DAGValidationError, compute_dag_layers
from app.engine.events import EventBus
from app.exporters import export_run_to_pytest, export_workflow_to_yaml
from app.models import LLMConfig, NodeStatus, RunStatus, WorkflowDefinition, WorkflowEdge, WorkflowNode
from app.plugins.builtin import build_default_registry
from app.templates import default_qa_workflow


def test_cycle_detection() -> None:
    nodes = [
        WorkflowNode(id="a", type="requirement_input", label="A"),
        WorkflowNode(id="b", type="rea_graybox_scan", label="B"),
    ]
    edges = [
        WorkflowEdge(id="e1", source="a", target="b"),
        WorkflowEdge(id="e2", source="b", target="a"),
    ]
    with pytest.raises(DAGValidationError):
        compute_dag_layers(nodes, edges)


@pytest.mark.asyncio
async def test_hitl_pause_and_resume(tmp_path) -> None:
    db = Database(tmp_path / "test.db")
    runner = DAGRunner(db=db, registry=build_default_registry(), event_bus=EventBus())

    wf = WorkflowDefinition(
        id="wf_test",
        name="HITL Test",
        nodes=[
            WorkflowNode(
                id="n1",
                type="requirement_input",
                label="输入",
                config={
                    "target_url": "",
                    "prd_text": "查询接口 GET /health 返回 200",
                },
            ),
            WorkflowNode(id="n2", type="rea_graybox_scan", label="灰盒扫描", config={"probe_live_url": False}),
            WorkflowNode(id="n3", type="ai_case_generator", label="AI 生成", config={"max_cases": 2}),
            WorkflowNode(id="n4", type="human_review", label="人工审核", config={"require_approval": True}),
            WorkflowNode(id="n5", type="ai_bug_triage", label="门禁汇总", config={"pass_rate_threshold": 90.0}),
        ],
        edges=[
            WorkflowEdge(id="e1", source="n1", target="n2"),
            WorkflowEdge(id="e2", source="n2", target="n3"),
            WorkflowEdge(id="e3", source="n3", target="n4"),
            WorkflowEdge(id="e4", source="n4", target="n5"),
        ],
    )
    db.save_workflow(wf)

    run = await runner.start_run(wf, LLMConfig(mock_mode=True))
    paused_run = await runner.wait_for_run(run.run_id)
    assert paused_run.status == RunStatus.PAUSED
    assert paused_run.paused_node_id == "n4"
    assert paused_run.node_states["n4"].status == NodeStatus.PAUSED_FOR_REVIEW

    await runner.resume_run(
        run.run_id,
        approved=True,
        edited_data={"test_cases": []},
        comment="LGTM",
    )
    final_run = await runner.wait_for_run(run.run_id)
    assert final_run.status == RunStatus.FAILED
    assert final_run.verdict == "block"
    assert final_run.context["n5"]["gate_status"] == "BLOCK"
    assert final_run.node_states["n4"].status == NodeStatus.SUCCESS
    assert final_run.node_states["n5"].status == NodeStatus.SUCCESS

    pytest_code = export_run_to_pytest(final_run)
    assert "def test_api_case(" in pytest_code
    assert "httpx.Client" in pytest_code


def test_yaml_export_and_parallel_layers() -> None:
    wf = default_qa_workflow()
    layers = compute_dag_layers(wf.nodes, wf.edges)
    # node_exec and node_ui should run in parallel in the same topological layer
    layer_ids = [{n.id for n in layer} for layer in layers]
    assert any({"node_exec", "node_ui"}.issubset(ids) for ids in layer_ids)

    yaml_text = export_workflow_to_yaml(wf)
    assert "kind: TestWorkflow" in yaml_text
    assert "ui_playwright_executor" in yaml_text

