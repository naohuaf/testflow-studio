from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from .models import WorkflowDefinition, WorkflowRun

DB_PATH = Path(__file__).resolve().parent.parent / "testflow.db"


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


class Database:
    def __init__(self, db_path: Path | str = DB_PATH) -> None:
        self.db_path = Path(db_path)
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=10)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db(self) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS workflows (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    description TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS runs (
                    run_id TEXT PRIMARY KEY,
                    workflow_id TEXT NOT NULL,
                    status TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    created_at TEXT NOT NULL
                )
                """
            )

            conn.execute("""
                CREATE TABLE IF NOT EXISTS functional_sessions (
                    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, payload TEXT NOT NULL
                )
            """)
            conn.execute("""
                CREATE TABLE IF NOT EXISTS functional_cases (
                    session_id TEXT NOT NULL REFERENCES functional_sessions(id),
                    id TEXT NOT NULL, sort_order INTEGER NOT NULL, payload TEXT NOT NULL,
                    PRIMARY KEY (session_id, id)
                )
            """)

    def migrate_default_ui_assertion(self) -> None:
        workflow_id = "wf_default_qa_pipeline"
        with self._connect() as conn:
            row = conn.execute("SELECT payload FROM workflows WHERE id = ?", (workflow_id,)).fetchone()
            if not row:
                return
            workflow = json.loads(row["payload"])
            configs = {node["id"]: node.get("config", {}) for node in workflow["nodes"]}
            changed = False
            for node in workflow["nodes"]:
                if node["type"] == "ai_bug_triage" and "pass_rate_threshold" in node.get("config", {}):
                    del node["config"]["pass_rate_threshold"]
                    changed = True
            target = configs.get("node_input", {}).get("target_url")
            legacy = "https://jsonplaceholder.typicode.com"
            legacy_ids = {"node_input", "node_scan", "node_ai_gen", "node_review",
                          "node_exec", "node_ui", "node_triage"}
            if (target in (legacy, legacy + "/") and configs.keys() == legacy_ids
                    and "builtin_scenario" not in configs["node_ai_gen"]
                    and "environments" not in configs["node_exec"]):
                from .templates import default_qa_workflow
                workflow = default_qa_workflow().model_dump() | {"updated_at": workflow.get("updated_at", "")}
                changed = True
            ui = configs.get("node_ui", {})
            if (ui.get("assert_text") == "JSONPlaceholder" and isinstance(target, str)
                    and "jsonplaceholder" not in target.lower()):
                ui["assert_text"] = ""
                changed = True
            if changed:
                conn.execute(
                    "UPDATE workflows SET payload = ? WHERE id = ? AND payload = ?",
                    (json.dumps(workflow, ensure_ascii=False), workflow_id, row["payload"]),
                )

    def save_workflow(self, workflow: WorkflowDefinition) -> WorkflowDefinition:
        workflow.updated_at = utc_now()
        payload = workflow.model_dump_json()
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO workflows (id, name, description, payload, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    description = excluded.description,
                    payload = excluded.payload,
                    updated_at = excluded.updated_at
                """,
                (workflow.id, workflow.name, workflow.description, payload, workflow.updated_at),
            )
        return workflow

    def get_workflow(self, workflow_id: str) -> WorkflowDefinition | None:
        with self._connect() as conn:
            row = conn.execute("SELECT payload FROM workflows WHERE id = ?", (workflow_id,)).fetchone()
        if not row:
            return None
        return WorkflowDefinition.model_validate_json(row["payload"])

    def list_workflows(self) -> list[WorkflowDefinition]:
        with self._connect() as conn:
            rows = conn.execute("SELECT payload FROM workflows ORDER BY updated_at DESC").fetchall()
        return [WorkflowDefinition.model_validate_json(r["payload"]) for r in rows]

    def save_run(self, run: WorkflowRun) -> WorkflowRun:
        # LLMConfig redacts the key for both persistence and API responses.
        payload = run.model_dump_json()
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO runs (run_id, workflow_id, status, payload, created_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(run_id) DO UPDATE SET
                    status = excluded.status,
                    payload = excluded.payload
                """,
                (run.run_id, run.workflow_id, run.status.value, payload, run.created_at),
            )
        return run

    def get_run(self, run_id: str) -> WorkflowRun | None:
        with self._connect() as conn:
            row = conn.execute("SELECT payload FROM runs WHERE run_id = ?", (run_id,)).fetchone()
        if not row:
            return None
        return WorkflowRun.model_validate_json(row["payload"])

    def list_runs(self, workflow_id: str | None = None, limit: int = 20) -> list[WorkflowRun]:
        with self._connect() as conn:
            if workflow_id:
                rows = conn.execute(
                    "SELECT payload FROM runs WHERE workflow_id = ? ORDER BY created_at DESC LIMIT ?",
                    (workflow_id, limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT payload FROM runs ORDER BY created_at DESC LIMIT ?",
                    (limit,),
                ).fetchall()
        return [WorkflowRun.model_validate_json(r["payload"]) for r in rows]

    def commit_review(self, run: WorkflowRun, node_id: str) -> bool:
        """Only the first decision for this paused node can replace its snapshot."""
        with self._connect() as conn:
            updated = conn.execute(
                """UPDATE runs SET status = ?, payload = ?
                   WHERE run_id = ? AND status = 'paused'
                   AND json_extract(payload, '$.paused_node_id') = ?""",
                (run.status.value, run.model_dump_json(), run.run_id, node_id),
            )
            return updated.rowcount == 1

    def previous_finished(self, run: WorkflowRun) -> WorkflowRun | None:
        with self._connect() as conn:
            row = conn.execute(
                """SELECT payload FROM runs WHERE workflow_id = ? AND created_at < ?
                   AND status IN ('success','failed') AND json_extract(payload,'$.finished_at') IS NOT NULL
                   ORDER BY created_at DESC LIMIT 1""",
                (run.workflow_id, run.created_at),
            ).fetchone()
        return WorkflowRun.model_validate_json(row["payload"]) if row else None


class FunctionalStore:
    """Use one transaction for each session read or read-modify-write."""

    def __init__(self, db: Database):
        self.db = db

    def delete(self, sid: str) -> bool:
        with self.db._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute("DELETE FROM functional_cases WHERE session_id=?", (sid,))
            return conn.execute("DELETE FROM functional_sessions WHERE id=?", (sid,)).rowcount == 1

    def summaries(self):
        from .functional import FunctionalSession, SessionSummary, stats

        with self.db._connect() as conn:
            conn.execute("BEGIN")
            rows = conn.execute("SELECT * FROM functional_sessions ORDER BY created_at DESC")
            summaries = []
            for row in rows:
                session = FunctionalSession.model_validate_json(row["payload"])
                summaries.append(SessionSummary(session=session, stats=stats(session, self.cases(conn, row["id"]))))
            return summaries

    @staticmethod
    def cases(conn, sid):
        from .functional import FunctionalCase

        rows = conn.execute("SELECT payload FROM functional_cases WHERE session_id=? ORDER BY sort_order,rowid",
                            (sid,))
        return [FunctionalCase.model_validate_json(row["payload"]) for row in rows]

    def load(self, sid, edit=None, new=None, patch=None, expected_target=None):
        from .functional import FunctionalSession, detail

        with self.db._connect() as conn:
            conn.execute("BEGIN IMMEDIATE" if edit or new or patch else "BEGIN")
            if new:
                session, cases = new
                conn.execute("INSERT INTO functional_sessions VALUES (?,?,?)",
                             (sid, session.created_at, session.model_dump_json()))
            else:
                row = conn.execute("SELECT payload FROM functional_sessions WHERE id=?", (sid,)).fetchone()
                if not row:
                    raise KeyError(sid)
                session = FunctionalSession.model_validate_json(row["payload"])
                cases = self.cases(conn, sid)
            if expected_target is not None and session.target_url != expected_target:
                return detail(session, cases)
            original = {}
            if edit:
                # Edits replace changed models, so unchanged rows need no writes.
                original = {case.id: case for case in cases}
                cases = edit(cases)
            if patch:
                session = session.model_copy(update=patch)
            if edit or patch:
                session.updated_at = utc_now()
                conn.execute("UPDATE functional_sessions SET payload=? WHERE id=?", (session.model_dump_json(), sid))
            if edit:
                removed = original.keys() - {case.id for case in cases}
                conn.executemany("DELETE FROM functional_cases WHERE session_id=? AND id=?",
                                 ((sid, cid) for cid in removed))
            if edit or new:
                cases.sort(key=lambda c: c.sort_order)
                conn.executemany("""
                    INSERT INTO functional_cases (session_id, id, sort_order, payload) VALUES (?,?,?,?)
                    ON CONFLICT(session_id, id) DO UPDATE SET
                        sort_order=excluded.sort_order, payload=excluded.payload
                """, ((sid, c.id, c.sort_order, c.model_dump_json())
                      for c in cases if original.get(c.id) is not c))
            return detail(session, cases)
