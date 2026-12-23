# 建议：`sessionPersistence.delete(id)` —— 会话日志的权威删除接缝

**状态**：提案（TK-27）｜**面向**：`@deepseek-ai/dsh-session-persistence` / `-jsonl`｜**来源**：
[`DESIGN-0.3.0.md`](DESIGN-0.3.0.md) 的删除流水线与 `dsh-session-archive` 0.3.0 的实测行为

> **历史提案提示（0.8.0/0.8.1 发布时补注；0.8.2 发布时更新；0.9.0 适配 DSH 0.4.0-alpha.1 时更新）**：本提案写于 0.2.2-rc.3 / 0.3.0 时期，是对上游接缝的长期建议。**DSH 0.4.0-alpha.1 已提供权威删除接缝，但签名是 `capabilities(): { delete }` + `reserveDeletion(id): Promise<SessionDeletionReservation>`（`delete()` / `release()`），不是本文 §2 最初设想的 `delete(id)`。** 0.9.0 已迁移到该真实接缝（见 §3）；现行能力、宿主版本区间（实测下界 DSH 0.4.0-alpha.1）与删除范围（含投影缓存 `.json.bak.*` 备份、计划任务失败披露等）以 [README](../README.md)、[CHANGELOG](../CHANGELOG.md)、源码/测试为准。

## 1. 现状（已核实）

`0.2.2-rc.3` 的持久层只暴露 `create / open / flush / stat / list`，没有删除入口；宿主源码里也没有任何地方
删除会话日志。这带来三个后果：

1. **删除能力只能由插件自证。** 本插件的做法是：自己扫目录、自己判代次文件名、自己删、自己 `stat` 回读证明。
   每一步都是对宿主内部布局的镜像，宿主一改命名或目录结构，删除就会以 `verify-failed` 永久失败。
2. **清理是跨域的。** 一个逻辑会话同时占用：日志代次、`session_projcache` 记录（含首条提示原文与用量）、
   `workspace` 域的记账与归档集合、`schedule` 域的任务绑定（`target.sessionId` / `involvedSessionIds`）、
   发布/迁移临时文件、POSIX 写租约 `session.lock`。插件必须逐个域去猜哪些是"这个会话的"，猜错的代价是
   残留或以别人的数据为代价的错误删除。
3. **没有事件。** 删除完成后，能做到的最好情况是插件自己发 `api-session/removed`；别的订阅方（侧栏、任务调度、
   检索索引）只能靠各自的状态比较发现。

## 2. 提议的接缝

```ts
interface SessionPersistence {
  /**
   * Delete one Session's committed logs and every derived artifact the
   * persistence layer owns for it. Idempotent: a Session with no log resolves.
   * Never touches workspace accounting, the archive set, schedule bindings or
   * attachment objects — those belong to other owners (see §4).
   */
  delete(id: SessionId, options?: { readonly dryRun?: boolean }): Promise<DeleteResult>
}

interface DeleteResult {
  readonly id: SessionId
  /** Files removed (or, on a dry run, that would be removed). */
  readonly files: readonly { readonly name: string; readonly bytes: number }[]
  readonly bytes: number
  /** Entries the layer deliberately kept, with the reason a caller can show. */
  readonly kept: readonly { readonly name: string; readonly reason: 'lock' | 'foreign' }[]
  /** Whether the Session is provably absent from the layer afterwards. */
  readonly gone: boolean
}
```

行为要求（与本次插件实测的不变式一致）：

| 要求 | 理由 |
|---|---|
| 只删该会话自己的目录内容，目录名与文件名的归属由持久层判定 | 插件无法在不镜像 `encodeSegment` 的前提下判断归属；镜像必然漂移 |
| `session.lock` 保留 | POSIX 跨进程互斥的明文不变式；删它会让两个写者同时认为自己是唯一写者 |
| 未知条目保留并在 `kept` 里报告 | 宿主将来会加新产物，插件不能"看不见就删" |
| 临时文件（`<generation>.<hex>.tmp`、`session.migration.<token>.tmp`）随会话删除 | 它们只属于该会话，且不含可恢复内容 |
| 结束后 `stat(id)` 必须为 `undefined`（`gone` 由持久层自己回读证明） | 调用方不该再实现一遍回读 |
| 并发：与 `flush` 串行；对正在写的会话返回明确错误而不是半删 | 现在的插件用"驻留判定"绕开这一点，宿主有更好的信息 |
| 与 `delete` 同时提供一次 `sessionPersistence/deleted` 事件 | 让侧栏、调度、检索索引不必轮询 |

