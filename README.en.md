# LMO

[简体中文](README.md) | [English](README.en.md)

LMO runs locally on Windows. DeepSeek plans and reviews the final result, while Qwen handles independent subtasks that can be checked. The standalone CLI and MCP integrations for Codex, Claude Code, and Gemini CLI share the same task contracts and SQLite state.

LMO provides a DeepSeek Harness plugin for lead-worker model collaboration, source evidence extraction, isolated code patches, and live model activity. It also includes a standalone Python CLI and MCP server. Licensed under [MIT](LICENSE).

## Download and install the plugin

The verified combination is **LMO 1.3.13 / DSH 0.2.2-rc.5 / Windows desktop**. Other DSH versions have not been verified; the compatibility declaration remains limited to the tested version.

Download `dsh-lmo-1.3.13.tgz` from the [Release](https://github.com/yaoqinran/lead-model-orchestrator/releases/tag/v1.3.13), install it through the DSH Plugins page, and enable it immediately. Python and local compilation are not required. Checksums are available in `SHA256SUMS-1.3.13.txt` on the same release page.

You can also install a downloaded archive with the CLI:

```powershell
dsh plugin --profile desktop add ./dsh-lmo-1.3.13.tgz
```

Community directories can install the current default branch from GitHub. The root `package.json` provides this installation entry point. Building from source requires Node.js 24:

```powershell
dsh plugin --profile desktop add github:yaoqinran/lead-model-orchestrator
```

GitHub installations build the entry points through `prepare`. If pnpm requests build approval, review the source, add the exact package key printed by DSH to `allowBuilds`, and retry. To pin source, use `github:yaoqinran/lead-model-orchestrator#<commit-sha>`. The `v1.3.13` tag predates the root installation entry point; install that frozen version from its Release attachment.

The package name `@local/dsh-lmo` is used for DSH package resolution and has not been published to npm. Plugin source remains under `plugins/dsh-lmo`. See below for Python CLI and MCP setup.

The plugin can read source within the current authorized scope and send task material to the model APIs you configure. Code patches are reviewed by the lead model and applied according to session permissions. Preview-only requests block both apply and rollback writes. API credentials are stored by the Harness credential service. Checked evidence anchors do not establish semantic correctness; results still need review.

Feature optimization is currently frozen. Small-sample validation does not establish a multi-model performance benefit; concurrency, P95, and throughput have not passed acceptance testing. See the [optimization record (Chinese)](OPTIMIZATION.md).

## DeepSeek Harness desktop

For everyday conversations, install the [Harness plugin](plugins/dsh-lmo/README.en.md). Configure lead and worker models under Settings → Models → LMO, then select **LMO-1.3** below the chat input. Actual worker tasks appear in the same turn's LMO activity panel. The plugin targets Harness `0.2.2-rc.5` and OpenAI Chat Completions.

## Local setup

Run these commands in PowerShell from the repository root. Requires 64-bit Python 3.12 and uv.

```powershell
uv sync --locked --python 3.12
Copy-Item config/gateway.example.yaml config/gateway.local.yaml
```

Set your Chat Completions gateway URL, model IDs, context limits, and concurrency limits in `config/gateway.local.yaml`. Include the gateway's API prefix, for example `https://gateway.example.invalid/v1`. Provide the referenced `LMO_MODEL_API_KEY` through a local environment variable. Multi-project configurations use separate MCP tokens; each token's tenant and project determine access to tasks and artifacts.

To reuse existing DeepSeek Harness credentials, explicitly configure `credential_file` for the relevant model and set `token_env` to its credential entry name. Environment variables take precedence. The file is read only when the corresponding variable is absent, so you do not need to copy keys into project configuration.

```powershell
uv run --locked lmo doctor
uv run --locked lmo run bench/sample.md --kind summary
uv run --locked lmo run bench/sample.md --kind extract --chunk-chars 230
```

`doctor` sends a few requests to check the model catalog, actual generation, DeepSeek streaming, and tool-result round trips. Confirm GPU sharing with the inference service operator. If your DeepSeek gateway does not support native function calling, add `--structured-plan` to select structured planning. `accepted` indicates workflow acceptance, and `missing` lists incomplete parts. Unknown usage remains `null`.

For Qwen instances whose gateways support these options, set `enable_thinking: false` and `json_mode: true` locally to produce JSON directly for short structured tasks. Configure these per instance.

## Verify live delegation

After local setup, run the following command to observe real delegation. Progress is enabled by default in interactive terminals; `--progress` enables it explicitly.

```powershell
uv run --locked lmo run bench/sample.md --kind extract --chunk-chars 230 --mode fixed --progress
```

The terminal reports the run ID, planning, direct execution, queued delegation and actual model, validation, retries or takeover, and DeepSeek final review. Short tasks may be handled directly by the lead model, with zero delegated chunks. To verify collaboration, check that the worker task passes validation, the final JSON has `accepted: true`, and `metering.secondary` contains actual calls. In another terminal, use `uv run --locked lmo status <run_id>` to inspect queued tasks. Progress goes to stderr; final JSON goes to stdout. Use `--no-progress` to disable live logs.

Compare DeepSeek alone with fixed delegation on the same samples. The table's P95 and DeepSeek tokens per delivery include only accepted deliveries; failures include reasons. Full results are written to the JSON path passed to `--report`.

```powershell
uv run --locked lmo bench bench/pilot.json --modes primary fixed --repeat 1 --warmup 0 --table --report .lmo/compare.json
```

These few samples validate the workflow. Performance comparisons require more samples and representative task lengths and arrival rates.

## Connect MCP clients

Generate a random token for the local service. Start Codex CLI from the same PowerShell session to inherit it, or provide the same token through your environment-variable configuration.

```powershell
$env:LMO_MCP_TOKEN = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
$env:NO_PROXY = (@($env:NO_PROXY, '127.0.0.1', 'localhost') | Where-Object { $_ }) -join ','
.\scripts\sync-codex.ps1 preview
.\scripts\sync-codex.ps1 apply
uv run --locked lmo prepare bench/sample.md --chunk-chars 230
uv run --locked lmo serve
```

Alternatively, use the unified command for project-level MCP configuration. Replace `claude-code` with `codex` or `gemini-cli` as needed.

```powershell
uv run --locked lmo --config config/gateway.local.yaml mcp-config claude-code preview --project .
uv run --locked lmo --config config/gateway.local.yaml mcp-config claude-code apply --project .
uv run --locked lmo --config config/gateway.local.yaml mcp-config claude-code restore --project .
```

| Client | Project configuration | Check connection |
|---|---|---|
| Codex | `.codex/config.toml`, plus the `master-orchestrator` skill | `codex mcp list` |
| Claude Code | `.mcp.json` | `claude mcp list` |
| Gemini CLI | `.gemini/settings.json` | `gemini mcp list` |

Launch the client from a terminal that can read the same token environment variable, and approve the project's MCP server when prompted. Configuration references the environment variable; apply and restore preserve other server entries. MCP binds to `127.0.0.1`. Give the client the run ID and input references returned by `prepare`, then have it check capacity, dispatch tasks, and validate results. Codex can follow this workflow through the `master-orchestrator` skill. Each client's model settings determine its conversation model.

In a conversational MCP client, you can ask it to report subtask IDs, status, and actual models after dispatch and whenever status changes, followed by the final review. Tool-card and intermediate-message presentation depends on the client.

## Task contracts and interrupted runs

Both `TaskSpec` and `TaskResult` use `schema_version: 1`. Submit deadlines as timezone-aware RFC 3339 timestamps. Run `prepare` first to obtain input references. Batches accept only ready tasks within one run; dependent tasks require published artifacts. Submission returns handles. Poll `get_task_result` for status and version, then paginate artifacts with `read_artifact` and `next_offset`. For failed results or successful results that need adjustment, call `retry_task` with the latest version and specific feedback.

Each task allows at most three attempts including retries. For timed-out or disconnected requests, SQLite reserves in-flight capacity until the configured waiting bound. Set `uncertain_seconds` to cover the time a gateway request may continue running after a local interruption; confirm the actual bound with the gateway operator. Restart with the same database. Results from expired leases cannot overwrite newer attempts. Check pool health with `get_pool_status` and run state with `lmo status <run_id>`.

## Tests and replay

```powershell
uv run --locked ruff check
uv run --locked pytest -q
uv run --locked lmo bench-model qwen bench/sample.md --concurrency 2 --requests 12
uv run --locked lmo bench bench/pilot.json --concurrency 2 --repeat 3 --report .lmo/pilot.json
uv run --locked lmo bench bench/pilot.json --arrival-rate 0.5 --repeat 3 --modes primary fixed dynamic
```

`primary`, `fixed`, and `dynamic` select DeepSeek alone, fixed delegation, and load-aware routing. Start with `shadow` to inspect additional delegation suggestions, then enable dynamic routing for a small set of runs through local configuration or `--mode dynamic`. Switch back with `fixed` or `primary`. The controller prefers two queue-time measurements correlated to the same request. If the gateway does not provide request-level `queue_time_ms`, the controller and replay report label local waiting time as a proxy metric.

A pilot should use the same arrival sequence, fixed model configuration, and sanitized workloads. First measure each model separately at concurrency 1, 2, 4, 8, and 16 and locate the open-arrival-rate saturation point. Derive `queue_target_ms` from stable settings. Warm up each level and repeat steady-state measurements three times. Check blinded human review, accepted-delivery throughput, p95/p99, timeouts, actual usage, and co-location effects when sharing GPUs. Repository samples support smoke tests and automated acceptance; performance conclusions require measured reports.
