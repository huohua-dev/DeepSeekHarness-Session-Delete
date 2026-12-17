# 0.3.0-rc.1 升级适配记录（插件 1.7.2 → 1.7.3）

DSH 桌面版从 0.2.x 升到 `0.3.0-rc.1` 后，对插件做了一次逐面审计：按升级指南
`v0.2.2-rc.5` … `v0.3.0-alpha.1` 逐条筛出插件实际用到的面，再对着已安装的 0.3.0-rc.1 各
`@deepseek-ai/*` 包（`lib` 里的真实类 + 随包发布的 `src`）逐项核对。

| | |
|---|---|
| DSH | 桌面版 `0.3.0-rc.1`（`cordis_inspect Runtime.getVersion` = `0.3.0-rc.1`） |
| 插件 | `dsh-session-clean` 1.7.2（升级前）→ 1.7.3（升级后） |
| 审计范围 | 宿主半 `index.js` 用到的全部 DSH 服务 / 事件 / 存储域 / 路径规则；客户端半 `client.js` 用到的插槽 / 标准 prop / 客户端服务 |
| 结论 | **核心删除链路没有被破坏**（升级后插件照常加载，日志无报错）；补了 3 个 0.3 新增 / 变化的面：旁支对话会被孤立、自动续跑标记残留、路由鉴权与 principal；并改用 0.3 公开的会话位置 |
| 兼容声明 | 新增 `engines.dsh: ">=0.2.1-rc.3 <0.4.0-0"`（以前不声明） |

## 一、逐项核对：没变或已兼容的契约

| 插件用到的面 | 0.3.0-rc.1 的实际情况 | 结论 |
|---|---|---|
| `ctx.sessions`（`get` / `list` / `flush` / `liveEntryFor` / `detachEntered`） | 由 `@deepseek-ai/dsh-session-store` 提供（`v0.2.3-alpha.3/session-store-package`）。`liveEntryFor` / `detachEntered` 仍在类上（TS `private`，运行时可调），`detachEntered` 仍是 `store.delete` + `session/disposed`；条目多了自带的 `detach`。 | 不用改。`tools/smoke-real-dsh.mjs` 在真实 cordis Context + 真实 SessionStore 里实测卸载与 `session/disposed` |
| 会话数据 / `ctx.sessionData`（`v0.2.3-alpha.3/session-data-package`、`session-construction-data`、`v0.2.3-alpha.4/session-data-service-binding`、`session-state-map`） | 插件从不创建 / 打开 / fork 会话，只读 `sessionPersistence.list()` 的会话头。持久化写句柄在 `session/disposed` 时由 JSONL 后端自行关闭（先 drain 再释放锁）。 | 不涉及 |
| 投影缓存（`v0.2.3-alpha.4/projection-cache-cached-snapshot-options`、`session-state-map`） | 被删的是读取门面；`session_projcache` 域、`sessions` 表、`<storages>/session_projcache/sessions/<id>.json` 布局不变，`session/disposed` 仍触发它的 detach checkpoint。 | 不用改 |
| SQLite 会话存储（`v0.2.3-alpha.2/sqlite-event-rows`） | 本机 profile 只把 `dsh-session-query-sqlite` 当**派生搜索索引**；权威存储仍是 JSONL。索引按 `persistence.list()` 的修订号重建，会话目录删掉后自动清掉对应行。 | 不涉及（若改用 `dsh-session-persistence-sqlite` 作权威存储，插件删不到它的行，见遗留风险） |
| `workspaceRegistry`（archive / unarchive / pin / unpin / list / `WorkspaceEntity.detachSession`） | 方法、错误名（`WorkspaceActiveSessionError` / `WorkspaceUnknownSessionError`）不变；新增 `workspace/session-archived`（归档后）与 `workspace/session-unarchiving`（取消归档前）事件，worktree 插件借此在归档后回收工作树、在取消归档时撤销回收。 | 不用改。插件归档 → 删除 → 取消归档的顺序会让 worktree 插件先排一次回收再撤销，与用户手动归档再取消归档相同 |
| 归档准入（`workspace/session-activity` waterfall、`workspace/session-stop`） | turn（dsh-agent）、subagent、job、schedule 四族仍各自应答 / 停止。 | 不用改 |
| `schedule`（`catalog` + `edit({action:'delete'})`，`target.sessionId`） | 与 0.2.2 相同；没有 `delete()`。 | 不用改（1.7.2 已适配） |
| spill 目录（`dsh-spill-<6>` / `session-<sha256 前 12 位>`） | 不变。 | 不用改 |
| `webServer.register` | 返回 disposer；**路由 `auth` 默认 `required`**，处理函数第三个参数拿到已认证的 peer（`v0.2.2-rc.1` 起的 Token Provider 迁移）。 | 见下文 §二.3 |
| 客户端插槽 `sidebar.workspaces.session.menu.item`（list，owner `{sessionId, displayTitle}`，`useMenuOpenState`）、`sidebar.footer.action`（list，owner `{wide}`）、`shell.overlay` | 都在 0.3 的插槽目录里，`cordis_inspect Slots.listSubTree` 显示本插件的占位仍 active。list 行外多了一层 `[data-slot-item]`（`v0.2.3-alpha.2/list-item-roots`），插件不用 DOM 选择器。 | 不用改 |
| 标准 prop `useSessionStatus`（Map<id,{running,pendingInteraction}>）、`useWorkspaces`、`useSessions` | 仍是全局标准 prop；`useTheme`（`theme-standard-prop`）插件未用。 | 不用改 |
| 客户端服务 `workspaces`（`delete`、`list.getSnapshot()` 的 `{items, archivedSessionIds, state, phase}`）、`sessions`（`refresh`、`byId` 行的 `id/origin/parentId/retainedBy`）、`uiWorkspace.startSession`、`mainView` 引用源 | 全部不变。 | 不用改 |
| React 19（`v0.2.3-alpha.2/react-19-client-runtime`） | 插件只用 `createElement` / `useState` / `useEffect` / `useRef` / `Fragment`，没有 `ReactDOM.render`、字符串 ref、`defaultProps` 等已移除 API。 | 不用改 |

