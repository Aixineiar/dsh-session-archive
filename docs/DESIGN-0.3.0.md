# dsh-session-archive 0.3.0 — 修复契约（施工基准 / 已落地）

本文件是 0.3.0 的施工基准，也是落地后的行为契约：任何模块的改动都必须与本文列出的接口、字段、短码一致。
来源：0.3.0 施工任务单（TK-1 … TK-31），逐条落地情况见 §8。

> **历史文档提示（0.8.0/0.8.1 发布时补注；0.8.2 发布时更新）**：本文件冻结为 **0.3.0** 的施工/落地记录，不是 0.8.2 的现行契约。0.4.0–0.8.2 的后续改动（宿主版本区间、删除状态机/错误短码、投影缓存重建、检索/预览移除、UI 控件自供到原生优先的调整、移除 `childrenOf`/`projectionRecordKeys` 导出等）以 [README](../README.md)、[CHANGELOG](../CHANGELOG.md)、源码与测试为准。下文“宿主事实”中的 `primitives`、`client-store` 等仅代表 0.3.0 当时核实的宿主模块；**0.8.0/0.8.1 曾全部自供控件、不 require 它们，0.8.2 起按用户要求恢复原生 UI 原语优先（缺失时回退自供），仍不直接 require `dsh-client-store`**；旧错误短码/接口字段同样可能已演进，勿据本文件推断现行兼容性。
>
> **0.8.0 结构更新**：`lib/archive-service.js` 现在只是薄门面（导出 `createService`、`MAX_IDS`、`reasonOf`，返回面仍是原 18 个方法）。实现按纯搬移拆在同一目录：`archive-core.js`（共享状态、logger、queue、ID/活动门禁、标题缓存）、`archive-listing.js`（buildEnv、列表、residue、孤儿）、`archive-maintenance.js`（缓存重建、闲置、openDir、批量归档/取消归档）、`archive-delete.js`（准入、plan/preview、删除、记账、schedule、级联、footprint）、`archive-compensation.js`（compensate 单飞）。全部命中 `lib/*.js` 打包规则。

## 0. 全局约束

- 无运行时依赖、无 bundler。宿主半为 ESM（`index.js` + `lib/*.js`），浏览器半仍是单个 `client.js`，
  但**由 `scripts/build-client.mjs` 从 `src/client/*` 片段生成**（TK-11）。
- 所有新增文案 8 语齐全（`zh en ja es fr de ru pt`），键集完全一致（测试强制）。
- 不引入 `node_modules`、不引入 jsdom/react-dom；测试只用 `node:test` + 手写替身。
- 错误短码是**面向页面的词汇表**，服务端不把路径、异常 message 送进浏览器。
- `node --check` 对每个 JS 文件必须通过；`client.js` 必须与构建产物逐字节一致。

## 1. 宿主事实（已核实，勿再猜）

| 事实 | 证据 |
|---|---|
| 会话目录名是 `encodeSegment(id)`：保留 `[A-Za-z0-9._-]`，其余（含 `~`、`:`、空格、非 ASCII）转 `~XXXX`（大写十六进制，4 位）；`.`→`~002E`，`..`→`~002E~002E` | `dsh-session-persistence-jsonl/src/format.ts:199-214` |
| 项目目录可为 `_no-cwd` | 同上 `:254-257` |
| 归档集合存在 storage domain `workspace`（v2）的 global 记录里；每次落盘后 `ctx.emit('domain/changed', {domain, table, key, operation, value})` | `dsh-workspace/src/spec.ts:77`、`dsh-storage-domain/src/domain.ts:271-279`、`events.ts` |
| `ctx.on('domain/changed', fn)` 在本进程内可收到任意 ctx 的 emit（`extend()` 为原型继承，`EventsService` 单实例；listener 随 fiber 释放） | `cordis/src/context.ts:80,99-107`、`events.ts:139-171` |
| 持久层快照带 `revision`（可作标题缓存键） | `dsh-session-persistence/src/index.ts:57` |
| 计划任务域 `schedule` v2，表 `tasks`，值形如 `{record:{id,title,kind,...}, target:{kind:'session'\|'new_once'\|'new', sessionId?}, involvedSessionIds?: string[]}` | `dsh-schedule/src/storage.ts:45-140` |
| 投影缓存域 `session_projcache` v7，表 `sessions`，`invalidRecords:'backup-and-skip'` → 坏记录改名 `<key>.json.bak.<stamp>` | `dsh-session-projection-cache/src/spec.ts:94-106` |
| 发布/迁移临时文件：`<generation>.<hex>.tmp`、`session.migration.<token>.tmp` | `persistence-jsonl/src/index.ts:1362`、`src/generation.ts:728` |
| primitives `Checkbox({checked, onChange(checked:boolean), label, disabled, title, className, modalAutofocus})` | 前端 seed 模块 `cb` 反查 |
| primitives `SegmentedControl({id, value, options, onChange, label, disabled, className})` → `div[role=tablist][aria-label=label]`，按钮 `id="${id}-${value}"`、`aria-controls="${id}-${value}-panel"` | 前端 seed 模块反查 |
| primitives 导出 `IconArchiveOutlineMedium`；插槽 `settings.section.icon` 以 `{size, active}` 渲染、以 `only: id` 过滤、缺注册回落齿轮 | 前端 seed 模块 + `dsh-client-ui-settings-general/src/client/SettingsRoot.tsx` |
| client-store `createSnapshotStore(initial)` → `{getSnapshot, subscribe, update(fn), set(next)}` | 前端 seed 模块 `kp` |
| `sessionPersistence` **没有** delete 接缝（0.3.0 自建；提案见 `docs/HOST-DELETE-SEAM.md`） | 接口清单 |

