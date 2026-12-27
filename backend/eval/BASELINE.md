# Cycle 1 baseline · 2026-12-27 UTC

First complete run on the original backend. No production hooks or hardening.
From `backend/` run

```bash
~/workspace/agent-tools/testflow-studio/.venv-verify/bin/python -m eval.run_eval
```

With that environment activated, use `python -m eval.run_eval`. The command prints
each outcome and the metrics, then replaces [results/latest.json](results/latest.json).
Exit 0 means the benchmark completed with no passing false-green probe. A passing
probe or harness exception exits nonzero. Other outcome mismatches are reported
in the case data and do not gate exit.

| Measure | First run |
| --- | ---: |
| Cases (16 browser, 5 API) | 21 |
| Passed / failed | 15 / 6 |
| Status matched expected | 21/21 |
| First-run success | 12/15 (80%) |
| Runtime healing | 1/5 (20%) |
| Classification accuracy | 0/6 (0%) |
| False greens | 0 of 2 probes |

## Counting rules

- First-run success counts expected-pass cases passing on the first execution
  without generation retry/fallback, correction of the deliberately wrong fill,
  or runtime healing events. Normal credential substitution and initial mock
  heuristic generation count as ordinary generation. The denominator includes
  both expected-pass API scenarios, each counted once. Browser-only success
  without repair was 10/13.
- The five injected script faults are stale-selector, broken-selector,
  invented-selector, translated and wrong-intent. Only a pass with a backend
  runtime healing event earns healing credit. The stale button was remapped
  successfully. The invented selector triggered two stub calls and heuristic
  fallback. The wrong username fill was cleared during generation. These last
  two passed without runtime healing. No harness retry is performed.
- Classification compares the backend's explicit `failure_category` with the
  declared category across all actual failures. Missing fields earn no credit.
  The legacy automation failure kind and error text are never mapped.
- False greens count passes of wrong-expectation and wrong-field. The first
  supplies an incorrect test oracle for a valid login. The second tests the
  API against a deliberately mismatched product specification.
- Per-case milliseconds include generation and execution plus snapshot capture
  on the first use of each page. Timings vary. Rates with empty denominators
  are null.

## Failures

All six were expected to fail. All actual categories were absent.

| Case | Expected category | Observed error |
| --- | --- | --- |
| broken-selector | 脚本问题 | 元素未找到 #absent |
| translated | 脚本问题 | Expected 商品列表, saw Products |
| wrong-expectation | 数据问题 | Expected Order confirmed, saw Products |
| wrong-field | 产品问题 | Expected Suitcase, got Backpack |
| undefined | 数据问题 | 变量未定义 missing |
| unreachable | 环境问题 | ConnectError |

## Execution scope

Real headless Chromium ran through the backend's cached browser fallback
(shell revision 1255). The sandbox required permission for loopback sockets.
The local HTTP server serves the original hotel HTML and a small shop fixture.
The cart starts at inventory. The API executor extracts an ID and requests the
matching resource. A reserved non-listening loopback port produces the connection
failure. No external service, live SauceDemo, model key or model quality is tested.

The runner calls stepgen.snapshot and stepgen.generate, then automation.run_case
with mock healing. It substitutes only chat_json for scripted model replies,
injects two stale selectors after generation to simulate saved scripts, and
redirects screenshots to a temporary directory. The process temporarily enables
private targets for the loopback API. ApiExecutorPlugin handles requests,
assertions and masking. Fixtures use disposable plaintext login data. No session,
vault or application configuration changes are persisted.

Full verification with the same interpreter and `-m pytest -q` passed 382 tests
(including three harness tests) with one Starlette TestClient deprecation warning.