## 二、补上的 0.3 差异

### 1. 旁支对话（`origin: 'side'`）会被孤立 → 随源会话一起删

0.3 的会话头 `origin` 是 `'subagent' | 'side' | 'rewind'`。旁支对话由
`session.fork({origin: 'side'})` 创建，`parentSession` 记源会话；侧栏**不**显示它
（`dsh-client-ui-workspace` 的 `sessionVisible` 对 `side` 返回 false），只能从源会话右侧打开。
1.7.2 只把 `subagent` 算作子树，旁支对话被当成普通分叉保留——源会话删掉后它在任何地方都看不到了。

- `index.js`：`isSideHeader` / `isDependentHeader`，`collectSubtree` 把 `side` 及其下的子代理收进成员，
  返回 `sides` 计数；`/status`、`/precheck`、`/delete` 响应带 `sides`（`subagents` 不再含旁支对话）。
- `rewind` 子会话是侧栏里自己的一行，按分叉处理：保留、计数。
- `client.js`：确认框多一行「连同它的 N 个旁支对话一起删除」；`bucketSessions` 把 `side` 行像子代理一样挂到源会话下，
  不再落进「未分组」，批量清理不单独再发一次删除。

### 2. 启动时自动续跑的标记残留 → 一并删除

`@deepseek-ai/dsh-session-auto-resume`（0.3 新增）在 `session_auto_resume` 域的 `running` 表里为
最近一轮未结束 / 被中断的会话留一行；`ask` 策略下未处理的行跨重启保留。删掉这样的会话后，
下次启动它会被当成待续跑的会话列出来，然后续跑失败。

- `index.js`：`eraseAutoResumeMarkers` 在删提醒之后，经该服务自己打开的域
  （`storageDomain.get('session_auto_resume').table('running')`）删掉成员的行；没有该插件 / 没有行时什么都不做，
  失败只记日志，不影响删除。响应带 `autoResume`。

### 3. 路由鉴权与 principal

0.3 的 `webServer` 路由默认 `auth: 'required'`，处理函数第三个参数是已认证的 peer；
`connection` 只剩 `admit(request) → {peer} | {rejection}`，官方 exact 路由只放行 `principal.kind === 'owner'`。

- `index.js`：注册时显式写 `auth: 'required'`（旧版忽略该字段）；处理函数接收 peer，
  `admit()` 拿到的 peer 也检查——非 `owner`（例如 LiveShare 的 `share-viewer`）一律 403；没有 principal 的旧版照旧放行。

### 4. 会话目录改用公开的 `location`

0.3 的 `sessionPersistence.list()` 快照带公开的 `location: {kind:'jsonl', path}`，而 JSONL 后端的 `locate()`
是私有方法。插件优先用快照里的 `location`（仍校验是 `<root>/<project>/<id>`），`locate()` 与根目录扫描作为回退。

## 三、测试

| 命令 | 覆盖 |
|---|---|
| `node tools/smoke-host.mjs` / `… 0.2.1` | 伪宿主：0.2.2 / 0.2.1 契约（含新增的旁支对话、自动续跑标记用例） |
| `node tools/smoke-host.mjs 0.3.0-rc.1` | 伪宿主切到 0.3.0-rc.1 形状：快照 `location`、无 `locate`、0.3 live entry、`admit()`+principal、处理函数 peer、archived / unarchiving 事件 |
| `node tools/smoke-client.mjs` | 客户端纯函数（含 `side` / `rewind` 分桶） |
| `node tools/smoke-real-dsh.mjs [<@deepseek-ai/dsh 目录>]` | **真实安装**：逐项核对上表的服务 / 事件 / 存储域 / 路径 / 插槽 / 标准 prop；并在真实 cordis Context + 真实 `dsh-session-store` 里运行插件 `apply`，删除一个驻留会话，验证真实 `session/disposed`、路由释放与重装。找不到安装时 SKIP |