## 2. 删除状态机（TK-2 + TK-4 同源修复）

```
deleteOne(id):
  1 busy 守卫                                  → failed 'busy'
  2 !archive.has(id)                           → failed 'not-archived'
  3 agentRunning(id)                           → failed 'running'
  4 plan = planOne(id)
  5 dryRun                                     → planned[] / deferred[]
  6 plan.resident                              → tombstones.add(id,'resident') → deferred[]
  7 unmappable = kind ∈ {no-artifact, unexpected-layout, read-failed}
      unmappable && tombstone.reason !== 'partial' → failed plan.kind
  8 删投影缓存（记录失败但继续删日志）
  9 removeLog：宿主 seam → 自建删代次+派生临时文件 → 重扫重试两次 → unlink-failed
 10 verifyLogGone                              → 失败 → failed 'verify-failed'
 11 cache.error !== undefined                  → partial(step 'cache') + tombstone 'partial'
 12 releaseAccounting：detach 全成功才 unarchive
      detach 失败                              → partial(step 'accounting', 'still-accounted')
 13 verifyGone                                  → !gone → partial(step 'accounting', 原因)
 14 releaseSchedule（target 任务删除，involved 保留）
 15 tombstones.remove + announceDeletion + deleted[complete:true]
```

**收敛语义**：`tombstones` 条目 `reason` ∈ `'resident' | 'partial'`；`'partial'` 的行**保持 `canDelete: true`**
（`pendingDeletion` 只装 `resident`，`partial` 单独一个数组）。第二次删除时日志已不存在，准入阶段靠 `'partial'`
标记放行，走 11–13 收尾；`detachSession` / `unarchiveSession` 均幂等，重试不放大状态。

**完成判定**：`deleted[].complete === true` 要求日志已证不存在、无驻留、记账已摘、归档集合已摘、
**投影缓存记录已摘**（`cache.error === undefined`）。

## 3. 足迹

### 3.1 `lib/footprint.js` 导出

```js
export const LOCK_FILENAME, SESSION_ID_PATTERN, PROJECTION_DOMAIN, PROJECTION_TABLE
export function isValidSessionId(id)                  // 派生/持久入口的白名单门（与 ID_PATTERN 等价）
export function encodeSegment(raw)                  // 严格镜像宿主规则
export function isGenerationName(name), isLockName(name), isDerivedName(name)
export function classifyEntry(name, observedName, warn)  // 'lock'|'generation'|'derived'|'unknown'
export async function scanSessionDir(effects, dir, options = {})
   // options: { observedName, warn }
   // → { state, generations:[{name,bytes}], derived:[{name,bytes}], lock, unknown:[name], bytes }
   // bytes = generations + derived（删除会释放的量）
export function sessionDirOf(snapshot, id)          // basename === id 或 === encodeSegment(id)
export function homeDirOf(dir), resolveHomeDir(override, snapshots)
export function hasProjectionRecord(ctx, id)
export async function purgeProjectionRecord(ctx, id, { effects, home, dryRun, backupName })
export async function purgeSessionProjection(ctx, id, { effects, home, dryRun })
   // 活记录 + 本会话的 <id>.json.bak.* 备份；返回 { via, existed, recordExisted, backups,
   //   backupCount, backupBytes, bytes, error? }
export async function scanProjectionStore(ctx, options)
   // → { records:[{key,bytes?}], backups:[{name,key,bytes?}], via:'domain'|'file' }
export function childrenMap(snapshots)
```

