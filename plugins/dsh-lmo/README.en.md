# LMO plugin for DeepSeek Harness

[简体中文](README.md) | [English](README.en.md)

Select **LMO-1.3** in the Harness model selector to keep native streaming with a lead model. The lead can delegate independent tasks to worker models, read and review their results, and complete the delivery. The plugin targets Windows desktop `0.2.2-rc.5` and uses OpenAI Chat Completions.

## Installation and setup

1. Download `dsh-lmo-1.3.13.tgz` from the [LMO 1.3.13 Release](https://github.com/yaoqinran/lead-model-orchestrator/releases/tag/v1.3.13). Copy it to your intranet computer for offline use. In Harness, open Plugins → Add plugin, enter the archive's full path, and install it. Enable it immediately to use it in the current window. After updating an installed plugin through the CLI, refresh the desktop Plugins page and confirm the running version in its details.
2. Open Settings → Models → LMO (模型协作). To reuse an existing `local-model` provider, select it under the existing-provider import option and import its models. This reuses its Chat Completions URL, model catalog, and Harness credentials. Import again if its URL or catalog changes. You can also add APIs manually: enter the URL including its `/v1` or equivalent prefix and API key, then fetch models or enter their IDs. One configuration can include multiple APIs.
3. Select exactly one lead model and at least one worker. Example intranet IDs are `DeepSeek-V4.1-Flash` for the lead and `qwen38-fp8` for the worker. Start with worker concurrency 2. Choose Test and save: the lead performs a streaming tool round trip, and workers perform a generation check. The Harness credential service stores keys.
4. Open a new conversation and select **LMO-1.3** below the input. Select another model to leave LMO routing for that turn. Disable or uninstall LMO on the Plugins page to stop the plugin.

Installing the plugin does not require Python. Maintainers need Node.js 24 and npm. Run the following commands from the plugin directory. Archives are written to the repository's `.lmo` directory. The runtime package has no third-party npm dependencies.

Archive names include the full version; the model selector shows the major and minor version. Breaking changes increment the major version, larger features and optimizations increment the minor version, and routine iterations increment the patch version.

```powershell
npm ci
npm test
npm run package
```

See the [repository English README](https://github.com/yaoqinran/lead-model-orchestrator/blob/main/README.en.md) for public GitHub installation and build-approval instructions. The package is not published to npm and cannot be downloaded directly by its npm package name. Source is licensed under [MIT](https://github.com/yaoqinran/lead-model-orchestrator/blob/main/LICENSE).

## Conversation example

The reply footer shows each model's share of cumulative request duration, call count `a/b`, and average output rate. Duration runs from request dispatch to completion; concurrent requests are timed individually. `a/b` means calls to that model / total calls in the turn. Average rate divides measurable output tokens by total output duration for that model, excluding the wait before its first output. Estimates are marked `≈` when the gateway does not report output tokens; insufficient samples show `—`.

> Use the secondary model. Have it extract the two quantities from “120 units in the first batch, 80 in the second batch,” then check them and give the total.

Expand the turn's LMO worker activity panel (LMO · 次模型活动) to see tasks, actual models, status, attempts, and timing. Tasks progress through queued, running, retrying, completed, or failed. Explicit lead takeover or patch application also appears in the activity card. If Harness collapses completed steps, expand the completed steps and tool calls. The lead may answer short questions directly. To force lead-only handling, write “primary model only.” Stopping the turn cancels queued tasks and signals in-flight calls to stop.

An output-ready status means the worker returned a complete draft. Correctness depends on lead review and actual tests. For code tasks, list every source or test file, including new files, such as `lmo-collab-test/intervals.py` and `lmo-collab-test/test_intervals.py`.

Lead streaming requests can run for up to 15 minutes while data keeps arriving. A 120-second idle period triggers a timeout. Before body text or tool calls begin, Harness can retry transient disconnects, timeouts, or gateway errors such as 502 up to twice. Received reasoning remains in the failed attempt. Interruptions after body text or tool calls begin expose the underlying error type. Stopping the turn interrupts pending retries.

The lead output-token limit defaults to 16,384 and can be set from 1,024 to 32,768, subject to Harness request and model context limits. Reasoning and body text share this budget. Use the same limit in both modes when comparing performance, and record actual usage.

Workers refresh their idle timer when streaming content arrives or file operations finish. Activity cards show recent progress. A 120-second stall triggers a retry, with at most three attempts sharing one deadline. Analysis tasks have a five-minute total limit. Code tasks default to 15 minutes, configurable from 3 to 60 minutes. Time starts at enqueue, including waiting and retries. Dispatch or collection can wait synchronously for up to 60 seconds; unfinished tasks continue and can be collected by handle.

With `dsh-cost-meter` enabled, LMO exposes pricing information for the actual lead-model ID. Each worker request also submits actual usage to the same session's live ledger, and the activity card shows worker tokens. The cost plugin's current-turn cost is reconstructed from session messages; worker costs are available in the live ledger. If intranet models have no matching prices, configure their actual provider/model rates in the cost plugin. Displayed amounts follow that plugin's estimation rules; gateway bills and wallet balances are updated through their respective account services.

## Automatic routing for routine tasks

For multi-module reports, the plugin checks whether integration plans include observations and pass/fail conditions required by the source. Missing items can trigger one worker request of up to 15 seconds. Valid existing sections are retained, and any remaining gaps are listed at the end.

Expand the local acceptance check below the reply to inspect matched text and strong claims that need checking against the source. Hints and matching records are generated locally; strong-claim hints do not trigger model completion requests.

Acceptance records distinguish omissions from incorrect criteria and preserve nested observations and pass/fail conditions under headings. If the source requires strictly increasing values but the report adds consecutive numbering, a local correction states the replacement criterion.

Automatic routing is enabled by default and can be disabled under Settings → Models → LMO. Upgrades preserve an explicit disabled choice. Use a clear transformation instruction and delimiter, for example “Extract the names into one line: Zhang Lin (purchasing), Wang Ming (acceptance).” Include the material in the same message. Attachments, requests depending on history or tools, complex reasoning, and code changes stay with the lead.

An available worker can stream a direct answer. Direct answers and other worker tasks share the concurrency limit. The lead answers when no route is available. Rate limits, timeouts, and similar failures can fall back to the lead before body output begins. Interruptions after output begins retain the text already produced.

After each turn, the reply shows the model ID reported by the gateway, or the requested model if the gateway omits it. Route switches include a reason. The activity panel continues to list models involved in subtasks. Model IDs and stage timing are stored under `turns` in LMO's local state directory, without request or answer bodies.

During streaming, the current model appears beside the model selector and the live output rate appears below the input. Rates estimated from received text are marked `≈` when token counts are unavailable. After completion, model shares use cumulative request durations, with calls shown separately as `a/b`. Both include dispatched retries, failures, and auxiliary calls. Cache-hit information uses gateway counters; absent counters are shown as unreported.

## Source evidence extraction

Workers are one-shot model calls without tools, so the plugin reads files for them. When the lead dispatches `kind: "evidence"`, it supplies the project and file list. The plugin numbers source lines and sends them to the worker, which returns only `{"facts":[{"path","line","symbol","fact"}]}`.

The plugin checks each anchor: the path must belong to the batch, the line must exist, and `symbol` must occur within three lines of the stated line. Failed entries are discarded and counted rather than passed to the lead as checked facts. Limits are 12 files, 60 KB per file, 180 KB per batch, and 40 facts per batch. Over-limit files appear in `truncated` or `skipped` instead of being silently truncated.

The lead receives anchors, original excerpts, and file hashes, and reads more only when context is missing or contradictory. `verification` distinguishes `anchors: checked` from `meaning: unverified`, both for the result and individual facts. Anchor checks cannot prove semantic correctness. The final execution record should disclose that the plugin has not independently verified meaning and state which excerpts or tests the lead actually reviewed.

For known file lists, evidence already checks directories and files and returns read diagnostics; repeated directory listing is unnecessary. If the user explicitly asks for an existence check first, call `lmo_inspect_source` once with an absolute root and relative paths. For fixed snapshots, omit paths to discover files from a `SOURCE-SNAPSHOT.json` path-to-SHA-256 map. This tool reads only metadata and the manifest: it does not read source bodies, call models, or verify manifest hashes. Without a manifest, provide paths. Session permissions and workspace path restrictions still apply.

```text
Use the secondary model. First dispatch one evidence task to identify the file containing lmo_rollback_patch and the tests covering it, then propose a change.
```

Comparison samples are in [bench/evidence-samples.json](https://github.com/yaoqinran/lead-model-orchestrator/blob/main/plugins/dsh-lmo/bench/evidence-samples.json).

## Multi-module report collaboration

With automatic routing enabled, put independent source sections under headings such as “Module A” and “Module B” in one plain-text message and request a cross-module report. A worker extracts all sections in one call. The plugin checks that citations belong to their corresponding source sections, then gives the valid extraction and full source to the lead for review and drafting. If no worker slot is available, no valid extraction arrives within 25 seconds, or required fields are missing, the lead writes directly from the source.

For reports that start with the lead, background extraction may begin if no substantive body text appears after 20 seconds. It shares worker concurrency and cooldown limits, with at most one such auxiliary task across the plugin at a time. If valid extraction arrives before substantive output, the plugin cancels the first request and restarts the lead once with the evidence. If the lead produces substantive text first, it continues and the auxiliary task is cancelled. The input area shows actual progress.

Retryable errors before body text reuse the original report requirements and checked extraction. A lead request waits at most 60 seconds; the report path shares a 90-second body-wait budget starting at extraction or lead launch. If the lead times out, an available worker can take over with the source and checked extraction. A fallback still producing text at 30 seconds may continue to 45 seconds, with completion requests sharing that budget. After interruption, identifiable completed sections are preserved. If no section is deliverable, the original material and remaining work are shown. Fallback reports are marked as not reviewed by the lead.

## Adaptive scheduling

Adaptive scheduling is enabled by default under Settings → Models → LMO. The worker concurrency limit sets the ceiling. The lead can dispatch independent tasks together and wait for up to 60 seconds if its next action needs the results. Otherwise it can retain handles and collect them later.

A lead 429, worker 429, or worker timeout reduces worker concurrency for the same API address. After cooldown, concurrency restarts at one and increases by one for every four successful worker attempts, up to the configured limit. After 30 minutes without observations, the configured limit is probed again. Local worker-attempt records survive restarts. When multiple routes are available, selection first compares current load, then historical timing for similar tasks. Activity cards show initial queue time and the concurrency limit used for the attempt.

Disable adaptive scheduling to restore fixed concurrency and the existing transient-failure cooldown behavior for comparison. Batched dispatch and waiting remain available.

## Code changes and rollback

Select a project directory in Harness and request a change. After reviewing a worker's isolated patch, the lead can apply it when current session permissions allow writes. No extra authorization phrase is needed. To inspect differences only, say “preview only.”

```text
Use the secondary model. Delegate cleanup of the repeated logic in example.py.
Modify only example.py. Review the patch, apply it, then run existing checks.
```

Workers edit the specified UTF-8 files in an isolated temporary directory. Git projects use HEAD by default. To include uncommitted files, add this exact marker on its own line: `带入未提交文件：example.py,tests/test_example.py`. For ordinary directories, current file contents form the baseline; Git initialization is unnecessary. Application checks for changes to the baseline and actual files, preserving the Git index.

Before writing, LMO saves original file contents and the new-file list in the Harness profile's local state directory and returns a rollback ID. In the same workspace, select LMO and ask to roll back its last patch, for example `回退上一次 LMO 补丁`, or specify the rollback ID. Rollback restores original files and removes files created by that patch. Persistent snapshots allow rollback after restart. If files have subsequently changed, LMO reports conflicts and preserves current contents. Read-only sessions can preview patches.

## Intranet comparison testing

Use the same machine, model gateway, arrival rate, and sanitized tasks for the ordinary lead model and LMO. Judge deliveries against the same criteria, then record time to first token, accepted-delivery p95, accepted deliveries per minute, lead-model tokens, and 429 counts. Report shared quota or inference-resource results separately. The pilot target is at least a 20% reduction in accepted-delivery p95 or a 20% increase in accepted deliveries per minute, with the other metric maintained and all critical checks passing. A single functional conversation supports integration testing.

You can replay with Harness `0.2.2-rc.5` headless mode. Install the plugin in an independent `DSH_HOME` and prepare two local configurations, pointing `agent-default-model` to the ordinary provider's lead model and `lmo/lmo`, respectively. Use the same lead model and inference settings. Store local credentials in the test configuration's credential service and re-enable the `credentials` entry in the overlay; headless disables it by default.

```powershell
node bench/pilot.mjs <dsh-bin.js> <primary-patch.yml> <lmo-patch.yml> 1 25000 > pilot.json
```

Replay alternates mode order on the same samples and reports results, first-token latency, accepted-delivery p95, lead tokens, and Harness rate-limit events. Optionally append a custom sample JSON path using the format in `bench/samples.json`. Requests are issued serially with a minimum interval, suitable for functional checks and low-load latency. Congested throughput needs separate measurements at realistic arrival rates.

In a development checkout, a model can review concurrency settings. Replay current settings and candidate limits with the same lead, samples, repetitions, and interval. Each group needs at least 20 LMO runs with complete usage. All lead-request tokens count, including failed requests. A candidate must retain every baseline-passing sample, reduce lead tokens per accepted delivery, and maintain or improve p95 for the same accepted samples and rate-limit counts. Only then is the tuning model called. It receives aggregate metrics and may suggest a passing candidate limit or retain the current setting. Apply the suggestion in Harness LMO settings.

```powershell
# Set LMO_TUNER_BASE_URL, LMO_TUNER_MODEL, and LMO_TUNER_API_KEY locally.
node bench/recommend.mjs 2 baseline.json 1=cap-1.json 3=cap-3.json
```

### Concurrent multi-session replay

Use the Harness CLI and `@deepseek-ai/dsh-sdk-client` matching your target desktop version. Prepare SDK test configurations and credentials for the direct lead, existing LMO, and LMO with automatic routing. Each mode drives independent sessions concurrently within one Harness process. All modes share the gateway, lead model, request output limit, and arrival pattern.

```powershell
node bench/concurrent.mjs bench.local.json > concurrent-report.json
```

Set local paths in `bench.local.json`. Relative paths resolve from the command's working directory.

```json
{
  "dshBin": "C:/harness/node_modules/@deepseek-ai/dsh/lib/bin.js",
  "sdkEntry": "C:/harness/node_modules/@deepseek-ai/dsh-sdk-client/lib/index.js",
  "dshHome": "C:/bench/harness-home",
  "profile": "sdk",
  "maxTokens": 4096,
  "repeat": 8,
  "intervalMs": 250,
  "levels": [1, 2, 4, 8],
  "modes": {
    "primary": {
      "provider": "local-model",
      "model": "DeepSeek-V4.1-Flash",
      "patches": ["bench/primary.local.yml"],
      "stateDirectory": "C:/bench/lmo-primary"
    },
    "lmo": {
      "provider": "lmo",
      "model": "lmo",
      "patches": ["bench/lmo.local.yml"],
      "stateDirectory": "C:/bench/lmo-static"
    },
    "auto": {
      "provider": "lmo",
      "model": "lmo",
      "patches": ["bench/auto.local.yml"],
      "stateDirectory": "C:/bench/lmo-auto"
    }
  }
}
```

All configurations load LMO and use separate `stateDirectory` paths for comparable stage data. The direct configuration sets `observeBaseline: true`, and the SDK selects the existing lead provider directly. The other two use the same LMO model configuration with `pool.autoRoute: false` and `pool.autoRoute: true`. Credentials continue to come from the Harness credential service or environment variables. Omit `sdkEntry` if the SDK resolves from the CLI installation.

Reports show first response, accepted deliveries, and throughput for routine, reasoning, and delegatable tasks. Stages include initial worker queue time, execution, batch wall time, and lead time after collection. Multi-module reports also include checked acceptance-item coverage, completion-request count, and local-check P95. Absent stages have empty metrics. A second argument replaces the default sample set; see [concurrent-samples.json](https://github.com/yaoqinran/lead-model-orchestrator/blob/main/plugins/dsh-lmo/bench/concurrent-samples.json) for fields. Built-in samples support integration; intranet pilots should use representative sanitized tasks, adjust arrival intervals, and repeat at the same load.

## Evidence source roots and diagnostics

Evidence dispatch accepts an absolute `root`, with `paths` relative to it. Omitting it uses the session workspace. Running `cd` in a terminal does not change the task root. Explicit roots still require session read permission.

Collected results include `requestedRoot`, `resolvedRoot`, and `issues`. Each issue contains a path and reason, distinguishing NOT_FOUND, ACCESS_DENIED, LINK_OR_PATH_ESCAPE, INVALID_UTF8, BINARY_FILE, FILE_TOO_LARGE, READ_BUDGET_EXCEEDED, and MATERIAL_BUDGET_EXCEEDED. An unavailable root fails as LMO_EVIDENCE_ROOT_UNAVAILABLE while preserving diagnostics such as ROOT_NOT_FOUND in `output`. If no file can be read, the task fails as LMO_EVIDENCE_EMPTY and retains per-file reasons in `output`.

## Recovering interrupted answers after collection

After tool results are collected, a transport interruption or timeout can trigger one lead continuation if body text has already been emitted and the current request has no tool calls. The continuation carries existing tool results and text with tool calls disabled. User cancellation does not trigger continuation. A second failure reports the interruption. The continuation is recorded as `final-resume` and metered separately from the original failed request. `failureDetail` distinguishes STREAM_READ_FAILED from STREAM_ENDED_WITHOUT_TERMINAL.
