# dsh-session-archive

DeepSeek Harness（DSH）的会话归档管理插件。它在 **设置 → 会话归档** 中集中管理会话：批量归档、取消归档，预览并删除会话的本机数据，以及清理缓存和整理闲置会话。

> 归档只是把会话从侧栏收起，日志仍在磁盘；删除会移除日志及其派生数据，且不可撤销。

> **0.9.0 已发布（2026-12-24，npm `latest`）**：请安装 `@aixineiar/dsh-session-archive@0.9.0`（或 `@latest`）。0.9.0 已按 **DSH 0.4.0-alpha.1** 的真实 API 完成适配，并只在 0.4.0-alpha.1 上实测；`engines.dsh` 为 `^0.4.0-alpha.1`，不再声明 0.3.x。0.9.0 通过 GitHub Actions 官方 OIDC Trusted Publisher 发布，带 npm provenance/attestations（publish run：https://github.com/Aixineiar/dsh-session-archive/actions/runs/51398239403 ；GitHub Release：https://github.com/Aixineiar/dsh-session-archive/releases/tag/v0.9.0）。0.8.2（2026-12-20 发布，面向 DSH 0.3.x）为上一发布，保留「DSH 原生 UI 组件优先」（`Button`、`SegmentedControl`、`Modal`、`Toast`、`Checkbox`、`Input`、`Tooltip`、`MenuItemButton` 与原生图标，宿主缺失时回退插件自供控件）；0.8.1 为文档修正补丁，0.8.0 为更早发布；`0.7.1`（坏包）与 `0.0.0-stage` 已 deprecated。详见 [CHANGELOG](CHANGELOG.md)。

## 功能亮点

- **批量归档与取消归档**：设置页的「全部归档」处理全部未归档会话（运行中的跳过），「全部取消归档」处理全部已归档会话，「删除全部归档」处理其中可删除的会话。工作区的右键菜单也提供「归档全部会话」。
- **会话删除**：设置页的两个分组和侧栏会话菜单都可以发起删除。删除前提供足迹预览与二次确认（预览就绪前不能确认），可导出本次删除清单；足迹与删除共用同一份服务端口径：日志代次与派生临时文件、本会话的投影缓存记录及其 `.json.bak.*` 备份、rewind 回退快照、spill 溢写、随删的子会话、工作区记账与归档条目，以及可删的活跃计划任务。仍有活动（Turn、后台 job、运行中子代理等）的会话会被拒绝，插件**不会**在删除前取消进行中的工作。无法删除的活跃计划任务会保留，本次删除标为未完成并进入自动重试，界面摘要提示仍保留的任务数。
- **级联与保护**：子代理会话随父会话级联删除；已归档的普通子会话由「同时删除已归档的子会话」控制（默认勾选；取消勾选时保留它们及其后代）。共享附件不回收，无法识别的目录项与 POSIX `session.lock` 保留。
- **维护工具**：清理遗留缓存、重建缺失的列表缓存、清理孤儿子代理会话、重试待清理删除，以及按闲置天数预览并归档会话（「整理闲置」）。保护集覆盖当前会话、运行中、等待交互、待清理等对象。
- **实时更新**：通过同源事件流同步页面状态，侧栏或其他窗口中的归档/取消归档会反映到设置页。
- **界面**：跟随宿主主题与语言；危险操作有二次确认与焦点守卫，批量动作显示进度。设置页优先使用 DSH 原生 UI 组件（`@deepseek-ai/dsh-client-ui-primitives`，在 `dsh.client.external` 声明），宿主未提供该模块时回退到插件自带的同契约控件与图标；仍不直接 `require` 客户端 store。

## 安装与启用

### 环境要求

- DeepSeek Harness：`^0.4.0-alpha.1`。本版本只在 DSH `0.4.0-alpha.1`（安装版 `@deepseek-ai/dsh@0.4.0-alpha.1`、cordis `4.2.2-alpha.3`）上实测；0.3.x 与其它未实测的 0.4.x 预发布不在验证范围内，声明区间不等于逐版本验证。按已安装升级指南核对并迁移了 `workspace` 存储域 v3（`Workspace.path` 移除 → 默认环境主目录）、`SessionPersistence` 删除接缝（旧 `delete` 移除 → `capabilities()` + `reserveDeletion()`），并核对了 `schedule` v3、projection-cache v7 与客户端使用面。
- Node.js：`>=22`（本地实测 Node 26.13.1；`.github/workflows/ci.yml` 配置了 Node 22/24/26 矩阵）。
- 需要带设置页的 DSH Web / Desktop 宿主。插件依赖 `webServer`、`workspaceRegistry`、`sessionQuery`、`sessionPersistence`、`sessions` 等宿主服务；关键接缝缺失时会记录缺失列表并拒绝挂载，不会进入半功能状态。可选的私有接缝缺失时会告警并按回退路径降级（见「已知限制」）。
- 持久层：只支持默认 JSONL 布局。官方可选 SQLite persistence 等非 JSONL 后端的删除/足迹会明确返回 `unsupported-backend`，不会误报为 0 字节或 `no-artifact`，也不会尝试删除。

