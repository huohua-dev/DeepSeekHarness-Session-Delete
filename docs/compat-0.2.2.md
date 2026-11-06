# 0.2.2-rc.1 升级适配记录（插件 1.7.1 → 1.7.2）

DSH 桌面版从 `0.2.1-rc.3` 升到 `0.2.2-rc.1` 后，对插件做了一次逐包 diff 审计：把 npm 上两个版本的
`@deepseek-ai/*` 包全部拉下来解包、逐文件比对，再对着 `app.asar` 里 0.2.2 的实际源码复核。

| | |
|---|---|
| DSH | 桌面版 `0.2.2-rc.1`（`/Applications/DeepSeek Harness.app`，CFBundleVersion 0.2.2-rc.1） |
| 插件 | `dsh-session-clean` 1.7.1（升级前）→ 1.7.2（升级后） |
| 审计范围 | 宿主半 `index.js` 用到的全部 DSH 内部契约 + 客户端半 `client.js` 用到的插槽 / hook / 数据结构 |
| 结论 | **1 处真实破坏**（提醒清理，已修）＋ 1 处计数退化（仅计数）＋ 1 个两版本都存在的老 bug（清理分组的「未分组」桶，已修）；其余契约逐字未变 |

## 一、真实破坏：`dsh-schedule` 提醒 API 整体重写（已修）

| | 0.2.1-rc.3 | 0.2.2-rc.1 |
|---|---|---|
| 删一条提醒 | `schedule.delete({sessionId, id})` | **没有 `delete`**；只有 `edit({id, action:'delete'})` 与 `deleteInactive()` |
| 目录项里的会话 | 顶层 `sessionId: SessionId` | `target: {kind:'session'\|'new_once'\|'new', sessionId?}` |
| 状态 | `'active' \| 'inactive'` | `'active' \| 'paused' \| 'ended'` |

**后果**（1.7.1 在 0.2.2 上）：`index.js` 的守卫 `typeof schedule?.delete !== 'function'` 直接
`return []` —— 一条提醒都不删，且**不报错**。归档停止路径仍会删掉 `active` 行，所以残留的正好是
`paused` / `ended`（即 0.2.1 的 `inactive`）那一类：Schedule 域留下指向已删会话 id 的幽灵行、
`new_once` 预留 id 被删后投递报错、侧栏出现僵尸提醒。

**修法**（`index.js` 的 `eraseReminders`）：两套契约都认——

- 取会话 id：`task.target.sessionId`（0.2.2）优先，回落 `task.sessionId`（0.2.1）；
- 删一条：能 `delete` 就 `delete({sessionId, id})`（0.2.1），否则 `edit({id, action:'delete'})`（0.2.2）；
  `edit` 的删除分支**不校验 target**，所以目标会话已经没了也照样删得掉。

**回归测试**：`tools/smoke-host.mjs` 的假 host 现在按契约切换（`node tools/smoke-host.mjs 0.2.1`
或默认 0.2.2），假 schedule 在 0.2.2 形态下**故意不提供 `delete`**，并断言残留提醒确实被删。

- 修好后：0.2.2 契约 77/77、0.2.1 契约 77/77、client 18/18，全绿；
- 拿旧 `index.js` 跑同一套 0.2.2 契约的测试：**76/77**（挂在「残留提醒被删」这一条），证明这条测试
  真的能抓住这个回归。

## 二、计数退化：0.2.2 的普通分叉不再写 `parentSession`

`dsh-session` 的 `SessionStore.fork()` 与 `dsh-api-session-controller.fork()` 都去掉了
`parentSession`（上游类型注释：「Ordinary forks omit this field … use `origin`」）。

- **只影响计数**：插件的 `forksKept`（确认框里「由此分叉的 N 个会话不会被删除」）对新分叉变成 0；
- **不影响安全**：分叉本来就是独立会话，插件不删它；子代理子树判定用的是
  `origin === 'subagent'`，而 `dsh-subagent` 仍然照写 `parentSession` + `origin:'subagent'`，因此
  子代理照旧随根会话一起删。

## 三、逐字未变的契约（diff 证据）

| 契约 | 结论 |
|---|---|
| `workspace/session-activity` waterfall、`workspace/session-stop` parallel | `dsh-workspace` 的 lib 逐字相同 → 忙碌闸门、停止并删除照旧 |
| `archiveSession` / `unarchiveSession` / `pinSession` / `unpinSession` / `archivedSessionIds` / `pinnedSessionIds` / `list()` / `WorkspaceEntity.detachSession(sessionId)` | 全部不变 |
| `session/created` / `session/disposed` 事件、`sessions.get/list/flush/liveEntryFor/detachEntered` | 公开方法列表两版逐字相同 |
| 磁盘路径：`<HOME>/sessions/<project>/<id>/session*.jsonl[.zstd]`、`<HOME>/storages/session_projcache/sessions/<id>.json`、spill `dsh-spill-XXXXXX/session-<sha256(id)[0:12]>`、`encodeSegment()` | 全部不变 → 不会删错、不会漏删 |
| `webServer.register()`、`connection.requestRejection/admit`、`agents.get(id).status`、`sessionPersistence.list()/locate()/.root` | 全部不变（snapshot 仅新增 `location` 字段） |
| 客户端插槽 `sidebar.workspaces.session.menu.item`、`sidebar.footer.action`、`shell.overlay` | 仍在 |
| 客户端 `useMenuOpenState()` 语义 | 0.2.2 的 hookContext 变成 `[true, (open) => { if (!open) dismiss() }]`，插件的 `setMenuOpen(false)` 依然等于「关掉菜单」 |
| 客户端数据源 `ctx.workspaces` 的 `items[].sessionIds`、`ungroupedSessionIds` | 结构未变 → 清理分组面板照旧 |

