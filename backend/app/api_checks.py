"""Dependency-free JSON assertions shared with standalone pytest exports."""
import re

PATH = re.compile(r'(?:\$|[^.$\[\]\s]+|\[\d+\])(?:\.[^.$\[\]\s]+|\[\d+\])*')
TYPES = {str: "string", int: "number", float: "number", bool: "boolean",
         dict: "object", list: "array", type(None): "null"}
MISSING = object()


def valid(rule):
    if not isinstance(rule, dict) or not isinstance(rule.get("path"), str) or not PATH.fullmatch(rule["path"]):
        return False
    op = rule.get("op")
    return (op == "exists" or (op == "type" and rule.get("expected") in TYPES.values())
            or (op in ("equals", "contains") and "expected" in rule))


def lookup(body, path):
    for name, index in re.findall(r'([^.$\[\]]+)|\[(\d+)\]', path):
        if name and isinstance(body, dict):
            body = body.get(name, MISSING)
        elif index and isinstance(body, list) and len(index) < 20 and int(index) < len(body):
            body = body[int(index)]
        else:
            return MISSING
    return body


def equal(a, b):
    if type(a) not in TYPES or TYPES[type(a)] != TYPES.get(type(b)):
        return False
    if isinstance(a, list):
        return len(a) == len(b) and all(equal(x, y) for x, y in zip(a, b))
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(equal(a[k], b[k]) for k in a)
    return a == b


def matches(value, op, expected):
    if op == "exists":
        return True
    if op == "type":
        return TYPES.get(type(value), "unknown") == expected
    if op == "equals":
        return equal(value, expected)
    if isinstance(value, list):
        return any(equal(x, expected) for x in value)
    return isinstance(value, (str, dict)) and isinstance(expected, str) and expected in value


def evaluate(body, rules):
    if rules is not None and not isinstance(rules, list):
        raise ValueError("无效的字段断言：须为数组")
    rows = []
    for rule in rules or []:
        if not valid(rule):
            raise ValueError("无效的字段断言")
        path, op, expected = rule["path"], rule["op"], rule.get("expected")
        value = lookup(body, path)
        reason = "响应不是 JSON" if body is MISSING else "路径不存在" if value is MISSING else ""
        rows.append(dict(path=path, op=op, expected=expected, actual=None if reason else value,
                         passed=not reason and matches(value, op, expected), message=reason))
    return rows