> 0.8.0 更新：`childrenOf` 与 `projectionRecordKeys` 两个零引用导出已删除；新增 `SESSION_ID_PATTERN`、`isValidSessionId`、`purgeSessionProjection`；`schedule.js` 只保留 `scheduleBindingsOf` / `forgetScheduleTask`；`serviceOf`/`messageOf` 已单源于 `lib/util.js`。导出面以现行 `lib/footprint.js` / `lib/schedule.js` 为准。

规则：

1. `classifyEntry` 顺序：`lock` → `generation`（正则命中**或**等于 `observedName`）→ `derived` → `unknown`。
2. **漂移自检**：以 `session` 开头、含 `.jsonl`、不匹配正则且不等于 `observedName` → 每名称一次 warn，归 `unknown`；
   等于 `observedName` 时同样 warn 一次，但按代次删除。
3. `scanProjectionStore` 域打开时只枚举 table（看不到 `.bak`，与宿主一致）；域关闭时读目录，`*.json` 为记录、
   `^(.+)\.json\.bak\..*$` 为备份；读不到即空，绝不抛。
4. `purgeProjectionRecord` 传 `backupName` 时优先删该 `.bak`（`via:'backup'`）；`purgeSessionProjection` 一次清本会话的活记录与全部 `.json.bak.*` 备份（严格 id 前缀）。

### 3.2 `lib/schedule.js`

```js
export const SCHEDULE_DOMAIN = 'schedule', SCHEDULE_TABLE = 'tasks'
export function scheduleBindingsOf(ctx, ids)   // 同步；Map<id, {taskId,title,kind,role}[]>
                                               // role: 'target' | 'involved'
export async function forgetScheduleTask(ctx, taskId)  // → boolean，从不抛
```

域未打开/读取抛错 → 空 Map + 一次 warn，绝不让删除失败。

### 3.3 足迹响应（`op:'footprint'`）

```js
{ ok:true, items:[{
  id, kind, resident,
  bytes, files:[{name,bytes}],        // generations
  derived:[{name,bytes}],             // 可删的发布/迁移临时文件
  rewind:{files,bytes}, spill:{files,bytes},
  lock, unknown:[name], kept:[name],
  cache:boolean, cacheBackups:number, cacheBytes:number,
  children:[id], cascadeChildren:[id], subagentChildren:[id], keptChildren:[id],
  taken:null|'child'|'subagent', detail,
  pendingDelete:boolean,
  schedule:[{taskId,title,kind,role}],
}] }
```

**不含 `dir`**（TK-19）。`bytes` = 日志代次 + derived + rewind + spill，与 `deleteMany(dryRun:true)` 的 planned 行、真实 `deleted[].bytes` 同口径；`footprint` 与 dryRun 预览已统一为同一份投影（`previewOf`）。`cascadeChildren` 是已归档普通子会话，`subagentChildren` 必随，`keptChildren` 是取消级联时保留的普通子。**非 JSONL / 无 location 后端**：`footprint` 顶层返回 `{ ok:false, error:'unsupported-backend' }`（不返回 items/bytes）；`delete`（含 dryRun/force）返回 `failed:[{id,error:'unsupported-backend'}]`、`deleted:[]`，真实 SQLite 行保留。

### 3.4 `op:'residue'`

```js
{ ok:true, count, ids:[key], backups:{count, ids:[name]} }   // count = 孤儿记录 + 孤儿备份
```

`purgeResidue` 删除两类；`dryRun` 只报 `planned/ids/backups/removed:0`；返回 `{removed, bytes, failed}`。

## 4. 列表（`op:'list'`）

