import asyncio
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from functools import partial

import pytest
from conftest import json_reply, mocked_gateway

from lmo.config import Controller
from lmo.orchestrator.contracts import LMOError, TaskSpec, validate_output
from lmo.orchestrator.routing import advance_controller, select_worker
from lmo.orchestrator.service import Service
from lmo.storage.sqlite import Store


def task(run, ref, name="a", **kwargs):
    return TaskSpec(
        **(
            {
                "run_id": run,
                "task_id": name,
                "idempotency_key": name,
                "required_capabilities": ["extract"],
                "objective": "提取事实",
                "boundary": "输入",
                "input_refs": [ref],
                "output_contract": "extract",
                "deadline": datetime.now(UTC) + timedelta(seconds=15),
            }
            | kwargs
        )
    )


def test_scoping_and_atomic_batch(settings):
    store = Store(settings)
    me, other = settings.principals
    run, (ref,) = store.create_run(me, ["一二三 SQLite"])
    assert store.read_artifact(me, run, ref, 0, 4)["content"] == "一"
    with pytest.raises(LMOError, match="NOT_FOUND"):
        store.read_artifact(other, run, ref)
    with pytest.raises(LMOError, match="INVALID_RANGE"):
        store.read_artifact(me, run, ref, 1)
    first = task(run, ref)
    missing = task(run, ref, "b", depends_on=["a"])
    with pytest.raises(LMOError, match="NOT_READY"):
        store.submit(me, [first, missing])
    assert not store.results(me, run)
    assert store.submit(me, [first])[0] == store.submit(me, [first])[0]
    with pytest.raises(LMOError, match="CONFLICT"):
        store.submit(me, [first.model_copy(update={"objective": "different"})])
    with pytest.raises(LMOError, match="NOT_FOUND"):
        store.results(other, run)


def test_claim_and_retry_are_atomic_after_restart(settings):
    store = Store(settings)
    me = settings.principals[0]
    run, (ref,) = store.create_run(me, ["SQLite"])
    first = task(run, ref)
    store.submit(me, [first])
    route = partial(select_worker, settings)
    with ThreadPoolExecutor(4) as executor:
        claims = [claim for claim in executor.map(lambda _: store.claim(route), range(4)) if claim]
    assert len(claims) == 1
    old = claims[0]
    with store.tx() as db:
        db.execute(
            "UPDATE attempts SET lease_until=?, hold_until=? WHERE token=?",
            (time.time() - 1, time.time() - 1, old.token),
        )
    restarted = Store(settings)
    active = restarted.claim(route)
    assert active and active.number == 2
    assert not restarted.finish(old, 1, None, content='{"quotes":["SQLite"]}')
    assert restarted.finish(active, 2, None, error="BAD_OUTPUT")
    previous = restarted.results(me, run)[0]

    def retry(_):
        try:
            return restarted.retry(me, run, first.task_id, "copy exact quotes", previous.version)
        except LMOError as error:
            return error.code

    with ThreadPoolExecutor(2) as executor:
        results = list(executor.map(retry, range(2)))
    assert sum(result == "CONFLICT" for result in results) == 1
    final = restarted.claim(route)
    assert final and final.number == 3
    assert restarted.finish(final, 5, None, content='{"quotes":["SQLite"]}')
    succeeded = restarted.results(me, run)[0]
    assert succeeded.status == "succeeded"
    with pytest.raises(LMOError, match="ATTEMPT_LIMIT"):
        restarted.retry(me, run, first.task_id, "different", succeeded.version)
    second = task(run, succeeded.artifact_refs[0], "b", depends_on=["a"])
    assert restarted.submit(me, [second])[0].status == "queued"


def test_retry_backoff_and_schema_validation(settings):
    async def go():
        calls = 0

        def handler(request):
            nonlocal calls
            calls += 1
            if calls == 1:
                from httpx import Response

                return Response(429)
            return json_reply({"quotes": ["SQLite"]})

        async with await mocked_gateway(handler) as gateway:
            service = Service(settings, gateway)
            me = settings.principals[0]
            run, (ref,) = service.store.create_run(me, ["SQLite"])
            service.dispatch_task(me, task(run, ref))
            async with service.workers():
                for _ in range(50):
                    result = service.get_task_result(me, run)[0]
                    if result.status == "succeeded":
                        break
                    await asyncio.sleep(0.1)
            assert result.attempt == 2 and result.status == "succeeded"
            assert result.usage.input_tokens == 18

    asyncio.run(go())
    with pytest.raises(LMOError, match="verbatim"):
        validate_output("extract", '{"quotes":["made up"]}', ["SQLite"])


def test_timeout_holds_inflight_capacity_and_deadline(settings):
    store = Store(settings)
    me = settings.principals[0]
    run, (ref,) = store.create_run(me, ["SQLite"])
    store.submit(me, [task(run, ref, name) for name in ["a", "b", "c"]])
    route = partial(select_worker, settings)
    a, b = store.claim(route), store.claim(route)
    store.finish(a, 10, None, error="TIMEOUT", transient=True, uncertain=True)
    assert store.claim(route) is None
    store.finish(b, 10, None, error="BAD_OUTPUT")
    assert store.claim(route).task.task_id == "c"
    with store.tx() as db:
        db.execute("UPDATE tasks SET deadline=? WHERE run_id=?", (time.time() - 1, run))
    assert all(result.status != "queued" for result in store.results(me, run))


def test_budget_and_circuit(settings):
    store = Store(settings)
    me = settings.principals[0]
    run, (ref,) = store.create_run(me, ["SQLite"])
    minimal = task(run, ref, "poor", token_budget=64)
    store.submit(me, [minimal])
    assert store.claim(partial(select_worker, settings)) is None
    assert store.results(me, run)[0].error_code == "BUDGET_EXHAUSTED"
    for index in range(3):
        spec = task(run, ref, f"fault-{index}")
        store.submit(me, [spec])
        call = store.claim(partial(select_worker, settings))
        assert call
        store.finish(call, 1, None, error="RATE_LIMIT", transient=True)
    assert not store.pool()[0]["healthy"]
    assert store.pool()[0]["slots"] == 0


def test_controller_thresholds():
    config = Controller(queue_target_ms=100, alpha=1, minimum_samples=2)
    warned = [(75, None)] * 3
    first = advance_controller(config, {}, warned, 10)
    second = advance_controller(config, first, warned, 20)
    assert second["level"] == "warning" and second["fraction"] == 0.1
    congested = advance_controller(config, second, [(80, 30)] * 3, 30)
    assert congested["level"] == "congested" and congested["signal"] == "combined"
    state = congested
    for now in (40, 50, 60):
        state = advance_controller(config, state, [(10, 10)] * 3, now)
    assert state["fraction"] == 0.9 and state["level"] == "recovering"
    empty = advance_controller(config, state, [], 70)
    assert not empty["valid"] and empty["fraction"] == 0.9
