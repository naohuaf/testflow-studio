# Round 18 backend reliability

The final benchmark passed all 18 expected-success cases after repairs. All
eight deliberate false-green probes failed as intended. The 21 cases carried
over from round 17 retained their prior outcomes.

| Measure | Round 17 | Expanded before fixes | After fixes | Before review | After review |
| --- | ---: | ---: | ---: | ---: | ---: |
| Passed | 16/21 | 16/26 | 19/26 | 19/27 | 19/30 |
| Status agreement | 20/21 | 22/26 | 25/26 | 26/27 | 29/30 |
| First run without repairs | 12/15 | 12/18 | 12/18 | 12/18 | 12/18 |
| Expected successes including repairs | 15/15 | 15/18 | 18/18 | 18/18 | 18/18 |
| Script faults ultimately passing | 4/5 | 4/9 | 7/9 | 7/9 | 7/9 |
| Passing script faults with healing events | 2/5 | 2/9 | 5/9 | 5/9 | 5/9 |
| Pre-run healing | 1/5 | 1/9 | 2/9 | 2/9 | 2/9 |
| Runtime healing | 1/5 | 1/9 | 3/9 | 3/9 | 3/9 |
| Classification on observed failures | 4/5 | 6/10 | 6/7 | 7/8 | 10/11 |
| False greens | 0/2 | 0/4 | 0/4 | 0/5 | 0/8 |
| Backend tests passed | 428 | — | — | 438 | 457 |

Run `python -m pytest -q` and `python -m eval.run_eval` from the backend
directory with Playwright Chromium installed. The [latest results](results/latest.json)
include each outcome and repair phase. Fixtures use loopback HTTP and
scripted model responses. No live provider was evaluated.

## What changed between runs

1. The expanded run failed on `renamed`, `saved-label` and `compound`.
   The old generator rejected the new assertion fields and fell back to
   checking a compound sentence as one string. Both missing selectors failed
   even though the intended button was present.
2. Normalizing sign-in and login resolved the renamed selector. Matching a
   saved name and compatible role resolved the opaque selector. The first
   compound assertion was corrected before execution and the second was
   checked independently. The missing-clause probe failed on Invoice.
   The hotel regression test also exposed a localized caption overriding
   an exact normalized ID. The matcher now handles that case.
3. The final run generates the saved-label script against a simulated earlier
   DOM with an opaque ID and a Sign in label, serializes it and runs it
   against the Login button. A new polarity probe rejects a conflicting
   assertion before navigation. Unit tests caught substring conflicts being
   classified as product failures. Giving every validation error precedence
   then regressed the API wrong-field probe and two API tests, reducing
   classification to 6/8. The final fix limits that precedence to invalid
   browser text and URL assertions.

4. Review added three probes. In `forged-oracle`, the model tried to use
   Products as both assertion and oracle for Order confirmed. In
   `unrelated-text`, the model paired 购物车 with Products. Both failed
   validation before navigation. In `long-check`, the inventory contained
   Backpack but lacked the second clause. The browser reported the missing
   invoice as a product discrepancy.

## Reading the results

- The first-run denominator gained three cases requiring repair. The
  script-fault denominator gained those three and an unrelated-control probe.
  The two unresolved selector cases are intentional refusals. The original
  broken selector lacks evidence, and sign-out cannot substitute for login.
  The polarity probe is counted as an invalid assertion, outside the selector
  and translation repair cohort.
- The original translated case retains its historical expected failure.
  Its repaired pass accounts for the one status disagreement. The only
  misclassified failure remains wrong-expectation. The browser sees a
  product discrepancy while the fixture author knows the expected data
  was deliberately wrong.
- Text and URL assertions can carry an `oracle` object with a `text` field.
  The generator derives oracle text from the case expectation. When a
  case has an expectation, saved oracles must match it or a parsed clause.
  Automatic translation uses a small list of known phrase pairs.
  Explicit assertions never fall back to matching page copy or
  generic alerts. Legacy steps retain the final short-text correction path.
  Free-form prose cannot guarantee coverage of every clause.
- Metadata capture uses a guarded initial page snapshot. A busy browser,
  timeout, ambiguous element, control rendered after interaction or
  unavailable page can leave no metadata. Matching relies on a limited
  synonym vocabulary and available labels. Selector edits invalidate
  stale metadata. Label-based healing also requires a matching role.
  Review translations and late-rendered
  controls before relying on them.