## 四、遗留风险（只能在运行中的 DSH 里验证）

- 浏览器端到端：菜单行、确认框（含旁支对话计数）、清理面板在 0.3 的界面里的观感与交互。
- 旁支对话实际删除：需要一个带旁支对话的测试会话。
- `session_auto_resume` 标记：需要一个被重启打断、等待决定的会话。
- 若 profile 改用 `dsh-session-persistence-sqlite` 作权威会话存储（默认不是），插件只能删 JSONL 目录，
  SQLite 里的行不会删；`sessionPersistence.list()` 仍会列出它，删除会如实报告失败项而不是假装成功。

## 1.7.4 补丁：0.3 上所有请求被拒「无法完成连接信任检查」

- 现象：装上 1.7.3、重启 DSH 0.3.0-rc.1 后，删除 / 状态 / 预检全部返回 403「无法完成连接信任检查」，日志里是 `REJECTED(trust)`。
- 原因：0.3 的路由声明了 `auth: 'required'`，webserver 在进入处理函数前已经用 `webserver/authorize`（connection 插件自己的 Host/Origin 围栏 + 凭据认证）放行，并把通过认证的 peer 交给处理函数。1.7.3 又在处理函数里调用一次 `connection.admit(req)`；在 cordis 4.2 下，经本插件的 context 读取的 `admit` 会访问 `connection.authentication`，抛出 `cannot get property "connection.authentication" without inject`，被兜底判为"无法完成连接信任检查"。用真实 0.3 包（cordis + dsh-client-connection）复现确认。
- 修复（index.js `rejectUntrusted`）：处理函数拿到 webserver 交来的 peer 时，只做"必须是本机 owner"的检查，不再重复认证——与 DSH 自带的 `/api` 路由（`dsh-client-connection` 的 `handler(req, res, peer)`）做法一致。没有 peer 的旧宿主（0.2.x）仍走原来的 `requestRejection` / `admit` 围栏，异常仍然拒绝（fail closed），并把异常写进 `session-delete.log`。
- 测试：smoke-host 0.3 模式新增回归用例（伪 `admit` 按真实 cordis 4.2 抛 `without inject`，要求 owner peer 直接通过且 `admit` 调用次数为 0）；把修复撤掉时该用例失败，报错正是「无法完成连接信任检查」。

## 1.7.5 补丁：带 worktree 的会话删除卡在「正在删除…」数十秒，并留下检出目录

- 现象（DSH 0.3.0-rc.3 实测）：删除用 DSH worktree 建过检出（`<仓库>/.agents/worktrees/dsh-<会话 id 前缀>-…`）的会话时，确认框停在「正在删除…」17–37 秒才结束；删完后那个检出目录和分支还在。没建过 worktree 的会话约 40 ms 删完。`session-delete.log` 里慢的那几次，时间全花在 `unload … (detached)` 与 `deleted …` 之间，且一一对应带 worktree 的会话。
- 原因：第 2 步 `archiveSession` 触发 `workspace/session-archived`，`dsh-experimental-worktree` 据此开始回收该会话建的检出：先 `sessionQuery.listSessions`，再对每个未归档会话查是否引用这个检出——投影缓存里没有 `worktree` 行的老会话要整份读日志（实测 ~690 个），要几十秒。第 7 步 `unarchiveSession` 触发 `workspace/session-unarchiving`，该监听会**取消**这次回收并 `await` 它结束，而这一切发生在注册表串行的操作队列里。于是删除请求（以及期间所有其他注册表操作）要等完整次扫描，回收又被取消，检出目录被留下。
- 修复（index.js 第 7 步 + `pendingWorktreeCleanup` / `state.unarchiveAfterCleanup`）：取消归档前先用 `worktrees.cleanupOf(id, null)` 看该成员有没有还在进行（`status: 'scheduled'`）的回收；有就不在请求里取消归档，而是在后台 `cleanupOf(id, revision)` 等回收结束后再 `unarchiveSession`。请求立即返回（响应多一个 `worktreeCleanup` 字段），注册表队列不被占住，回收按官方归档的规则完成：检出干净且没有别的会话在用才移除，分支保留。DSH 在此之前退出时，留在归档集合里的 id 由下次启动的清理收尾。没有 `worktrees` 服务的宿主（0.2.x）行为不变。日志的 `deleted` 行新增 `worktreeCleanup=` 与 `ms=`，后台取消归档另记一行 `deferred unarchive … worktree cleanup <结果> after <ms>`。
- 测试：smoke-host 0.3 模式新增 [17]，按真实插件的行为模拟回收（归档开始、取消归档时取消并等待）。撤掉修复时 5 项失败（删除 1.5 s 内不返回、另一次删除被堵、回收被取消）。smoke-real-dsh 新增一项契约检查，对照已安装包确认 archived / unarchiving 监听与 `cleanupOf(sessionId, revision)` 的形状。
- 未改：删除被拒后的回滚（停止超时、归档时撞上活动）仍同步取消归档——会话没删，取消回收是对的，但带 worktree 时这一步仍会等扫描结束。
