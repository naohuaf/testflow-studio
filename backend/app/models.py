from __future__ import annotations

import re
from enum import Enum
from typing import Any, Literal

from pydantic import BaseModel, Field, field_serializer, field_validator

from .api_evidence import public_output, template_value
from .api_scenarios import extraction_error


class NodeStatus(str, Enum):
    PENDING = "pending"
    RUNNING = "running"
    PAUSED_FOR_REVIEW = "paused_for_review"
    SUCCESS = "success"
    FAILED = "failed"
    SKIPPED = "skipped"


class RunStatus(str, Enum):
    PENDING = "pending"
    RUNNING = "running"
    PAUSED = "paused"
    SUCCESS = "success"
    FAILED = "failed"


DEFAULT_LLM_MODEL = "deepseek-flash"


class LLMConfig(BaseModel):
    provider: str = "deepseek"
    base_url: str = "https://api.deepseek.com/v1"
    api_key: str = Field(default="", repr=False)
    model: str = DEFAULT_LLM_MODEL
    mock_mode: bool = False

    @field_serializer("api_key")
    def hide_key(self, value: str) -> str:
        return ""


def strip_api_keys(value: Any) -> Any:
    if isinstance(value, dict):
        return {k: "" if str(k).lower() in ("api_key", "apikey", "x-api-key") and not template_value(v) else strip_api_keys(v)
                for k, v in value.items()}
    if isinstance(value, list):
        return [strip_api_keys(v) for v in value]
    return value


class WorkflowNode(BaseModel):
    id: str
    type: str
    label: str
    position: dict[str, float] = Field(default_factory=lambda: {"x": 0.0, "y": 0.0})
    config: dict[str, Any] = Field(default_factory=dict)


    _hide_keys = field_validator("config")(strip_api_keys)


class WorkflowEdge(BaseModel):
    id: str
    source: str
    target: str


class WorkflowDefinition(BaseModel):
    id: str
    name: str
    description: str = ""
    nodes: list[WorkflowNode]
    edges: list[WorkflowEdge]
    updated_at: str = ""


def case_error(case):
    if not isinstance(case.get("scenario", ""), str):
        return "场景 scenario 必须为字符串"
    error = extraction_error(case.get("extract", []))
    if error:
        return error
    headers = case.get("headers")
    if headers is not None:
        if not isinstance(headers, dict):
            return "请求头 headers 必须为对象"
        for key, value in headers.items():
            if not isinstance(key, str) or not re.fullmatch(r"[!#$%&'*+.^_`|~0-9a-zA-Z-]+", key):
                return "请求头名称无效"
            if not isinstance(value, str) or not re.fullmatch(r"[ -~]*", value) or value != value.strip():
                return "请求头值必须为无首尾空格的可打印 ASCII 字符串"
    status = case.get("expected_status", 200)
    if not re.fullmatch("[1-5][0-9]{2}", str(status)):
        return "预期状态码 expected_status 必须为 100 到 599 的整数"
    return None


class NodeExecutionState(BaseModel):
    node_id: str
    node_type: str
    label: str
    status: NodeStatus = NodeStatus.PENDING
    started_at: str | None = None
    finished_at: str | None = None
    duration_ms: int | None = None
    output: Any = None
    error: str | None = None
    logs: list[str] = Field(default_factory=list)

    _public_output = field_serializer("output", "error", "logs")(public_output)


class WorkflowRun(BaseModel):
    verdict: Literal["pass", "block", "no_cases"] | None = None
    run_id: str
    workflow_id: str
    workflow_name: str
    status: RunStatus = RunStatus.PENDING
    created_at: str
    finished_at: str | None = None
    paused_node_id: str | None = None
    node_states: dict[str, NodeExecutionState] = Field(default_factory=dict)
    context: dict[str, Any] = Field(default_factory=dict)
    llm_config: LLMConfig = Field(default_factory=LLMConfig)

    @field_serializer("context")
    def public_context(self, value):
        return {key: public_output(out) for key, out in value.items()}


class RunWorkflowRequest(BaseModel):
    force_mock_llm: bool = False
    llm_config: LLMConfig = Field(default_factory=LLMConfig)


class ResumeReviewRequest(BaseModel):
    approved: bool = True
    edited_data: Any = None
    comment: str = ""

    @field_validator("edited_data")
    @classmethod
    def protect_provider_keys(cls, data):
        if isinstance(data, dict) and "test_cases" in data:
            if not isinstance(data["test_cases"], list):
                raise ValueError("用例必须为数组")
            for index, item in enumerate(data["test_cases"], 1):
                error = case_error(item) if isinstance(item, dict) else "用例必须为对象"
                if error:
                    raise ValueError(f"第 {index} 条用例：{error}")
        cleaned = strip_api_keys(data)
        # Reviewed request credentials are needed in memory until execution.
        if isinstance(data, dict) and isinstance(data.get("test_cases"), list):
            for raw, case in zip(data["test_cases"], cleaned["test_cases"]):
                if isinstance(raw, dict):
                    for field in ("headers", "payload"):
                        if field in raw:
                            case[field] = raw[field]
        return cleaned