```js
{ ok:true, active:[row], archived:[row],
  untrackedStored, untrackedLive,
  pendingDeletion:[id],        // reason === 'resident'
  partial:[id],                // reason === 'partial'
  residue:{ count, backups },
  totalBytes }
```

`row` 含 `accountingPending`；`canDelete = archived && !running && !pendingDelete`。

### 4.1 标题缓存（TK-8）

**0.8.0 现状**：冷会话优先走零 I/O 的 `ctx.sessionProjections.getProjectionsFromCache(header, ['title'])`（`null` 视为“暂无标题”的有效缓存命中，同样不读日志）；只有 miss 才调用 `readTitleSnapshots`，并按 `revision + service + id` 缓存（含无标题的负缓存）。驻留（live）会话按 `(session 对象, seq 水位)` 缓存，`seq` 非数字时不缓存。旧 0.3.0 的 `Map<id, {revision, text, at}>` 说明仅作历史。

列表 I/O：`buildEnv` 只枚举一次 `sessionPersistence.list()`，不再调用 `sessionQuery.listSessions`，snapshots 与 `sessions.list()` 共同推导 records；维护计数缓存 30 秒 TTL，本服务写入或 rebuild 后失效。列表 `running`/`canDelete` 与删除准入共用宿主活动瀑布判定（见 CHANGELOG 的 ST-07/ST-09）。

## 5. Route / 实时通道

### 5.1 `lib/realtime.js`

```js
createRealtimeHub({ logger, heartbeatMs = 25000, debounceMs = 120 })
// → { subscribe(res) -> dispose, publish(type='changed'), get size, close() }
```

SSE 头 `text/event-stream; charset=utf-8` / `no-store` / `keep-alive` / `x-accel-buffering: no`；
立即 `retry: 2000` 与 `{"type":"ready"}`；`publish` 去抖后写 `{"type":"changed"}`；心跳只在有订阅者时运行；
写失败只摘掉该订阅者。

### 5.2 `lib/route.js`

- 准入只由 `admits()` 决定（回环对端 + 本机 `Host` + `Origin`），**两个 `GET` 分支共用同一条规则**。
- `GET` + (`?stream=1` 或 `accept: text/event-stream`) → SSE（无 hub 时 503 `realtime-unavailable`）；`HEAD` 永远不是流。
- `GET` 其它 → `{ ok:true, token, route }`；每枚 token 带 TTL（`DEFAULT_TOKEN_TTL_MS` = 10 min，`Map<token,
  expiresAt>` 集合，签发时清理过期项，最多 1024 枚、按签发顺序淘汰）。`HEAD` 不回 token。
- `POST` → 未过期 token + `application/json` + 64 KiB；成功写操作（非 dryRun）后 `hub.publish('changed')`。
  失败为 403 `unauthorized`，页面自动重取一枚并重试一次。
- 拒绝可排查：`admits()` 失败（`admissionFailure()` 命名规则）与 token 失败（`token-stale` / `token-missing`）
  各写一条 `warn`，按原因去重，附 `sec-fetch-site / sec-fetch-mode / origin / referer / host / peer` 快照。
- 500 固定 `internal-error`，细节只进日志。
- **0.3.1 修订（D8-#5 / TK-18 回退）**：0.3.0 曾要求 `sec-fetch-site` ∈ `same-origin|same-site|none`（`cross-site`
  仅当 `Origin` 为 `app:`）。该前提在真实环境不成立——`app:` 文档跨协议访问、`file://` 文档、以及非 CORS 的
  `GET`（不带 `Origin`）会同时落进"缺头"与"跨站无 Origin"两个拒绝分支，页面连握手都过不去；而请求头对同机
  进程不构成认证，闸门只挡住了页面自己。加固意图改由 token TTL 承担：外站 `http(s)` 页面仍读不到 token
  （无 CORS 授予），且 token 会过期。`admits()` 三道校验未改动。

### 5.3 `index.js`

- `createRealtimeHub()` + `createService({ notify: () => hub.publish('changed') })`。
- `ctx.on('domain/changed', …)`：`domain === 'workspace'` → `notify('workspace')`；随 fiber 释放。
- 挂载时 `info` 一条布局自检（`sessionPersistence.delete` 是否存在）。
- 路由注册与补偿定时器不变。

## 6. 浏览器半（`src/client/*` → `client.js`）

