"""Scenario operations embedded verbatim in standalone pytest exports."""
import json
import re
from urllib.parse import unquote, unquote_plus, urljoin, urlsplit

import httpx

from .api_checks import MISSING, PATH, lookup
from .api_evidence import SECRET, credentials, request_secrets

NAME = r"[A-Za-z_][A-Za-z0-9_]*"
SLOT = re.compile(r"{{\s*(" + NAME + r")\s*}}")
HEADER = re.compile(r"[!#$%&'*+.^_`|~0-9a-zA-Z-]+")


class ScenarioError(ValueError):
    pass


def extraction_error(rules):
    if not isinstance(rules, list) or len(rules) > 20:
        return "变量提取 extract 必须为数组且最多 20 条"
    seen = set()
    for rule in rules:
        if not isinstance(rule, dict):
            return "变量提取规则必须为对象"
        name, source, path = (rule.get(k) for k in ("var", "source", "path"))
        if not isinstance(name, str) or not re.fullmatch(NAME, name) or name == "password":
            return "提取变量名无效，不能使用保留名 password"
        if name in seen:
            return f"提取变量名重复：{name}"
        seen.add(name)
        if source not in ("json", "header"):
            return "变量提取来源必须为 json 或 header"
        if not isinstance(path, str) or not (PATH if source == "json" else HEADER).fullmatch(path):
            return f"变量 {name} 提取路径无效"


def groups(cases):
    grouped = {}
    for i, case in enumerate(cases):
        name = case.get("scenario")
        key = name if isinstance(name, str) and name else i
        grouped.setdefault(key, []).append((i, case))
    return list(grouped.values())


def origin(url):
    try:
        if not isinstance(url, str) or url.strip() != url:
            raise ScenarioError("地址无效")
        parts = urlsplit(url)
        parsed = httpx.URL(url)
        if (parts.username is None and parsed.scheme in ("http", "https") and parsed.host
                and not re.search(r"[\s\\{}%]", parts.netloc)):
            return parsed.scheme, parsed.host, parts.port if parts.port is not None else (
                443 if parsed.scheme == "https" else 80)
    except (ValueError, TypeError, httpx.InvalidURL):
        pass
    raise ScenarioError("地址必须为不含用户信息的有效 HTTP(S) 地址")


def merge_headers(common, local):
    names = {key.lower() for key in local}
    return {**{k: v for k, v in common.items() if k.lower() not in names}, **local}


def interpolate(value, variables, typed=False):
    if isinstance(value, dict):
        return {k: interpolate(v, variables, typed) for k, v in value.items()}
    if isinstance(value, list):
        return [interpolate(v, variables, typed) for v in value]
    if not isinstance(value, str):
        return value
    remainder = SLOT.sub("", value)
    if "{{" in remainder or "}}" in remainder or "{{{" in value or "}}}" in value:
        raise ScenarioError("变量占位符格式非法")

    def resolve(match):
        name = match[1]
        if name not in variables:
            raise ScenarioError(f"变量未定义：{name}")
        item = variables[name]
        if typed and match.span() == (0, len(value)):
            return item
        if isinstance(item, (list, dict)):
            raise ScenarioError(f"变量 {name} 为对象或数组，不能嵌入字符串")
        return item if isinstance(item, str) else json.dumps(item)

    full = SLOT.fullmatch(value)
    return resolve(full) if full else SLOT.sub(resolve, value)


def validate_base(base):
    if isinstance(base, str) and ("{{" in base or "}}" in base):
        raise ScenarioError("请求基址不能包含变量占位符")


