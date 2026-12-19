# 吸收优化清单：dsh-session-archive ← dsh-archive-manager

| 元信息 | 值 |
|---|---|
| 生成日期 | 2026-11-27 |
| 开源基线 | `MichengAI/dsh-archive-manager` @ `2f3a888348df473bff8ec4f160708bc51cc81d2e`（main，package 版本 1.5.0） |
| 本地基线 | `dsh-session-archive` 0.3.3（本仓库当前工作区） |
| 性质 | 只读对比分析的派生清单；0.4.0 落地阶段 0–2，0.5.0 落地阶段 3–4（A11 按用户决定不吸收），0.6.0 界面与宿主原生能力对齐；原“未发布”收敛按用户决定摘除收藏/撤回、日历退回原生 Input、菜单调序、移除检索/预览，最终合入已发布的 0.8.0 |
| 行号约定 | 开源链接为上述 commit 的 permalink；本地链接相对本文件（`docs/`），行号对应分析时工作区 |

## 实施状态（0.4.0 / 0.5.0 / 0.6.0 / 未发布）

> **历史文档提示（0.8.0/0.8.1 发布时补注；0.8.2 发布时更新）**：本清单是 0.4.0–0.6.0 吸收过程的记录，其中的“未发布”指当时的未发布工作树，最终随 0.8.0 一并发布（**0.8.0 已于 2026-12-18 发布；0.8.1 为同日的文档准确性修正补丁；0.8.2 已于 2026-12-20 发布，当前 npm/GitHub latest 为 0.8.2**）。条目里提到的宿主注入原语（`@deepseek-ai/dsh-client-ui-primitives`、`dsh-client-store`）、检索/只读预览、日期范围与日历字段只是当时实现，很多已被移除或替换；0.8.0/0.8.1 曾改为控件全部自供，**0.8.2 起按用户要求恢复宿主原生 UI 组件优先（`@deepseek-ai/dsh-client-ui-primitives`，在 `dsh.client.external` 声明），模块或导出缺失时回退自供；仍不直接 require `dsh-client-store`**。现行能力、配置限制与删除语义以 [README](../README.md) 与 [CHANGELOG](../CHANGELOG.md) 为准。