### 6.1 构建（TK-11）

片段按文件名排序拼接进 `factory(require) { … }`，扩展名是 `.part`（函数体切片，单看任何一个都不成文件，
这样仓库级 `node --check` 仍然干净）：

```
00-boot.part  10-base.part  20-copy.part(__COPY__)  21-utils.part  30-transport.part
40-fallback.part  50-styles.part(__CSS__)  60-components.part  70-page.part  80-plugin.part  99-tail.part
```

词典正文在 `src/client/dictionaries.js`，CSS 正文在 `src/client/styles.js`（两者是真正的 ES 模块），构建时内联。
`client.js` 顶部标注 generated；测试重新构建并逐字节比对（漂移即失败）。

### 6.2 行为

1. 短码本地化：`reasonText(t, code, detail)` 覆盖全部短码，未知码回落 `reasonUnknown`，**不显示裸码**。
2. 级联文案与 `pending.cascade` 同源（`deleteChildren` / `deleteChildrenKept`）。
3. 刷新代次：过期响应丢弃，本地变更不被旧列表覆盖。
4. 分片进度：`archive/unarchive/delete` 按 `CHUNK = 25` 串行，工具栏 `aria-busy` + 「已处理 i/n」。
5. 实时联动：`EventSource` 收到 `changed`/`workspace` 帧去抖刷新；`visibilitychange`/`focus` 兜底；
   删除成功不再强制全量刷新（靠本地 `forget` + 下一帧）。
6. 排版：`.sa-page` 14/22、`.sa-title` 16/500/24、`.sa-intro` 14/22。
7. `SegmentedControl` 传 `label`，列表容器 id 与 `aria-controls` 对齐。
8. `Checkbox` 用原生（`onChange(checked)`）。
9. `settings.section.icon` 注册，`IconArchiveOutlineMedium`，缺失返回 `null` 回落。
10. 导出清单（JSON，`Blob` + `a[download]`）。
11. 归档保留策略提示（阈值 + 一键删除入口，不自动删）。
12. 记账待收敛徽标 + 维护行提示。

新增词典键（8 语齐全）：`filterLabel reasonNoArtifact reasonUnexpectedLayout reasonReadFailed
reasonUnlinkFailed reasonVerifyFailed reasonCacheFailed reasonBusy reasonNotArchived reasonRunning
reasonInternal reasonUnknown deleteChildrenKept accountingBadge accountingLine progress exportManifest
manifestName retentionHint retentionAction`。

## 7. 测试契约

| 文件 | 覆盖 |
|---|---|
| `test/service.test.js` | 缓存失败 → `complete:false` + partial；partial → 再删一次收敛；标题 revision 缓存；派生临时文件；schedule 绑定与删除；`.bak` 清理；`no-artifact` 无标记时仍拒绝；原有 35 条行为 |
| `test/footprint.test.js` | `encodeSegment` 逐类规则；`classifyEntry` 四类 + 漂移只 warn 一次 + observedName 放行；目录分类与字节和；编码目录归属；投影库两分支；schedule 查询与删除 |
| `test/route.test.js` | 无请求头的本地 `GET` 即基线（0.3.0 回归点）；每枚 token 独立且多标签页并存；TTL 过期 → `unauthorized` → 重新握手；token 集合的过期/清理/淘汰；外站 `http(s)` Origin 仍 403 且响应不含 token；拒绝告警按原因去重并带快照；`admissionFailure` 与 `admits` 逐格一致；SSE 头 + `ready` + 变更帧 + 退订；无 hub 503；写后广播一次 |
| `test/live-route.test.js` | 真实 `fetch` + 真实回环 socket：无任何请求头拿到 token 并列出会话；两枚 token 均可 POST；匿名 POST 403 可读；SSE 到真实 reader；`client.js` 推导的路径与 `ROUTE_PATH` 一致 |
| `test/host.test.js` | `domain/changed` 的 `workspace` 触发广播、其它域忽略；缺接缝不挂载 |
| `test/client.test.js` | 构建漂移；8 语键集；短码映射；级联两态；分片进度；SSE 帧触发刷新；过期刷新丢弃；图标插槽；既有渲染/顺序断言 |
| `test/helpers.js` | 夹具（由集成方维护）：会话/派生文件/`.bak`、投影域（可注入删除失败）、schedule 域、标题调用计数、revision 递增 |

