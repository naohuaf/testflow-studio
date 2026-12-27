from eval.metrics import summarize
from eval.run_eval import API, UI


def row(status="passed", category=None, expected=None, repairs=(), events=(), script=False, probe=False):
    return dict(status=status, failure_category=category, expected_failure_category=expected,
                expected_status="failed" if expected else "passed", repairs=repairs,
                healing_events=events, script_fault=script, probe=probe)


def test_first_run_and_runtime_healing_have_different_denominators():
    metrics = summarize([
        row(), row(repairs=["fallback"], script=True),
        row(repairs=["selector"], events=["runtime:selector"], script=True),
        row("failed", expected="脚本问题", script=True), row("failed"),
    ])
    assert metrics["first_run_success"] == dict(hits=1, total=4, rate=.25)
    assert metrics["script_fault_ultimate_pass"] == dict(hits=2, total=3, rate=2/3)
    assert metrics["repair_inclusive_success"] == dict(hits=3, total=4, rate=.75)
    assert metrics["status_agreement"] == dict(hits=4, total=5, rate=.8)
    assert metrics["healing"] == dict(hits=1, total=3, rate=1/3)
    assert metrics["classification_accuracy"]["hits"] == 0


def test_only_explicit_categories_and_deliberate_probes_count():
    metrics = summarize([
        row("failed", "数据问题", "数据问题", probe=True),
        row("failed", "未知问题", "环境问题"),
        row("failed", expected="脚本问题"),
        row(expected="产品问题", probe=True), row(expected="脚本问题"),
    ])
    assert metrics["classification_accuracy"] == dict(hits=1, total=3, rate=1/3)
    assert metrics["false_green_count"] == 1
    assert metrics["first_run_success"]["rate"] is None
    assert metrics["healing"]["rate"] is None


def test_manifest():
    cases = UI + API
    assert len({c.name for c in cases}) == len(cases)
    assert {c.name for c in cases if c.probe and c.category} == {
        "trivial-url", "entry-url", "body-visible", "negated-success", "cannot-submit", "path-mismatch",
        "wrong-field", "wrong-expectation", "unrelated", "compound-missing",
        "login-wrong-url", "login-url-conflict", "polarity", "forged-oracle", "unrelated-text", "long-check", "corrupt-fill",
    }


def test_healing_by_phase_counts_passing_scripts_once():
    metrics = summarize([
        row(script=True, events=["runtime:selector", "runtime:retry"]),
        row(script=True, events=["pre_run:assert"]),
        row("failed", script=True, events=["pre_run:assert"]),
    ])
    assert metrics["healing"] == dict(hits=2, total=3, rate=2/3)
    assert metrics["healing_pre_run"] == metrics["healing_runtime"] == dict(hits=1, total=3, rate=1/3)