| 项 | 状态 | 回归用例 | 落地说明 |
|---|---|---|---|
| A1 spill 随删 | ✅ 已落地 | `test/tk-29-spill.test.js` | `footprint.spillDirOf/scanSpillDir` + service `removeSpill`；失败按 `spill-failed` incomplete（采纳本地严语义，非开源仅 warn） |
| A2 孤儿兜底 | ✅ 已落地 | `test/tk-30-orphans.test.js` | service `diagnoseOrphans/cleanOrphans` + 路由 `orphans/cleanOrphans` + 页面卡片；经 `admitSubagents` 票据（非 force），驻留延迟、运行拒绝 |
| A3 三重确证 | ✅ 已落地 | `test/tk-28-physical-absence.test.js` | `footprint.physicalAbsence/projectDirsOf`；planOne ghost 分支与 purgeResidue 接入；verifyLogGone 增 stat 抛错/statBlind 物理证据路径（不替换严格默认） |
| A4 共享串行队列 | ✅ 已落地（粒度修正） | `test/tk-31-operation-queue.test.js` | **只包工件删除阶段**，非整批入口：宿主公开方法 unarchive/unpin 自身入队，整批包裹会自等待死锁。本地级联已预先展平，工件阶段 per-id 入队即正确粒度 |
| A5 部署面放宽 | ✅ 已落地 | `test/tk-32-remote-peer.test.js` | Config `allowRemotePeers`（手写 Standard Schema，零依赖）；仅宿主声明非回环 authority 时放宽对端检查，token/Origin/Host 不变 |
| A6 版本硬门控 | ✅ 已落地 | `test/tk-33-version-gate.test.js` | `engines.dsh` 由 `dsh-app-boot/plugin-compatibility` 安装期强制；peer 保留（engines 存在时 peer 不参与判定，故不去 optional）。**0.8.0 更新**：`engines.dsh` 与三个 `@deepseek-ai/dsh*` peer 下界收窄到实测 `>=0.3.0-rc.4 <0.4.0-0`；cordis peer 保持 `~4.2.0-alpha.4`（满足 rc.4 宿主随包的 4.2.1）；无 rc.1–rc.5 逐版本矩阵 |
| A7 发布纪律 | ✅ 已落地 | 全部 TK 用例 | 双语 `CHANGELOG.md`、`verify` 脚本、`.github/workflows/ci.yml`。**0.8.0 更新**：新增零依赖 `scripts/check-format.mjs` / `scripts/check-release.mjs`、CI 的 Node 22/24/26 矩阵与真实 tarball 门、手动 `release.yml`（Trusted Publishing 配置，默认 dry-run；0.8.0 实际因 Trusted Publisher 未生效改用本地认证发布、无 provenance）；0.8.1 同为本地认证发布、无 provenance，仅修正文档。完整 ESLint/tsc 未安装（残余工具缺口） |
| A8 缓存重建 | ✅ 已落地（0.5.0；0.7.0 随 0.3.0 重写） | `test/tk-34-cache-rebuild.test.js` | `lib/cache-rebuild.js` + service `diagnoseCaches/rebuildCaches`；0.3.0 删除了 `coldSnapshot`/`cachedSnapshot`，改为 `ctx.sessionData` 读开折叠 + 按域记录结构写入 `session_projcache` 表，再用 `checkpointRowsForHeader` 回读确认（写失败/回读不匹配=未确认）；缺源按持久层实例 WeakMap 抑制；身份服务端前后复核 |
| A9 收藏/闲置/撤回 | ✅ 闲置已落地（0.5.0）；**收藏/撤回按用户决定整体摘除（未发布）** | `test/tk-36-idle.test.js` | 闲置谓词+保护集+写入时复核保留；`lib/favorites.js`、`setFavorite`/`favorites` 路由、行内星标、撤回维护行、词典与 tk-35 用例一并移除；闲置不再受收藏存储 gating |
| A10 检索/预览 | ⛔ **已移除（0.5.0 曾落地；未发布清理中移除）** | — | 按用户要求整条移除设置页检索工具栏（关键词、更新日期范围、检索按钮）、检索结果与只读预览，以及仅为它们服务的路由、归档服务数据路径、专用样式、8 语词典与回归用例；不再提供检索/预览能力 |
| A11 跨工作区移动 | ⛔ 不吸收 | — | 用户决定（2026-11-27）：不需要。驻留释放依赖已由 A12 单独落地 |
| A12 AgentHandle 真释放 | ✅ 已落地（0.5.0，实验默认关） | `test/tk-38-lifecycle.test.js` | `lib/lifecycle.js` 捕获 create/resume 返回句柄；`captureAgentHandles` 默认 false；已捕获空闲驻留删前 dispose，无 force 条目；未捕获零变化；卸载还原；`HOST-DELETE-SEAM.md §6` 已修订 |
| A13 UX 补强 | ✅ 已落地（0.5.0，0.6.0 修订；0.8.0/0.8.1 自供，0.8.2 恢复原生优先） | `test/tk-39-ux-host.test.js` + client.test.js | DialogGuard 捕获阶段 Escape+Tab 全陷阱；`openDir` 解析**工作区目录**（注册表路径优先/头部 cwd 兜底/须现存）+官方 open-in-app 启动+宿主工作区图标；工作区菜单按注册表 id；批量反馈区分 deferred。0.6.0 曾把复制 ID 交还宿主原生菜单、把悬停提示/日期/天数改用宿主注入原语 `Tooltip`/`Input`；0.8.0/0.8.1 曾全部自供；**0.8.2 起恢复原生 UI 组件优先并在 `dsh.client.external` 声明 `@deepseek-ai/dsh-client-ui-primitives`，缺失时回退自供，仍不直接 require `dsh-client-store`；日期筛选字段已随检索/预览移除** |

保留项 R1–R11 全部保持绿（历史：未发布清理移除检索/预览后共 206 用例通过；0.8.0 修复轮后的用例数以实际 `node --test` 与 CHANGELOG 为准）。A12 已落地，`HOST-DELETE-SEAM.md §6` 结论已按「安装后会话可捕获」修订；一等 `release(id)` 接缝仍为长期建议。

优先级定义：

- **P0**：删除正确性 / 覆盖面缺口，低风险，建议优先吸收。
- **P1**：部署面与工程纪律，中风险或纯工程收益。
- **P2**：删除之外的能力面，可选；含一项高风险 exploratory。

每项含：开源证据（做了什么）→ 本地缺口证据（现状）→ 吸收方案（落在哪个文件/函数）→ 权衡 → 验收要点。
文末附「保留项」（吸收时不得回归的本地优势）与「反向清单」（本地已优、可反哺上游）。

---

## 一、P0：删除正确性与覆盖面

### A1. spill 溢写目录随会话删除