## 8. TK 落地对照

| TK | 状态 | 落点 |
|---|---|---|
| 1 / 2 | 完成 | 缓存失败进 `partial` + `complete:false`；`test/service.test.js` 两条新用例 |
| 3 / 4 | 完成 | `releaseAccounting` 先 detach 后 unarchive；`partial` 队列 + 准入放行；收敛用例 |
| 5 | 完成 | `deleteChildrenKept` 与 `cascade` 同源 |
| 6 | 完成 | `reasonText` 映射 + 8 语键 |
| 7 | 完成 | `refreshSeq` / 视图代次 |
| 8 | 完成 | `storedTitles` revision 缓存 |
| 9 | 完成 | 分片 + `aria-busy` 进度 |
| 10 / 20 / 26 | 完成 | `observedName` 放行 + 漂移 warn；`encodeSegment` 归属；足迹由宿主事实派生 |
| 11 | 完成 | `src/client/*` + `scripts/build-client.mjs` + 漂移测试 |
| 12 | 完成 | `schedule` 域、`derived` 临时文件、`.bak` 备份分类与清理 |
| 13 / 25 | 完成 | SSE + `domain/changed` + 客户端订阅 |
| 14 | 完成 | 客户端按 `PLUGIN_ID` 推导路径，首次 GET 回带 `route` |
| 15 | 完成 | 会话 `delete*` / 派生数据 `purge*` |
| 16 | 完成 | `deleteOne` 改为阶段流水线（准入 / 缓存 / 日志 / 证明 / 记账 / 收尾） |
| 17 | 完成 | 注释改为现在时不变式 |
| 18 | 0.3.1 改判 | `Sec-Fetch-Site` 页面闸门已移除（前提不成立，见 §5.2 修订）；改为 token TTL + 集合，外站页面仍读不到 token |
| 19 | 完成 | `footprint` 不再回传绝对路径 |
| 21 / 22 / 23 / 24 | 完成 | 排版、`aria-label`/`aria-controls`、原生 `Checkbox`、`settings.section.icon` |
| 27 | 完成 | `docs/HOST-DELETE-SEAM.md` + 运行时 seam 探测与降级 |
| 28 / 29 | 完成 | 关键路径用例 + 渲染器驱动的客户端行为断言 |
| 30 / 31 | 完成 | 导出清单、保留策略提示 |

## 9. 0.3.1 前提复核（A–K）

0.3.0 之后逐条复核了所有「以环境为前提」的实现，判定与证据见 `docs/PHASE2-VERIFICATION.md`。
落成代码的 8 条：

| 项 | 变化 |
|---|---|
| A | `releaseSchedule` 只删 `removable === true` 的绑定（role=target、status=active，且调度器服务可达）；`scheduleBindingsOf` 增加 `status`、`pendingDelivery`（`role:'pending'`）与 `removable`；`forgetScheduleTask` 只走 `schedule.edit({id,action:'delete'})`，服务缺失时**不删**（保留并计数，无裸表兜底）；客户端确认框/清单按 `removable` 披露「删 N / 留 M」 |
| B | `storedTitles` 对常驻会话不复用；缓存条目绑定 `sessionPersistence.identity` |
| D | `scanProjectionTable` 在域打开时也读投影目录，`residue.backups` 不再恒为 0；`via` 区分 `domain` / `domain+files` |
| F | `index.js` 用 `ctx.on` 返回的 disposer 取代不存在的 `ctx.off` |
| G | `deleteSeamOf` 加 arity 校验；seam 调用后以 `verifyLogGone` 为准，未消失则回落自建流水线 |
| J | `admits`/`admissionFailure` 采用宿主同款回环定义（`127/8`、`::1`、IPv4-mapped）；`Origin` 仍要求与 `Host` 端口逐字相等 |
| K.1 | `followRoute` 先装 focus/visibility 兜底，再按需建立 SSE |
| K.5 | 未带短码的 HTTP 状态折成 `route-refused` / `route-missing` / `route-status`，页面不再直接显示 `HTTP xxx` |

其余项（C/H/I/K.3/K.4/J 的 LAN 场景）判定为"成立或条件成立"，处置为接受并记录，依据与未覆盖
范围同样在 `docs/PHASE2-VERIFICATION.md`。
