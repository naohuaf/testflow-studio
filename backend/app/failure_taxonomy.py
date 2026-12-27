"""Public diagnostics use fixed messages so request and credential values stay private."""
import re

MESSAGES = {
    "数据问题": ("缺少测试数据、变量或凭据。", "检查数据来源、变量名和凭据配置后重试。"),
    "脚本问题": ("步骤、定位器或请求定义与执行要求不符。", "核对步骤参数、页面选择器、请求配置和用例预期。"),
    "环境问题": ("执行环境或目标服务不可用。", "检查浏览器安装、网络连接、域名解析和目标服务状态。"),
    "产品问题": ("实际结果与预期不符。若预期本身写错则为数据问题，请核对预期。", "对照需求检查预期和实际结果，确认偏差后提交缺陷。"),
    "未知问题": ("现有证据不足以判断失败原因。", "查看执行日志和失败步骤，补充复现信息。"),
}


def fields(category=None):
    diagnosis, suggestion = MESSAGES[category] if category else (None, None)
    return dict(failure_category=category, failure_diagnosis=diagnosis, failure_suggestion=suggestion)


def composite(expected):
    return bool(re.search(r"[，。；;、\n]|,\s", expected.strip()))


def drift(text, expected):
    a, b = (re.sub(r"\s+", " ", s.strip()).casefold() for s in (text, expected))
    return a not in b and b not in a


def classify(error, *, kind="", action="", text="", expected="", assertion=False, invalid=False,
             final_step=False, actual_status=None, expected_status=None):
    if not error:
        return fields()
    if "无效的字段断言" in error:
        return fields("脚本问题")
    if actual_status is not None and expected_status is not None and actual_status != expected_status:
        if actual_status in (502, 503, 504):
            return fields("环境问题")
        if actual_status in (401, 403):
            return fields("数据问题")
    if re.search(r"targetclosederror|(?:target|browser)(?: has been| is)? closed", error, re.I):
        return fields("环境问题")
    if action == "assert_visible":
        if re.search(r"元素未找到|not found|invalid selector|strict mode", error, re.I):
            return fields("脚本问题")
        if re.search(r"hidden|not[- ]visible|不可见|已隐藏元素", error, re.I):
            return fields("产品问题")
    if invalid and "变量未解析" in error:
        return fields("数据问题")
    if invalid and action in ("assert_text", "assert_url_contains"):
        return fields("脚本问题")
    if assertion or kind == "断言不符":
        script = (action == "assert_text" and final_step and not composite(expected)
                  and drift(text, expected))
        return fields("脚本问题" if script else "产品问题")
    if re.search("变量未定义|未保存.*(?:密码|凭据)|缺少测试数据|重新保存测试密码|变量未解析", error):
        return fields("数据问题")
    if invalid or re.search("跨源|跨域|无效地址", error):
        return fields("脚本问题")
    if kind == "网络" or re.search(
            r"dns|connect|net::|network|socket|unreachable|notimplementederror|browser.*launch|target blocked|浏览器|网络|域名解析|"
            r"(?:read|write|pool|connect)timeout|transporterror|remoteprotocolerror", error, re.I):
        return fields("环境问题")
    if kind == "元素定位" or re.search("元素未找到|selector|strict mode|步骤无效|定位器|选择器", error, re.I):
        return fields("脚本问题")
    if action == "goto" or re.search("timeout|timed out|超时", error, re.I):
        return fields("脚本问题" if action in {"fill", "click", "select", "assert_visible"} else "环境问题")
    return fields("未知问题")
