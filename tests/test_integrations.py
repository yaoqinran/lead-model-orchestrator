import asyncio
import json
import time
from types import SimpleNamespace

import httpx
import pytest
from conftest import json_reply, mocked_gateway
from starlette.testclient import TestClient
from test_tasks import task

from lmo import cli
from lmo.bench import benchmark, comparison_table
from lmo.harness import sync_codex, sync_mcp_config
from lmo.mcp_server import build_app
from lmo.orchestrator.contracts import LMOError
from lmo.orchestrator.service import Service
from lmo.orchestrator.workflow import Workflow
from lmo.providers.openai import Gateway


def test_codex_preview_apply_restore(settings, tmp_path):
    path = tmp_path / ".codex/config.toml"
    path.parent.mkdir()
    before = '# keep this comment\n[mcp_servers.other]\nurl = "https://example.invalid"\n'
    path.write_text(before, encoding="utf-8")
    me = settings.principals[0]
    assert "mcp_servers.lmo" in sync_codex(tmp_path, settings, me, "preview")
    assert path.read_text() == before
    sync_codex(tmp_path, settings, me, "apply")
    assert "mcp_servers.lmo" in path.read_text()
    with path.open("a", encoding="utf-8") as target:
        target.write("\n[mcp_servers.new]\nurl = 'https://example.invalid'\n")
    sync_codex(tmp_path, settings, me, "restore")
    assert "mcp_servers.lmo" not in path.read_text() and "mcp_servers.new" in path.read_text()
    assert "# keep this comment" in path.read_text()


@pytest.mark.parametrize(("name", "relative", "url_field"), [
    ("claude-code", ".mcp.json", "url"),
    ("gemini-cli", ".gemini/settings.json", "httpUrl"),
])
def test_json_client_mcp_config(settings, tmp_path, name, relative, url_field):
    path = tmp_path / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    before = {"mcpServers": {"other": {"headers": {"Authorization": "local-fixture-value"}}}}
    path.write_text(json.dumps(before), encoding="utf-8")
    me = settings.principals[0]
    preview = sync_mcp_config(tmp_path, settings, me, name, "preview")
    assert "local-fixture-value" not in preview
    assert json.loads(path.read_text(encoding="utf-8")) == before
    sync_mcp_config(tmp_path, settings, me, name, "apply")
    doc = json.loads(path.read_text(encoding="utf-8"))
    entry = doc["mcpServers"]["lmo"]
    assert entry[url_field] == f"http://127.0.0.1:{settings.port}/mcp"
    assert entry["headers"]["Authorization"] == "Bearer ${" + me.token_env + "}"
    assert entry.get("type") == ("http" if name == "claude-code" else None)
    backup = path.with_name(path.name + ".lmo-backup.json")
    assert "local-fixture-value" not in backup.read_text(encoding="utf-8")
    assert "already matches" in sync_mcp_config(tmp_path, settings, me, name, "apply")
    doc["theme"] = "custom"
    entry[url_field] = "http://127.0.0.1:9999/mcp"
    path.write_text(json.dumps(doc), encoding="utf-8")
    with pytest.raises(LMOError, match="changed after apply"):
        sync_mcp_config(tmp_path, settings, me, name, "restore")
    entry[url_field] = f"http://127.0.0.1:{settings.port}/mcp"
    path.write_text(json.dumps(doc), encoding="utf-8")
    sync_mcp_config(tmp_path, settings, me, name, "restore")
    assert json.loads(path.read_text(encoding="utf-8")) == before | {"theme": "custom"}
    assert not backup.exists()


def test_mcp_http_auth_and_project_scope(settings, monkeypatch):
    monkeypatch.setenv("TEST_LMO_TOKEN", "local-pilot")
    monkeypatch.setenv("TEST_LMO_OTHER_TOKEN", "local-other")
    gateway = asyncio.run(mocked_gateway(lambda request: json_reply({"quotes": ["SQLite"]})))
    service = Service(settings, gateway)
    me = settings.principals[0]
    run, (ref,) = service.store.create_run(me, ["SQLite"])
    headers = {"Accept": "application/json, text/event-stream", "Authorization": "Bearer local-pilot"}

    def rpc(client, method, params=None, auth=None):
        return client.post(
            "/mcp",
            headers=auth or headers,
            json={
                "jsonrpc": "2.0",
                "id": 1,
                "method": method,
                "params": params or {},
            },
        )

    with TestClient(build_app(service), base_url=f"http://127.0.0.1:{settings.port}") as client:
        assert rpc(client, "tools/list", auth={"Accept": "application/json"}).status_code == 401
        assert (
            rpc(client, "tools/list", auth=headers | {"Origin": "https://example.invalid"}).status_code == 403
        )
        result = rpc(client, "tools/list").json()
        assert len(result["result"]["tools"]) == 6
        send = rpc(
            client,
            "tools/call",
            {"name": "dispatch_task", "arguments": {"task": task(run, ref).model_dump(mode="json")}},
        ).json()
        assert not send["result"].get("isError"), send
        for _ in range(50):
            result = rpc(
                client, "tools/call", {"name": "get_task_result", "arguments": {"run_id": run}}
            ).json()
            if result["result"]["structuredContent"]["tasks"][0]["status"] == "succeeded":
                break
            time.sleep(0.05)
        artifact = result["result"]["structuredContent"]["tasks"][0]["artifact_refs"][0]
        params = {"name": "read_artifact", "arguments": {"run_id": run, "artifact_ref": artifact}}
        assert "SQLite" in rpc(client, "tools/call", params).json()["result"]["structuredContent"]["content"]
        assert rpc(client, "tools/call", params, headers | {"Authorization": "Bearer local-other"}).json()[
            "result"
        ]["isError"]
    asyncio.run(gateway.client.aclose())