### 安装

本仓库是一个 DSH 组合包（bundle），`package.json` 已声明 `dsh.bundle` 并随包提供 `cordis.patch.yml`；发布包已包含生成的 `client.js`，无需额外构建。

> **安装状态**：npm `latest` 为 `0.9.0`（2026-12-24 发布，面向 DSH 0.4.0-alpha.1，带 OIDC provenance/attestations）；`0.8.2` 为上一发布（2026-12-20 发布，仅支持 DSH 0.3.x）。使用 DSH 0.4.0-alpha.1 时请安装 `0.9.0`；`0.7.1` 与 `0.0.0-stage` 已 deprecated，不要安装。

**从 npm 安装（DSH 0.4.0-alpha.1）**：在 DSH 侧栏的 **插件（Plugins）** 页点 **添加插件（Add plugin）**，输入 `@aixineiar/dsh-session-archive@0.9.0`（或 `@latest`，当前指向 0.9.0）。0.8.2 的 `engines.dsh` 不接受 0.4.0-alpha.1，**不要**把它用于 DSH 0.4.0-alpha.1。或使用 DSH CLI（同样带版本）：

```sh
dsh plugin --profile <profile> add @aixineiar/dsh-session-archive@0.9.0
```

安装成功后插件会加入当前 profile 的 `dsh.profile.bundles`。重新加载或重启 DSH，进入 **设置 → 会话归档** 即可看到页面。

**从源码安装（开发）**：克隆本仓库后，在 **添加插件** 中选择本仓库目录，或执行 `dsh plugin --profile <profile> add <本仓库路径>`（建议先按 DSH 升级指南在临时 profile 复验；本仓库的 `test/remediation-runtime-real-host.test.js` 会自建临时 `DSH_HOME` 与临时 profile，不接触实时 profile）。源码树已包含生成的 `client.js`；改动 `src/client/*` 后先运行 `npm run build:client` 与 `npm run verify`。

## 使用方式

- 「全部 / 已归档 / 未归档」筛选会话；行内提供归档、取消归档、删除、足迹详情等操作。
- 「删除」会先展示预览：涉及哪些日志文件、投影缓存及其备份、子会话、rewind 快照、溢写文件、计划任务及无法识别的文件。仍有活动的会话会被拒绝；预览就绪后才能确认，确认后永久删除。
- 侧栏会话菜单提供「删除会话」和「打开工作区目录」；后者通过宿主官方入口打开该会话的工作区目录。
- 维护行提供「清理遗留缓存」「重建缺失列表缓存」「清理孤儿会话」「重试待清理」「整理闲置」等入口。

## 配置

通常不需要配置。插件支持两个可选配置键，可在 profile 配置层按行 id `session-archive` 覆盖 `config`：

| 键 | 默认 | 说明 |
|---|---|---|
| `allowRemotePeers` | `false` | 默认只接受回环对端的同源请求。设为 `true` **且** DSH 部署本身声明了非回环 authority（非回环 `--host` 绑定或 `--trusted-host`）时，才放宽对端限制，允许经反向代理或其它机器打开设置页；`Host` / `Origin` 匹配与写操作 token 校验仍然生效。 |
| `captureAgentHandles` | `false` | 实验性。开启后捕获插件加载后创建或恢复的会话句柄；删除已捕获且空闲的驻留会话时，先调用宿主官方 disposer 释放再删除。它会包装宿主服务，卸载时还原；安装前已存在的会话仍走强制删除与收尾扫描。 |

> **原生配置界面限制**：`Config` 是手写的 `~standard` 校验器（为了让宿主半保持零依赖，不引入 Schemastery），只在运行时校验两个布尔键。DSH 0.4.0-alpha.1 的原生 config-schema 收集器仍只识别 Schemastery schema，因此这两个键**不会**出现在原生配置 UI 或配置导出中（会显示 unsupported）；请在 profile 配置层手工 patch `session-archive` 行的 `config`。

## 隐私与数据存储