## 3. 插件侧的现状（0.9.0 / DSH 0.4.0-alpha.1）

DSH 0.4.0-alpha.1 的 `SessionPersistence` 已把删除能力定为：

- `capabilities(): { delete: boolean }`——随包的 JSONL 后端报告 `delete: true`，SQLite 后端报告 `delete: false`；
- `reserveDeletion(id, options?): Promise<SessionDeletionReservation>`——取得写入预留（跨进程写锁）；返回对象带 `delete(): Promise<void>` 与 `release(): Promise<void>`。写者持有该 Session 时预留会以 `SessionAlreadyOwnedError` 拒绝。

`lib/archive-delete.js` 的 `deleteSeamOf(ctx)` 会在每次删除时探测该接缝：

- **有接缝且受支持**（`reserveDeletion` 存在且 `capabilities().delete === true`）：`reserveDeletion(id)` → `reservation.delete()`，随后仍以 `stat` 与物理目录扫描回读证明；日志确已消失才报告 `deleted[].via = 'seam'`，否则告警并回落自建流水线；
- **`delete()` 抛错**：先 `release()` 释放预留（避免留下锁），写一条 warn，再回落到自建流水线（不放弃这次删除）；
- **预留被拒（如驻留写者）或后端报告 `delete: false`**：不调用 `delete()`，写一条 warn 并回落自建流水线；
- **完全无接缝**：完全自建，行为与 0.3.0 文档一致。

页面与测试据 `deleted[].via`（`seam` / `plugin`）观测实际走了哪条路径；挂载时的布局自检会记录 `sessionPersistence.reserveDeletion present/absent (capabilities.delete true/false)`。

## 4. 明确不属于该接缝的四件事

删除一个会话时，下面四类数据的主人是别的组件，插件（或未来的宿主编排层）需要显式处理，不能指望持久层代劳：

1. **`workspace` 域**：记账（`sessionIds`）与归档集合（`archivedSessionIds`）——`WorkspaceRegistry` 的
   `detachSession` / `unarchiveSession`。
2. **`session_projcache` 域**：含用户内容的派生记录，应按记录删除（活表）或删文档（域未打开）。
   它的 `invalidRecords: 'backup-and-skip'` 会留下 `<id>.json.bak.<stamp>`，也应一并清理。
3. **`schedule` 域**：`target.sessionId === id` 的任务在目标消失后无法投递，应删除；
   仅在 `involvedSessionIds` 里出现的任务应保留并告知用户。
4. **`attachments/`**：内容寻址、跨会话共享，没有按会话的引用索引。要么保持不回收（现状），要么先引入引用索引，
   否则任何"回收本会话附件"的实现都会删掉别的会话在用的字节。

## 5. 若接缝不被接受

那就需要宿主至少提供两件事，否则第三方插件只能继续镜像内部布局：

1. `sessionPersistence.list()` 的每项明确携带"属于该会话的全部文件名"（现在只有当前代次 `location.path`）；
2. 一个稳定的事件，说明某会话的日志集合发生了变化（新增代次、迁移、清理）。

本插件已经用第 1 点的弱化版本工作（`observedName` 放行 + 漂移 warn），但那只是把失败模式从"永久删不掉"
降级为"每次宿主升级时提醒一次"。

## 6. 还差一个释放接缝：`sessionController.release(id)`

0.3.3 把「驻留会话不能删」改成了「删得掉，但会话对象仍在内存里」：插件 flush 后直接删工件，并在自有队列里留
一条 `force` 收尾记录，写回的日志由补偿轮再删一次。这仍然不是"删除即释放"——本插件据此删掉的每一份日志，
都可能在会话下次 append 时被重建。

根因不在删除，而在释放：`Session` 的 detach disposer 与持久层写句柄都由创建它的 fiber 持有
（`dsh-agent-loop` 的 `initializeAgent` → `teardown`），而 Web 侧的 `ApiSessionAgentController` 在
`ctx.agents.resume()` 之后只保留 `.agent`，`AgentHandle` 被丢弃（`src/agent.ts:324-328`）。第三方插件
**按常规 API** 拿不到那个 disposer，于是只能把"删"与"释放"拆成两件事。

