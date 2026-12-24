# Changelog

本文件记录 `dsh-session-archive` 的发布变更。每条修复都有回归用例；回归位于既有 `test/*.test.js` 与新增的 `test/remediation-*.test.js`（含 ST-11/13/14/15 等补充任务）。
This file records released changes. Each fix has a regression test in the existing `test/*.test.js` suite or the new `test/remediation-*.test.js` files (including follow-up tasks ST-11/13/14/15).

## 0.9.1

**发布日期 / Released:** 2026-12-24。**补丁修复：会话删除预览互撞与侧边/空白会话管理。** 0.9.1 为当前 `latest`，适配 DSH 0.4.0-alpha.1（`engines.dsh` 保持 `^0.4.0-alpha.1` 不变）。本版本由发布提交 `82eb93e`（annotated tag `v0.9.1`）通过 GitHub Actions 官方 OIDC Trusted Publisher（`release.yml`，publish run：https://github.com/Aixineiar/dsh-session-archive/actions/runs/51542879485 ，Sigstore logIndex `4575430323`）发布并带 npm provenance/attestations（npm publish attestation v0.1 与 SLSA provenance v1，`dist.attestations` 见 https://registry.npmjs.org/-/npm/v1/attestations/@aixineiar%2fdsh-session-archive@0.9.1 ）；GitHub Release `v0.9.1` 附件为从 npm `dist.tarball` 下载并核对 `dist.integrity`（`sha512-7owzJVw2IEznf2hvFSE8+CrXACQawdogPlTi0kp2KoV5futX7EQVdAPY4M96WCjn2eJr18j6ZFXutd1GSivq1w==`，sha256 `b3f2f249f3b6f467b950ab5cc055ce6da41951d49fefe028e84acb8a3f6ea648`）的同源 tarball 及 `.sha256`。

