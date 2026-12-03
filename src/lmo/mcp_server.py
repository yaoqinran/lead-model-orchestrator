"""Authenticated, localhost-only MCP transport."""

from contextlib import asynccontextmanager
from contextvars import ContextVar
from secrets import compare_digest
from typing import Any

from mcp.server.fastmcp import FastMCP
from mcp.server.transport_security import TransportSecuritySettings
from starlette.datastructures import Headers
from starlette.responses import JSONResponse

from lmo.config import ConfigModel, Name, Principal, required_env
from lmo.orchestrator.contracts import ArtifactRef, TaskResult, TaskSpec


class TaskResults(ConfigModel):
    tasks: list[TaskResult]


def build_app(service):
    settings = service.settings
    auth = [
        (required_env(principal.token_env).encode("utf-8"), principal) for principal in settings.principals
    ]
    if len({token for token, _ in auth}) != len(auth):
        raise ValueError("MCP principals must use distinct token values")
    identity: ContextVar[Principal] = ContextVar("lmo_identity")
    allowed_hosts = [f"127.0.0.1:{settings.port}", f"localhost:{settings.port}"]

    mcp = FastMCP(
        "lmo",
        instructions="Use the LMO master-orchestrator skill to delegate ready tasks.",
        streamable_http_path="/mcp",
        stateless_http=True,
        json_response=True,
        transport_security=TransportSecuritySettings(
            enable_dns_rebinding_protection=True,
            allowed_hosts=allowed_hosts,
            allowed_origins=[f"http://{host}" for host in allowed_hosts],
        ),
    )

    @mcp.tool()
    async def get_pool_status() -> dict[str, Any]:
        """Read the secondary model pool health and available capacity."""
        return service.get_pool_status(identity.get())

    @mcp.tool()
    async def dispatch_task(task: TaskSpec) -> TaskResult:
        """Enqueue a ready task and return an idempotent task handle immediately."""
        return service.dispatch_task(identity.get(), task)

    @mcp.tool()
    async def dispatch_batch(tasks: list[TaskSpec]) -> TaskResults:
        """Atomically enqueue a same-run wave of already ready tasks."""
        return TaskResults(tasks=service.dispatch_batch(identity.get(), tasks))

    @mcp.tool()
    async def get_task_result(run_id: Name, task_ids: list[Name] | None = None) -> TaskResults:
        """Read statuses, validation, usage and artifact handles within a run."""
        return TaskResults(tasks=service.get_task_result(identity.get(), run_id, task_ids))

    @mcp.tool()
    async def retry_task(run_id: Name, task_id: Name, feedback: str, expected_version: int) -> TaskResult:
        """Retry a reviewed task using its expected version and concrete feedback."""
        return service.retry_task(identity.get(), run_id, task_id, feedback, expected_version)

    @mcp.tool()
    async def read_artifact(
        run_id: Name,
        artifact_ref: ArtifactRef,
        offset: int = 0,
        limit: int = 4096,
    ) -> dict[str, Any]:
        """Read a project-scoped artifact page. Pass next_offset to read subsequent UTF-8 pages."""
        return service.read_artifact(identity.get(), run_id, artifact_ref, offset, limit)

    app = mcp.streamable_http_app()

    @asynccontextmanager
    async def lifespan(app):
        async with mcp.session_manager.run(), service.workers():
            yield

    app.router.lifespan_context = lifespan

    async def authenticated(scope, receive, send):
        if scope["type"] != "http":
            await app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        host, origin = headers.get("host", ""), headers.get("origin")
        if host not in allowed_hosts or (
            origin is not None and origin not in {f"http://{h}" for h in allowed_hosts}
        ):
            await JSONResponse({"error": "INVALID_ORIGIN"}, status_code=403)(scope, receive, send)
            return
        scheme, _, token = headers.get("authorization", "").partition(" ")
        principal = next(
            (
                principal
                for known, principal in auth
                if scheme.lower() == "bearer" and compare_digest(token.encode("utf-8"), known)
            ),
            None,
        )
        if principal is None:
            response = JSONResponse({"error": "UNAUTHORIZED"}, 401, {"WWW-Authenticate": "Bearer"})
            await response(scope, receive, send)
            return
        context = identity.set(principal)
        try:
            await app(scope, receive, send)
        finally:
            identity.reset(context)

    return authenticated