- **全部在本机**：插件不提供云同步、遥测或外部上报。设置页的请求发往 DSH 宿主自己的同源路由；路由默认只接受回环对端、同源 `Host` / `Origin`，写操作还需短期有效的路由 token。
- **读取**：DSH 的工作区注册表、会话列表与标题、会话日志和投影缓存。
- **写入**：归档集合与工作区记账交给 DSH 的存储服务；插件自己持久化的只有待清理/收尾队列（默认位于 `$DSH_HOME/session-archive/tombstones.json`）。队列写盘失败会经宿主日志告警；需要入队的删除会明确报 `queue-write-failed` 并保持日志不动，不会静默宣称成功或已排队。队列最多 200 条；已满时不会静默淘汰已有请求，新的入队请求会被明确拒绝（`queue-full` / `queue-write-failed`）。
- **删除范围**：会话日志代次与派生临时文件、本会话的投影缓存记录及其 `.json.bak.*` 备份、rewind 快照、spill 溢写、归档条目与相关记账、可删的活跃计划任务（经调度器服务）。无法删除的活跃计划任务会保留并计入失败项，本次删除标为未完成并自动重试；共享附件、无法识别的目录项和 POSIX `session.lock` 不会删除。删除不可撤销。
- **访问边界**：默认只接受来自运行 DSH 这台机器上的回环访问；如果从其他机器访问，需同时满足宿主声明的 authority 与 `allowRemotePeers: true`，否则设置页无法握手。

## 已知限制

- 删除不可撤销；仍有活动（Turn 在跑、后台 job、运行中子代理等经宿主活动瀑布报告）的会话一律拒绝，即使 `force` 也不例外。空闲但仍驻留内存的会话会立刻删除磁盘足迹并靠收尾扫描收敛后续写回，但内存中的会话对象可能要到重启 DSH 才完全消失。
- 列表只管理「工作区登记 ∪ 归档集合」中的会话；未登记的磁盘会话或仅有内存的会话只计数、不处理。
- 单实例假设：驻留判定只看本进程，同一存储同时被第二个实例打开时看不到另一实例的驻留会话。
- 附件按内容寻址共享，不随会话回收；无法识别的目录项不删除。
- `captureAgentHandles` 是实验开关（默认关闭）；其它删除仍以「强制删除 + 收尾扫描」为准。
- **只支持默认 JSONL 持久层**：官方可选 SQLite persistence 等非 JSONL 后端的删除与足迹明确返回 `unsupported-backend`，不会伪装成功或返回 0 字节；完整 SQLite 删除支持需要上游提供受支持的删除接缝。
- **持久层列表不可读时 fail-closed**：`sessionPersistence.list()` 失败时，删除（含 `force`、dryRun、级联）、足迹、待删补偿、归档工作区以及列表/缓存/残留/孤儿/闲置等入口统一返回 `{ ok: false, error: 'storage-unreadable' }`，不会把读取失败当成空快照或“没有工件”：不删日志、不改归档/工作区记账、不 detach、不写待删队列、不报完成。读取恢复后按原有判定继续（SQLite 形状快照仍为 `unsupported-backend`，JSONL 正常）。
- **宿主接缝依赖**：兼容范围下界为实测的 DSH 0.4.0-alpha.1，部分依赖不是公开扩展契约（如 `workspaceRegistry.enqueueOperation`、`sessionPersistence.findLog`、`workspaceRegistry.environments.mainDirectory`、直接 unlink/rmdir 日志、实验开关下的 `agents.create/resume` 包装）。删除优先使用 0.4.0-alpha.1 的 `sessionPersistence.capabilities()` + `reserveDeletion()` 接缝（成功回读后记 `via: 'seam'`），后端不支持、预留被拒或删除失败时回落到自建删除流水线；其余可选接缝缺失时回退到逐 id 串行、目录扫描证明缺失、会话头 `cwd` 打开目录、不可用缓存重建、不做句柄捕获，并在宿主日志告警。升级 DSH 前请先在隔离 profile 复验。
- **原生配置 UI 不展示两个配置键**：手写 `~standard` 的限制，见上文「配置」。
- **原生 UI 组件依赖**：DSH 0.4.0-alpha.1 的 `@deepseek-ai/dsh-client-ui-primitives` 是宿主内部模块，升级时可能变化。本项目按用户明确要求把它的 `Button`、`SegmentedControl`、`Modal`、`Toast`、`Checkbox`、`Input`、`Tooltip`、`MenuItemButton` 及图标作为设置页主控件，并在 `dsh.client.external` 中声明以便宿主先加载；0.4.0-alpha.1 的导出已核实存在。若宿主未提供模块或某个导出缺失，对应控件/图标独立回退到插件自带的同契约实现；升级 DSH 前请在隔离 profile 复验。
- **无完整 lint/类型检查工具链**：仓库不安装 ESLint/Prettier/TypeScript，不引入 devDependencies 或 lockfile；`scripts/check-format.mjs` 只覆盖格式、语法与 shebang/可执行位一致性，不能替代完整的 lint 或类型检查。