**Released:** 2026-12-24. **Patch release: session-delete preview race and side/blank Session management.** Adapted to DSH 0.4.0-alpha.1 (`engines.dsh` stays `^0.4.0-alpha.1`). Published through the official GitHub Actions OIDC Trusted Publisher (`release.yml`) with npm provenance/attestations (`dist.attestations` at https://registry.npmjs.org/-/npm/v1/attestations/@aixineiar%2fdsh-session-archive@0.9.1); the GitHub Release `v0.9.1` assets are the npm-identical tarball and its sha256.

### 修复 / Fixes

- **删除预览不再自撞 `busy`，也不再误报“没有可删除的会话”**：服务端只读预览（`dryRun: true`）不再占用也不受 `inFlight` 写锁互斥（`finally` 仅在持写锁时清除标记），避免同一会话的两路预览互相拒绝；前端 `askDelete` 改为串行执行 `cascade: true` / `false` 预览，合并两路 `failed`，如实呈现真实错误码（如 `busy`、`active` 及 detail），并在响应缺少 `planned` 或有 `deferred` 时分别如实提示，不再只读单路 `failed` 后落入硬编码的 `nothing-to-delete`。
  **Delete previews no longer collide on `busy` or misreport "nothing to delete":** server-side read-only previews (`dryRun: true`) neither take nor check the `inFlight` write lock (and `finally` only clears the mark when holding the write lock), so two previews of one Session never refuse each other. Client `askDelete` now runs the `cascade: true` / `false` previews serially, merges both `failed` lists, surfaces the real error code (`busy`, `active`, with detail), and reports a missing `planned` array or non-empty `deferred` accurately instead of reading only one `failed` list and falling back to `nothing-to-delete`.
- **列表区分侧边对话与空白会话，孤儿清理覆盖 `side` 孤儿**：列表行输出 `origin`、`blank`（按官方 `sessionListMetadata` 投影判定）与 `parentMissing`（对 `origin: 'side'` 的父会话做三重物理缺失确证），行徽标与全部 8 种语言词典新增 `侧边对话`、`侧边对话 · 父会话已删`、`空白会话` 标识。`diagnoseOrphans` / `cleanOrphans` 扩展支持 `origin: 'side'`（保留父会话三重物理确证缺失、运行中拒绝、驻留跳过安全门），并通过仅服务端内部使用的 `orphanTicket` 准入未归档的 side 孤儿（HTTP 路由不接收外部票据）。
  **Sidebar-less side/blank Sessions labelled; orphan sweep covers `side` orphans:** list rows expose `origin`, `blank` (from the official `sessionListMetadata` projection) and `parentMissing` (three-way physical-absence proof for `origin: 'side'` parents), with badges in all 8 locales for side conversations, orphaned side conversations and blank Sessions. `diagnoseOrphans` / `cleanOrphans` now include `origin: 'side'` with the same safety gates (three-way parent physical absence, running refused, resident skipped), admitted via a server-internal `orphanTicket` Set for unarchived side orphans (never accepted from HTTP callers).
- **回归验证**：新增 `test/preview-concurrency-and-side.test.js`（5 项服务端回归）并在 `test/client.test.js` 增加 3 项客户端回归；`npm run verify`（342 项测试，340 通过、2 项既有 opt-in 跳过）与 `npm run check:release` 全绿，并在运行中的真实 DSH 0.4.0-alpha.1 宿主确认并行预览不再返回 `busy`。
  **Regression verification:** added `test/preview-concurrency-and-side.test.js` (5 server regressions) and 3 client regressions in `test/client.test.js`; `npm run verify` (342 tests, 340 pass, 2 pre-existing opt-in skips) and `npm run check:release` pass, and a live DSH 0.4.0-alpha.1 host confirmed parallel previews no longer return `busy`.

## 0.9.0

**发布日期 / Released:** 2026-12-24。**适配 DSH 0.4.0-alpha.1。** 0.9.0 为当前 `latest`；0.8.2 为上一发布（面向 DSH 0.3.x，仍可用，但 DSH 0.4.0-alpha.1 需使用 0.9.0）。本版本由发布提交 `8b2d91a`（annotated tag `v0.9.0`）通过 GitHub Actions 官方 OIDC Trusted Publisher 发布（publish run：https://github.com/Aixineiar/dsh-session-archive/actions/runs/51398239403），带 npm provenance/attestations：npm publish attestation v0.1 与 SLSA provenance v1，`dist.attestations` 见 https://registry.npmjs.org/-/npm/v1/attestations/@aixineiar%2fdsh-session-archive@0.9.0 。GitHub Release `v0.9.0` 的 tarball 与 npm 发布物同源（从 npm `dist.tarball` 下载并核对 `dist.integrity` `sha512-/kejCDLOgReoPxlO8rgJnhwPYBwlQ2rlIXy8FgpcZ8jP13sqV1TgZ810YbL6k+0cMPHJQs2KKK3c0EHYslwvAw==`，sha256 `412791c01343c5c767baa82494bc394bbc1b8dd9720a3a7f9496de7f7207c4d9`）。

**Released:** 2026-12-24. **Adapted to DSH 0.4.0-alpha.1.** 0.9.0 is the current `latest`; 0.8.2 is the previous release (for DSH 0.3.x; still usable, but DSH 0.4.0-alpha.1 requires 0.9.0). This version was published from release commit `8b2d91a` (annotated tag `v0.9.0`) through GitHub Actions official OIDC Trusted Publishing (publish run: https://github.com/Aixineiar/dsh-session-archive/actions/runs/51398239403) with npm provenance/attestations: npm publish attestation v0.1 and SLSA provenance v1; `dist.attestations` at https://registry.npmjs.org/-/npm/v1/attestations/@aixineiar%2fdsh-session-archive@0.9.0. The GitHub Release `v0.9.0` tarball is the same artifact published to npm (fetched from npm `dist.tarball` and verified against `dist.integrity` `sha512-/kejCDLOgReoPxlO8rgJnhwPYBwlQ2rlIXy8FgpcZ8jP13sqV1TgZ810YbL6k+0cMPHJQs2KKK3c0EHYslwvAw==`; sha256 `412791c01343c5c767baa82494bc394bbc1b8dd9720a3a7f9496de7f7207c4d9`).

### 适配 / Compatibility

- **适配 DSH 0.4.0-alpha.1，不再声明 0.3.x**：`engines.dsh` 由 `>=0.3.0-rc.4 <0.4.0-0` 改为 `^0.4.0-alpha.1`；`@deepseek-ai/dsh`、`@deepseek-ai/dsh-session-projection-cache`、`@deepseek-ai/dsh-storage-domain` 三个 peer 同步，`@deepseek-ai/cordis` peer 更新为 `~4.2.2-alpha.3`（0.4.0-alpha.1 随包版本）。这次不是单纯放宽版本声明：按已安装升级指南 `v0.3.0-rc.4/session-persistence-deletion-members` 与 `v0.4.0-alpha.1/workspace-environment`、`workspace-identity-by-id`、`workspace-client-environments`、`cordis-associate-colon`、`cordis-event-options` 逐项核对实际源码后，确认并修复了下面两处真实破坏面。未使用被移除的 `/client/directories` 入口、`agentCarrier`、旧布尔 `ctx.on` 选项、`parentAgentOptionsForDelegation`、job `detach()` 等面；`schedule` 域 v3 与 projection-cache 域 v7 的读取面保持兼容（见下）。**0.9.0 只声明并实测 DSH `0.4.0-alpha.1`；升级宿主前仍需在隔离 profile 复验。**
  **Adapted to DSH 0.4.0-alpha.1; 0.3.x is no longer declared:** `engines.dsh` moves from `>=0.3.0-rc.4 <0.4.0-0` to `^0.4.0-alpha.1`; the three `@deepseek-ai/dsh*` peers follow, and the `@deepseek-ai/cordis` peer moves to `~4.2.2-alpha.3` (the version bundled with 0.4.0-alpha.1). This is not just a widened declaration: checking the installed guides `v0.3.0-rc.4/session-persistence-deletion-members` and `v0.4.0-alpha.1/workspace-environment`, `workspace-identity-by-id`, `workspace-client-environments`, `cordis-associate-colon`, `cordis-event-options` against the actual sources confirmed and fixed the two real breaks below. The plugin does not use the removed `/client/directories` entry point, `agentCarrier`, boolean `ctx.on` options, `parentAgentOptionsForDelegation`, job `detach()`, and similar surfaces; the `schedule` v3 and projection-cache v7 read faces stay compatible (below). **0.9.0 declares and was tested only on DSH `0.4.0-alpha.1`; re-verify in an isolated profile before moving the Host.**
- **workspace 存储域 v3（`Workspace.path` 已移除）**：`openDir` 不再读取 `owner.path`，改为通过 `ctx.workspaceRegistry.environments.mainDirectory(owner.defaultEnvironmentId)` 解析默认环境的主目录；环境不可读或缺失时回退到会话头的 `cwd`，仍要求是现存目录（否则 `no-workspace` / `workspace-missing`）。`missingOptionalSeams` 报告 `workspaceRegistry.environments.mainDirectory` 能力。工作区成员、归档/取消归档、批量归档与 `detachSession` 仍走 `workspaceRegistry` 的公开接口，未改协议。
  **Workspace storage domain v3 (`Workspace.path` removed):** `openDir` no longer reads `owner.path`; it resolves the default environment's main directory through `ctx.workspaceRegistry.environments.mainDirectory(owner.defaultEnvironmentId)`. An unreadable or absent environment falls back to the Session header's `cwd`, still requiring an existing directory (otherwise `no-workspace` / `workspace-missing`). `missingOptionalSeams` reports the `workspaceRegistry.environments.mainDirectory` capability. Membership, archive/unarchive, bulk archive and `detachSession` keep using the public `workspaceRegistry` surface; no wire change.
- **SessionPersistence 删除接缝迁移到 `capabilities()` + `reserveDeletion()`**：0.4.0-alpha.1 已移除旧的 `sessionPersistence.delete(id)`；后端报告 `capabilities().delete === true` 时，插件现在调用 `reserveDeletion(id)` 取得 reservation 并调用 `delete()`，仍以 `stat`/目录扫描回读确认后才报告 `via: 'seam'`。`delete()` 抛错时会先 `release()` 再回落到自建删除流水线；后端不支持（如 SQLite 报告 `delete: false`）、`reserveDeletion` 被驻留写者/其他写锁拒绝，或接缝未真正删除日志时，同样回落到原流水线并记录告警。挂载布局自检改报 `sessionPersistence.reserveDeletion present/absent (capabilities.delete true/false)`，可选接缝探测新增 `sessionPersistence.reserveDeletion`。
  **SessionPersistence deletion seam migrated to `capabilities()` + `reserveDeletion()`:** 0.4.0-alpha.1 removed the old `sessionPersistence.delete(id)`. When the backend reports `capabilities().delete === true`, the plugin now calls `reserveDeletion(id)` for a reservation and calls its `delete()`, and still confirms with `stat`/directory re-reads before reporting `via: 'seam'`. If `delete()` throws, the plugin calls `release()` first and then falls back to the self-built removal pipeline; a backend without support (SQLite reports `delete: false`), a reservation refused by a resident writer or another write lock, or a seam that did not really remove the log also falls back to the existing pipeline with a warning. The mount layout self-check now reports `sessionPersistence.reserveDeletion present/absent (capabilities.delete true/false)`, and optional seam probing adds `sessionPersistence.reserveDeletion`.
- **schedule 域 v3 / projection-cache 域 v7 / client 面核对**：schedule 域已升到 v3（创建目标改用 `create.destination`/`workspaceId`），但插件只读取的 `target.sessionId`、`involvedSessionIds`、`pendingDelivery.targetSessionId` 及 `schedule.edit({ id, action: 'delete' })` 仍保持原义，故只更新契约注释与回归；投影缓存已为 v7（兼容 3–6），per-record 布局、identity 字段、`checkpointRowsForHeader`、`sessionData.open({ mode: 'read' })` 与 `getStates()` 仍与重建逻辑一致；`sessionQuery.readTitleSnapshots`、`sessions.list/get/flush`、`uiWorkspace.archiveSession/unarchiveSession`、`sessions.retainInfo`、`contextMenus` 的 `session`/`workspace` 目标、设置页 slots 与 `@deepseek-ai/dsh-client-ui-primitives` 所用导出均对 0.4.0-alpha.1 源码核实存在。客户端源码无需改动，`client.js` 经 `build-client.mjs --check` 确认与 `src/client/*` 同步（字节未变）。
  **Schedule v3 / projection-cache v7 / client faces checked:** the schedule domain is v3 (creating targets now use `create.destination`/`workspaceId`), but the fields this plugin reads — `target.sessionId`, `involvedSessionIds`, `pendingDelivery.targetSessionId` — and `schedule.edit({ id, action: 'delete' })` keep their meaning, so only contract comments and regressions changed. The projection cache is v7 (compatible with 3–6); the per-record layout, identity fields, `checkpointRowsForHeader`, `sessionData.open({ mode: 'read' })` and `getStates()` still match the rebuild logic. `sessionQuery.readTitleSnapshots`, `sessions.list/get/flush`, `uiWorkspace.archiveSession/unarchiveSession`, `sessions.retainInfo`, `contextMenus` targets `session`/`workspace`, the settings slots and the `@deepseek-ai/dsh-client-ui-primitives` exports the client uses were all verified in the 0.4.0-alpha.1 sources. Client source needed no change; `client.js` is confirmed in sync with `src/client/*` by `build-client.mjs --check` (byte-identical).
- **验证与回归**：新增/更新回归覆盖 workspace v3 环境目录解析（`path` 不存在、环境缺失回退 cwd）、`capabilities().delete === false` 不预留、reserve 被拒回落、`delete()` 失败先 release、真实删除走 `via: 'seam'`、挂载自检的 reservation 能力输出，以及版本/发布门禁。`npm run verify`、`node scripts/check-release.mjs` 全绿；真实 DSH 0.4.0-alpha.1 隔离宿主冒烟（临时 `DSH_HOME`、临时 profile、ephemeral port，不触碰实时 profile/63327）真实安装并加载插件、读取真实 v3 `workspace.json`（工作区环境主目录与 Session 头 cwd 不同），跑通 archive → list → unarchive → list → archiveWorkspace → openDir（返回环境主目录）→ footprint → delete dry-run → delete（`via: 'seam'`，真实日志 ENOENT，工作区记账与归档集合释放）并全部通过；真实 SQLite provider 冒烟确认 `capabilities().delete === false` 且仍以 `unsupported-backend` 拒绝、不删行。CI 默认仍显式 skip 这些 opt-in 真实环境测试。
  **Verification and regressions:** added/updated regressions for workspace v3 environment directory resolution (no `path`, missing-environment cwd fallback), `capabilities().delete === false` skipping the reservation, a refused reservation falling back, `delete()` failure releasing first, a real delete reporting `via: 'seam'`, the reservation capability in the mount self-check, and version/release gates. `npm run verify` and `node scripts/check-release.mjs` pass; the isolated real DSH 0.4.0-alpha.1 host smoke (temporary `DSH_HOME`, temporary profile, ephemeral port; never the live profile or port 63327) really installed and loaded the plugin, read a real v3 `workspace.json` whose workspace environment main directory differs from the Session header `cwd`, and passed archive → list → unarchive → list → archiveWorkspace → openDir (returning the environment main directory) → footprint → delete dry-run → delete (`via: 'seam'`, real log ENOENT, workspace accounting and archive set released); the real SQLite provider smoke confirmed `capabilities().delete === false` and that it is still refused as `unsupported-backend` without deleting the row. CI still explicitly skips these opt-in real-environment tests by default.

## 0.8.2

**发布日期 / Released:** 2026-12-20。**恢复使用 DSH 原生 UI 组件为主控件。** 0.8.2 为当前 `latest`；0.8.1 为上一发布（文档准确性修正补丁），0.8.0 仍可用，建议升级到 0.8.2。本版本实际由维护者本地 npm 认证发布（`--provenance=false`），**不带 OIDC provenance/attestations**；GitHub Release `v0.8.2` 的 tarball 与 npm 发布物同源。

**Released:** 2026-12-20. **DSH native UI components are again the primary settings controls.** 0.8.2 is the current `latest`; 0.8.1 is the previous documentation-accuracy patch and 0.8.0 remains the older release, so upgrading to 0.8.2 is recommended. This version was actually published with the maintainer's local npm authentication (`--provenance=false`) and **carries no OIDC provenance/attestations**. The GitHub Release `v0.8.2` tarball is the same artifact published to npm.

### 变更 / Changed

- **恢复 DSH 原生 UI 组件为首选控件**：按用户要求撤销 0.8.0 中“控件全部自供、移除宿主 UI 原语依赖”的改动。设置页的按钮、分段筛选、对话框、Toast、复选框、闲置天数输入、Tooltip、菜单行及归档/删除/工作区图标，重新通过可选加载的 `@deepseek-ai/dsh-client-ui-primitives` 使用 DSH 原生组件，并在 `package.json` 的 `dsh.client.external` 声明该模块，供宿主将其排在插件前加载；`dsh-client-store` 仍不直接 require，继续使用本地快照 store。无该模块的宿主保留原有自供 fallback（含 Modal 焦点、Segmented 键盘与按钮 `aria-expanded` 修复）。**0.8.2 已发布并成为 npm 与 GitHub Release 的 `latest`。**
  **Restore DSH native UI components as the primary controls:** at the user's request, this reverses the 0.8.0 change that self-supplied every control and removed the Host UI-primitives dependency. The settings buttons, segmented filter, dialogs, toast, checkbox, idle-days input, tooltip, menu row and archive/delete/workspace icons again use the native DSH components from the optionally loaded `@deepseek-ai/dsh-client-ui-primitives`, declared in `package.json` `dsh.client.external` so the Host orders it before the plugin. `dsh-client-store` is still not required directly and the local snapshot store remains. Hosts without that module keep the existing self-supplied fallbacks, including the Modal focus, Segmented keyboard and button `aria-expanded` fixes. **0.8.2 is published and is the `latest` npm and GitHub Release.**
- **实际发布与验证**：0.8.2 由本地 npm 认证发布（`--provenance=false`，不带 OIDC provenance/attestations）；已验证完整 `npm run verify`、真实 tarball 门禁、真实 DSH 0.3.0-rc.4 宿主启动，以及在真实浏览器中页面/弹窗/Toast 使用原生组件。0.8.2 发布后 npm `latest` 为 `0.8.2`；0.8.1 与 0.8.0 保留为上一/更早发布；旧 `0.7.1` 与 `0.0.0-stage` 仍 deprecated。
  **Actual publish and verification:** 0.8.2 was published with local npm authentication (`--provenance=false`, without OIDC provenance/attestations); the full `npm run verify`, the real-tarball gate, a real DSH 0.3.0-rc.4 host boot, and a real browser check that the page/dialog/toast use native controls all passed. After 0.8.2, npm `latest` is `0.8.2`; 0.8.1 and 0.8.0 remain the previous and older releases; old `0.7.1` and `0.0.0-stage` remain deprecated.

## 0.8.1

**发布日期 / Released:** 2026-12-18。**文档准确性修正补丁 / Documentation accuracy patch；无运行时、API 或打包行为变更。** 0.8.1 发布时为当前 `latest`（现为上一发布，当前 `latest` 为 0.8.2）；0.8.0 仍已发布且可用，建议升级到 0.8.2（npm 与 GitHub Release 均可追溯）。

### 修正 / Corrected

- **GitHub 旧对象保留范围（修正 0.8.0 文档中的绝对表述）**：0.8.0 的 README/CHANGELOG/RELEASING 等曾把历史清理范围写得过于绝对（暗示服务端旧对象也已被清除），这不准确。实际范围是：本地 `.git` 已删除并重建为新根提交、reflog 与不可达对象已清理（本地旧对象不可取）；远端 `refs`、tags、Releases 与 Actions runs 仅引用新历史，旧 `v0.7.0`/`v0.7.1` 的 tags/Releases 与旧 runs 已删除。**但 GitHub 平台侧仍可能/实际保留未引用的旧 commit 对象，并可按完整 SHA 通过 API（如 `git/commits/<sha>`、`/commits/<sha>`）与网页访问（实测 e7f3ea7 等仍返回 200）；普通 Git/API 无法物理清除这些服务端对象，需 GitHub Support/平台保留策略处理。** 0.8.1 更正所有相关表述，不声称已物理删除 GitHub 服务端对象。
  **GitHub object retention scope (correcting absolute wording in the 0.8.0 docs):** the 0.8.0 README/CHANGELOG/RELEASING described the cleanup in absolute terms (implying old objects were fully removed), which was inaccurate. What actually happened: the local `.git` was deleted and rebuilt from a new root commit, with reflogs and unreachable objects pruned (old objects cannot be resolved locally); remote `refs`, tags, Releases and Actions runs reference only the new history, and the old `v0.7.0`/`v0.7.1` tags/Releases and old runs were deleted. **However, GitHub's platform may still retain (and did retain) unreferenced old commit objects that can be accessed by full SHA through its API (for example `git/commits/<sha>`, `/commits/<sha>`) and web pages — e7f3ea7 and others still returned 200 in testing. Ordinary Git/API operations cannot physically purge those server-side objects; that requires GitHub Support or the platform's retention policy.** 0.8.1 corrects the wording and does not claim GitHub server-side objects were physically deleted.
- **版本与发布状态（0.8.1 发布时）**：npm 版本列表为 `0.0.0-stage`（deprecated）、`0.7.1`（deprecated，坏包）、`0.8.0`（更早发布，仍可用）、`0.8.1`（当时 `latest`）。旧 npm 版本仍因 granular token/2FA 策略的 E403 无法 unpublish（未绕过、未整包删除）。GitHub Releases 当时保留 `v0.8.0` 与 `v0.8.1`（`v0.8.1` 为 Latest；`v0.8.0` 为旧版）；旧 `v0.7.0`/`v0.7.1` 的 Releases/tags 已删除。当前发布状态见 0.8.2 章节。
**Version and release state:** at the 0.8.1 release, npm listed `0.0.0-stage` (deprecated), `0.7.1` (deprecated, broken), `0.8.0` and `0.8.1` (then `latest`). The old npm versions still cannot be unpublished because of the E403 under the granular-token/2FA policy (no bypass, no whole-package deletion). GitHub Releases kept `v0.8.0` and `v0.8.1` at that time; current status is recorded under 0.8.2. The old `v0.7.0`/`v0.7.1` Releases/tags are deleted, and Actions keeps only successful runs for the new history; old-history runs are deleted.
- **发布通道**：0.8.1 与 0.8.0 相同，实际由维护者本地 npm 认证发布（`--provenance=false`），**不带 OIDC provenance/attestations**；0.8.1 未重试 Trusted Publishing/OIDC（0.8.0 时因 registry `PUT` 404 未发布）。`package.json`/workflow 的 provenance 配置保留，供未来 Trusted Publisher 生效后使用。
  **Publish channel:** like 0.8.0, 0.8.1 was actually published with the maintainer's local npm authentication (`--provenance=false`) and **carries no OIDC provenance/attestations**. 0.8.1 did not retry Trusted Publishing/OIDC (for 0.8.0 the registry returned 404 on `PUT` and nothing was published). The provenance settings in `package.json` and the workflow remain for future use once a trusted publisher is effective.

### 未变更 / Unchanged

- 代码、`client.js`、依赖、`engines`/peers、打包文件清单与 0.8.0 相同（47 files）；已知残余与 0.8.0 相同（D4a-#2 action controllers、TK-36 无完整 ESLint/tsc、真实宿主/SQLite opt-in 默认 skip、真实浏览器手工边界等）。
  Code, `client.js`, dependencies, `engines`/peers and the packed file list are identical to 0.8.0 (47 files); known residuals are unchanged (D4a-#2 action controllers, no full ESLint/tsc for TK-36, opt-in real-host/SQLite smoke skipped by default, manual real-browser boundaries, and so on).

## 0.8.0

> 状态：**已发布 / Released 2026-12-18（历史版本；0.8.1 发布后由 0.8.1 接任，现 `latest` 为 0.8.2）**。0.8.0 是修复后源码的新历史首版；发布时删除了旧的 GitHub `v0.7.0`/`v0.7.1` 标签与 Releases，并把历史重建为单个根提交。**未引用的旧 commit 对象仍可能由 GitHub 服务端保留并可按完整 SHA 访问，见 0.8.1 的更正。** npm 旧版本 `0.7.1`、`0.0.0-stage` 因当前 granular token/2FA 策略无法 unpublish，仍保留并已 deprecated（见下）。本页不表示全部审计发现均已关闭；技术残余见文末。
> Status: **Released 2026-12-18 (historical release; 0.8.1 superseded it and 0.8.2 is now the `latest`)**. 0.8.0 was the first release on the rebuilt history; it deleted the old GitHub `v0.7.0`/`v0.7.1` tags and Releases and rebuilt history from a single root commit. **Unreferenced old commit objects may still be retained by GitHub's servers and accessible by full SHA — see the correction in 0.8.1.** Old npm versions `0.7.1` and `0.0.0-stage` could not be unpublished under npm's current granular-token/2FA policy; they remain published and are deprecated (see below). Known technical residuals remain at the end; this page does not mean every audit finding is closed.

### 发布与清理记录 / Release and cleanup record

- **0.8.0 发布**：npm `@aixineiar/dsh-session-archive@0.8.0` 与 GitHub Release `v0.8.0`（2026-12-18；当时为 `latest`）。旧 GitHub `v0.7.0`/`v0.7.1` 的 Releases/assets、tags 与旧 Actions runs 已删除；Git 历史重写为单个新根提交（0.8.1 在其上追加一个修正提交）。本地 `.git` 已重建且旧对象/reflog 已清除；**但 GitHub 平台侧未引用的旧 commit 对象（如 `e7f3ea7`）仍可能可按完整 SHA 访问，普通 Git/API 不能物理清除，见 0.8.1 更正。**
  **0.8.0 release:** npm `@aixineiar/dsh-session-archive@0.8.0` and GitHub Release `v0.8.0` (2026-12-18; `latest` at that time). The old GitHub `v0.7.0`/`v0.7.1` Releases/assets, tags and old Actions runs were deleted; Git history was rewritten to a single new root commit (0.8.1 adds one corrective commit on top). The local `.git` was rebuilt and old objects/reflogs were pruned; **however, unreferenced old commit objects such as `e7f3ea7` may still be accessible by full SHA on GitHub's servers, and ordinary Git/API operations cannot physically purge them — see the 0.8.1 correction.**
- **npm 旧版本**：`0.7.1` 与 `0.0.0-stage` 的逐版本 unpublish 都被 registry 以 `E403 Granular access tokens that bypass two-factor authentication may not perform this action.` 拒绝；未绕过策略、未整包 unpublish、未对最后版本使用 `--force`。两版本保留并已 `npm deprecate`：`0.7.1` 标记为坏包并提示升级；`0.0.0-stage` 标记为预发布占位、勿安装、请用新版本。0.8.0 发布时 npm 版本列表为 `0.0.0-stage`（deprecated）、`0.7.1`（deprecated）、`0.8.0`（latest）；0.8.1 发布后为 `0.0.0-stage`（deprecated）、`0.7.1`（deprecated）、`0.8.0`（旧版）、`0.8.1`（latest）。
  **Old npm versions:** per-version unpublish for `0.7.1` and `0.0.0-stage` was refused by the registry with `E403 Granular access tokens that bypass two-factor authentication may not perform this action.` No policy was bypassed: there was no whole-package unpublish and no `--force` against a last version. Both remain published and are deprecated — `0.7.1` as the broken package with a direction to upgrade, `0.0.0-stage` as a pre-release placeholder that must not be installed. At the 0.8.0 release npm listed `0.0.0-stage` (deprecated), `0.7.1` (deprecated) and `0.8.0` (latest); after 0.8.1 it lists `0.0.0-stage` (deprecated), `0.7.1` (deprecated), `0.8.0` (previous) and `0.8.1` (latest).
- **发布通道（实际）**：`release.yml` 的 OIDC 发布尝试在签名 provenance 后，registry 对 `PUT https://registry.npmjs.org/@aixineiar%2fdsh-session-archive` 返回 `E404`（Trusted Publisher 未生效/无权限），未发布任何版本；随后按授权改用维护者的本地 npm 认证发布（以 `--provenance=false` 覆盖清单中的 `publishConfig.provenance` 默认值）。**因此 0.8.0 实际不带 OIDC provenance/attestations**；`package.json` 与 `release.yml` 的 provenance 配置保留，供未来配置 Trusted Publisher 后使用。
  **Actual publish channel:** the OIDC `release.yml` attempt signed a provenance statement but the registry returned `E404` for `PUT https://registry.npmjs.org/@aixineiar%2fdsh-session-archive` (the trusted publisher was not effective for this workflow), so it published nothing. Under authorization the release then used the maintainer's local npm authentication with `--provenance=false` overriding the manifest's `publishConfig.provenance` default. **0.8.0 therefore carries no OIDC provenance/attestations**; the provenance settings in `package.json` and `release.yml` remain for future releases once a trusted publisher is effective.

### 移除 / Removed

- **移除检索工具栏与只读预览**：删除设置页顶部的关键词输入框、更新日期范围与「检索」按钮，以及检索结果、只读预览对话框、其专用样式与 8 语词典键。移除只为它们服务的 `search` / `preview` 路由操作、归档服务的 `searchContent` / `previewSession`、`lib/conversation.js`、相关测试及 README 中展示该工具栏的旧截图。归档、取消归档、删除、详情、缓存与闲置整理不变。
  Removed the settings-page search toolbar (query field, updated-date range and Search button), its search results, the read-only preview dialog, and their dedicated styles and copy in all eight dictionaries. Also removed the `search` / `preview` route operations, the archive service's `searchContent` / `previewSession`, `lib/conversation.js`, the related tests and the old README screenshot that showed the toolbar. Archive, unarchive, delete, details, cache and idle organization are unchanged.

### 修复 / Fixed

#### 发布、兼容与安装 / Release, compatibility and installation

- **发布一致性门禁（T-Plugin-#1、D3-#1）**：0.8.0 是从修复后源码重建并已发布的版本；`CHANGELOG.md` 补记 0.7.1 的 GitHub 源与 npm 坏包差异。新增零依赖 `scripts/check-release.mjs`：真实 `npm pack --ignore-scripts` 到系统临时目录并解包校验文件 allowlist、必需入口、`package/client.js` 模块 id 等于包名且整段被 `{ ... }` 块包裹、tarball 的 `client.js` 与工作树逐字节一致、`package.json` 版本等于 CHANGELOG 最新发布标题，`--release` 还要求 `v<version>` 标签指向 `HEAD`。新增零依赖 `scripts/check-format.mjs` 并纳入 `npm run verify`；CI 配置 Node 22/24/26 矩阵与真实 tarball 门；`release.yml` 仅手动触发、默认 dry-run，配置为经 npm Trusted Publishing/OIDC 发布已校验 tarball（provenance），不自动发布；**0.8.0 实际因 Trusted Publisher 未生效而改用本地 npm 认证发布（未带 provenance），见发布与清理记录。** **npm 上的旧 0.7.1 仍是坏包且已 deprecated（无法删除）；0.8.0 已发布（0.8.1 发布后 `latest` 为 0.8.1）。**
  Release consistency gate: 0.8.0 is the published rebuild from fixed sources, and the changelog now records what 0.7.1 actually shipped on GitHub versus the broken npm tarball. The new zero-dependency `scripts/check-release.mjs` runs a real `npm pack --ignore-scripts` into a system temp directory and extracts it to verify the file allowlist, required entry points, that `package/client.js` registers the package name and wraps the whole script in `{ ... }`, that the packed `client.js` is byte-identical to the working tree, and that `package.json` matches the newest CHANGELOG release heading; `--release` additionally requires tag `v<version>` to point at `HEAD`. The new zero-dependency `scripts/check-format.mjs` runs inside `npm run verify`; CI configures a Node 22/24/26 matrix and the real-tarball gate; `release.yml` is manual-only and dry-run by default, configured to publish the verified tarball with provenance through npm Trusted Publishing/OIDC and never on push. **For 0.8.0 the trusted publisher was not effective, so the actual publish used local npm authentication without provenance (see the release record).** **Old npm 0.7.1 remains broken and is deprecated (it could not be deleted); 0.8.0 is published (`latest` became 0.8.1 after its release).**
- **兼容范围与宿主接缝（T-Plugin-#4）**：`engines.dsh` 与三个 `@deepseek-ai/dsh*` peer 收窄为 `>=0.3.0-rc.4 <0.4.0-0`，只在实测的 DSH 0.3.0-rc.4 上声明；cordis peer 保持 `~4.2.0-alpha.4`。必需宿主服务缺失时列出名称并拒绝挂载；可选/私有接缝（`workspaceRegistry.enqueueOperation`、`sessionPersistence.findLog`、`sessionProjectionCache.checkpointRowsForHeader`、`sessionData.open`、`agents.create/resume`）逐个探测，缺失时告警并走回退（逐 id 串行、目录扫描证明缺失、不可用缓存重建、不启用句柄捕获），不再半途崩溃或伪成功。README 明确说明仅实测 rc.4、部分依赖不是公开扩展契约，升级宿主前需在隔离 profile 复验。
  Compatibility range and host seams: `engines.dsh` and the three `@deepseek-ai/dsh*` peers narrow to `>=0.3.0-rc.4 <0.4.0-0`, declared only for the verified DSH 0.3.0-rc.4; the cordis peer stays `~4.2.0-alpha.4`. Missing required host services are listed and the plugin refuses to mount. Optional/private seams (`workspaceRegistry.enqueueOperation`, `sessionPersistence.findLog`, `sessionProjectionCache.checkpointRowsForHeader`, `sessionData.open`, `agents.create/resume`) are probed individually: absence is logged and takes the documented fallback (inline per-id serialisation, directory-scan absence proof, unavailable cache rebuild, no handle capture) instead of crashing or pretending success. README states that only rc.4 was verified and that some dependencies are not public extension contracts; upgrades need re-verification in an isolated profile.
- **仅支持 JSONL 持久层（T-Plugin-#2）**：非 JSONL / 无 location 的后端（如官方 SQLite provider）下，`footprint` 返回 `{ ok: false, error: 'unsupported-backend' }`，`deleteMany`（含 dryRun 与 force）返回 `failed: [{ id, error: 'unsupported-backend' }]` 且不删除任何内容；不再误报 `no-artifact`/0 字节。新增客户端原因码与 8 语词典，README 明确仅支持默认 JSONL；真实 SQLite provider 冒烟测试为 opt-in，默认显式 skip，本地启用实测通过。
  JSONL-only persistence: for non-JSONL backends without a location (such as the official SQLite provider), `footprint` returns `{ ok: false, error: 'unsupported-backend' }` and `deleteMany` (dry-run, plain and force) returns `failed: [{ id, error: 'unsupported-backend' }]` without deleting anything; it no longer reports `no-artifact` or zero bytes. A client reason code and eight-language copy were added, README states the JSONL-only scope, and the real SQLite-provider smoke test is opt-in, explicitly skipped by default and passing locally when enabled.
- **配置面限制文档化（T-Plugin-#5）**：`Config` 仍是手写 `~standard` 校验器；README 明确它只在运行时校验 `allowRemotePeers` / `captureAgentHandles`，DSH 原生 config-schema 收集器不识别（显示 unsupported），两个键不会出现在原生配置 UI/导出中，只能手工 patch profile 的 `session-archive` 行。
  Configuration-surface limit documented: `Config` remains a hand-written `~standard` validator. README now states that it validates `allowRemotePeers` / `captureAgentHandles` at runtime only, is not understood by DSH's native config-schema collector (reported unsupported), and neither key appears in the native config UI/export; set them by hand in the `session-archive` row of the profile patch.

#### 删除正确性与安全 / Deletion correctness and safety

- **活动准入与补偿并发（D10-#1、D10-#2；ST-07、ST-09）**：删除准入对根与级联子项、`force: false/true` 都先查宿主 `workspace/session-activity` 活动瀑布，Agent 空闲但有后台 job/子代理活动也拒绝；列表的 `running`/`canDelete` 使用同一判定。`compensate` 对同一 service 单飞，`busy`/`running`/`active` 等在途状态不再消耗 12 次重试预算；仅真实错误或 partial 才尝试计数。无活动瀑布服务时兼容降级到 Agent 状态；服务存在但查询抛错时破坏性删除 fail-closed 并保留日志。真实宿主 rc.4 冒烟为 opt-in（默认 skip）。
  Activity admission and compensation concurrency (D10-#1, D10-#2; ST-07, ST-09): deletion admission checks the Host `workspace/session-activity` waterfall for roots and cascaded children under both `force: false` and `force: true`, so an idle Agent with a running background job or subagent is still refused; the list's `running`/`canDelete` use the same answer. `compensate` is single-flight per service, and in-flight states such as `busy`/`running`/`active` no longer consume the 12-attempt budget; only real errors or partial outcomes count. Without a waterfall service the check falls back to Agent status; if the service exists but throws, destructive deletion fails closed and keeps logs. The real rc.4 host smoke is opt-in and skipped by default.
- **ID 白名单与路径 containment（D8-#1）**：派生与持久入口（`childrenMap`、`expandCascade`、`deleteOne`、tombstone `normalizeEntry` 等）强制与 `ID_PATTERN` 等价的白名单。`rewindDirOf` 仍用 `join(root, id)` 定位，但只对通过 `isValidSessionId` 白名单的 id 返回，并校验 `dirname(dir) === root`（严格直接子目录 containment）；投影记录路径使用经白名单校验的 `${id}.json`；spill 目录名使用 `sha256(id)` 前 12 位十六进制哈希（`session-<hash>`），不是 `encodeSegment`，也不直接拼 raw id。绝不对未经校验的 raw id 做 `join` 后递归删除。`..`、`../decoy`、`.`、绝对路径、反斜杠与控制字符均有 sentinel 回归；合法 id 的清理能力保留。
  ID allowlist and path containment (D8-#1): derived and persisted entry points (`childrenMap`, `expandCascade`, `deleteOne`, tombstone `normalizeEntry`, and others) enforce an allowlist equivalent to `ID_PATTERN`. `rewindDirOf` still locates the directory with `join(root, id)`, but returns it only for an id that passes `isValidSessionId` and after checking `dirname(dir) === root` (strict direct-child containment); projection record paths use the allowlisted `${id}.json`; spill directories are named by the first 12 hex characters of `sha256(id)` (`session-<hash>`), not by `encodeSegment` and never by joining a raw id. An unvalidated raw id is never joined and recursively deleted. Sentinel regressions cover `..`, `../decoy`, `.`, absolute paths, backslashes and control characters; cleanup for valid ids is preserved.
- **不在删除前取消用户工作（D11-#1）**：客户端不再用 `archiveSession(id, { stopActivity: true })` 为删除让位。主视图会话的静默归档被拒时删除直接失败并保留 Turn/Job/子代理；若静默归档成功但后续删除失败，只撤销本次归档、不假装恢复已取消的工作。真实 Host 取消副作用另列为环境边界，未用 fake 冒充验证。
  No pre-cancellation before deletion (D11-#1): the client no longer calls `archiveSession(id, { stopActivity: true })` to make room for a delete. If the quiet archive of a main-view Session is refused, deletion fails and Turns/jobs/subagents keep running; if the quiet archive succeeds but the delete then fails, only that archive is undone — already-cancelled work is never claimed to be restored. Real-Host cancellation side effects remain an environment boundary rather than being faked.
- **待删队列可观测且批量写（D11-#2、D9-#6；ST-11）**：生产路径把 `ctx.logger` 传给 service，tombstone 写盘失败（ENOSPC/EACCES/rename 等）会进 Host 日志；需要入队的 `force`/deferred 删除若无法持久化会以 `queue-write-failed` 拒绝该 id，日志不动、不再误报成功或已排队；partial 行标记 `durable: false`。同一轮的 add/attempt/remove 合并写盘，减少整文件重写次数并保留原子性与重试预算。队列上限为 200 条：满了以后不再静默淘汰旧条目，`addMany` 超过容量的请求以 `queue-full`（客户端 `reasonQueueFull`，8 语）拒绝，并在删除结果里对受影响 id 逐项报 `queue-write-failed`。
  Observable pending-deletion queue and batched writes (D11-#2, D9-#6, ST-11): the production path passes `ctx.logger` into the service and tombstone write failures (ENOSPC/EACCES/rename and similar) reach the Host log. A `force`/deferred delete that needs a queue entry but cannot persist it is refused with `queue-write-failed`, leaving the log untouched instead of reporting success or "queued"; a partial row carries `durable: false`. add/attempt/remove in the same round are coalesced into one file write, reducing whole-file rewrites while keeping atomicity and the retry budget. The queue holds at most 200 entries: once full it never silently evicts old requests; `addMany` entries beyond capacity are refused with `queue-full` (client `reasonQueueFull`, eight languages), and the affected delete rows report `queue-write-failed`.
- **计划任务与工作区记账失败（D11-#3、D11-#4、D9-#4）**：保留 `deleted[].schedule = { removed, kept, failed }`；`failed > 0` 时额外产生 `partial: [{ id, step: 'schedule', detail: 'schedule-failed', ... }]`，行标 `complete: false`、`remaining: 'schedule-failed'` 并写入持久 partial 墓碑，下轮 `compensate` 或手动重试继续尝试释放任务；任务在调度服务拒绝时原样保留。客户端摘要提示仍保留的任务数。`workspaceRegistry.list()` 抛错时返回 `workspace-state-unavailable` 并拒绝删除，不再当作没有工作区继续终验；`detachSession` 只调用真正拥有该 id 的工作区，从 W×K 次降为 K 次。
  Schedule and workspace accounting failures (D11-#3, D11-#4, D9-#4): `deleted[].schedule = { removed, kept, failed }` is retained; when `failed > 0` the outcome also carries `partial: [{ id, step: 'schedule', detail: 'schedule-failed', ... }]`, marks the row `complete: false` with `remaining: 'schedule-failed'`, and writes a durable partial tombstone so the next `compensate` or manual retry tries again; tasks refused by the schedule service stay in place. The client summary names the number of retained tasks. A throwing `workspaceRegistry.list()` is refused with `workspace-state-unavailable` instead of being treated as "no workspaces"; `detachSession` runs only against the workspace that really owns each id, cutting W×K calls to K.
- **持久层不可读时 fail-closed（ST-15）**：`buildEnv.storageOk !== true` 时，`deleteMany`（含 `force`、dryRun、级联）、`footprint`、`compensate` 与 `archiveWorkspace` 在 normalize、准入或任何写之前返回 `{ ok: false, error: 'storage-unreadable' }`（列表/残留/孤儿/缓存/闲置等入口原本已有同一 guard）；不把读取失败当成“没有快照/没有工件”，不删日志、不改归档/工作区记账、不 detach、不写待删队列、不报完成。复用既有 `storage-unreadable` 错误码（8 语已覆盖），没有新增 wire code；读取恢复后 SQLite 形状快照仍按 `unsupported-backend` 拒绝，JSONL 正常删除。
  Storage-unreadable fail-closed (ST-15): when `buildEnv.storageOk !== true`, `deleteMany` (including `force`, dry-run and cascade), `footprint`, `compensate` and `archiveWorkspace` return `{ ok: false, error: 'storage-unreadable' }` before normalize, admission or any write (the list, residue, orphan, cache and idle entry points already had the same guard). A failed read is never treated as "no snapshots / no artifacts": no log deletion, archive/workspace accounting change, detach, queue write or complete report occurs. The existing `storage-unreadable` wire code is reused (already covered in all eight dictionaries) with no new code; after read recovery SQLite-shaped snapshots are still refused as `unsupported-backend` and JSONL deletes normally.
- **待删/待重试可见、备份清理与预览同源（D7-#1、D7-#2、D7-#3、D2-#3；ST-14）**：`force` 产生的 partial 墓碑进入列表的待重试状态，刷新后不再消失。删除会清理本会话的投影缓存记录及其 `<id>.json.bak.*` 备份（严格 id 前缀，不碰其他会话），并在足迹/预览中以 `cache`、`cacheBackups`、`cacheBytes` 披露。`footprint` 与 `deleteMany(dryRun: true)` 的编号/字节口径统一：`bytes` = 日志代次 + derived + rewind + spill，两侧都有 `rewind { files, bytes }`、`spill { files, bytes }`、`schedule`、`cache`、`cacheBackups`、`cacheBytes`、`children`、`cascadeChildren`、`subagentChildren`、`keptChildren`；行菜单确认与取消级联后的实际删除集合来自同一份 planned 集合，不再多算或少算。行菜单确认框同时接受 `keptChildren` 的 id 数组形状与旧的数量值，正确显示被保留的子会话数。
  Pending state, backups and one preview source (D7-#1, D7-#2, D7-#3, D2-#3; ST-14): a `force` partial tombstone is visible in the list's pending-retry state and survives a refresh. Deletion removes the Session's own projection-cache record and its `<id>.json.bak.*` backups (strict id prefix, never another Session's files), disclosed as `cache`, `cacheBackups` and `cacheBytes`. `footprint` and `deleteMany(dryRun: true)` share one accounting source: `bytes` = log generations + derived + rewind + spill, and both expose `rewind { files, bytes }`, `spill { files, bytes }`, `schedule`, `cache`, `cacheBackups`, `cacheBytes`, `children`, `cascadeChildren`, `subagentChildren` and `keptChildren`. The row-menu confirmation and the cancelled-cascade set come from the same planned ids, so neither over-counts nor under-counts. The row-menu confirmation accepts `keptChildren` as either the footprint's id array or the older numeric count, so the kept-child count is shown correctly.
- **错误脱敏、路由准入与请求体（D8-#3、D8-#2、D11-#5）**：`purgeResidue` 对外只回固定短码，含路径的 fs 细节只进 Host 日志。插件路由显式声明 `auth: 'required'` 并对齐 rc.4 的 Origin/Host 准入；SSE 有订阅上限、TTL、心跳与背压（`write() === false` 时丢弃/等待 drain）处理，关闭幂等。超过 64 KiB 的 POST 先返回 JSON 413/400 并正常收尾，不再先 `req.destroy` 让客户端只看到 ECONNRESET。
  Error redaction, route admission and request bodies (D8-#3, D8-#2, D11-#5): `purgeResidue` exposes only fixed short codes to callers; filesystem details that contain paths go to the Host log only. The plugin route declares `auth: 'required'` explicitly and matches rc.4's Origin/Host admission. SSE has a subscriber cap, TTL, heartbeat and backpressure handling (`write() === false` drops/waits for drain), with idempotent close. An oversized POST now receives a JSON 413/400 response and ends cleanly instead of calling `req.destroy` first and leaving the client with ECONNRESET.

#### 性能、列表与客户端 / Performance, listing and client

- **标题与列表 I/O（D9-#1、D9-#2；ST-12）**：标题优先从零 I/O 的投影缓存读取，冷会话只对缺失项调用 `readTitleSnapshots`，驻留会话按事件水位缓存；首次列表与每次刷新不再整读全部冷日志。`buildEnv` 只做一次持久层枚举；维护扫描移出列表热路径并缓存 30 秒；客户端 wake（`visibilitychange` + `focus`）合并、在途去重。列表的宿主活动读取改为有界并发池（默认与上限 16）并复用同一 Map，不再逐 id 串行 `await`；本地夹具 300 个 id × 4 providers warm 约 4.9ms（仅本机自测，代表该路径，不等同于全体列表延迟）。
  Title and listing I/O (D9-#1, D9-#2, ST-12): titles come first from the zero-I/O projection cache; `readTitleSnapshots` is called only for missing cold titles, and live Sessions cache by event watermark, so the first list and each refresh no longer read every cold log. `buildEnv` enumerates persistence once; maintenance scans leave the list hot path and are cached for 30 seconds; client wake (`visibilitychange` + `focus`) is coalesced and de-duplicated in flight. Host activity reads for the list now run through a bounded pool (default and maximum 16) reusing one Map instead of serially awaiting each id; the local fixture of 300 ids × 4 providers is about 4.9 ms warm (a local measurement of that path, not a claim about overall list latency).
- **批量归档、归属 detach 与大列表（D9-#3、D9-#5）**：宿主提供 `archiveAllSessions` 时按工作区分组一次批量归档，否则回退逐条；设置页「全部归档」同样按归属工作区分组。`detachSession` 只打归属工作区（见上）。客户端列表分页渲染（先显示前 N 行，可「再显示 N 条」），行组件 memo 且回调稳定，进度/详情状态变化不再重建整张表；真实浏览器 Profiler 验收仍是环境边界。
  Bulk archive, owned detach and large lists (D9-#3, D9-#5): when the Host exposes `archiveAllSessions`, the workspace action archives in one call per workspace, otherwise it falls back per Session; the settings "archive all" groups by owning workspaces too. `detachSession` only touches the owning workspace (see above). The client renders rows in pages (first N rows, then "show N more"); rows are memoised with stable callbacks so progress/details updates do not rebuild the whole table. Real-browser Profiler verification remains an environment boundary.
- **设置页控件自供（T-Web-#2、T-Web-#4）**：客户端不再 `require('@deepseek-ai/dsh-client-ui-primitives')` 或可选的 `dsh-client-store`（只 require 基线 `react`），每个控件与图标都由插件自供，`dsh.client.external` 无需声明；因此自定义宿主组合/未来原语变更有独立 fallback。fallback Modal 的焦点只在 open/close 迁移（重渲染不再跳回首控件），Segmented 支持 roving tabindex 与方向键，展开按钮保留 `aria-expanded`；相关交互测试覆盖。
  Self-supplied settings controls (T-Web-#2, T-Web-#4): the client no longer requires `@deepseek-ai/dsh-client-ui-primitives` or the optional `dsh-client-store` (only the baseline `react`), and every control and icon is supplied by the plugin, so `dsh.client.external` is unnecessary. Custom host compositions and future primitive changes therefore meet independent fallbacks. The fallback Modal moves focus only on open/close (re-renders no longer jump to the first control), the segmented control supports roving tabindex and arrow keys, and toggles keep `aria-expanded`; interaction tests cover these paths.
- **路径前缀、确认闸门、样式生命周期与迟到响应（T-Web-#1、T-Web-#3、T-Plugin-#3、D7-#4）**：API、事件流与 `open-in-app` 均从 `document.baseURI` 解析为文档相对地址，`--public-url` 带路径前缀时不再丢前缀。行菜单删除确认同时等待 footprint 与 dryRun 预览（loading/failed/未就绪时按钮与 Enter 都禁用）。样式表经 `ctx.effect` 安装并在清理/重新 apply 时移除旧 `<style>`，禁用或 HMR 不残留。详情与删除请求都有代次/seq 守卫：关闭后迟到的响应不重开面板，A→B→A 的旧 A 响应不覆盖新的 A。
  Path prefix, confirmation gate, style lifecycle and late responses (T-Web-#1, T-Web-#3, T-Plugin-#3, D7-#4): API, event stream and `open-in-app` resolve document-relative through `document.baseURI`, so a `--public-url` path prefix is preserved. Row-menu delete confirmation waits for both the footprint and dryRun previews (button and Enter are disabled while loading/failed/not ready). The stylesheet is installed through `ctx.effect` and its old `<style>` is removed on cleanup/re-apply, leaving no orphan under disable or HMR. Details and delete requests carry generation/seq guards: a late response cannot reopen a closed panel, and an old A response cannot overwrite a newer A in an A→B→A switch.

#### 协议、工程与测试 / Protocol, engineering and tests

- **协议单源与共享工具（D2-#1、D2-#2）**：路由路径、token header 与错误词表/原因键的唯一来源是 `lib/protocol.js`，服务端直接 import，构建器把值注入客户端。跨端测试既把生成后的 `client.js` 当作产物检查（注入的协议/原因表必须等于 `lib/protocol.js`，静态枚举服务端顶层 error 与行级 error/detail/remaining 出口并核对原因映射与 8 语词典键集），也新增 `test/remediation-runtime-client-transport.test.js`：在 VM 中加载生成后的真实 transport，经真实 loopback HTTP server 调用真实 `createArchiveHandler`，验证路径、token header、错误原因与词典键跨端一致。`serviceOf`/`messageOf` 在服务端统一到 `lib/util.js`（index、archive 各模块、route、footprint、tombstones、schedule、cache-rebuild 改为 import）；客户端 classic-script 因不能 import 兄弟模块，仍在 `src/client/21-utils.part` 保留一份带明确镜像说明的实现，并非前后端完全无复制。
  Single protocol source and shared utilities (D2-#1, D2-#2): route path, token header and error/reason vocabulary live only in `lib/protocol.js`, imported by the server and injected into the client by the builder. The cross-end tests inspect the generated `client.js` as an artifact (the injected protocol/reason tables must equal `lib/protocol.js`, with static enumeration of every server top-level error and row-level error/detail/remaining outlet checked against the reason map and eight-dictionary key set), and the new `test/remediation-runtime-client-transport.test.js` loads the generated real transport in a VM, drives it through a real loopback HTTP server into the real `createArchiveHandler`, and verifies path, token header, error reasons and dictionary keys agree across halves. Server-side `serviceOf`/`messageOf` now come from `lib/util.js` (index, archive modules, route, footprint, tombstones, schedule, cache-rebuild import it); the classic browser script cannot import a sibling module, so `src/client/21-utils.part` keeps an explicitly marked mirror rather than being fully de-duplicated.
- **服务层拆分（D4a-#1）**：原 2,100 余行的 `createService` 单闭包纯搬移为薄门面（`lib/archive-service.js`）加五个内聚模块：`archive-core.js`（共享状态、logger、queue、ID/活动门禁、标题缓存）、`archive-listing.js`（buildEnv、列表、residue、孤儿）、`archive-maintenance.js`（缓存重建、闲置整理、openDir、批量归档/取消归档）、`archive-delete.js`（准入、plan/preview、删除、记账、schedule、级联、footprint）与 `archive-compensation.js`（compensate 单飞）。`createService` 的 18 个返回方法签名与行为不变，全部模块命中 `lib/*.js` 打包规则（已由真实 tarball 门复核）。
  Service-layer split (D4a-#1): the former 2,100-plus-line `createService` closure is a pure move into a thin facade (`lib/archive-service.js`) plus five cohesive modules: `archive-core.js` (shared state, logger, queue, id/activity gates, title cache), `archive-listing.js` (buildEnv, list payload, residue, orphans), `archive-maintenance.js` (cache rebuild, idle archiving, openDir, bulk archive/unarchive), `archive-delete.js` (admission, plan/preview, deletion, accounting, schedule, cascade, footprint) and `archive-compensation.js` (single-flight compensate). The 18 returned methods keep their signatures and behaviour, and every module matches the `lib/*.js` packaging pattern (confirmed by the real-tarball gate).
- **客户端结构拆分（D4a-#2，实现完成；保留残余 action controllers）**：`ArchiveSection` 从 728 行降到约 587 行，抽出了 `useArchiveData`/`useArchiveDetails`/`useRowPaging`、对话框子组件（`64-archive-hooks.part`、`65-archive-dialogs.part`）与纯 helpers；剩余 action controllers 不再强拆，作为已知残余债记录，组件注册面与行为保持不变。
  Client structure split (D4a-#2, implemented; residual action controllers kept): `ArchiveSection` shrinks from 728 to about 587 lines by extracting `useArchiveData`/`useArchiveDetails`/`useRowPaging`, dialog subcomponents (`64-archive-hooks.part`, `65-archive-dialogs.part`) and pure helpers. The remaining action controllers are deliberately left in place as known residual debt rather than riskier churn; registration surface and behaviour are unchanged.
- **格式、导出与注释卫生（D4b-#1、D1-#1、D1-#2、D4c-#1）**：`lib/lifecycle.js`、`test/tk-36-idle.test.js`、`test/tk-38-lifecycle.test.js` 补齐末尾 LF；`scripts/build-client.mjs` 去掉不可执行的 shebang，由 npm scripts 显式 `node` 调用。`check-format.mjs` 校验 BOM/LF/EOF/尾随空白/制表缩进/JSON 语法/`node --check`/shebang 与 Git 可执行位（**零依赖的格式与语法门，不包含完整 ESLint/tsc**；见 README 的残余工具缺口）。删除零引用导出 `childrenOf`、`projectionRecordKeys` 并同步 `docs/DESIGN-0.3.0.md`，删除未使用的 `join` 导入；`index.js`/`archive-service.js` 的 favorites/空 dispose 历史注释改成当前状态，旧版本史指向 CHANGELOG。
  Format, export and comment hygiene (D4b-#1, D1-#1, D1-#2, D4c-#1): `lib/lifecycle.js`, `test/tk-36-idle.test.js` and `test/tk-38-lifecycle.test.js` gain their final LF; `scripts/build-client.mjs` drops the non-executable shebang since npm scripts invoke `node` explicitly. `check-format.mjs` checks BOM/LF/EOF/trailing whitespace/tab indentation/JSON syntax/`node --check`/shebang-versus-Git-mode (**a zero-dependency format and syntax gate, not a full ESLint/tsc toolchain**; see README's residual tooling gap). The unused `childrenOf` and `projectionRecordKeys` exports are removed and `docs/DESIGN-0.3.0.md` follows, as does removal of the unused `join` import; stale favorites/empty-dispose comments in `index.js` and `archive-service.js` now describe the current state and link old version history to the changelog.
- **回归、预算、覆盖率与真实环境测试（D12-#1、D12-#2、D12-#3、D12-#4）**：新增 realtime/cache-rebuild 的失败、清理、背压与预算回归（如默认 64 个订阅、第 65 个被拒、合并 fan-out、`write() === false` 时的丢弃/等待、TTL 与写错分支；缓存回读默认与自定义 wait 都恰为 100 次、不无限重试）。标题/列表有调用计数与 300 会话规模回归（`persistList` 次数固定断言 + 宽松 wall-clock 上限）；批量归档与精确 detach 有调用计数回归；客户端有 800 会话预算回归（首批 50 行、加载更多 100 行、详情只发 1 次 footprint/0 次 list）。浏览器端覆盖率由 `test/remediation-client-coverage.test.js` 用 `NODE_V8_COVERAGE` 分表测量（Node 主机侧与 vm 内 `client.js` 分开；本机自测 **85.4% 行 1777/2080、251/298 函数**，数值随测试变化，不冒充全仓覆盖率）。真实 DSH 0.3.0-rc.4 宿主与真实 SQLite provider 的冒烟测试是 opt-in、默认显式 skip（`DSH_REAL_HOST_SMOKE=1`、`DSH_REAL_NODE`、`DSH_REAL_CLI`，可用 `DSH_REAL_PLUGIN` 指向本地 tarball）；真实宿主 smoke 会启动 rc.4 CLI、在隔离 DSH_HOME 安装插件、经真实 JSONL provider 建会话并通过真实 Web 认证驱动 archive → list → footprint → delete dry-run 的全流程（真实文件最后 ENOENT）；带真实环境运行四个文件（真实宿主、SQLite、真实生成 client transport 跨端、协议）本地 14/14 通过，CI 不预装宿主，默认 skip 不计为通过。
  Regression, budgets, coverage and real-environment tests (D12-#1, D12-#2, D12-#3, D12-#4): new failure, cleanup, backpressure and budget regressions for realtime and cache rebuild (for example the default 64-subscriber cap with the 65th refused, coalesced fan-out, drop/wait on `write() === false`, TTL and failed-write branches; cache read-back is exactly 100 attempts under both the default and a custom wait, never unbounded). Titles/listing carry call-count and 300-Session scale regressions (fixed `persistList` counts and a generous wall-clock ceiling), bulk archive plus owned detach carry call-count regressions, and the client has an 800-Session budget regression (first 50 rows, 100 more per page, details trigger 1 footprint / 0 list calls). Browser-side coverage is measured separately by `test/remediation-client-coverage.test.js` with `NODE_V8_COVERAGE` (Node host rows and vm-executed `client.js` rows are reported in two tables; locally 85.4% lines 1777/2080 and 251/298 functions — figures move with the tests and are not presented as repository-wide coverage). The real DSH 0.3.0-rc.4 host and real SQLite-provider smoke tests are opt-in and explicitly skipped by default (`DSH_REAL_HOST_SMOKE=1`, `DSH_REAL_NODE`, `DSH_REAL_CLI`, with `DSH_REAL_PLUGIN` able to point at a local tarball). The real-host smoke boots the rc.4 CLI, installs the plugin into an isolated DSH_HOME, seeds a real JSONL Session through the installed provider, authenticates via the real Web session cookie and drives archive → list → footprint → delete dry-run end to end (the real file is ENOENT afterwards); with a real DSH environment the four files (real host, SQLite, generated-client transport against the real handler, protocol) pass 14/14 locally, while CI has no host and a default skip is not a pass.

> **0.8.0 已知残余 / Known residuals:** D4a-#2 已实现 hooks、对话框子组件与纯 helpers 的抽取；剩余 action controllers 留在 `ArchiveSection`，作为已接受的残余债。零依赖格式/语法门已交付，但未安装完整 ESLint/tsc 类型检查（TK-36）；真实宿主/SQLite 冒烟测试默认 skip，部分真实浏览器/手工检查（如 Profiler、实时 HMR）仍属环境边界而非自动化证明；npm 旧版本 `0.7.1`/`0.0.0-stage` 无法 unpublish，仅 deprecated。本页只列实际落地的变更，不表示全部审计发现均已关闭。
> D4a-#2 is implemented with hooks, dialog subcomponents and pure helpers extracted; the remaining action controllers stay in `ArchiveSection` as accepted residual debt. The zero-dependency format/syntax gate is delivered, but full ESLint/tsc type checking (TK-36) is not installed; real-host/SQLite smoke tests are skipped unless opted in, and some real-browser/manual checks (for example Profiler or live HMR) remain environment boundaries rather than automated proof. Old npm versions `0.7.1` and `0.0.0-stage` could not be unpublished and remain deprecated only. This changelog only lists changes that actually landed in the tree and does not mean every audit finding is closed.

## 0.7.1

**发布日期 / Released:** 2026-12-18（发布当时 GitHub `v0.7.1` 指向提交 `e7f3ea7`；该旧标签与 Release 已在 0.8.0 发布时删除，旧 commit 对象可能仍由 GitHub 服务端保留，见 0.8.1 更正）。*本节于 0.8.0 发布期间补记；0.7.1 实际发布时没有变更记录。*

### 修复 / Fixed

- **客户端以 scoped 包名注册（`e7f3ea7`）**：生成的 `client.js` 将模块工厂 id 从无作用域的 `dsh-session-archive` 改为包名 `@aixineiar/dsh-session-archive`，并把整段脚本包进块作用域 `{ ... }`，避免同一页面 realm 重新执行时顶层 `const` 重复声明。宿主按解析到的包名查找客户端工厂，旧 id 不会命中，设置页因此不挂载。
  The generated `client.js` now registers its module factory under the scoped package name `@aixineiar/dsh-session-archive` instead of the unscoped `dsh-session-archive`, and wraps the whole script in a block so a same-realm re-evaluation cannot redeclare top-level `const` bindings. The Host looks up client factories by the resolved package name; the old id did not match and the settings page did not mount.

### 发布事故记录 / Packaging incident

- **npm 上的 0.7.1 不是当时 GitHub `v0.7.1` 的产物**：npm registry 的 0.7.1 tarball 由更早的提交 `05404e2` 构建（发布时间 2026-12-17T15:25:20Z）：`package/client.js` 仍是无作用域 id `dsh-session-archive`，没有上条的块包裹，也没有 scoped id 修复；tarball 缺少 `gitHead` 与 provenance，来源路径指向本地 `file:` 目录。发布当时的 GitHub `v0.7.1` 标签与 Release 附件指向 `e7f3ea7`，源码包含该修复；这些旧标签与 Release 已在 0.8.0 发布时删除、refs 已重写，但旧 commit 对象可能仍由 GitHub 服务端保留并可按完整 SHA 访问（见 0.8.1 更正），本节仅保留记录。
  The npm registry tarball for 0.7.1 was built from the earlier commit `05404e2` (published 2026-12-17T15:25:20Z): its `package/client.js` still uses the unscoped id `dsh-session-archive`, lacks the block wrapper and the scoped-id fix above, and the tarball has no `gitHead` or provenance (its source path points at a local `file:` directory). At release time the GitHub `v0.7.1` tag and Release assets pointed at `e7f3ea7`, which contains the fix; those old tags and Releases were deleted and refs rewritten for 0.8.0, but old commit objects may still be retained by GitHub's servers and accessible by full SHA (see the 0.8.1 correction). This section remains only as a record.
- **影响与处置 / Impact and remediation**：按旧 README 从 npm 安装 0.7.1 的用户看不到设置页与会话菜单动作。`0.8.0` 是从修复后源码重建并已发布的版本；0.8.1 发布后当时 `latest` 为 0.8.1（现为 0.8.2）。对 npm 0.7.1 的逐版本 unpublish 被 registry 以 granular token/2FA 策略的 E403 拒绝，未绕过；已执行 `npm deprecate`，提示其为坏包并升级。npm registry 中已发布的 0.7.1 tarball 未被改写；旧 GitHub 标签/Release 已按维护者决定删除、refs 已重写，但 GitHub 服务端可能仍保留未引用旧 commit 对象（见 0.8.1 更正）。
  Users who installed 0.7.1 from npm under the old README could not see the settings page or conversation-menu actions. `0.8.0` is the published rebuild from the fixed sources; after 0.8.1 the `latest` tag was 0.8.1 (now 0.8.2). Per-version unpublish of npm 0.7.1 was refused by the registry with an E403 based on its granular-token/2FA policy and was not bypassed; npm deprecate was applied to mark it broken and direct users to upgrade. The published npm 0.7.1 tarball itself was not rewritten; the old GitHub tags/Releases were deleted and refs rewritten under the maintainer's decision, but GitHub's servers may still retain unreferenced old commit objects (see the 0.8.1 correction).

## 0.7.0

适配 DSH `0.3.0-alpha.1`：Session 状态与投影缓存的运行时管理迁入 `ctx.sessionData`，缓存的读取门面被删除。
本版本按新 API 重写缓存诊断与重建，并把版本声明放到 0.3.0 区间。
Adapts to DSH `0.3.0-alpha.1`: Session state and the projection cache moved into `ctx.sessionData` and the
cache's read facades are gone; cache diagnose/rebuild is rewritten on the new API and the version
declarations cover 0.3.0.

### 变更 / Changes

- **缓存重建改走 State Map**：`lib/cache-rebuild.js` 不再调用 `sessionProjectionCache.cachedSnapshot` /
  `coldSnapshot`（0.3.0 已删除这两个门面）。列表缓存是否可用改由
  `ctx.sessionProjections.getProjectionsFromCache(header, ['title'])` 回答；重建先用
  `ctx.sessionData.open(id, { mode: 'read' })` 按新 State Map 折一遍日志，把折叠结果按 `session_projcache`
  的记录结构（`{ identity, rows }`）写到该域自己的 `sessions` 表，再用 `checkpointRowsForHeader` 回读确认。
  写边界停在域表，因为日志的写模式打开会往用户日志补恢复标记。记录是否可用由回读确认：只有缓存自己读回来的记录才算重建成功。
  `diagnoseCaches` / `rebuildCaches` 的响应形状与错误码不变；写入被拒或回读不匹配报 `cache-write-unconfirmed`。
  Rebuild now reads through `getProjectionsFromCache`, folds the stored log with a read-mode
  `ctx.sessionData.open`, writes the `{ identity, rows }` record through the `session_projcache` domain's own
  table, and confirms it with `checkpointRowsForHeader`; a refused write or a read-back mismatch is
  `cache-write-unconfirmed`, never a rebuild.
- **版本声明**：`engines.dsh` 与三个 `@deepseek-ai/dsh*` peer 都是 `>=0.3.0-alpha.1 <0.4.0-0`。
  `engines.dsh` and the three `@deepseek-ai/dsh*` peers now declare `>=0.3.0-alpha.1 <0.4.0-0`.
- **cordis peer**：`@deepseek-ai/cordis` 从 `~4.1.0` 改为 `~4.2.0-alpha.4`，与 0.3.0 宿主随包的 cordis 一致。
  The `@deepseek-ai/cordis` peer moves from `~4.1.0` to `~4.2.0-alpha.4`, the cordis version the 0.3.0 host ships.
- **测试**：`tk-34` 按新 API 重写（域表写入、读开释放、写入被拒即未确认），`tk-33` 断言新区间，
  测试夹具补上 0.3.0 的 `sessionProjections` / `sessionData` 面。217 个用例通过，`client.js` 未变。
  `tk-34` is rewritten on the new API, `tk-33` asserts the new range, and the fixture exposes the 0.3.0
  `sessionProjections` / `sessionData` faces. 217 tests pass; `client.js` is unchanged.
- **文档**：README 的能力表、接缝说明与版本门控段同步；`docs/ABSORB-CHECKLIST.md` 的 A8 行记下这次的改法。
  README's capability table, seam notes, and version-gate section are updated; the A8 row of
  `docs/ABSORB-CHECKLIST.md` records the rewrite.

## 0.6.0

界面与宿主原生能力对齐：去掉与宿主重复的复制 ID，打开目录改为打开工作区目录，悬停提示与日期/天数字段
改用宿主注入的原语组件。
UI alignment with the Host's native capabilities: the duplicate copy-id action is removed, the folder opener
now opens the workspace directory, and hover hints / date / days fields use the Host-injected primitives.

### 变更 / Changes

- **移除自加的复制会话 ID**：宿主会话菜单原生自带「复制 Session ID」，插件的行菜单 `copy-id` 行与足迹
  详情面板的复制按钮一并移除（`copySessionId` / `copySessionText` 动作与 4 个词典键 ×8 语删除）。
  Removed the plugin's own copy-session-id surfaces (the row-menu row and the details-panel button); the
  shell's native menu action is the single provider. The action helpers and four dictionary keys ×8
  languages are gone.
- **打开目录 → 打开工作区目录**：`openDir` 不再返回会话产物目录，改为解析会话的**工作区目录**——注册表
  工作区的规范路径优先，其次会话头部 `cwd`；须为绝对路径且调用时仍是现存目录，否则报 `no-workspace` /
  `workspace-missing`。客户端仍不传路径。启动仍经宿主官方 open-in-app 路由，效果与原生「在应用中打开」
  一致；行图标改用宿主自带的工作区文件夹图标 `IconFolderCloseRegular`（经 `contextMenu.icon` 键
  `session-archive.open-dir` 注册）。
  `openDir` now resolves the Session's WORKSPACE directory (the registry's canonical workspace path first,
  the header `cwd` as fallback; must be absolute and still a live directory, else `no-workspace` /
  `workspace-missing`). The client still never supplies a path; launch stays on the official open-in-app
  route, matching the native "open in app" effect. The row glyph is the Host's own workspace folder icon.
- **原生 UI 原语**：悬停提示（行标题完整 id、收藏星标、删除禁用原因）改用宿主注入模块
  `@deepseek-ai/dsh-client-ui-primitives` 的 `Tooltip`；检索关键词/日期范围与闲置天数字段改用其 `Input`
  （`type="search"` / `"date"` / `"number"`）。该模块在 `dsh-web-frontend/dist/assets/index-*.js` 模块表注册，
  经 `require` 取得，不装包；模块缺失时降级为兜底控件（title 提示 / 原生 input）。原语模块不含日历组件，
  日期选择由原生 Input 承载的日期字段提供。
  Hover hints and the search/date/days fields now use the Host-injected primitives module's `Tooltip` and
  `Input`, obtained via `require` from the web frontend module table (no package installed). Fallbacks keep
  the page working without the module. The primitives ship no calendar; the date field is the native Input.

### 保留项 / Retained

R1–R11 全部保持绿；226 个用例通过，client.js 可复现。
All retention items R1–R11 stay green; 226 tests pass and client.js is reproducible.

## 0.5.0

吸收自清单阶段 3–4（A8、A9、A10、A12、A13）；**A11 跨工作区移动按用户决定不吸收**。
Absorbed from checklist phases 3–4 (A8, A9, A10, A12, A13); **A11 cross-workspace move is deliberately not absorbed**.

### 能力面 / Capabilities

- **A8 / TK-34**：缺失列表缓存诊断与重建（`diagnoseCaches` / `rebuildCaches`）。只读头部诊断；重建经官方
  `sessionProjectionCache.coldSnapshot` 冷读路径，写入排在官方域写链上，以匹配回读确认——超时是「未确认」，
  不是取消，已入队写入仍会落盘。客户端回传的身份只作比对令牌，服务端前后两次重取权威头部复核。
  缺源按持久层实例 WeakMap 抑制，日志恢复或探测异常即解除。活跃/驻留/子代理/`im:` 会话永不触碰。
  Missing list-cache diagnose + rebuild through the official cold-read path; the durable write is confirmed by
  a matching read-back (a timeout is unconfirmed, never cancelled). Client-echoed identities are re-validated
  against fresh headers before and after the read. Confirmed-missing sources are suppressed per persistence
  instance; active/resident/subagent/`im:` sessions are never touched.
- **A9 / TK-35、TK-36**：独立收藏域 `session_archive_favorites`（手写 spec，零依赖），不改官方工作区结构；
  读时修剪只认三重物理确证，驻留与读故障一律保留；删除随摘收藏，归档/恢复不丢。闲置整理（`idleArchive`，
  支持 dryRun）保护集：收藏、当前会话、主视图保留/等待交互（客户端事实）、运行中、运行中子代理、待清理、
  活动瀑布；写入时以新权威复核。客户端「撤回上一批」只恢复本文档最近一次归档批次。
  An independent favorites domain (hand-written spec, zero deps) with read-time pruning on confirmed physical
  absence only; delete drops the favorite, archive round-trips keep it. Idle organization with a protection set
  (favorites, current/main-view/interaction facts from the Client, running work, pending deletions, the Host
  activity waterfall) re-validated at write time. The client undo restores exactly the last archive batch.
- **A10 / TK-37**：分批全文检索（`search`，每批 ≤20，可取消，迟到结果不发布）与免恢复只读预览（`preview`，
  前后两次归档成员校验）。正文只取用户/助手文本，排除工具输出、推理与插件注入；大小写折叠映射回原文码元区间，
  截取不裂代理对；日期过滤用本地日界、含结束日当天。读取走 `open(id,'read')` 或活会话自有快照，不激活会话。
  Batched full-text search (cancellable, late results never published) and a restore-free read-only preview
  (archive membership checked before and after). Body is user/assistant text only; case-folded ranges map back
  to original code units; slices never split a surrogate pair; date bounds are local and end-day-inclusive.
- **A13 / TK-39**：对话框焦点守卫（捕获阶段 Escape + `stopImmediatePropagation`，Tab 全陷阱，宿主 Modal
  portal 亦覆盖）；行菜单「复制会话 ID」「打开目录」；`openDir` 只返回插件自宿主布局解析的会话目录（白名单），
  启动经宿主官方 open-in-app 路由；工作区右键「归档全部会话」按注册表 id 服务端解析成员；批量反馈区分
  deleted/deferred。
  A dialog focus guard (capture-phase Escape, full Tab trap, portaled host Modals covered); row-menu copy-id and
  open-folder; `openDir` returns only the plugin-resolved session directory and launches through the Host's
  official open-in-app route; a workspace menu archives by registry id; batch feedback names deferred rows.

### 探索项 / Experimental

- **A12 / TK-38**：新配置 `captureAgentHandles`（**默认 false**）。开启后截获 `agents.create/resume` 返回的
  `AgentHandle`，删除前对已捕获且空闲的驻留会话执行官方 `dispose()`：`sessions.get` 为空、无写回、无 force
  条目；运行中拒绝；dispose 失败回落原 force 路径；未捕获会话行为零变化；卸载完整还原方法与动作守卫。
  据此修订 [`HOST-DELETE-SEAM.md §6`](docs/HOST-DELETE-SEAM.md) 的结论（限安装后会话）。
  New `captureAgentHandles` config (default false). When on, the handle the Host drops is captured; a captured
  idle resident is released through the official disposer before deletion — no force entry, no write-back.
  Running refused; a failed dispose falls back to the force path; uncaptured sessions are unchanged; uninstall
  restores every patch. HOST-DELETE-SEAM.md §6 is revised accordingly (post-install sessions only).

### 保留项 / Retained

R1–R11 全部保持绿；225 个用例通过，client.js 可复现。
All retention items R1–R11 stay green; 225 tests pass and client.js is reproducible.

## 0.4.0

吸收自开源对比清单 [`docs/ABSORB-CHECKLIST.md`](docs/ABSORB-CHECKLIST.md) 的阶段 0–2（A1–A7）。
Absorbed from the open-source comparison checklist, phases 0–2 (A1–A7).

### 删除正确性 / Deletion correctness

- **A1 / TK-29**：会话的 spill 溢写目录（超大工具输出）随删除一并清理；预览计入其字节；清理失败按
  `spill-failed` 记为 incomplete（保留记账、可重试收敛），与 rewind/cache 语义一致。无 spill 后端时披露为零。
  A Session's spill directory (oversized tool output) is removed with it; the preview counts its bytes; a
  surviving removal is an incomplete delete (`spill-failed`), retryable to convergence. No backend → disclosed zero.
- **A2 / TK-30**：新增孤儿子代理诊断与一键清理（`orphans` / `cleanOrphans` 路由操作，支持 dryRun）。
  两条硬门槛：只认 `origin:'subagent'`，且父会话经三重物理确证缺失；父会话仍在或读取异常一律跳过。
  运行中拒绝、驻留延迟（经 `admitSubagents` 票据，而非 force）。页面维护行新增卡片。
  Orphan-subagent diagnose + one-click clean. Two hard gates: only `origin:'subagent'`, and the parent
  confirmed physically absent three ways. Running refused, resident deferred (via an `admitSubagents`
  ticket, not `force`). New maintenance card.
- **A3 / TK-28**：物理缺失三重确证（`findLog` → 存储根扫描 → `stat`），修复坏头部会话被误判幽灵进而清记账的
  误判面；`stat` 自身抛错时接受「删前存在 + 删后物理消失」的附加证据并 warn（`via:'physical'`），不替换严格默认；
  遗留缓存清理逐键确证后才摘。读故障一律不判缺失。
  Triple physical-absence confirmation fixes the corrupt-header ghost misclassification; a throwing `stat`
  accepts physical evidence (existed-before + gone-now) with a warn, never replacing the strict default;
  residue purge confirms each key. A read fault is never "absent".
- **A4 / TK-31**：工件删除阶段（缓存→日志→证明→rewind→spill）包进宿主 `workspaceRegistry.enqueueOperation`
  串行队列，与宿主归档写共享串行点；探测不到则回落 per-id 守卫。**记账阶段不入队**——宿主公开方法
  （unarchive/unpin）自身入队，整批包裹会自等待死锁。级联无重入死锁。
  The artifact span shares the registry's serial write queue; bookkeeping stays outside the slot because the
  registry's public methods enqueue themselves (a whole-batch wrap would deadlock). No cascade re-entrancy.

### 部署面 / Deployment

- **A5 / TK-32**：新增配置 `allowRemotePeers`（默认 false）。仅当宿主声明非回环 authority（非回环 bind 或
  `--trusted-host`）时放宽回环对端限制；Host/Origin/token TTL 规则全部不变。默认行为零变化。
  New `allowRemotePeers` config (default false). Relaxes the loopback-peer check only when the deployment
  declares a non-loopback authority; Host/Origin/token rules unchanged. Default behaviour is byte-for-byte identical.

### 工程 / Engineering

- **A6 / TK-33**：`engines.dsh: ">=0.2.2-rc.1 <0.3.0-0"` 安装期硬门控（由 `dsh-app-boot/plugin-compatibility`
  强制执行）；运行时接缝断言拒载不变。
  Hard install-time version gate via `engines.dsh`; the runtime seam assertions still refuse mount.
- **A7**：双语 changelog；TK 编号回归用例；`verify` 脚本（`node --test test/` + `build-client.mjs --check`）；
  CI 工作流。
  Bilingual changelog, TK-numbered regressions, a `verify` script, and a CI workflow.

### 保留项 / Retained

R1–R11 全部保持绿：dryRun 预览与导出、rewind/schedule/unpin 清理、运行中拒绝（force 也不例外）、
force 写回收割、五权威终验、lock/未知项保留、输入加固与脱敏、删除接缝前向兼容、observedName 漂移容忍、
删前主视图让位与回滚。170 个用例通过。
All retention items R1–R11 stay green; 170 tests pass.

## 0.3.3 及更早 / 0.3.3 and earlier

见 git 历史与 `docs/PLAN-0.3.*.md`。See git history and `docs/PLAN-0.3.*.md`.
