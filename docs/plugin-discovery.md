# DSH 插件发现与安装

核对日期：2026-12-10。此记录用于维护公开分发信息，不代表已被任何目录正式收录。

## 规则与对应实现

| 来源 | 要求 | LMO 实现 |
|---|---|---|
| [DSH 官方 README](https://github.com/deepseek-ai/deepseek-harness#community-and-support) | 插件仓库添加 `dsh-plugin` Topic 方便发现 | 仓库 Topics 包含该项 |
| [社区目录同步程序](https://github.com/lwmxiaobei/dsh-plugins/blob/main/scripts/sync-catalog.mjs) | 根目录 `package.json` 声明 `dsh.bundle.patch`，文件存在，仓库公开且非归档、禁用或模板 | 根清单指向 `plugins/dsh-lmo/cordis.patch.yml` |
| [官方打包说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md) | 声明实际支持的 `engines.dsh`；Git 源码安装需构建导出入口 | 固定为已验证的 `0.2.2-rc.5`；根 `prepare` 构建插件 |
| 同上 | pnpm 对 Git 构建可能要求用户批准；预编译包可直接安装 | README 说明构建许可，Release 提供预编译 `.tgz` |

根目录与子目录使用相同包名 `@local/dsh-lmo`，供两种安装布局解析。此名称未发布到 npm，不应宣传为 npm 安装地址。源码、许可证及发布元数据可以更新，1.3.13 功能代码与既有 Release 附件保持冻结。

根目录安装入口在 `v1.3.13` 发布后补齐，不能用旧标签进行 Git 根目录安装；需要冻结版本时下载该 Release 插件包。固定新布局的 Git 安装应使用包含根清单的提交 SHA。

## 验证

```powershell
npm ci
npm run check:package
npm pack --dry-run
```

检查程序验证两份清单的名称、版本、许可证、兼容版本与客户端声明一致，并检查实际打包列表包含后端、前端、patch、图标、语言文件与许可证。CI 在 Windows 上执行这些检查。

本地还在独立 `DSH_HOME` 下，将根目录打包产物安装到测试 profile，并通过 `--dump-config` 确认 LMO bundle 层。该检查验证安装与配置组合，不等同于重新验证所有模型调用。

Topics 触发的是发现线索。社区目录各自按定时任务和审核规则处理，不能保证即时收录。一些自定义市场只输出已发布 npm 包；当前 GitHub 分发方式无法进入此类 npm 专用索引。不要为此冒用其他 npm 包名或扩大未测试的兼容范围。
