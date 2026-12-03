"""Task service shared by the local CLI and MCP."""

import asyncio
import json
import time
from contextlib import asynccontextmanager
from functools import partial

from lmo.orchestrator.contracts import LMOError, Usage, validate_output
from lmo.orchestrator.routing import output_messages, select_worker
from lmo.providers.openai import Gateway, ProviderError, estimate_tokens
from lmo.storage.sqlite import Store


class Service:
    def __init__(self, settings, gateway: Gateway, store=None):
        self.settings = settings
        self.gateway = gateway
        self.store = store or Store(settings)

    @asynccontextmanager
    async def workers(self):
        count = min(32, sum(model.concurrency for model in self.settings.workers))
        workers = [asyncio.create_task(self.worker()) for _ in range(count)]
        try:
            yield
        finally:
            for worker in workers:
                worker.cancel()
            outcomes = await asyncio.gather(*workers, return_exceptions=True)
            for outcome in outcomes:
                if isinstance(outcome, Exception):
                    raise outcome

    async def worker(self):
        select = partial(select_worker, self.settings)
        while True:
            claim = self.store.claim(select)
            if claim is None:
                await asyncio.sleep(0.1)
                continue
            await self.execute(claim)

    async def execute(self, claim):
        started = time.perf_counter()
        reply = None
        try:
            reply = await self.gateway.chat(
                claim.model,
                output_messages(claim.task, claim.inputs, claim.feedback),
                claim.output_tokens,
                timeout=claim.task.deadline.timestamp() - time.time(),
            )
            output = validate_output(claim.task.output_contract, reply.text, claim.inputs)
        except LMOError as error:
            self.store.finish(
                claim,
                (time.perf_counter() - started) * 1000,
                reply.usage if reply else None,
                error=error.code,
                validation=[str(error)],
                transient=getattr(error, "transient", False),
                uncertain=getattr(error, "uncertain", False),
            )
            return
        self.store.finish(
            claim,
            reply.elapsed_ms,
            reply.usage,
            content=json.dumps(output, ensure_ascii=False),
            validation=["json_schema", "verbatim_quotes"]
            if claim.task.output_contract == "extract"
            else ["json_schema", "required_fields"],
        )

    async def primary(self, who, run_id, messages, deadline, *, tools=None, immediate=False):
        model = self.settings.primary
        estimated_input = estimate_tokens(messages, tools)
        available_output = min(model.output_tokens, model.context_tokens - estimated_input)
        if available_output < 64:
            raise LMOError("CONTEXT_LIMIT", "primary context cannot fit this operation")
        entered = time.time()
        token = None
        while time.time() < deadline:
            token = self.store.reserve_primary(who, run_id, model, entered)
            if token or immediate:
                break
            await asyncio.sleep(min(0.1, max(0, deadline - time.time())))
        if not token:
            raise LMOError("PRIMARY_BUSY", "no primary slot available within the time budget")
        try:
            reply = await self.gateway.chat(
                model, messages, available_output, tools=tools, timeout=deadline - time.time()
            )
        except ProviderError as error:
            usage = Usage(estimated=True) if error.uncertain else None
            self.store.finish_primary(token, model.name, usage, error.code, error.transient, error.uncertain)
            raise
        self.store.finish_primary(token, model.name, reply.usage)
        return reply

    def dispatch_task(self, who, task):
        return self.store.submit(who, [task])[0]

    def dispatch_batch(self, who, tasks):
        return self.store.submit(who, tasks)

    def get_task_result(self, who, run_id, task_ids=None):
        return self.store.results(who, run_id, task_ids)

    def retry_task(self, who, run_id, task_id, feedback, expected_version):
        return self.store.retry(who, run_id, task_id, feedback, expected_version)

    def read_artifact(self, who, run_id, artifact_ref, offset=0, limit=4096):
        return self.store.read_artifact(who, run_id, artifact_ref, offset, limit)

    def get_pool_status(self, _who):
        return {"workers": self.store.pool(), "mode": self.settings.controller.mode}