> **0.5.0 修订（A12 / TK-38）**：上面「拿不到」的结论对**插件安装后创建/恢复的会话**不成立。
> `AgentHandle` 在宿主丢弃它之前会经过 `agents.create/resume` 的返回值；实验开关
> `captureAgentHandles`（默认关闭）在该返回点截获句柄，删除前对已捕获且空闲的驻留会话执行
> `handle.dispose()`——与宿主同一条 teardown 路径——随后 `sessions.get(id)` 为空、无写回、
> 队列里不留 `force` 条目（`lib/lifecycle.js`，回归见 `test/tk-38-lifecycle.test.js`）。
> 未捕获的会话（安装前已存在、或开关关闭）行为零变化，仍走 force 收尾扫描。
> 该开关是对宿主服务的 monkey-patch，卸载时完整还原方法与守卫，故仍列为实验项；
> 本节提议的一等 `release(id)` 接缝依然是更干净的长期方案——它不需要截获，也不区分安装前后。

建议宿主提供：

```ts
interface SessionController {
  /**
   * Stop one Session's Agent, drain and close its write handle, remove it from
   * `ctx.sessions`, and announce `session/disposed`. Resolves after that teardown
   * is quiescent. An unknown or already-released Session resolves.
   */
  release(sessionId: SessionId): Promise<{ readonly released: boolean }>
}
```

行为要求：

| 要求 | 理由 |
|---|---|
| 与 `session/disposed` 的既有顺序一致：停 loop → 关句柄 → 摘 registry → 撤销作用域 | 与 `AgentHandle.dispose()` 完全同一条路径，不能另造一套 |
| 释放前先 flush 一次，或在 close 里保证 drain | 否则"删了又被写回"只是从插件的队列挪到了宿主的队列 |
| 幂等；被拒时给出稳定错误码（运行中、subagent 所有、writer 被别的进程持有） | 插件需要区分"等一下"和"永远不行" |
| 通过 `ctx.remote` 暴露同一个能力（`session/release`） | 侧栏删除是浏览器发起的，插件路由不应成为唯一的释放入口 |

有了它，本插件 0.3.3 的 `force` 收尾扫描可以整体下线：删除前 `release(id)`，成功后队列里不再留任何条目。

## 7. 客户端的对应缺陷：会话被移除之后没人让位

释放接缝解决的是"对象还在"。客户端还有一处独立的缺陷，与本插件无关却由本插件触发：

`api-session/removed` 到达后，Session 控制器把该 id 从列表里摘掉、给对象打上 `removed`
（`dsh-api-session-controller/src/client/sessions/manager.ts` 的 `handleSessionRemoved`；`removed` 只锁
输入框与停止快捷键），而**主视图持有的是它自己的 `SessionReference`**，不会因为列表少了一行就松手。客户端
唯一会调用 `clearMain()` 的路径是"当前会话进入归档集合"
（`dsh-client-ui-workspace/src/client/navigation.ts` 的 `clearArchivedCurrent`）。

后果：任何"把会话删掉、但没经过归档"的实现，都会留下一个显示"会话不可用"的死页面。本插件 0.3.3 用
"删前把画面上的 id 归档一次"绕开它（`src/client/62-delete.part` 的 `leaveDeletedViews`），代价是多一次归档
写入，以及带活跃计划任务时要走 `stopActivity` 那一级。

建议宿主改成"移除即让位"：

1. 把移除集合放进列表状态：`SessionListState` 增加 `removed: ReadonlySet<SessionId>`，在
   `handleSessionRemoved` 的 `remove` 分支（以及 `recordMutation({ kind: 'remove' })` 的其它入口）里维护；
2. `navigation.ts` 的 `reconcile()` 里，`mainReference.sessionId` 落在该集合里就 `clearMain()` 并返回。

这样任何来源的移除——本插件、宿主自己的回收、将来的 GC——都会关掉主视图，本插件的归档绕行可以删掉。
配合 §6 的 `release(id)`，"删除正在打开的会话"才是一次真正的删除：对象释放 → `session/disposed` →
`api-session/removed`（合法发射点）→ 列表不再列出 → 主视图让位。