- **工作量**：小｜**风险**：低
- **开源证据**：[`cleanSpill`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L1199-L1212) 读 `ctx.get("spillStore").root`，用 `@deepseek-ai/dsh-spill-local` 的 `sessionDir(root, sessionId)` 定位按会话溢写目录并 `rm recursive/force`，失败仅 warn；在 [`deleteSessionCore` 第 1008 行](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L1005-L1009) 于转录删除前调用；类型见 [`host-compat.ts:42`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/host-compat.ts#L42)，peer 依赖见 [`package.json:65`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/package.json#L65)。
- **本地缺口证据**：`lib/` 全文无 `spill`；足迹分类只有 generation/derived/lock/unknown（[`footprint.js:174-188`](../lib/footprint.js#L174-L188)）；删除流水线 [`deleteOne`](../lib/archive-service.js#L1226-L1349) 与预览 [`previewOf`](../lib/archive-service.js#L784-L816) 均无 spill 阶段/字段。删除后 spill 目录残留。
- **吸收方案**：
  1. `lib/footprint.js` 增 `spillDirOf(ctx, id)`：探测 `ctx.get('spillStore')?.root`，镜像 `dsh-spill-local` 的 `sessionDir` 命名（或加 optional peer 直接 import，与现有 `peerDependenciesMeta` 风格一致）。
  2. `previewOf` 增 `spill: { files, bytes }`，计入对话框总量。
  3. `deleteOne` 在日志证明消失后增 spill 阶段。**建议按本地 rewind/cache 语义处理失败**：`markPartial(..., 'spill', 'spill-failed', ...)` 保留记账等重试，而不是开源的仅 warn——spill 含工具输出正文，属用户内容，符合本地「残留用户内容 ≠ 完成」原则（[`archive-service.js:1307-1314`](../lib/archive-service.js#L1307-L1314)）。
  4. 无 `spillStore` 服务时跳过并在详情说明规则（对齐附件的披露方式，[`README:71-72`](../README.md#L71-L72)）。
- **权衡**：开源 best-effort 更轻；本地 incomplete 语义更严。推荐后者，与既有 `rewind-failed`/`cache-failed` 一致。
- **验收要点**：预览含 spill 字节；故障注入 spill rm 失败 → `complete:false` + `remaining:'spill-failed'` + 记账保留、再删收敛；无服务时不报错且详情披露。

### A2. 孤儿子代理诊断 + 一键清理（级联失败的兜底网）

- **工作量**：中｜**风险**：中（误判母会话缺失会误删）
- **开源证据**：[`isOrphanSubagent`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L1221-L1230) 五条件：`origin==='subagent'`、合法 `parentSession`、自身非驻留、母会话不在已知集合/内存、**母会话三重确证物理缺失**且自身工件存在；[`diagnoseOrphanSubagents`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L1237-L1285) 带占用字节；[`cleanOrphanSubagents`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L1292-L1326) 对显式传入 id 也复核孤儿特征，母会话尚存则 skip。级联本身尽力而为（[`deleteDescendants` 失败仅 warn](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L1182-L1196)），漏掉的子代理由此兜底。
- **本地缺口证据**：[`README:269-270`](../README.md#L269-L270) 明确孤儿「要清只能手工删除对应目录（本插件不猜归属）」；列表只报 `untrackedStored` 计数（[`listSessions`](../lib/archive-service.js#L511-L613)）；无 orphan 操作。本地级联失败逐条报告但无兜底。
- **吸收方案**：service 增 `diagnoseOrphans` / `cleanOrphans`（复用 A3 的三重确证）；路由增 `op:'orphans'` / `op:'cleanOrphans'`（支持 `dryRun`）；页面维护行增卡片（对齐现有「清理遗留缓存」卡片形态，[`README:74-77`](../README.md#L74-L77)）。清理只认 `origin==='subagent'`，运行中/驻留拒绝，显式 id 复核。
- **权衡**：本地「不猜归属」是刻意保守；吸收后仍保持「只认 subagent 标记 + 母会话物理确证」两条硬门槛，不扩大到普通会话。
- **验收要点**：母会话 `findLog` 抛错（读故障）→ 不判孤儿；运行中孤儿拒绝；`dryRun` 只读；显式 id 非孤儿 → skipped；清理后 `untrackedStored` 计数下降。

### A3. 物理缺失三重确证 + 回读容错（修 ghost 误判面与 stat 卡死）

- **工作量**：中｜**风险**：中
- **开源证据**：[`sessionArtifactMissing`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L647-L686)：`findLog`（纯物理探测）→ 存储根逐项目目录扫描 → `stat` 兜底；注释明确官方 jsonl 的 `stat()` 在首行 JSON 损坏/空文件时也返回 `undefined`，不能单凭 stat 判不存在。[`pruneUnknownArchivedSessionIds`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L691-L732) 只在三重确证后摘归档条目。删后回读容错：[`removeTranscriptDirectory:1109-1129`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L1109-L1129) 在 `stat` 自身抛错时，接受「删前确实存在 + 删后路径已消失」的物理证据并 warn。
- **本地缺口证据**：[`planOne:748-755`](../lib/archive-service.js#L748-L755) 在 `snapshot === undefined` 时直接判 `ghost`/`no-artifact`，**不做物理扫描**——坏头部会话（文件在、stat 返回空）存在被误判幽灵进而清记账的误判面；[`verifyLogGone:1073-1084`](../lib/archive-service.js#L1073-L1084) 把 stat 抛错一律判 `stat-failed` 拒绝，坏 stat 场景永久删不动；遗留缓存清理依赖 list/live/archive 权威（[`README:74-77`](../README.md#L74-L77)）。
- **吸收方案**：
  1. `lib/footprint.js` 增 `physicalAbsence(ctx, id)`：`findLog` 探测 → `encodeSegment` 根扫描 → `stat`，任一「存在」证据即非缺失；读故障一律返回「非缺失」（保守）。
  2. `planOne` 的 ghost 分支与 `purgeResidue` 改用该确证；批量场景预取一次根目录列表复用（避免 O(projects×ids)）。
  3. `deleteLogs`/`verifyLogGone` 增**附加证据路径**：stat 抛错时若「删前存在 + 删后物理消失」成立则接受并 warn（`facts.via` 标注），**不替换**现有严格默认。
- **权衡**：保留本地严格性为默认，只在 stat 自证失败时引入物理证据，避免把「stat 坏了」当成「删成功了」。
- **验收要点**：坏头部夹具（首行损坏、文件存在）不判 ghost；stat 抛错 + 物理已消失 → 接受 + warn；stat 抛错 + 物理仍在 → 拒绝；读故障不判缺失。

### A4. 与宿主写入共享串行队列

- **工作量**：小｜**风险**：中（重入）
- **开源证据**：[`deleteSession`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L966-L971) / [`deleteArchivedSessions`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L887-L918) 全部经宿主 `enqueueOperation`，与宿主自己的 workspace 写串行；[`deleteSessionCore` 注释](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L972) 明确「级联路径已持有操作链，绝不能再入队」；类型见 [`host-compat.ts:59`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/host-compat.ts#L59)。
- **本地缺口证据**：仅 per-id `inFlight` 守卫（[`deleteOne:1227-1231`](../lib/archive-service.js#L1227-L1231)）；[`deleteMany`](../lib/archive-service.js#L1402-L1424) 与宿主归档写之间无共享串行点。
- **吸收方案**：探测 `ctx.workspaceRegistry.enqueueOperation`；在 `deleteMany`/`archiveMany`/`unarchiveMany`/`purgeResidue` **整批入口**包一层（不在 per-id 包，避免级联重入死锁）；无该服务时回落现有守卫。
- **权衡**：队列是宿主内部扩展点（开源 host-compat 也如此声明），与本地「接缝断言」风格一致——探测不到就降级，不硬依赖。
- **验收要点**：故障注入慢队列下，宿主 `archiveSession` 与插件 delete 串行不交错；级联无死锁；无队列服务行为不变。

---

## 二、P1：部署面与工程纪律

### A5. 部署面对齐宿主栅栏（可选放宽回环对端限制）

- **工作量**：中｜**风险**：中高（安全面变化，需威胁模型评审）
- **开源证据**：删除等能力经 Typert 挂到官方 `workspaceRegistry`（[`ARCHIVE_REMOTE_METHODS`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L162-L177)），鉴权完全交给宿主 `/api` 栅栏，因此反代/异机只要宿主 UI 可用即可用；自有路由仅用于低危设置项（[`index.ts:38-59`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/index.ts#L38-L59)）。
- **本地缺口证据**：路由只认回环对端（[`README:135-138`](../README.md#L135-L138)、[`README:250-261`](../README.md#L250-L261)）；反代需 `--trusted-host`，异机（含本机用 LAN IP）直接不可用。这是刻意边界，但部署面确实窄。
- **吸收方案**（推荐小改，不推荐短期 overlay）：
  1. `lib/route.js` 的 `admits()` 增可选模式：读取宿主 `webStartup.trustedHosts` + 监听绑定地址，当宿主**显式声明**非回环 authority 时允许非回环对端，与宿主 `/api` 栅栏同源。
  2. 保留 token TTL、`Origin` 与 `Host` 端口逐字相等、`Content-Type` 要求、拒绝 `rule` 码全部不变。
  3. 默认仍严格回环；放宽为配置 opt-in，并在 README 更新威胁模型说明。
- **权衡**：Typert overlay（见 A12/A13 架构路线）能彻底复用宿主鉴权，但需 patch 官方实例，违背本地「不碰宿主内部」原则，列为远期。
- **验收要点**：`--trusted-host` 反代场景握手成功；未声明的非回环仍拒 + `rule` 码；token 过期/多标签路径不变；默认模式行为零变化。

### A6. 宿主版本硬门控 + RC 矩阵验证

- **工作量**：小｜**风险**：低
- **开源证据**：[`package.json:9`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/package.json#L9) `engines.dsh: ">=0.2.2-rc.1 <0.3.0-0"`，[全量 peer 区间](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/package.json#L53-L70)，`test:matrix`/`test:latest`/`verify` 脚本（[package.json:43-47](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/package.json#L43-L47)）。
- **本地缺口证据**：[`package.json:35-54`](../package.json#L35-L54) peer 为 `0.2.x` 且全部 optional；[`README:273-274`](../README.md#L273-L274) 明确「宿主版本无硬门控……接缝缺失会明确拒载」。
- **吸收方案**：`engines.dsh` 写实测区间；核心 peer 去 optional；增 `test:matrix`（rc.1–rc.5 安装 + 接缝断言 + 删除冒烟）。
- **验收要点**：0.3.0 安装期被拦；矩阵全绿；接缝断言拒载日志仍清晰。

### A7. 发布工程纪律

- **工作量**：小｜**风险**：低
- **开源证据**：issue 编号回归测试（`test/issue88-*`、`issue90-*`、`issue92-*`、`issue99-*`、`issue111-*`、`issue115-*`）；双语 [`CHANGELOG.zh-CN.md`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/CHANGELOG.zh-CN.md)；8 语 README + `locale meta.detail` 按语言路由；`scripts/release-preflight.ps1`；`.github/workflows` CI。
- **本地缺口证据**：[`test/`](../test/service.test.js) 覆盖深但无 issue/TK 编号回归、无 changelog、无 CI 矩阵；docs 已有 TK 编号传统（[`HOST-DELETE-SEAM.md:3`](../docs/HOST-DELETE-SEAM.md#L3) TK-27）可沿用。
- **吸收方案**：双语 changelog；每个修复配 TK 编号回归用例；CI 跑 `node --test test/` + `build-client.mjs --check`；locale `meta.detail` 路由本地化文档。
- **验收要点**：每项修复可追溯到编号用例；CI 绿；插件详情页按语言显示文档。

---

## 三、P2：能力面（可选）

### A8. 缺失列表缓存重建

- **工作量**：中｜**风险**：低
- **开源证据**：[`diagnoseSessionCaches`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L762-L787) / [`rebuildSessionCaches`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L816-L864)：只读头部+官方缓存诊断，逐条读日志重建；[eligibility](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L752-L756) 排除 subagent/`im:`/驻留/活跃；读前读后双重身份复核；[`cacheSourceMissing` + 缺源抑制 WeakMap](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L788-L804) 避免清不掉的常驻警示；冷写入排进官方域写链。
- **本地缺口证据**：只清孤儿缓存，不重建缺失（[`README:74-77`](../README.md#L74-L77)）。
- **吸收方案**：service 增 `diagnoseCaches`/`rebuildCaches`，经官方 `sessionProjectionCache` 写入；复用 A3 确证判缺源；抑制表按原始实例 WeakMap。
- **验收要点**：缺缓存会话重建出标题；坏源跳过+抑制；活跃/驻留会话永不触碰；超时不取消已入队写入。

### A9. 收藏 + 闲置整理保护 + 批量撤回

- **工作量**：中｜**风险**：低
- **开源证据**：[`idleArchiveCandidate`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/archive-organizer.ts#L43-L49) 排除收藏/当前/`retainedBy.mainView`/运行中/运行子代理/等待交互/pending；[`createSessionOrganizer` 写入时复核](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/archive-organizer.ts#L89-L94)（收藏查询期间状态可能变，重取快照再判）；[`favoriteSessions` 读时修剪](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L614-L626)（实时会话可能未落盘，索引未知/读失败不作删除依据）；[独立收藏域](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L24-L28) 不改官方结构。
- **本地缺口证据**：保留策略仅提示（[`README:238`](../README.md#L238)）；无收藏、无闲置整理、无「撤回上一批」。
- **吸收方案**：独立 storage domain 存收藏；闲置谓词 + 保护集；客户端 `lastArchive` 实现撤回（仅页面未刷新前有效）；写入时复核。
- **验收要点**：保护集排除正确；撤回只影响本批；收藏在归档/恢复后不丢；读故障不误修剪。
- **未发布摘除（用户决定）**：收藏功能不需要、撤回上一批不需要（且手动取消归档后仍显示可撤销）——两者整体移除：`lib/favorites.js` 删除，service 的 `readFavoriteState/favoriteSessions/setFavorite/forgetFavorite` 与 idle 的 favorites guard 删除，路由 `favorites/setFavorite` 删除，客户端星标/`lastArchive`/撤回维护行删除，词典 6 键×8 语删除，`tk-35` 删除、`tk-36` 重写为 `tk-36-idle.test.js`（写入复核改以「候选/写入两遍之间 running 变化」验证）。闲置整理保留，保护集只剩调用方/宿主事实。

### A10. 全文检索 + 免恢复只读预览（已移除）

- **状态：已移除（未发布清理，用户决定）**。本项原于 0.5.0 落地；未发布清理中整条移除设置页检索工具栏（关键词、更新日期范围、检索按钮）、检索结果、只读预览及其专用数据链路、样式、8 语词典与回归用例。以下仅保留 0.5.0 吸收时的历史记录，不代表现行能力。
- **工作量**：中｜**风险**：低
- **开源证据**：[`extractConversation`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/archive-discovery.ts#L81-L96)（只取 user/assistant 文本，排除工具/推理/系统）；[`findTextRange`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/archive-discovery.ts#L120-L134) 大小写折叠码元映射回原文；[`sliceWholeCharacters`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/archive-discovery.ts#L136-L141) 代理对安全截取；[`dayBoundary`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/archive-discovery.ts#L143-L150) 本地日界、结束日含当天；[`searchArchiveBatches`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/archive-discovery.ts#L161-L172) 20 条分批 + abort + 进度；[`readArchivedConversation` 前后两次 ensureArchived](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L554-L562)。
- **本地缺口证据**：只有足迹详情，无内容视图（[`README:23`](../README.md#L23)）。
- **吸收方案**：宿主只读 `open(id,'read')` 取事件，不激活会话；分批检索 + 取消；Unicode 安全高亮；本地日界日期过滤。
- **验收要点**：预览不改归档状态；正文不含工具输出/推理；代理对截取不裂字；取消后迟到结果不发布。

### A11. 跨工作区移动

- **工作量**：大｜**风险**：高
- **开源证据**：[`scanFirstZstdFrame`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/session-move.ts#L107-L142) + [`rewriteSessionArtifactCwd`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/session-move.ts#L149-L170)（只重压缩 zstd 首帧改 cwd，历史块逐字节不变）；[事务](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/session-move.ts#L404-L514)：备份 rename → stage 写 → rename → 回读 → **先挂目标再解来源** → 失败按「工件→索引→来源→目标」回滚 + `AggregateError`；「来源全恢复后才摘目标关联」防两边丢失。
- **本地缺口证据**：无移动能力。
- **吸收方案**：独立 `op:'move'`；驻留会话依赖 A12 真释放，否则拒绝并提示先关闭（开源 1.4.1 即此保护）；subagent/运行中拒绝；目标同名工件拒绝覆盖。
- **验收要点**：各阶段故障注入全回滚（工件+索引+记账）；回滚失败聚合上报；成功后备份清理。

### A12. AgentHandle 捕获 → 删除前真释放（exploratory）

- **工作量**：大｜**风险**：高（monkey-patch 宿主服务）
- **开源证据**：[`installSessionLifecycle`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/session-lifecycle.ts#L66-L146) 包装 `agents.create/resume`，在宿主丢弃句柄前截获 `AgentHandle`，给 `send/followup/runMaintenance/steer/inject` 加迁移守卫，`agent/disposed` 清理，卸载完整还原；[`withReleasedSession`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/session-lifecycle.ts#L170-L265) dispose → 操作 → `sessionController.resolveAgent` 重挂 → `workingDirectory.set`，`AsyncLocalStorage` 迁移上下文放行自身重挂。
- **本地缺口证据**：[`HOST-DELETE-SEAM.md §6:90-123`](../docs/HOST-DELETE-SEAM.md#L90-L123) 结论「任何第三方插件都拿不到那个 disposer」，据此只能 force 删磁盘 + 收尾扫描（[`deleteOne:1249-1255`](../lib/archive-service.js#L1249-L1255)、[`compensate`](../lib/archive-service.js#L1468-L1563)）。开源证明该结论对**插件安装后创建/恢复的会话**不成立。
- **吸收方案**：可选 release 接缝——捕获句柄；删除前若已捕获且空闲 → `handle.dispose()` → 删 → 不留 force 条目；未捕获仍走现有 force 路径。同步修订 §6 文档结论。
- **权衡**：与本地「不碰宿主内部」原则冲突；只覆盖安装后会话；守卫必须可卸载。**默认关闭**，作为实验开关。
- **验收要点**：已捕获驻留空闲会话删后 `sessions.get` 为空、无写回、无 force 条目；未捕获行为零变化；卸载还原原方法；运行中拒绝。

### A13. UX 细节补强

- **现状（先读）**：下方 0.6.0 与“未发布修订”是历史记录。0.8.0/0.8.1 曾把控件与图标全部改为插件自供；**0.8.2 起按用户要求恢复宿主原生 UI 原语优先**：设置页从 `@deepseek-ai/dsh-client-ui-primitives` 取 `Button`、`SegmentedControl`、`Modal`、`Toast`、`Checkbox`、`Input`、`Tooltip`、`MenuItemButton` 与图标，并在 `dsh.client.external` 声明；宿主未提供模块或某个导出缺失时，对应控件/图标回退到插件自供实现。仍不直接 require `dsh-client-store`。检索/只读预览与日期范围字段早已整体移除（现无日期筛选控件），仅「整理闲置」保留闲置天数输入。历史行里的原语/日期字段不代表全部现行实现。
- **工作量**：小～中｜**风险**：低
- **开源证据**：侧栏就地确认卡片 [Escape 捕获阶段 `stopImmediatePropagation` + 删除中拦截全部 Tab 的完整焦点陷阱](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/client.ts#L4240-L4349)；[原生菜单挂载检测避免 slot/原生双入口蒸发](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/client.ts#L3838-L3849)；[批量反馈区分 deleted/skipped](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/client.ts#L2411-L2426)；[资源管理器路径白名单](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/explorer-path-policy.ts#L22-L30)；[主工作区大面板](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/sidebar-entry.ts#L287-L318)；[复制会话 ID](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/client.ts#L1242-L1248)。
- **本地缺口证据**：行菜单对话框 [`SessionDeleteConfirm`](../src/client/62-delete.part#L255-L309) 依赖 `dialogOf` 兜底焦点陷阱（[`README:208-210`](../README.md#L208-L210)）；无打开目录/工作区右键/大面板。
- **吸收方案**：强化 `dialogOf` 焦点陷阱与 Escape；路由增 `op:'openDir'`；`contextMenus.register({target:'workspace'})` 增工作区菜单。
- **验收要点**：键盘全程可操作；打开目录只返回宿主事实解析的目录；菜单不重复/不蒸发。
- **0.6.0 修订（历史记录；用户反馈）**：① 宿主会话菜单原生自带「复制 Session ID」，插件自加的复制按钮（行菜单 `copy-id` 行 + 详情面板按钮）**移除**，避免双入口；② `openDir` 原返回会话产物目录，改为返回**工作区目录**——注册表工作区规范路径优先、其次会话头部 `cwd`，须为绝对路径且调用时仍为现存目录（否则 `no-workspace`/`workspace-missing`），启动效果与原生「在应用中打开」一致，行图标用宿主自带工作区文件夹图标 `IconFolderCloseRegular`；③ 悬停提示（行标题 id/禁用原因）与检索日期/闲置天数字段当时改用宿主注入的 `@deepseek-ai/dsh-client-ui-primitives` 的 `Tooltip`/`Input`（该模块在 `dsh-web-frontend/dist/assets/index-*.js` 模块表注册，经 `require` 取，不装包；原语不含日历组件，日期字段即原生 Input）。0.8.0 曾彻底移除这些 UI 原语/客户端 store 的 `require`，控件与图标改为插件自供；**0.8.2 起按用户要求恢复原生 UI 原语优先（含 Tooltip/Input，缺失时保留已有自供 fallback 与 a11y 修复），仍不直接 require `dsh-client-store`；检索日期字段已随检索/预览移除**。
- **未发布修订（历史记录；用户反馈，后合入 0.8.0）**：① 日期范围曾改插件自绘月历（借鉴宿主 schedule `DatePicker`/`PickerPopover` 视觉语言），试用后按用户决定**退回上一版** `Input type="date"` 日期字段（`61-date.part`、日历词典 13 键×8 语、月历用例一并移除）。**该日期范围字段随后在未发布清理中随检索工具栏与只读预览整体移除，现无日期筛选控件；“日期字段”表述仅指这段历史**。② 闲置天数「双层输入框」根因＝原生 Input wrapper 已带 chrome 而插件 CSS 仍给内层 input 画边框——内层只留排版，宽度上移到 wrapper（`.sa-idleField`）；0.8.0/0.8.1 曾改为插件自供控件，0.8.2 起恢复宿主原生 Input（缺失时仍走自供 fallback），`.sa-idleField` 再次用于原生 wrapper。③ 行菜单「打开工作区目录」与「归档会话」调位：open-dir 独立注册 `order: 500`（footer 块按 order 排序，原生归档 600），删除行保持 700。

---

## 四、保留项：吸收时不得回归的本地优势

| # | 保留项 | 本地证据 | 回归测试要点 |
|---|---|---|---|
| R1 | dryRun 影响预览 + 导出删除清单 | [`previewOf`](../lib/archive-service.js#L784-L816)、[`README:22`](../README.md#L22) | 预览字段齐全（代次/派生/rewind/未知/lock/缓存/级联拆分/schedule 删留/驻留）；导出可用 |
| R2 | rewind 快照随删 + 失败 incomplete | [`removeRewind`](../lib/archive-service.js#L909-L924)、[`deleteOne:1298-1305`](../lib/archive-service.js#L1298-L1305) | `rewind-failed` → `complete:false` + 记账保留 |
| R3 | schedule 只经调度器服务删 active target | [`releaseSchedule`](../lib/archive-service.js#L1150-L1179)、[`schedule.js:201-234`](../lib/schedule.js#L201-L234) | 无服务 → 0 删除 + 披露；paused/ended/参与者保留 |
| R4 | 运行中拒绝（force 也不例外） | [`admitStage:1198-1201`](../lib/archive-service.js#L1198-L1201) | force 请求运行中仍 `running` 拒绝 |
| R5 | force 收尾队列 + 写回复活收割 | [`tombstones.js`](../lib/tombstones.js)、[`compensate:1502-1535`](../lib/archive-service.js#L1502-L1535) | 写回再删；7 天 TTL / 12 次失败上限 / 损坏自愈 |
| R6 | 五权威终验 + unpin | [`verifyGone`](../lib/archive-service.js#L1099-L1117)、[`releaseAccounting:1064-1068`](../lib/archive-service.js#L1064-L1068) | `still-pinned` → partial；unpin 幂等 |
| R7 | 未知项 + session.lock 保留 | [`footprint.js:21-22`](../lib/footprint.js#L21-L22)、[`leftoversOf`](../lib/archive-service.js#L828-L831) | `dirKept` 披露；lock 不删 |
| R8 | 输入加固 + 错误脱敏 + 拒绝可排查 | [`ID_PATTERN/MAX_IDS`](../lib/archive-service.js#L77-L80)、[`README:150-165`](../README.md#L150-L165) | 短码翻译、无绝对路径、warn 去重带 rule |
| R9 | 宿主删除接缝前向兼容探测 | [`deleteSeamOf`](../lib/archive-service.js#L875-L887)、[`deleteLogs:930-973`](../lib/archive-service.js#L930-L973) | 接缝失败回落自建；只信宿主回读 |
| R10 | observedName 漂移容忍 | [`planOne:758-767`](../lib/archive-service.js#L758-L767)、[`footprint.js:186`](../lib/footprint.js#L186) | 漂移 warn 且仍可删 |
| R11 | 删前主视图让位 + 拒绝回滚 | [`leaveDeletedViews/restoreViews`](../src/client/62-delete.part#L98-L138) | 拒绝回滚归档；异常全回滚 |

---

## 五、反向清单：本地已优、开源缺失（可反哺上游）

| # | 能力 | 本地证据 | 开源缺口证据 |
|---|---|---|---|
| U1 | rewind 快照清理 | [`removeRewind`](../lib/archive-service.js#L909-L924) | 全仓库无 rewind 处理（删后留孤儿快照目录） |
| U2 | schedule 绑定清理 | [`releaseSchedule`](../lib/archive-service.js#L1150-L1179) | 无 schedule 处理（active 任务继续指向幽灵目标） |
| U3 | unpin 陈旧 pin | [`releaseAccounting:1064-1068`](../lib/archive-service.js#L1064-L1068) | [`deleteSessionCore`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L973-L1026) 不触碰 `pinnedSessionIds` |
| U4 | 运行中保护 | [`admitStage:1198-1201`](../lib/archive-service.js#L1198-L1201) | `deleteSessionCore` 无运行检查；[确认文案明说含运行中子代理](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/client.ts#L2610) |
| U5 | 写回复活收割队列 | [`compensate`](../lib/archive-service.js#L1468-L1563) | detach 后无重删机制 |
| U6 | dryRun 预览 + 导出 | [`previewOf`](../lib/archive-service.js#L784-L816) | [`confirmDelete`](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/client.ts#L1349-L1408) 仅计数级确认 |
| U7 | lock/未知项保留 | [`footprint.js:21-22`](../lib/footprint.js#L21-L22) | [`rm -rf` 整目录](https://github.com/MichengAI/dsh-archive-manager/blob/2f3a888348df473bff8ec4f160708bc51cc81d2e/src/workspace.ts#L1107-L1108)（含 lock 与未知文件） |

---

## 六、建议实施顺序与依赖

| 阶段 | 项 | 依赖 / 说明 |
|---|---|---|
| 0 工程护栏 | A6、A7 | 先建版本矩阵与编号回归，保护后续改动 |
| 1 删除正确性 | A3 → A1、A2；A4 并行 | A2 的孤儿判定依赖 A3 三重确证；A1 失败语义对齐 R2 |
| 2 部署面 | A5 | 需威胁模型评审；默认行为零变化 |
| 3 能力面 | A8、A9、A10、A13 | 相互独立，可并行 |
| 4 探索 | A11、A12 | A11 的驻留释放依赖 A12，否则拒绝移动；A12 默认关闭 |

全程约束：第四节保留项 R1–R11 对应用例必须保持绿；任何吸收不得以削弱运行中保护（R4）、写回收割（R5）、lock/未知保留（R7）为代价。
