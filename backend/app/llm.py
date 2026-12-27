from __future__ import annotations

import json
import os
import re
from collections.abc import Callable
from typing import Any

import httpx

from .api_evidence import mask_text, private_request
from .models import DEFAULT_LLM_MODEL, LLMConfig
from .targets import guarded_client


DIAGNOSIS = {
    "auth": "认证失败，请检查 API Key 和访问权限",
    "balance": "账户余额不足，请充值或检查额度",
    "not_found": "找不到接口或模型，请检查 Base URL 和模型名称",
    "rate_limit": "请求频率超限，请降低并发或稍后重试",
    "server": "模型服务异常，请稍后重试",
    "timeout": "模型请求超时，请检查网络或稍后重试",
    "network": "无法连接模型服务，请检查网络和 Base URL",
    "invalid_json": "模型返回的 JSON 无效，请调整提示词或更换模型",
    "invalid_structure": "返回数据结构不符合要求，请检查模型和输出字段",
    "credential_echo": "模型返回了凭据，已拦截，请检查服务并更换密钥",
}


class LLMError(RuntimeError):
    def __init__(self, kind, status=None, provider_message="", diagnosis_zh=None):
        self.kind = kind
        self.status = status
        self.provider_message = provider_message[:200]
        self.diagnosis_zh = diagnosis_zh or DIAGNOSIS[kind]
        http = f" HTTP {status}" if status else ""
        super().__init__(f"[{kind}]{http} {self.diagnosis_zh} {self.provider_message}".rstrip())


class LLMClient:
    """OpenAI-compatible client tailored for DeepSeek, with guarded transport."""

    def __init__(self, config: LLMConfig, *, validate: Callable[[dict], bool] | None = None) -> None:
        self.validate = validate
        self.config = config

        self.base_url = (config.base_url.strip() or "https://api.deepseek.com/v1").rstrip("/")
        # Never forward the server credential to a caller-selected provider.
        self.api_key = config.api_key.strip()
        if not config.mock_mode and not self.api_key and self.base_url == "https://api.deepseek.com/v1":
            self.api_key = os.getenv("DEEPSEEK_API_KEY", "").strip()
        self.model = config.model.strip() or DEFAULT_LLM_MODEL
        self.model_migrated_from: str | None = None
        # Only the official host auto-maps: the UI always sends provider=deepseek,
        # so provider alone must not rewrite custom OpenAI-compatible endpoints.
        if self.model.lower() in {"deepseek-chat", "deepseek-reasoner"} and re.match(
            r"^https?://api[.]deepseek[.]com(:[0-9]+)?(/|$)", self.base_url, re.I
        ):
            self.model_migrated_from = self.model
            self.model = DEFAULT_LLM_MODEL
        self.mock_mode = config.mock_mode or not bool(self.api_key)

    def redact(self, value: Any) -> Any:
        if not self.api_key:
            return value
        if isinstance(value, str):
            return value.replace(self.api_key, "[REDACTED]")
        if isinstance(value, dict):
            return {self.redact(k): self.redact(v) for k, v in value.items()}
        if isinstance(value, list):
            return [self.redact(v) for v in value]
        return value

    def _retired_hint(self) -> str:
        if self.model.lower() in {"deepseek-chat", "deepseek-reasoner"}:
            return "。该模型已于 2026-07-24 下线，建议改用 deepseek-flash（或 deepseek-v4-pro）"
        return ""

    def _snippet(self, value):
        return mask_text(" ".join(self.redact(value).split()))[:200]

    async def _request(self, method, path, *, timeout=60.0, **kwargs):
        try:
            with private_request():
                async with guarded_client(timeout=timeout) as client:
                    response = await client.request(
                        method, self.base_url + path,
                        headers={"Authorization": f"Bearer {self.api_key}"}, **kwargs)
        except (TimeoutError, httpx.TimeoutException):
            raise LLMError("timeout") from None
        except Exception:
            # Transport errors can contain the entire Authorization header.
            raise LLMError("network") from None
        status = response.status_code
        if not response.is_success:
            kind = {401: "auth", 403: "auth", 402: "balance", 404: "not_found",
                    429: "rate_limit"}.get(status, "server" if status >= 500 else "invalid_structure")
            message = response.text
            try:
                error = response.json()["error"]
                message = str(error["message"] if isinstance(error, dict) else error)
            except (ValueError, TypeError, KeyError):
                pass
            diagnosis = DIAGNOSIS[kind] + (self._retired_hint() if kind == "not_found" else "")
            raise LLMError(kind, status, self._snippet(message), diagnosis_zh=diagnosis)
        return response

    async def test_connection(self):
        """GET /models checks authentication and model availability without billable tokens."""
        if self.config.mock_mode:
            return None
        if not self.api_key:
            raise LLMError("auth")
        response = await self._request("GET", "/models", timeout=10.0)
        try:
            models = response.json()["data"]
            if not isinstance(models, list):
                raise TypeError
            ids = [item["id"] for item in models]
        except (ValueError, KeyError, TypeError) as exc:
            kind = "invalid_json" if isinstance(exc, ValueError) else "invalid_structure"
            raise LLMError(kind, response.status_code, self._snippet(response.text)) from None
        if self.model not in ids:
            reason = f"模型列表中未找到 {self._snippet(self.model)}，请检查模型名称和访问权限{self._retired_hint()}"
            raise LLMError("not_found", diagnosis_zh=reason)
        return response.status_code

    async def chat_json(self, system_prompt: str, user_prompt: str, fallback_data: dict[str, Any],
                        *, validate=None) -> tuple[dict[str, Any], bool]:
        if self.config.mock_mode:
            return fallback_data, True
        if not self.api_key:
            raise LLMError("auth")

        validate = validate or self.validate
        messages = [{"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt}]
        for attempt in range(2):
            response = await self._request("POST", "/chat/completions", json={
                "model": self.model, "messages": messages, "temperature": 0.2,
                "response_format": {"type": "json_object"},
            })
            content = response.text
            try:
                raw = response.json()["choices"][0]["message"]["content"]
                if not isinstance(raw, str):
                    raise TypeError
                content = raw
                if self.api_key in content:
                    raise LLMError("credential_echo", response.status_code)
                parsed = self._extract_json(content)
                if self.redact(parsed) != parsed:
                    raise LLMError("credential_echo", response.status_code)
                if not isinstance(parsed, dict) or (validate and not validate(parsed)):
                    raise TypeError
                return parsed, False
            except (KeyError, IndexError, TypeError):
                kind = "invalid_structure"
            except (ValueError, RecursionError):
                kind = "invalid_json"
            if attempt:
                raise LLMError(kind, response.status_code, self._snippet(content))
            fields = f"所需字段：{', '.join(fallback_data)}。" if fallback_data else ""
            messages.append({"role": "assistant", "content": self._snippet(content) or "（空回复）"})
            messages.append({"role": "user", "content":
                f"上次输出错误 {kind}。请按原要求重新生成，仅返回有效 JSON 对象。{fields}"})

    @staticmethod
    def _extract_json(text: str):
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            # Prefer fenced output over examples or placeholders in the preamble.
            for block in re.finditer(r"(```|~~~)(?:json)?\s*(.*?)\1", text, re.I | re.S):
                try:
                    return json.loads(block[2])
                except json.JSONDecodeError:
                    continue
            decoder = json.JSONDecoder()
            for candidate in re.finditer(r"\{", text):
                try:
                    return decoder.raw_decode(text, candidate.start())[0]
                except json.JSONDecodeError:
                    continue
            raise
