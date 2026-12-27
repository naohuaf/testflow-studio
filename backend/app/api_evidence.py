"""Mask structured values before rendering evidence or truncating response text."""
import json
import logging
from contextlib import contextmanager
from contextvars import ContextVar
import re
import shlex
from urllib.parse import parse_qsl, unquote, unquote_plus, urlsplit

from .api_checks import TYPES

SECRET = re.compile(r'authorization|cookie|token|password|passwd|secret|api[-_ ]?key', re.I)
PAIR = re.compile(
    r"""((?:authorization|cookie|token|password|passwd|secret|api[-_ ]?key)[\w.-]*(?:\\?["'])?\s*[:=]\s*)"""
    r"""(?: (\\") (?:\\\\.|\\[^"\\]|[^\\])* (?:\\"|$) | (") (?:\\.|[^"\\])* (?:"|$) | (') (?:\\.|[^'\\])* (?:'|$) """
    r"""| (?:(?:Bearer|Basic|Token)[ \t]+)? (?:{{\s*[A-Za-z_][A-Za-z0-9_]*\s*}}|[^\s"'&;,\#}])+ )""", re.I | re.X)


PLACEHOLDER = re.compile(
    r"(?:(?:(?:Bearer|Basic|Token) +|(?:token|sid|session|sessionid|password|api[-_]?key|access_token|auth)=)?{{\s*[A-Za-z_][A-Za-z0-9_]*\s*}}[ ;,:/.-]*)+", re.I)


def template_value(value):
    return isinstance(value, str) and bool(PLACEHOLDER.fullmatch(value))


def mask_text(text):
    text = re.sub(r'(://)[^/@\s]+@', r'\1***@', text)
    text = re.sub(r"""([?&])([^=&?\#\s"']+)=((?:{{\s*[A-Za-z_][A-Za-z0-9_]*\s*}}|[^&\#\s"'])*)""",
                  lambda m: f"{m[1]}{m[2]}=***" if SECRET.search(unquote_plus(m[2])) and not template_value(m[3]) else m[0], text)
    text = re.sub(r"""(?i)(\bcookie:\s*)(?!\*\*\*)[^"'\r\n\s;]+(?:;\s*[^\s;"']+=[^\s;"']*)*""",
                  r'\1***', text)

    def replace(match):
        quote = match[2] or match[3] or match[4] or ""
        raw = text[match.end(1):match.end()]
        if template_value(raw[len(quote):-len(quote)] if quote else raw):
            return match[0]
        return match[1] + quote + "***" + quote

    return PAIR.sub(replace, text)


# HTTPX logs the entire URL at INFO. Suppress only the plugins' own
# transport log, leaving concurrent clients and the masked case log alone.
_in_executor = ContextVar("api_executor_request", default=False)
for name in ("httpx", "httpcore.http11", "httpcore.http2", "httpcore.connection", "httpcore.proxy"):
    logging.getLogger(name).addFilter(lambda record: not _in_executor.get())


@contextmanager
def private_request():
    token = _in_executor.set(True)
    try:
        yield
    finally:
        _in_executor.reset(token)


def credentials(value, private=False, cookie=False):
    if isinstance(value, list):
        for item in value:
            yield from credentials(item, private, cookie)
    elif isinstance(value, dict):
        for key, item in value.items():
            yield from credentials(item, private or SECRET.search(key), cookie or "cookie" in key.lower())
    elif private and isinstance(value, str) and value and not template_value(value):
        yield value
        auth = re.fullmatch(r"(?:bearer|basic|token)\s+(.+)", value, re.I)
        if auth:
            yield auth[1]
        if cookie:
            for pair in value.split(";"):
                token = pair.partition("=")[2].strip().strip('"')
                if token:
                    yield token


def url_secrets(url):
    try:
        parts = urlsplit(url)
        if parts.password:
            yield parts.password
            yield unquote(parts.password)
        for key, value in parse_qsl(parts.query):
            if SECRET.search(key) and value and not template_value(value):
                yield value
    except ValueError:
        return


def request_secrets(url, headers, payload):
    values = set(url_secrets(url))
    values.update(credentials([headers, payload]))
    return sorted(values, key=len, reverse=True)


def public_output(value):
    secrets = set(credentials(value))
    if isinstance(value, dict):
        for key in ("target_url", "base_url"):
            secrets.update(url_secrets(str(value.get(key, ""))))
        cases = value.get("test_cases")
        if isinstance(cases, list):
            for case in cases:
                if isinstance(case, dict):
                    secrets.update(url_secrets(str(case.get("path", ""))))
    return mask(value, sorted(secrets, key=len, reverse=True))


def mask(value, secrets=(), *, runtime=False):
    if isinstance(value, list):
        return [mask(v, secrets, runtime=runtime) for v in value]
    if isinstance(value, dict):
        private = "op" in value and SECRET.search(str(value.get("path", "")))
        hidden = {"actual", "expected"} if private else set()
        if value.get("op") == "type":
            hidden.discard("expected")
        return {k: "***" if (SECRET.search(k) or (k in hidden and v is not None)) and (runtime or not template_value(v))
                else mask(v, secrets, runtime=runtime) for k, v in value.items()}
    if runtime and type(value) in (int, float, bool) and json.dumps(value) in secrets:
        return "***"
    if isinstance(value, str):
        if not runtime and template_value(value) and not any(s in value for s in secrets):
            return value
        for secret in secrets:
            if runtime or value == secret or len(secret) >= 4:
                value = value.replace(secret, "***")
            elif secret in value:
                value = re.sub(r"(?<!\w)" + re.escape(secret) + r"(?!\w)", "***", value)
        return mask_text(value)
    return value


def describe(rows, secrets=()):
    safe = mask(rows, secrets)
    for row in safe:
        for key in ("expected", "actual"):
            row[key] = mask(row[key], secrets, runtime=True)
    for original, row in zip(rows, safe):
        expected = json.dumps(row["expected"], ensure_ascii=False)
        actual = row["message"] or json.dumps(row["actual"], ensure_ascii=False)
        if row["op"] == "exists":
            expected = "路径存在"
        if row["op"] == "type" and not row["message"]:
            actual += f' ({TYPES.get(type(original["actual"]), "unknown")})'
        row["message"] = f'{row["path"]} {row["op"]} 期望 {expected}，实际 {actual}'
    return safe


def curl(request):
    args = ["curl", "-X", request["method"]]
    for key, value in request["headers"].items():
        args.extend(["-H", f"{key}: {value}"])
    if request["payload"] is not None:
        if "content-type" not in {k.lower() for k in request["headers"]}:
            args.extend(["-H", "Content-Type: application/json"])
        args.extend(["--data-raw", json.dumps(request["payload"], ensure_ascii=False)])
    return shlex.join([*args, "--", request["url"]])