## 开发与发布

- `npm run verify`：`node --test`、`node scripts/build-client.mjs --check`、零依赖的 `scripts/check-format.mjs`（UTF-8 无 BOM、LF、文件末尾换行、非 Markdown 尾随空白、代码缩进空格、JSON 语法、`node --check`、shebang 与 Git 可执行位一致）。
- 本地实测环境为 Node 26.13.1；`.github/workflows/ci.yml` 配置 Node 22/24/26 矩阵，运行记录见 GitHub Actions。
- `npm run check:release`：`npm pack --ignore-scripts` 到系统临时目录并解包真实 tarball，校验文件 allowlist（不夹带 `.code-review/`、`.env*`、`tmp/`、`*.tgz`、测试等）、关键文件齐全、`package/client.js` 模块 id 等于包名且块包裹正确、CHANGELOG 最新标题与 `package.json` 版本一致；默认不写仓库、不联网、不发布。`scripts/check-*.mjs` 是仓库开发/发布门工具，不随用户 tarball 分发。
- 真实宿主 / SQLite 冒烟测试（`test/remediation-runtime-real-host.test.js`、`test/remediation-runtime-sqlite.test.js`）默认**显式 skip**：CI 不预装 DSH，不能把 skip 当通过。需 opt-in 环境 `DSH_REAL_HOST_SMOKE=1`、`DSH_REAL_NODE=<运行 DSH CLI 的 Node/Electron 可执行文件>`、`DSH_REAL_CLI=<@deepseek-ai/dsh/lib/bin.js 路径>`（测试自建临时 `DSH_HOME`，忽略继承值，绝不使用真实 profile）。真实宿主 smoke 可用 `DSH_REAL_PLUGIN=<插件目录或已打包 tarball>` 指定被测物，用于验证本地产出的 tarball；启用后针对 DSH 0.4.0-alpha.1 会跑通隔离安装、真实 JSONL Session 与真实 v3 `workspace.json` 工作区、真实 Web 认证、archive → list → unarchive → list → archiveWorkspace → openDir（环境主目录）→ footprint → delete dry-run → delete（`via: 'seam'`，工作区记账释放）。
- 测试包含 realtime 订阅上限/背压/回读预算、cache-rebuild 失败分支、标题与列表调用计数及 300 会话规模、批量归档与精确 detach 的调用计数回归；以实际 `node --test` 输出为准，不把旧计数当现行基线。
- 浏览器端覆盖率：`node --test test/remediation-client-coverage.test.js` 用 Node 内置 `NODE_V8_COVERAGE` 分别报告 Node 主机侧与 vm 内执行的 `client.js`（本机自测 85.7% 行 1798/2098、254/300 函数；数值随测试变化，不代表全仓覆盖率）；设置 `DSH_CLIENT_COVERAGE_OUT=tmp/client-coverage.md` 可另存报告。测试另含 800 会话客户端预算（首批 50 行、加载更多 100 行、详情只发 1 次 footprint/0 次 list）。
- 结构现状：服务层 `createService` 已拆为薄门面加 `lib/archive-core.js` / `archive-listing.js` / `archive-maintenance.js` / `archive-delete.js` / `archive-compensation.js` 五个模块；客户端 `ArchiveSection` 已抽出 hooks、对话框子组件与纯 helpers（约 587 行），剩余 action controllers 是已知残余债（本轮接受不强拆）。
- 发布步骤、Trusted Publishing 配置与旧版本弃用/清理记录见 [docs/RELEASING.md](docs/RELEASING.md)。**npm `latest` 为 0.9.0（2026-12-24 发布，OIDC + provenance）；0.8.2 为上一发布（2026-12-20 发布，仅支持 DSH 0.3.x）**；npm 上保留的 `0.7.1` / `0.0.0-stage` 已 deprecated（无法由当前凭据 unpublish）。

## 许可

本项目采用 MIT 许可，详见 [LICENSE](LICENSE)。

## 相关插件

同系列 DSH 插件（GitHub / Aixineiar）：

| 仓库 | 用途 |
|---|---|
| [dsh-subagent-doubao](https://github.com/Aixineiar/dsh-subagent-doubao) | 把豆包 CLI 接成常驻、双向通信的 DSH 对等代理 |
| [dsh-usage-quota](https://github.com/Aixineiar/dsh-usage-quota) | 按模型与会话统计 token 用量，按分时价格估算金额 |
| [math-lecture-panel](https://github.com/Aixineiar/math-lecture-panel) | 高数讲义阅读、题目汇总与学习记录面板 |