## 四、客户端侧（0.2.2 没有坏掉的契约，但顺手修了一个老 bug）

0.2.2 把内置会话菜单迁到了新的 `ctx.contextMenus` 注册表（`session.pin` / `session.rename` /
`session.fork` / `session.id` / `session.archive`），legacy 插槽
`sidebar.workspaces.session.menu.item` **保留给外部组件**，通过 `contextMenu.content` 的 children
渲染。核对结果：

| 契约 | 结论 |
|---|---|
| `sidebar.workspaces.session.menu.item` / `sidebar.footer.action` / `shell.overlay` 三个插槽 | 0.2.2 全部保留，插件一行照旧渲染 |
| legacy 条目的 props | 仍是 `{sessionId, displayTitle}` |
| `useMenuOpenState()` | 0.2.2 的 hookContext 变成 `[true, (open) => { if (!open) dismiss() }]`，插件的 `setMenuOpen(false)` 依然等于「关掉菜单」 |
| `useSessionStatus` / `useWorkspaces` / `useSessions` | root 标准源，渲染器给**每个** entry 物化，与条目在插槽树里的位置无关 |
| `ctx.workspaces` 快照 | `dsh-api-workspace-controller` 的客户端 bundle 两版**逐字节相同**（`items[].{workspaceId,title,path,sessionIds}`） |
| `api-session/removed` 事件 | 仍在（`dsh-api-session-controller/lib/typert.host.js:4904`） |

**顺手修的老 bug（两版本都存在，不是升级引入）**：会话列表的行字段是 `id`，**没有** `sessionId`
（上游 `projectList()`：`byId[entry.sessionId] = { id: entry.sessionId, … }`）。插件读
`summary.sessionId` → 全是 `undefined` → 清理分组面板的「未分组（Ungrouped）」那一行**永远不出现**
（删掉分组后残留的会话没法清），子代理子会话清单也一直是空的。现在改用**列表映射的键**取 id
（`bucketSessions()`，新增单测覆盖）。

**菜单顺序变化（不用改）**：0.2.1 是 置顶 → 重命名 → 分叉 → 归档 → 复制 ID → 删除会话；
0.2.2 是 置顶 → 重命名 → 分叉 → 复制 ID → **删除会话** → 归档（内置项 `archive` 变成 `afterContent`）。
插件的 `order: 500` 在 legacy 组里不再参与排序，但位置依然合理。

**没做的**：没有给 `dsh.client.inject` 显式加 `@deepseek-ai/dsh-client-ui-context-menu`
（0.2.2 里 legacy 插槽由它间接声明，缺包会导致菜单行静默消失）——该包 **0.2.1 根本没有**
（npm 上最早是 `0.2.2-alpha.3`），显式 inject 会让插件在 0.2.1 上等一个永远不来的包，反而更糟。

## 五、上游没有新增官方删除能力

- `dsh-api-session-controller` 的路由仍只有 `/api/file`；全树 grep `session/delete|session/remove|
  deleteSession|removeSession|purgeSession` 在 0.2.2 的 `lib/` 下**零命中**；
- `dsh-session` 的公开方法列表两版逐字相同（没有 delete / dispose）；
- `dsh-client-ui-session` / `dsh-client-ui-workspace` 没有「删除会话」文案（`delete.workspace` 删的是
  工作区，两版都有）。

→ 插件的存在意义不变，也不会出现两个「删除会话」。

## 六、实机证据（0.2.2-rc.1 运行中的桌面版）

- 用户在升级后的桌面版上实测删除会话：插件日志 `~/.dsh/logs/session-delete.log` 记录
  `plugin activated, routes on /_dsh-session-clean`（2026-11-06 00:42 与 01:16 UTC）与随后 4 次
  `deleted … members=1 paths=2 unloaded=1 hidden=false reminders=0 errors=-` —— 主链路可用。
- 在同一个 0.2.2 运行时上直接核对 schedule 契约：新建一条提醒，返回的条目是
  `{"target":{"kind":"session","sessionId":"session-…"},"status":"active"}`（**顶层没有 `sessionId`**），
  并用 `edit({id, action:'delete'})` 成功删除（返回 `{"deleted":true}`）—— 与上面修的路径完全一致。

## 七、没做的部分（盲区）

- 没有在 0.2.2 上重跑 1.7.0 那套隔离 home 端到端（17 项 host E2E + 6 个浏览器 UI 场景）——那套
  harness 不在仓库里，需要假 LLM 与隔离 profile；本次只做了包级 diff + 实机主链路核对 +
  双契约冒烟测试。
- 客户端侧只做了契约比对与实机主链路核对，0.2.2 新增的 `ctx.contextMenus` 上下文菜单（内置项迁移
  过去）只验证了插件那一行仍然出现在同一菜单里，没有做键盘导航 / 分隔线等细节回归。
