"""SQLite transactions for ready tasks, leases, and project-scoped artifacts."""

import json
import random
import sqlite3
import time
from contextlib import closing, contextmanager
from dataclasses import dataclass
from uuid import uuid4

from lmo.config import Model, Principal, Settings
from lmo.orchestrator.contracts import LMOError, TaskResult, TaskSpec, Usage

SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
    scope TEXT, run_id TEXT, actor TEXT NOT NULL, created REAL NOT NULL,
    PRIMARY KEY (scope, run_id)
);
CREATE TABLE IF NOT EXISTS tasks (
    scope TEXT, run_id TEXT, task_id TEXT, idem TEXT, spec TEXT NOT NULL,
    status TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, attempt INTEGER NOT NULL DEFAULT 0,
    priority INTEGER NOT NULL, deadline REAL NOT NULL, ready REAL NOT NULL, created REAL NOT NULL,
    feedback TEXT, error TEXT, validation TEXT, artifact TEXT,
    PRIMARY KEY (scope, run_id, task_id), UNIQUE (scope, run_id, idem),
    FOREIGN KEY (scope, run_id) REFERENCES runs(scope, run_id)
);
CREATE TABLE IF NOT EXISTS attempts (
    scope TEXT, run_id TEXT, task_id TEXT, number INTEGER, token TEXT NOT NULL UNIQUE,
    instance TEXT NOT NULL, model TEXT NOT NULL, started REAL NOT NULL, lease_until REAL NOT NULL,
    hold_until REAL NOT NULL, tokens_reserved INTEGER NOT NULL, cost_reserved REAL,
    elapsed REAL, usage TEXT, error TEXT, queue_ms REAL, PRIMARY KEY (scope, run_id, task_id, number),
    FOREIGN KEY (scope, run_id, task_id) REFERENCES tasks(scope, run_id, task_id)
);
CREATE TABLE IF NOT EXISTS artifacts (
    ref TEXT PRIMARY KEY, scope TEXT NOT NULL, run_id TEXT NOT NULL, task_id TEXT,
    attempt INTEGER, media_type TEXT NOT NULL, content BLOB NOT NULL,
    FOREIGN KEY (scope, run_id) REFERENCES runs(scope, run_id)
);
CREATE TABLE IF NOT EXISTS primary_calls (
    token TEXT PRIMARY KEY, scope TEXT NOT NULL, run_id TEXT NOT NULL, instance TEXT NOT NULL,
    started REAL NOT NULL, gate_wait_ms REAL NOT NULL, hold_until REAL NOT NULL,
    usage TEXT, error TEXT, finished REAL
);
CREATE TABLE IF NOT EXISTS health (
    instance TEXT PRIMARY KEY, failures INTEGER NOT NULL, open_until REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS fair (scope TEXT PRIMARY KEY, last_claim REAL NOT NULL);
CREATE TABLE IF NOT EXISTS control (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS tasks_ready ON tasks(status, ready, priority, created);
CREATE INDEX IF NOT EXISTS attempts_capacity ON attempts(instance, hold_until);
CREATE INDEX IF NOT EXISTS primary_capacity ON primary_calls(instance, hold_until);
CREATE INDEX IF NOT EXISTS primary_time ON primary_calls(instance, started);
"""


def project_scope(who: Principal) -> str:
    return f"{who.tenant}/{who.project}"


@dataclass(frozen=True)
class Reservation:
    model: Model
    input_tokens: int
    output_tokens: int
    cost: float | None


@dataclass(frozen=True)
class Claim:
    task: TaskSpec
    scope: str
    token: str
    number: int
    model: Model
    output_tokens: int
    inputs: list[str]
    feedback: str | None
    input_tokens: int
    cost: float | None


class Store:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.path = settings.database
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path, timeout=5, isolation_level=None)) as db:
            db.execute("PRAGMA journal_mode = WAL")
            db.executescript(SCHEMA)
            db.execute("BEGIN IMMEDIATE")
            columns = {row[1] for row in db.execute("PRAGMA table_info(attempts)")}
            if "queue_ms" not in columns:
                db.execute("ALTER TABLE attempts ADD COLUMN queue_ms REAL")
            db.commit()

    @contextmanager
    def tx(self, write=True):
        db = sqlite3.connect(self.path, timeout=5, isolation_level=None)
        db.row_factory = sqlite3.Row
        try:
            db.execute("PRAGMA foreign_keys = ON")
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield db
            db.commit()
        finally:
            db.close()

    def create_run(
        self, who: Principal, chunks: list[str], run_id: str | None = None
    ) -> tuple[str, list[str]]:
        scope = project_scope(who)
        run_id = run_id or uuid4().hex
        payloads = [chunk.encode("utf-8") for chunk in chunks]
        if not payloads or sum(map(len, payloads)) > self.settings.scheduler.max_document_bytes:
            raise LMOError("INPUT_LIMIT", "input is empty or exceeds the document byte limit")
        if any(len(chunk) > self.settings.scheduler.artifact_bytes for chunk in payloads):
            raise LMOError("INPUT_LIMIT", "an input chunk exceeds the artifact byte limit")
        with self.tx() as db:
            try:
                db.execute("INSERT INTO runs VALUES (?, ?, ?, ?)", (scope, run_id, who.actor, time.time()))
            except sqlite3.IntegrityError:
                raise LMOError("CONFLICT", "run already exists") from None
            refs = [self._artifact(db, scope, run_id, chunk, "text/plain") for chunk in payloads]
        return run_id, refs

    @staticmethod
    def _artifact(db, scope, run_id, data, media, task_id=None, attempt=None):
        ref = uuid4().hex
        db.execute(
            "INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?, ?)",
            (ref, scope, run_id, task_id, attempt, media, data),
        )
        return ref

    @staticmethod
    def _run(db, scope, run_id):
        if not db.execute("SELECT 1 FROM runs WHERE scope=? AND run_id=?", (scope, run_id)).fetchone():
            raise LMOError("NOT_FOUND", "run not found in this project")

    @staticmethod
    def _task(db, scope, run_id, task_id):
        return db.execute(
            "SELECT * FROM tasks WHERE scope=? AND run_id=? AND task_id=?", (scope, run_id, task_id)
        ).fetchone()

    @staticmethod
    def _lookup_artifact(db, scope, run_id, ref):
        row = db.execute(
            "SELECT * FROM artifacts WHERE scope=? AND run_id=? AND ref=?", (scope, run_id, ref)
        ).fetchone()
        if row is None:
            raise LMOError("NOT_FOUND", "artifact not found in this run")
        return row

    def read_artifact(self, who, run_id, ref, offset=0, limit=4096):
        if offset < 0 or not 4 <= limit <= 16384:
            raise LMOError("INVALID_RANGE", "offset must be nonnegative and limit between 4 and 16384 bytes")
        with self.tx(write=False) as db:
            row = self._lookup_artifact(db, project_scope(who), run_id, ref)
            data = row["content"]
        if offset > len(data) or (offset < len(data) and data[offset] & 0xC0 == 0x80):
            raise LMOError("INVALID_RANGE", "use a valid UTF-8 byte offset")
        end = min(offset + limit, len(data))
        while end < len(data) and data[end] & 0xC0 == 0x80:
            end -= 1
        return {
            "artifact_ref": ref,
            "media_type": row["media_type"],
            "content": data[offset:end].decode("utf-8"),
            "next_offset": end if end < len(data) else None,
            "total_bytes": len(data),
        }

    def _check_capacity(self, db, scope, count):
        settings = self.settings.scheduler
        total, project = db.execute(
            "SELECT COUNT(*), SUM(scope=?) FROM tasks WHERE status='queued'", (scope,)
        ).fetchone()
        if total + count > settings.queue_limit or (project or 0) + count > settings.project_queue_limit:
            raise LMOError("QUEUE_FULL", "the task queue is at capacity")

    def submit(self, who: Principal, specs: list[TaskSpec]) -> list[TaskResult]:
        if not 1 <= len(specs) <= self.settings.scheduler.batch_limit:
            raise LMOError("BATCH_LIMIT", "batch size outside configured limit")
        scope, run_id = project_scope(who), specs[0].run_id
        if any(spec.run_id != run_id for spec in specs):
            raise LMOError("INVALID_BATCH", "all tasks must belong to the same run")
        if len({spec.task_id for spec in specs}) != len(specs):
            raise LMOError("INVALID_BATCH", "duplicate task ID in batch")
        if len({spec.idempotency_key for spec in specs}) != len(specs):
            raise LMOError("INVALID_BATCH", "duplicate idempotency key in batch")
        with self.tx() as db:
            now = time.time()
            self._recover(db, now)
            self._run(db, scope, run_id)
            inserts = []
            for spec in specs:
                current = db.execute(
                    "SELECT * FROM tasks WHERE scope=? AND run_id=? AND (task_id=? OR idem=?)",
                    (scope, run_id, spec.task_id, spec.idempotency_key),
                ).fetchone()
                if current:
                    if current["spec"] != spec.canonical():
                        raise LMOError(
                            "CONFLICT", "task ID or idempotency key was used with different content"
                        )
                    continue
                deadline = spec.deadline.timestamp()
                if deadline <= now:
                    raise LMOError("EXPIRED", "task deadline has passed")
                for dependency in spec.depends_on:
                    upstream = self._task(db, scope, run_id, dependency)
                    if upstream is None or upstream["status"] != "succeeded" or not upstream["artifact"]:
                        raise LMOError("NOT_READY", "a dependency has no published result")
                for ref in spec.input_refs:
                    artifact = self._lookup_artifact(db, scope, run_id, ref)
                    if artifact["task_id"]:
                        upstream = self._task(db, scope, run_id, artifact["task_id"])
                        if (
                            artifact["task_id"] not in spec.depends_on
                            or upstream["status"] != "succeeded"
                            or upstream["artifact"] != ref
                        ):
                            raise LMOError("NOT_READY", "use the current artifact of a declared dependency")
                inserts.append(
                    (
                        scope,
                        run_id,
                        spec.task_id,
                        spec.idempotency_key,
                        spec.canonical(),
                        spec.priority,
                        deadline,
                        now,
                        now,
                    )
                )
            if inserts:
                self._check_capacity(db, scope, len(inserts))
                db.executemany(
                    "INSERT INTO tasks (scope, run_id, task_id, idem, spec, priority, deadline, ready, created, "
                    "status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued')",
                    inserts,
                )
            return [self._result(db, self._task(db, scope, run_id, spec.task_id)) for spec in specs]

    def _recover(self, db, now):
        db.execute(
            "UPDATE tasks SET status='expired', version=version+1, error='DEADLINE' "
            "WHERE status='queued' AND deadline<=?",
            (now,),
        )
        stale = db.execute(
            "SELECT t.*, a.token, a.started FROM tasks t JOIN attempts a USING(scope, run_id, task_id) "
            "WHERE t.status='running' AND a.number=t.attempt AND (a.lease_until<=? OR t.deadline<=?)",
            (now, now),
        ).fetchall()
        for row in stale:
            db.execute(
                "UPDATE attempts SET error='LEASE_EXPIRED', elapsed=? WHERE token=?",
                ((now - row["started"]) * 1000, row["token"]),
            )
            state = "expired" if row["deadline"] <= now else "failed"
            if state == "failed" and row["attempt"] < 3:
                try:
                    self._check_capacity(db, row["scope"], 1)
                    state = "queued"
                except LMOError:
                    pass
            db.execute(
                "UPDATE tasks SET status=?, ready=?, version=version+1, error='LEASE_EXPIRED' "
                "WHERE scope=? AND run_id=? AND task_id=?",
                (state, now, row["scope"], row["run_id"], row["task_id"]),
            )

    def claim(self, route) -> Claim | None:
        with self.tx() as db:
            now = time.time()
            self._recover(db, now)
            queued = db.execute(
                "SELECT tasks.* FROM tasks LEFT JOIN fair USING(scope) "
                "WHERE status='queued' AND ready<=? "
                "ORDER BY priority DESC, COALESCE(fair.last_claim,0), created, task_id",
                (now,),
            ).fetchall()
            for row in queued:
                spec = TaskSpec.model_validate_json(row["spec"])
                inputs = [
                    self._lookup_artifact(db, row["scope"], spec.run_id, ref)["content"].decode("utf-8")
                    for ref in spec.input_refs
                ]
                history = db.execute(
                    "SELECT * FROM attempts WHERE scope=? AND run_id=? AND task_id=? ORDER BY number",
                    (row["scope"], spec.run_id, spec.task_id),
                ).fetchall()
                available = {
                    mod.name: state
                    for mod in self.settings.workers
                    if (state := self._available(db, mod, now)) is not None
                }
                if not available:
                    return None
                try:
                    selected = route(spec, inputs, row["feedback"], history, available, now)
                except LMOError as error:
                    db.execute(
                        "UPDATE tasks SET status='failed', version=version+1, error=? "
                        "WHERE scope=? AND run_id=? AND task_id=?",
                        (error.code, row["scope"], spec.run_id, spec.task_id),
                    )
                    continue
                if selected is None:
                    continue
                model = selected.model
                number, token = row["attempt"] + 1, uuid4().hex
                end = min(row["deadline"], now + model.timeout_seconds)
                lease = end + self.settings.scheduler.lease_grace_seconds
                hold = lease + self.settings.scheduler.uncertain_seconds
                db.execute(
                    "INSERT INTO attempts (scope, run_id, task_id, number, token, instance, model, "
                    "started, lease_until, hold_until, tokens_reserved, cost_reserved, queue_ms) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        row["scope"],
                        spec.run_id,
                        spec.task_id,
                        number,
                        token,
                        model.name,
                        model.model,
                        now,
                        lease,
                        hold,
                        selected.input_tokens + selected.output_tokens,
                        selected.cost,
                        max(0, (now - row["ready"]) * 1000),
                    ),
                )
                db.execute(
                    "UPDATE tasks SET status='running', attempt=?, version=version+1 "
                    "WHERE scope=? AND run_id=? AND task_id=?",
                    (number, row["scope"], spec.run_id, spec.task_id),
                )
                db.execute(
                    "INSERT INTO fair VALUES (?,?) ON CONFLICT(scope) DO UPDATE "
                    "SET last_claim=excluded.last_claim",
                    (row["scope"], now),
                )
                return Claim(
                    spec,
                    row["scope"],
                    token,
                    number,
                    model,
                    selected.output_tokens,
                    inputs,
                    row["feedback"],
                    selected.input_tokens,
                    selected.cost,
                )
        return None

    @staticmethod
    def _available(db, model, now):
        worker = db.execute(
            "SELECT COUNT(*) FROM attempts WHERE instance=? AND hold_until>?", (model.name, now)
        ).fetchone()[0]
        primary = db.execute(
            "SELECT COUNT(*) FROM primary_calls WHERE instance=? AND hold_until>?", (model.name, now)
        ).fetchone()[0]
        health = db.execute("SELECT * FROM health WHERE instance=?", (model.name,)).fetchone()
        in_flight = worker + primary
        if in_flight >= model.concurrency:
            return None
        if health and (health["open_until"] > now or (health["open_until"] > 0 and in_flight)):
            return None
        return in_flight

    def _health(self, db, model, now, transient):
        cooldown = self.settings.scheduler
        if transient:
            previous = db.execute("SELECT failures FROM health WHERE instance=?", (model,)).fetchone()
            count = (previous["failures"] if previous else 0) + 1
            opens = now + cooldown.circuit_cooldown_seconds if count >= cooldown.circuit_failures else 0
            db.execute("INSERT OR REPLACE INTO health VALUES (?,?,?)", (model, count, opens))
        else:
            db.execute("DELETE FROM health WHERE instance=?", (model,))

    def finish(
        self,
        claim,
        elapsed,
        usage: Usage | None,
        content=None,
        error=None,
        validation=None,
        transient=False,
        uncertain=False,
    ):
        validation = validation or []
        data = content.encode("utf-8") if content is not None else None
        if data is not None and len(data) > self.settings.scheduler.artifact_bytes:
            data, error, validation = None, "BAD_OUTPUT", ["output exceeds the artifact byte limit"]
        with self.tx() as db:
            now = time.time()
            attempt = db.execute("SELECT * FROM attempts WHERE token=?", (claim.token,)).fetchone()
            if attempt is None or attempt["elapsed"] is not None:
                return False
            task = self._task(db, claim.scope, claim.task.run_id, claim.task.task_id)
            db.execute(
                "UPDATE attempts SET hold_until=?, elapsed=?, usage=?, error=? WHERE token=?",
                (
                    attempt["hold_until"] if uncertain else now,
                    elapsed,
                    usage.model_dump_json() if usage else None,
                    error,
                    claim.token,
                ),
            )
            if task["status"] != "running" or task["attempt"] != claim.number:
                return False
            if attempt["lease_until"] <= now or task["deadline"] <= now:
                db.execute(
                    "UPDATE tasks SET status='expired', version=version+1, error='DEADLINE' "
                    "WHERE scope=? AND run_id=? AND task_id=?",
                    (claim.scope, claim.task.run_id, claim.task.task_id),
                )
                return False
            self._health(db, claim.model.name, now, transient)
            ref, ready = None, now
            if data is not None:
                state = "succeeded"
                ref = self._artifact(
                    db,
                    claim.scope,
                    claim.task.run_id,
                    data,
                    "application/json",
                    claim.task.task_id,
                    claim.number,
                )
            else:
                state = "failed"
                if transient and claim.number < 3:
                    ready += (0.5 * 2 ** (claim.number - 1)) * random.uniform(0.8, 1.2)
                    if ready < task["deadline"]:
                        try:
                            self._check_capacity(db, claim.scope, 1)
                            state = "queued"
                        except LMOError:
                            pass
            db.execute(
                "UPDATE tasks SET status=?, ready=?, error=?, validation=?, artifact=?, "
                "version=version+1 WHERE scope=? AND run_id=? AND task_id=?",
                (
                    state,
                    ready,
                    error,
                    json.dumps(validation),
                    ref,
                    claim.scope,
                    claim.task.run_id,
                    claim.task.task_id,
                ),
            )
            return True

    def retry(self, who, run_id, task_id, feedback, expected_version):
        scope = project_scope(who)
        if not feedback.strip() or len(feedback) > 2000:
            raise LMOError("INVALID_FEEDBACK", "feedback must contain between 1 and 2000 characters")
        with self.tx() as db:
            now = time.time()
            row = self._task(db, scope, run_id, task_id)
            if row is None:
                raise LMOError("NOT_FOUND", "task not found in this project")
            if row["version"] != expected_version or row["status"] not in ("failed", "succeeded"):
                raise LMOError("CONFLICT", "task version or state changed")
            if row["attempt"] >= 3:
                raise LMOError("ATTEMPT_LIMIT", "at most three total model attempts are allowed")
            if row["deadline"] <= now:
                raise LMOError("EXPIRED", "task deadline has passed")
            if row["error"] in {"BUDGET_EXHAUSTED", "NO_CAPABILITY", "CONTEXT_LIMIT", "AUTH", "BAD_REQUEST"}:
                raise LMOError("NOT_RETRYABLE", "task has a permanent failure")
            self._check_capacity(db, scope, 1)
            db.execute(
                "UPDATE tasks SET status='queued', version=version+1, feedback=?, ready=?, "
                "artifact=NULL, error=NULL, validation=NULL WHERE scope=? AND run_id=? AND task_id=?",
                (feedback, now, scope, run_id, task_id),
            )
            return self._result(db, self._task(db, scope, run_id, task_id))

    def results(self, who, run_id, task_ids=None) -> list[TaskResult]:
        scope = project_scope(who)
        with self.tx() as db:
            self._recover(db, time.time())
            self._run(db, scope, run_id)
            if task_ids is None:
                rows = db.execute(
                    "SELECT * FROM tasks WHERE scope=? AND run_id=? ORDER BY created, task_id",
                    (scope, run_id),
                ).fetchall()
            else:
                if len(task_ids) > 250:
                    raise LMOError("QUERY_LIMIT", "at most 250 tasks per lookup")
                rows = [self._task(db, scope, run_id, key) for key in task_ids]
                if any(row is None for row in rows):
                    raise LMOError("NOT_FOUND", "task not found in this run")
            return [self._result(db, row) for row in rows]

    @staticmethod
    def _result(db, row):
        attempt = db.execute(
            "SELECT * FROM attempts WHERE scope=? AND run_id=? AND task_id=? AND number=?",
            (row["scope"], row["run_id"], row["task_id"], row["attempt"]),
        ).fetchone()
        validation = json.loads(row["validation"]) if row["validation"] else []
        return TaskResult(
            run_id=row["run_id"],
            task_id=row["task_id"],
            attempt=row["attempt"],
            version=row["version"],
            status=row["status"],
            artifact_refs=[row["artifact"]] if row["artifact"] else [],
            summary="Output schema and deterministic acceptance checks passed" if row["artifact"] else None,
            validation=validation,
            error_code=row["error"],
            model=attempt["model"] if attempt else None,
            instance=attempt["instance"] if attempt else None,
            elapsed_ms=attempt["elapsed"] if attempt else None,
            queue_ms=attempt["queue_ms"] if attempt else None,
            usage=Usage.model_validate_json(attempt["usage"]) if attempt and attempt["usage"] else None,
        )

    def pool(self):
        with self.tx(write=False) as db:
            now = time.time()
            result = []
            for mod in self.settings.workers:
                available = self._available(db, mod, now)
                health = db.execute("SELECT * FROM health WHERE instance=?", (mod.name,)).fetchone()
                result.append(
                    {
                        "instance": mod.name,
                        "model": mod.model,
                        "capabilities": sorted(mod.capabilities),
                        "slots": mod.concurrency - available if available is not None else 0,
                        "healthy": not health or health["open_until"] <= now,
                        "recent_transient_failures": health["failures"] if health else 0,
                    }
                )
            return result

    def reserve_primary(self, who, run_id, model, entered) -> str | None:
        with self.tx() as db:
            now = time.time()
            if self._available(db, model, now) is None:
                return None
            token = uuid4().hex
            hold = now + model.timeout_seconds + self.settings.scheduler.uncertain_seconds
            db.execute(
                "INSERT INTO primary_calls (token, scope, run_id, instance, started, gate_wait_ms, hold_until) "
                "VALUES (?,?,?,?,?,?,?)",
                (token, project_scope(who), run_id, model.name, now, (now - entered) * 1000, hold),
            )
            return token

    def finish_primary(self, token, model, usage, error=None, transient=False, uncertain=False):
        with self.tx() as db:
            now = time.time()
            db.execute(
                "UPDATE primary_calls SET hold_until=CASE WHEN ? THEN hold_until ELSE ? END, "
                "usage=?, error=?, finished=? WHERE token=?",
                (uncertain, now, usage.model_dump_json() if usage else None, error, now, token),
            )
            self._health(db, model, now, transient)

    def primary_samples(self, since: float):
        with self.tx(write=False) as db:
            rows = db.execute("SELECT gate_wait_ms,usage FROM primary_calls WHERE started>=?", (since,))
            return [
                (
                    row["gate_wait_ms"],
                    Usage.model_validate_json(row["usage"]).provider_queue_ms if row["usage"] else None,
                )
                for row in rows
            ]

    def control_state(self, update):
        with self.tx() as db:
            row = db.execute("SELECT state FROM control WHERE id=1").fetchone()
            state = update(json.loads(row["state"]) if row else {})
            db.execute("INSERT OR REPLACE INTO control VALUES (1,?)", (json.dumps(state),))
            return state

    def run_metering(self, who, run_id):
        scope = project_scope(who)
        with self.tx(write=False) as db:
            primary = db.execute(
                "SELECT gate_wait_ms, usage, error FROM primary_calls WHERE scope=? AND run_id=? "
                "ORDER BY started",
                (scope, run_id),
            ).fetchall()
            secondary = db.execute(
                "SELECT instance, elapsed, queue_ms, usage, error FROM attempts WHERE scope=? AND run_id=? "
                "ORDER BY started",
                (scope, run_id),
            ).fetchall()
        return {
            role: [dict(row) | {"usage": json.loads(row["usage"]) if row["usage"] else None} for row in rows]
            for role, rows in (("primary", primary), ("secondary", secondary))
        }