def prepare(case, base, common, variables, secrets, password):
    method = str(case.get("method", "GET")).upper()
    path = str(case.get("path", "/"))
    headers = merge_headers(common, case.get("headers") or {})
    payload = case.get("payload")

    secrets.update(request_secrets(path, common, payload))
    secrets.update(request_secrets(base or "", case.get("headers") or {}, None))
    validate_base(base)

    def address(values):
        part = interpolate(path, values)
        return urljoin(base.rstrip("/") + "/", part.lstrip("/")) if base else part

    # Resolve everything before reading the vault. Never let a password select its own host.
    values = dict(variables, password="TESTFLOW_CREDENTIAL")
    url = address(values)
    resolved_headers = interpolate(headers, values)
    resolved_payload = interpolate(payload, values, True)
    inputs = secret_values([path, headers, payload])
    if any(m[1] == "password" for text in inputs for m in SLOT.finditer(text)):
        if values["password"] in urlsplit(url).netloc:
            raise ScenarioError("不能在请求主机中使用 password")
        site = origin(url)
        values["password"] = password(site)
        if not values["password"]:
            raise ScenarioError("未保存 password 凭据，请在接口执行节点配置中保存该地址的密码")
        secrets.add(values["password"])
        url = address(values)
        resolved_headers = interpolate(headers, values)
        resolved_payload = interpolate(payload, values, True)
        if origin(url) != site:
            raise ScenarioError("密码替换后请求来源发生变化")
    secrets.update(request_secrets(url, resolved_headers, resolved_payload))
    return dict(method=method, url=url, headers=resolved_headers,
                payload=resolved_payload if method in ("POST", "PUT", "PATCH") else None)


def secret_values(value):
    if isinstance(value, dict):
        for item in value.values():
            yield from secret_values(item)
    elif isinstance(value, list):
        for item in value:
            yield from secret_values(item)
    elif value is not None and value != "":
        yield value if isinstance(value, str) else json.dumps(value)


def extract(response, rules, secrets):
    try:
        body = json.loads(response.text)
    except ValueError:
        body = MISSING
    found, errors = {}, []
    for rule in rules:
        name, source, path = (rule[k] for k in ("var", "source", "path"))
        if source == "header":
            value = response.headers.get(path, MISSING)
            reason = "响应头不存在"
        else:
            value = lookup(body, path)
            reason = "响应不是 JSON" if body is MISSING else "路径不存在"
        if value is MISSING or value is None or value == "":
            errors.append(f"变量提取失败：{name} ← {source} {path} " +
                          (reason if value is MISSING else "值为空"))
        else:
            found[name] = value
            if SECRET.search(name) or SECRET.search(path):
                secrets.update(secret_values(value))
                if source == "header":
                    secrets.update(credentials({path: value}, private=True))
    return body, found, errors


def redirect(response, request, secrets, hops):
    code = response.status_code
    if code not in (301, 302, 303, 307, 308) or not response.headers.get("location"):
        return None
    if hops >= 5:
        raise ScenarioError("重定向超过 5 次")
    url = urljoin(request["url"], response.headers["location"])
    headers = request["headers"]
    cross = origin(url) != origin(request["url"])
    if cross:
        headers = {k: v for k, v in headers.items() if not SECRET.search(k)
                   and k.lower() != "host" and not any(s in v for s in secrets)}
    method, payload = request["method"], request["payload"]
    if code in (301, 302, 303) and method != "GET":
        method, payload = "GET", None
        headers = {k: v for k, v in headers.items()
                   if k.lower() not in ("content-length", "content-type", "transfer-encoding")}
    if cross:
        destinations = (url, unquote(url), unquote_plus(url))
        if (any(s in part for part in destinations for s in secrets)
                or any(s in part for part in secret_values(payload) for s in secrets)):
            raise ScenarioError("跨域重定向被拒绝：请求地址或请求体包含敏感信息")
    return dict(method=method, url=url, headers=headers, payload=payload,
                omit_cookie=cross or request.get("omit_cookie", False))


def send(client, request):
    args = dict(method=request["method"], url=request["url"], headers=request["headers"],
                json=request["payload"])
    if request.get("omit_cookie"):
        # The client's cookie jar can add domain cookies even after stripping explicit headers.
        built = client.build_request(**args)
        built.headers.pop("cookie", None)
        return client.send(built)
    return client.request(**args)
