"""Command-line entry points for development and local Windows operation."""

import argparse
import asyncio
import json
import sys
from pathlib import Path
from time import perf_counter

from pydantic import ValidationError
from uvicorn import Config, Server

from lmo.config import load_settings
from lmo.doctor import check_models
from lmo.harness import CLIENT_CONFIGS, sync_mcp_config
from lmo.mcp_server import build_app
from lmo.orchestrator.contracts import LMOError
from lmo.orchestrator.service import Service
from lmo.orchestrator.workflow import Workflow, document_chunks
from lmo.providers.openai import Gateway


def emit(data):
    print(json.dumps(data, ensure_ascii=False, indent=2))


def console_progress(enabled: bool | None):
    if enabled is False or (enabled is None and not sys.stderr.isatty()):
        return None
    started = perf_counter()

    def show(message: str):
        print(f"[{perf_counter() - started:6.1f}s] {message}", file=sys.stderr, flush=True)

    return show


def parser():
    cli = argparse.ArgumentParser(prog="lmo")
    cli.add_argument("--config", type=Path, default=Path("config/gateway.local.yaml"))
    cli.add_argument("--actor", help="Select a configured principal when running locally.")
    commands = cli.add_subparsers(dest="command", required=True)
    commands.add_parser("doctor", help="Probe actual model, streaming and tool support.")
    commands.add_parser("serve", help="Serve authenticated MCP on the loopback interface.")
    for name in ("prepare", "run"):
        command = commands.add_parser(name)
        command.add_argument("input", type=Path)
        command.add_argument("--chunk-chars", type=int, default=3500)
        if name == "run":
            command.add_argument("--kind", choices=["extract", "summary"], required=True)
            command.add_argument("--seconds", type=int, default=180)
            command.add_argument("--mode", choices=["primary", "fixed", "shadow", "dynamic"])
            command.add_argument(
                "--structured-plan",
                action="store_true",
                help="Plan with structured JSON when native function calls are unavailable.",
            )
            command.add_argument(
                "--progress",
                action=argparse.BooleanOptionalAction,
                help="Show live progress on stderr. Defaults to on for interactive terminals.",
            )
    status = commands.add_parser("status")
    status.add_argument("run_id")
    syncs = [commands.add_parser("codex"), commands.add_parser("mcp-config", help="Configure a project's MCP client.")]
    syncs[-1].add_argument("client", choices=("codex", *CLIENT_CONFIGS))
    for sync in syncs:
        sync.add_argument("action", choices=["preview", "apply", "restore"])
        sync.add_argument("--project", type=Path, default=Path.cwd())
    bench = commands.add_parser("bench")
    bench.add_argument("manifest", type=Path)
    bench.add_argument("--concurrency", type=int, default=1)
    bench.add_argument("--repeat", type=int, default=3)
    bench.add_argument("--warmup", type=int, default=1)
    bench.add_argument("--arrival-rate", type=float, help="Replay at this many arrivals per second.")
    bench.add_argument(
        "--modes",
        nargs="+",
        choices=["primary", "fixed", "shadow", "dynamic"],
        default=["primary", "fixed", "dynamic"],
    )
    bench.add_argument("--seconds", type=int, default=180)
    bench.add_argument("--structured-plan", action="store_true")
    bench.add_argument("--report", type=Path)
    bench.add_argument("--table", action="store_true", help="Print a comparison table instead of JSON.")
    model = commands.add_parser("bench-model", help="Measure a single model at a specific load.")
    model.add_argument("instance")
    model.add_argument("input", type=Path)
    model.add_argument("--concurrency", type=int, default=1)
    model.add_argument("--requests", type=int, default=12)
    model.add_argument("--warmup", type=int, default=2)
    model.add_argument("--arrival-rate", type=float)
    model.add_argument("--no-stream", action="store_true")
    model.add_argument("--max-tokens", type=int, default=256)
    return cli


async def execute(args):
    settings = load_settings(args.config)
    matches = [actor for actor in settings.principals if not args.actor or actor.actor == args.actor]
    if not matches or (args.actor and len(matches) != 1):
        raise LMOError("INVALID_ACTOR", "specify a unique configured actor")
    who = matches[0]
    if args.command in ("codex", "mcp-config"):
        client = getattr(args, "client", "codex")
        print(sync_mcp_config(args.project.resolve(), settings, who, client, args.action))
        return 0
    async with Gateway() as gateway:
        if args.command == "doctor":
            report = await check_models(settings, gateway)
            emit(report)
            return 0 if all(value["chat"] for value in report["models"].values()) else 1
        if args.command == "bench-model":
            from lmo.bench import benchmark_model

            report = await benchmark_model(settings, gateway, args)
            emit(report)
            return 0 if report["succeeded"] else 1
        service = Service(settings, gateway)
        if args.command == "serve":
            server = Server(
                Config(build_app(service), host="127.0.0.1", port=settings.port, access_log=False)
            )
            await server.serve()
            return 0 if server.started else 1
        if args.command == "status":
            emit([result.model_dump(mode="json") for result in service.get_task_result(who, args.run_id)])
            return 0
        if args.command == "bench":
            from lmo.bench import benchmark, comparison_table

            report = await benchmark(service, who, args)
            if args.report:
                args.report.parent.mkdir(parents=True, exist_ok=True)
                args.report.write_text(
                    json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
                )
            if args.table:
                print(comparison_table(report))
            else:
                emit(report)
            return 0 if report["deliveries"] else 1
        chunks = document_chunks(args.input, settings, args.chunk_chars)
        if args.command == "prepare":
            run_id, refs = service.store.create_run(who, chunks)
            emit({"run_id": run_id, "input_refs": refs})
            return 0
        if not 1 <= args.seconds <= 3600:
            raise LMOError("INVALID_DEADLINE", "seconds must be between 1 and 3600")
        async with service.workers():
            report = await Workflow(
                service, who, args.mode, not args.structured_plan, progress=console_progress(args.progress)
            ).run(
                chunks,
                args.kind,
                args.seconds,
            )
        emit(report)
        return 0 if report["accepted"] else 1


def main():
    args = parser().parse_args()
    try:
        return asyncio.run(execute(args))
    except (LMOError, ValidationError, ValueError, OSError) as error:
        print(str(error), file=sys.stderr)
        return 1
