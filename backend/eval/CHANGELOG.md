# Cycle 2 · 2026-12-27 UTC

## Verification

Full suite passed 395 tests with one Starlette TestClient deprecation warning.

From backend, run `python -m pytest -q` and `python -m eval.run_eval` with the
project verification interpreter. The benchmark uses local fixtures, headless
Chromium, mock generation and scripted model responses. Live model quality
remains unverified.

| Measure | [Cycle 1](BASELINE.md) | Cycle 2, original manifest |
| --- | ---: | ---: |
| Passed | 15/21 | 16/21 |
| Expected status matched | 21/21 | 20/21 |
| First run without repairs | 12/15 (80%) | 12/15 (80%) |
| Passed with execution healing event | 1/5 (20%) | 2/5 (40%) |
| Correctly classified actual failures | 0/6 (0%) | 4/5 (80%) |
| False greens | 0/2 | 0/2 |

No manifest, probe, baseline or scoring changes. The translated assertion now
passes after an execution preflight event. This explains the status mismatch
and the reduction to five actual failures. If that one script fault were
declared an expected pass, status agreement would be 21/21 and first-run
success 12/16 (75%) because the pass required repair. Other rates stay the
same. Generation fallback and intent correction still earn no healing credit.

## Changes and limits

- Functional evidence, API rows and UI smoke results expose
  `failure_category`, `failure_diagnosis` and `failure_suggestion`. All three
  are null for passes and skipped rows. The API summary reports the first
  failure in input order. The eval retains the three fields per case.
- Saved steps are validated before browser work for unsupported actions,
  missing parameters, obvious selector errors and unbound variables. Fill
  credentials can still resolve at runtime. API diagnostics use fixed Chinese
  messages and preserve vault masking.
- Generation checks model selectors against the snapshot, warns on retries
  and flags unmatched heuristic selectors. Intent constraints still clear
  unwanted fills. A stale locator with a unique strong match can be retried
  on the live page. An unrelated sole control cannot qualify just because a
  model picks it. The broken selector remains a script failure.
- A drifted final text assertion is corrected from the case expectation,
  never from observed page content. Execution records an assert event and
  leaves the saved script intact. Existing hand-authored checks may verify
  one part of a multi-clause business outcome, as in the hotel suite. For
  those outcomes the model generation path applies the correction with a
  warning and execution preserves saved checks. Punctuation is a heuristic
  for multi-part prose. Explicit expectations prevent runtime substitution
  of generic alerts or model-selected quotes.
- The undefined variable is a data failure and the refused connection an
  environment failure. The wrong API field and wrong browser expectation
  both fail as product discrepancies. The latter is the only classification
  mismatch. The fixture author knows the oracle is incorrect, but a faithful
  assertion and a differing page alone cannot establish that. The diagnosis
  tells the reviewer to check for incorrect expectation data.

# Cycle 3 · 2026-12-27 UTC

- Chose generation grounding and locator latency after observing two model
  calls for a fabricated selector and roughly five seconds for each missing
  target. Unique strong action matches now produce a generation warning
  before retry. Ambiguous and unrelated matches retain retry and fallback.
  After the long visibility timeout, absent action targets go directly to
  candidate evaluation. Existing controls and shorter waits retain retries.
- Added status agreement, ultimate script-fault passes and repair-inclusive
  expected passes. Kept the original manifest and probes for comparability.
  The repaired translated assertion accounts for the sole status mismatch.
- Three evaluations agreed. Passed 16/21, status 20/21, first run 12/15,
  runtime healing 2/5, classification 4/5, false greens 0/2, script faults
  ultimately passing 4/5 and expected passes including repairs 15/15.
  Full suite passed 401 tests with one deprecation warning. See the
  [final report](REPORT.md) for timings, limitations and case results.
