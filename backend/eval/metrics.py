def ratio(hits, cases):
    return dict(hits=hits, total=len(cases), rate=hits / len(cases) if cases else None)


def summarize(rows):
    positive = [r for r in rows if r["expected_status"] == "passed"]
    scripts = [r for r in rows if r["script_fault"]]
    failures = [r for r in rows if r["status"] == "failed"]
    healed = [r["healing_events"] for r in scripts if r["status"] == "passed" and r["healing_events"]]

    def by_phase(phase):
        return ratio(sum(any(e.startswith(phase + ":") for e in events) for events in healed), scripts)

    return dict(
        total=len(rows),
        status_agreement=ratio(sum(r["status"] == r["expected_status"] for r in rows), rows),
        script_fault_ultimate_pass=ratio(sum(r["status"] == "passed" for r in scripts), scripts),
        repair_inclusive_success=ratio(sum(r["status"] == "passed" for r in positive), positive),
        passed=len(rows) - len(failures),
        first_run_success=ratio(sum(r["status"] == "passed" and not r["repairs"]
                                    for r in positive), positive),
        healing=ratio(len(healed), scripts),
        healing_pre_run=by_phase("pre_run"),
        healing_runtime=by_phase("runtime"),
        classification_accuracy=ratio(sum(r["failure_category"] is not None and
                                          r["failure_category"] == r["expected_failure_category"]
                                          for r in failures), failures),
        false_green_count=sum(r["probe"] and r["status"] == "passed" for r in rows),
    )
