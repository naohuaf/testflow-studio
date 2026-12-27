from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any, Callable, Awaitable

from ..llm import LLMClient


class PauseForReviewSignal(Exception):
    """Raised by a node plugin to suspend the DAG for human-in-the-loop review."""

    def __init__(self, review_payload: dict[str, Any], message: str = "等待人工审核") -> None:
        super().__init__(message)
        self.review_payload = review_payload
        self.message = message


@dataclass
class ExecutionContext:
    run_id: str
    node_id: str
    config: dict[str, Any]
    upstream_outputs: dict[str, Any]
    all_outputs: dict[str, Any]
    llm: LLMClient
    log: Callable[[str], Awaitable[None]]
    upstream_issues: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class NodeMeta:
    type: str
    name: str
    category: str
    description: str
    default_config: dict[str, Any] = field(default_factory=dict)
    allow_failed_upstream: bool = False


class BaseNodePlugin(ABC):
    meta: NodeMeta

    @abstractmethod
    async def execute(self, ctx: ExecutionContext) -> dict[str, Any]:
        """Execute node logic and return structured JSON output."""


class NodeRegistry:
    def __init__(self) -> None:
        self._plugins: dict[str, BaseNodePlugin] = {}

    def register(self, plugin: BaseNodePlugin) -> None:
        self._plugins[plugin.meta.type] = plugin

    def get(self, node_type: str) -> BaseNodePlugin:
        if node_type not in self._plugins:
            raise ValueError(f"Unknown node type: {node_type}")
        return self._plugins[node_type]

    def registered(self, node_type: str) -> bool:
        return node_type in self._plugins

    def allows_failed_upstream(self, node_type: str) -> bool:
        plugin = self._plugins.get(node_type)
        return bool(plugin and plugin.meta.allow_failed_upstream)

    def list_meta(self) -> list[dict[str, Any]]:
        return [
            {
                "type": p.meta.type,
                "name": p.meta.name,
                "category": p.meta.category,
                "description": p.meta.description,
                "default_config": p.meta.default_config,
            }
            for p in self._plugins.values()
        ]
