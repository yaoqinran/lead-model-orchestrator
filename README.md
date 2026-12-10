# LMO

LMO 在 Windows 本机运行，使用 DeepSeek 规划和终审，把独立、可校验的子任务交给 Qwen。独立 CLI 与 Codex、Claude Code、Gemini CLI 的 MCP 接入使用同一套任务契约与 SQLite 状态。

LMO is a DeepSeek Harness plugin for lead-worker model collaboration, source evidence extraction, isolated code patches, and live model activity. It also includes a standalone Python CLI and MCP server. Licensed under [MIT](LICENSE).

## 插件下载与公开安装

已验证版本为 **LMO 1.3.13 / DSH 0.2.2-rc.5 / Windows 桌面端**。其他 DSH 版本尚未验证，兼容范围保留为已测试版本。

推荐从 [Release](https://github.com/yaoqinran/lead-model-orchestrator/releases/tag/v1.3.13) 下载 `dsh-lmo-1.3.13.tgz`，在 DSH「插件 → 添加插件」中选择安装包并立即启用。无需 Python，也无需本地编译；校验值见同页 `SHA256SUMS-1.3.13.txt`。

安装本地下载的包也可使用 CLI：

```powershell
dsh plugin --profile desktop add ./dsh-lmo-1.3.13.tgz
```

社区目录还可通过 GitHub 安装当前默认分支。下面的路径由根目录 `package.json` 提供，源码构建要求 Node.js 24：

```powershell
dsh plugin --profile desktop add github:yaoqinran/lead-model-orchestrator
```

GitHub 安装通过 `prepare` 构建入口。pnpm 若要求批准构建，请先审查源码，按 DSH 显示的准确包键配置 `allowBuilds`，再重试。需要固定源码时使用 `github:yaoqinran/lead-model-orchestrator#<commit-sha>`；`v1.3.13` 标签早于根目录安装入口，安装该冻结版本请使用 Release 附件。

当前包名 `@local/dsh-lmo` 只用于 DSH 包解析，未发布到 npm。插件入口仍在 `plugins/dsh-lmo`；Python CLI / MCP 的搭建方法见下文。

插件可以读取当前授权范围内的源码，并把任务材料发送到用户配置的模型 API；代码补丁经主模型审查后按当前会话权限应用。仅预览时禁止应用与回退写入。API 凭据由 Harness 凭据服务保存。evidence 锚点通过校验不代表语义已验证，交付仍需复核。

本仓库已冻结功能优化。小样本验证不能证明多模型性能收益，并发、P95 和吞吐量尚未验收，详见 [优化记录](OPTIMIZATION.md)。

## DeepSeek Harness 桌面端

要在日常对话中使用 LMO，请安装 [Harness 插件](plugins/dsh-lmo/README.md)。在「设置 → 模型 → LMO」配置主、次模型，在聊天框下方选择 **LMO-1.3**。次模型实际执行的任务会显示在同一轮的「LMO · 次模型活动」中。插件适配 Harness `0.2.2-rc.5` 和 OpenAI Chat Completions。

## 本机搭建

在项目根目录用 PowerShell 执行。需要 64 位 Python 3.12 和 uv。

```powershell
uv sync --locked --python 3.12
Copy-Item config/gateway.example.yaml config/gateway.local.yaml
```

在 `config/gateway.local.yaml` 填写实际的 Chat Completions 网关地址、模型 ID、上下文和并发限制。地址填写到网关的 API 前缀，例如 `https://gateway.example.invalid/v1`。通过本机环境变量提供配置中引用的 `LMO_MODEL_API_KEY`。多项目配置使用不同的 MCP 令牌，任务和产物的访问范围由令牌对应的租户和项目确定。

已有 DeepSeek Harness 凭据时，可在本机网关配置中为相应模型显式设置 `credential_file`，并让 `token_env` 与其凭据条目的名称一致。环境变量优先，文件仅在没有相应环境变量时读取，密钥不用复制到项目配置。

```powershell
uv run --locked lmo doctor
uv run --locked lmo run bench/sample.md --kind summary
uv run --locked lmo run bench/sample.md --kind extract --chunk-chars 230
```

`doctor` 发少量请求，分别检查模型列表、实际生成、DeepSeek 流式输出和工具结果回传。GPU 共用情况由推理服务侧确认。DeepSeek 网关不提供原生函数调用时，可以加 `--structured-plan` 明确使用结构化方案。输出的 `accepted` 代表流程验收状态，`missing` 给出未完成的部分。未知用量保留为 `null`。

对于网关已验证支持这些选项的 Qwen 实例，可以在本机配置使用 `enable_thinking: false` 和 `json_mode: true`，让短结构化任务直接输出 JSON。选项按实例配置。

## 现场验证

已完成本机配置后，使用下列命令观察一次真实委派。交互终端默认显示进度，`--progress` 可以显式开启。

```powershell
uv run --locked lmo run bench/sample.md --kind extract --chunk-chars 230 --mode fixed --progress
```

终端会显示作业 ID、规划、直接执行、委派排队和实际模型、校验、重试或接管，以及 DeepSeek 终审。短任务可能由主模型直接完成，此时进度会显示计划委派 0 段。看到次模型对应的任务通过校验，并且末尾 JSON 的 `accepted` 为 `true`、`metering.secondary` 有实际调用记录，就验证了协作链路。另一窗口可用 `uv run --locked lmo status <run_id>` 复查已入队任务的状态。进度走 stderr，最终 JSON 走 stdout。用 `--no-progress` 关闭实时日志。

用同一批样本对比 DeepSeek 单独执行和固定委派。表中的 P95 和每份交付的 DeepSeek Token 只统计通过的交付，失败样例会列出原因。完整结果可在 `--report` 指定的 JSON 中查看。

```powershell
uv run --locked lmo bench bench/pilot.json --modes primary fixed --repeat 1 --warmup 0 --table --report .lmo/compare.json
```

这组少量样本适合验证流程。性能比较需要扩大样本，并复现实际任务长度和到达率。

## MCP 客户端接入

为本机服务生成随机令牌。用从同一个 PowerShell 会话启动的 Codex CLI 继承该令牌，或通过你的本机环境变量管理方式向 Codex 提供同一令牌。

```powershell
$env:LMO_MCP_TOKEN = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
$env:NO_PROXY = (@($env:NO_PROXY, '127.0.0.1', 'localhost') | Where-Object { $_ }) -join ','
.\scripts\sync-codex.ps1 preview
.\scripts\sync-codex.ps1 apply
uv run --locked lmo prepare bench/sample.md --chunk-chars 230
uv run --locked lmo serve
```

也可以用统一命令配置项目级 MCP。以下示例中的客户端可换成 `codex` 或 `gemini-cli`。

```powershell
uv run --locked lmo --config config/gateway.local.yaml mcp-config claude-code preview --project .
uv run --locked lmo --config config/gateway.local.yaml mcp-config claude-code apply --project .
uv run --locked lmo --config config/gateway.local.yaml mcp-config claude-code restore --project .
```

| 客户端 | 项目配置 | 检查连接 |
|---|---|---|
| Codex | `.codex/config.toml`，并安装 `master-orchestrator` Skill | `codex mcp list` |
| Claude Code | `.mcp.json` | `claude mcp list` |
| Gemini CLI | `.gemini/settings.json` | `gemini mcp list` |

从能读取同一令牌环境变量的终端打开客户端，并在项目中按提示批准该 MCP。配置文件引用环境变量，应用和恢复保留其他服务器条目。MCP 绑定 `127.0.0.1`。提供 `prepare` 返回的作业 ID 和输入引用，让客户端先查容量，再派发任务并核对结果。Codex 可通过 `master-orchestrator` Skill 执行这套流程。对话模型由各客户端的模型设置决定。

使用带会话界面的 MCP 客户端时，可以要求它「在派发后和状态变化时简报子任务 ID、状态和实际模型，最后汇报终审结果」。工具卡片和中间消息的显示方式由客户端决定。

## 任务契约与运行中断

`TaskSpec` 和 `TaskResult` 的 `schema_version` 均为 `1`。截止时间提交为带时区的 RFC 3339 时间。先运行 `prepare` 获得输入引用。批次只接收同一作业内已就绪的任务，依赖任务需要已有已发布的产物。提交返回句柄，轮询 `get_task_result` 获取状态和版本，用 `read_artifact` 的 `next_offset` 分页阅读。对失败或已成功但需要调整的结果，用最新版本和具体反馈调用 `retry_task`。

任务首次尝试和重试总共最多三次。对超时或失联的请求，SQLite 保留在途容量直到配置的等待上界。将 `uncertain_seconds` 设为足以覆盖网关请求在本地中断后仍可能运行的时间，真实上界由网关运营方确认。重启使用同一数据库，过期租约的结果不能覆盖新尝试。健康检查可通过 `get_pool_status`，作业状态可通过 `lmo status <run_id>` 查看。

## 测试和回放

```powershell
uv run --locked ruff check
uv run --locked pytest -q
uv run --locked lmo bench-model qwen bench/sample.md --concurrency 2 --requests 12
uv run --locked lmo bench bench/pilot.json --concurrency 2 --repeat 3 --report .lmo/pilot.json
uv run --locked lmo bench bench/pilot.json --arrival-rate 0.5 --repeat 3 --modes primary fixed dynamic
```

`primary`、`fixed`、`dynamic` 分别对应 DeepSeek 单独执行、固定委派和负载感知分流。先用 `shadow` 查看额外委派建议，再通过本机配置或 `--mode dynamic` 对少量作业启用。修改为 `fixed` 或 `primary` 即可切回。控制器优先使用同次调用可关联的两段排队时间。如果网关不返回请求级 `queue_time_ms`，控制器和回放报告会把本机等待明确标为代理指标。

试点使用同一到达序列、固定模型配置和脱敏工作负载。先单独测两套模型的 1、2、4、8、16 并发及开放到达率拐点，从稳定档确定 `queue_target_ms`。真实试点按档预热并做三次稳态复测，核对人工盲评、有效交付吞吐、p95/p99、超时、实际用量以及共享 GPU 时的共置影响。仓库样本用于冒烟和自动验收，真实性能结论以实测报告为准。