def flow_handler(request):
    data = json.loads(request.content)
    user = json.loads(data["messages"][-1]["content"])
    if "goal" in user:
        return json_reply({"objective": "验收服务说明", "delegate": [0]})
    if "partials" in user:
        part = next(iter(user["partials"].values()))
        return json_reply({"output": part, "retry": {}})
    if user["schema"].get("quotes") is not None:
        chunk = user["inputs"][0]
        return json_reply({"quotes": [fact for fact in ("SQLite", "三次") if fact in chunk]})
    return json_reply({"summary": "服务使用 SQLite。", "key_points": ["SQLite"]})


def test_cli_workflow_and_replay(settings):
    async def go():
        async with await mocked_gateway(flow_handler) as gateway:
            service = Service(settings, gateway)
            me = settings.principals[0]
            async with service.workers():
                result = await Workflow(service, me, use_tools=False).run(["记录用 SQLite"], "extract", 10)
            assert result["accepted"] and result["output"]["quotes"] == ["SQLite"]
            assert len(result["metering"]["secondary"]) == 1
            manifest = settings.database.parent / "replay.json"
            (manifest.parent / "example.md").write_text("记录用 SQLite", encoding="utf-8")
            manifest.write_text(
                json.dumps(
                    {
                        "cases": [
                            {"id": "A", "input": "example.md", "kind": "summary", "required": ["SQLite"]},
                            {"id": "B", "input": "example.md", "kind": "summary", "required": ["Redis"]},
                        ]
                    }
                ),
                encoding="utf-8",
            )
            args = SimpleNamespace(
                manifest=manifest,
                modes=["primary", "fixed", "dynamic"],
                repeat=1,
                warmup=0,
                concurrency=1,
                arrival_rate=None,
                seconds=10,
                structured_plan=True,
            )
            report = await benchmark(service, me, args)
            assert all(item["passed"] == 1 for item in report["stats"].values())
            assert report["stats"]["primary"]["primary_backend_queue_p95_ms"] is None
            table = comparison_table(report)
            assert "Worker attempts" in table and "fixed" in table and "1/2" in table
            assert "fixed / B (1): missing required: Redis" in table

    asyncio.run(go())


def test_cli_live_progress_keeps_final_json_on_stdout(settings, tmp_path, monkeypatch, capsys):
    source = tmp_path / "sample.md"
    source.write_text("SQLite " + "x" * 185 + "\nSQLite " + "y" * 20, encoding="utf-8")
    args = cli.parser().parse_args(
        ["run", str(source), "--kind", "extract", "--chunk-chars", "200", "--progress", "--structured-plan"]
    )

    async def gateway_handler(request):
        data = json.loads(request.content)
        user = json.loads(data["messages"][-1]["content"])
        if data["model"] == settings.primary.model and "schema" in user:
            await asyncio.sleep(0.6)
        return flow_handler(request)

    async def go():
        gateway = await mocked_gateway(gateway_handler)
        monkeypatch.setattr(cli, "Gateway", lambda: gateway)
        monkeypatch.setattr(cli, "load_settings", lambda _: settings)
        return await cli.execute(args)

    assert asyncio.run(go()) == 0
    result = capsys.readouterr()
    report = json.loads(result.out)
    assert report["accepted"] and report["metering"]["secondary"]
    assert "作业 " + report["run_id"] in result.err
    assert "part-0 排队中" in result.err and f"part-0 已通过校验 · {settings.workers[0].model}" in result.err
    assert f"part-1 由 {settings.primary.model} 直接执行" in result.err
    assert result.err.index("part-0 已通过校验") < result.err.index("part-1 已通过主模型结果校验")
    assert "正在终审" in result.err and "验收通过" in result.err
    assert cli.console_progress(False) is None


def test_real_gateway_adapter_never_substitutes_mock(settings):
    async def go():
        from lmo.providers.openai import ProviderError

        async with Gateway() as gateway:
            await gateway.client.aclose()
            gateway.client = httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(401)))
            import pytest

            with pytest.raises(ProviderError, match="HTTP 401"):
                await gateway.chat(settings.primary, [{"role": "user", "content": "ping"}], 64)

    asyncio.run(go())
