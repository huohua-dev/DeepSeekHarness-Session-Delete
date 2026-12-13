/**
 * Client half of the `dsh-session-clean` bundle.
 *
 * Registers one row in the shipped `sidebar.workspaces.session.menu.item`
 * list — the same list the built-in pin / rename / fork / archive rows live
 * in — so "Delete session" appears in every session's "…" menu at order 500
 * (after archive), including archived rows.
 *
 * The row dims itself while the session owns live work (the host-provided
 * `useSessionStatus` snapshot, the same store the sidebar's "进行中" status
 * uses) but stays clickable: the dialog asks the Host what is running and
 * offers a second-confirmed "stop and delete". The Host enforces the gate.
 *
 * Structure note (the lesson from the first cut): a menu row unmounts with
 * its menu, so the confirm dialog and the result toast must NOT live inside
 * the row component. Like the shipped archive flow, they hang off the
 * frame-wide `shell.overlay` slot and talk to the row through a tiny
 * module-level request store — closing the menu cannot kill a pending dialog.
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-clean',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'dsh-session-clean'
    const DICT = {
      zh: {
        menu: '删除会话',
        menuBusy: '会话运行中：确认框里可以先停止再删除',
        confirmTitle: '删除此会话？',
        confirmDesc: '将永久删除「{title}」的对话记录与本地数据，删除后无法恢复。',
        confirmNote: '子代理会话和旁支对话会一并删除；分叉出去的会话和附件不会删除。\n删掉你正在看的会话也可以，界面会自动切到同工作区的新会话。\n万一删不彻底，会先隐藏并直接告诉你。',
        confirmSubtree: '连同它的 {n} 个子代理会话一起删除。',
        confirmSides: '连同它的 {n} 个旁支对话（只能从这个会话打开，侧栏里看不到）一起删除。',
        confirmForks: '由此分叉的 {n} 个会话不会被删除。',
        confirmActive: '会话还有进行中的工作：{kinds}。可以先停止再删除。',
        stopAndDelete: '停止并删除',
        stopConfirm: '确定要停止并删除吗？会取消运行中的回合、子代理和后台任务，并删除它的提醒。',
        stopTimeout: '已请求停止，但工作没能及时结束，本次没有删除，请稍后再试。',
        kindTurn: '运行中的回合', kindSubagent: '子代理', kindJob: '后台任务', kindSchedule: '提醒', kindUnknown: '无法确认的活动',
        confirmAction: '永久删除',
        cancel: '取消',
        deleting: '正在删除…',
        done: '会话已删除',
        doneUnloaded: '会话已删除：数据已清除，列表里也不会再出现',
        doneLive: '数据已删除，但这次没能把会话彻底移除：先临时藏了起来（切到「显示已归档」能看到），重启 DSH 后彻底消失',
        donePartial: '只删除了一部分：{message}',
        failed: '删除失败：{message}',
        cleanupFooter: '清理分组',
        cleanupTitle: '清理会话分组',
        cleanupDesc: '选择一个分组，删除它下面的全部会话。此操作不可恢复，运行中的会话会被整批拦下。',
        cleanupEmpty: '还没有任何带会话的分组',
        cleanupCount: '{n} 个会话',
        cleanupCountTotal: '共 {n} 个会话',
        cleanupBusyTag: '{n} 个运行中',
        cleanupAction: '清空',
        cleanupConfirmTitle: '清空「{title}」的全部会话？',
        cleanupConfirmDesc: '将永久删除选中的 {n} 个会话及其子代理会话，删除后无法恢复。',
        cleanupBusyHint: '有 {n} 个会话正在运行，可以打开确认框查看。',
        cleanupBusyStop: '有 {n} 个会话仍有进行中的工作（{kinds}），整批没有删除。可以停止它们再删。',
        stopAndRemove: '停止并移除分组',
        cleanupPrecheckFailed: '预检请求失败，未删除任何会话：{message}',
        cleanupFailedItems: '失败的会话：{items}',
        cleanupRemoveSkipped: '未确认分组已清空，分组没有移除。',
        cleanupIncomplete: '未确认所有选中的会话都已删除，请返回列表核对。',
        cleanupScopeChanged: '分组内容已变化或列表正在刷新，本次未删除。请返回列表重新选择。',
        cleanupHidden: '有 {n} 个会话仍在内存中，只隐藏未移除。',
        cleanupWorking: '正在删除 {done}/{total}…',
        cleanupDone: '已删除 {n} 个会话',
        cleanupPartial: '已删除 {n} 个会话；有 {m} 项清理未完成',
        cleanupClose: '关闭',
        cleanupActionRemove: '清空并移除分组',
        cleanupButtonHints: '「永久删除」：只删会话，分组保留\n「清空并移除分组」：会话和分组一起删',
        cleanupRemoveDone: '已清空并移除「{title}」',
        cleanupRemoveUnavailable: '当前 DSH 版本不支持移除分组，会话已清空。',
        cleanupUngrouped: '未分组',
        cleanupUngroupedHint: '不属于任何分组的会话（删掉的分组留下的、或新建时没选分组）',
        cleanupArchivedTag: '{m} 个不在列表',
        cleanupArchivedNote: '其中 {m} 个在默认视图里看不到（已归档 / 子代理 / 旁支对话等），也会一并删除。',
      },
      en: {
        menu: 'Delete session',
        menuBusy: 'Session is running: the dialog can stop it first',
        confirmTitle: 'Delete this session?',
        confirmDesc: 'This permanently deletes “{title}” — its chat history and local data. It cannot be undone.',
        confirmNote: 'Subagent sessions and side conversations go with it; forked sessions and attachments are kept.\nDeleting the session you are viewing is fine: the view moves to a fresh session in the same workspace.\nIf a full delete is not possible, it is hidden and you are told right away.',
        confirmSubtree: 'Its {n} subagent session(s) are deleted with it.',
        confirmSides: 'Its {n} side conversation(s) (opened only from this session, never listed in the sidebar) are deleted with it.',
        confirmForks: '{n} session(s) forked from it will be kept.',
        confirmActive: 'The session still has work in progress: {kinds}. You can stop it and delete.',
        stopAndDelete: 'Stop and delete',
        stopConfirm: 'Stop and delete? This cancels the running turn, subagents and background jobs, and removes its reminders.',
        stopTimeout: 'Stop was requested but the work did not finish in time; nothing was deleted. Try again shortly.',
        kindTurn: 'running turn', kindSubagent: 'subagents', kindJob: 'background jobs', kindSchedule: 'reminders', kindUnknown: 'unverifiable activity',
        confirmAction: 'Delete permanently',
        cancel: 'Cancel',
        deleting: 'Deleting…',
        done: 'Session deleted',
        doneUnloaded: 'Session deleted: the data is gone and it will not come back in the list',
        doneLive: 'The data is deleted, but the session itself could not be fully removed this time: it is hidden for now (visible under “show archived”) and disappears for good after a DSH restart',
        donePartial: 'Only partly deleted: {message}',
        failed: 'Delete failed: {message}',
        cleanupFooter: 'Clean workspace',
        cleanupTitle: 'Clean a workspace',
        cleanupDesc: 'Pick a workspace and delete every session it owns. This cannot be undone; a batch containing any running session is refused as a whole.',
        cleanupEmpty: 'No workspace has any session yet',
        cleanupCount: '{n} sessions',
        cleanupCountTotal: '{n} sessions in total',
        cleanupBusyTag: '{n} running',
        cleanupAction: 'Clean',
        cleanupConfirmTitle: 'Delete every session in “{title}”?',
        cleanupConfirmDesc: 'This permanently deletes the {n} selected session(s) and their subagents. It cannot be undone.',
        cleanupBusyHint: '{n} session(s) are running. Open the confirmation to review them.',
        cleanupBusyStop: '{n} session(s) still have work in progress ({kinds}); nothing was deleted. You can stop them and delete.',
        stopAndRemove: 'Stop and remove group',
        cleanupPrecheckFailed: 'The pre-flight request failed; nothing was deleted: {message}',
        cleanupFailedItems: 'Failed sessions: {items}',
        cleanupRemoveSkipped: 'The workspace could not be confirmed empty, so it was kept.',
        cleanupIncomplete: 'Not every selected session was confirmed deleted. Go back to review the list.',
        cleanupScopeChanged: 'The workspace contents changed or the list is refreshing. Nothing was deleted; go back and select again.',
        cleanupHidden: '{n} session(s) are still in memory and were hidden, not fully removed.',
        cleanupWorking: 'Deleting {done}/{total}…',
        cleanupDone: 'Deleted {n} session(s)',
        cleanupPartial: 'Deleted {n} session(s); {m} cleanup request(s) incomplete',
        cleanupClose: 'Close',
        cleanupActionRemove: 'Clean and remove group',
        cleanupButtonHints: '“Delete permanently”: sessions only, the group stays.\n“Clean and remove group”: sessions and the group go together.',
        cleanupRemoveDone: 'Cleaned and removed “{title}”',
        cleanupRemoveUnavailable: 'This DSH build cannot unregister a workspace; the sessions were cleaned.',
        cleanupUngrouped: 'Ungrouped',
        cleanupUngroupedHint: 'Sessions no workspace owns (left by a deleted group, or started without one)',
        cleanupArchivedTag: '{m} hidden',
        cleanupArchivedNote: 'This also deletes {m} entry(ies) the default view hides (archived / subagent / side conversation etc.).',
      },
    }

    const STYLE_ID = 'dsh-session-clean-style'

    function installStyles() {
      if (document.getElementById(STYLE_ID)) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = `
.dsh-sd-overlay { position: fixed; inset: 0; z-index: 9999; display: flex; align-items: center; justify-content: center; background: rgba(0,0,0,.45); }
.dsh-sd-dialog { width: min(440px, calc(100vw - 48px)); border-radius: 12px; border: .5px solid var(--dsw-alias-border-l2, #333); background: var(--dsw-alias-bg-layer-2, #1f1f1f); color: var(--dsw-alias-label-primary, #eee); padding: 18px; box-shadow: 0 12px 40px rgba(0,0,0,.4); }
.dsh-sd-menu-item { appearance: none; -webkit-appearance: none; box-sizing: border-box; display: flex; align-items: center; gap: 6px; width: 100%; min-height: 34px; margin: 0; padding: 6px 8px; border: 0; border-radius: var(--dsw-radius-md, 8px); background: transparent; color: var(--dsw-alias-label-primary, #eee); font: inherit; font-size: 13px; line-height: 20px; text-align: left; cursor: pointer; }
.dsh-sd-menu-item[data-danger="true"] { color: var(--dsw-alias-state-error-primary, #f85149); }
.dsh-sd-menu-item:hover:not(:disabled):not([aria-disabled="true"]) { background: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.06)); }
.dsh-sd-menu-item[data-danger="true"]:hover:not(:disabled):not([aria-disabled="true"]) { background: var(--dsw-alias-interactive-bg-hover-danger, rgba(248,81,73,.12)); }
.dsh-sd-menu-item:focus-visible:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.06)); outline: none; }
.dsh-sd-menu-item[data-danger="true"]:focus-visible:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger, rgba(248,81,73,.12)); }
.dsh-sd-menu-item[aria-disabled="true"], .dsh-sd-menu-item:disabled { opacity: .4; cursor: not-allowed; }
.dsh-sd-menu-item[data-busy="true"] { opacity: .7; }
.dsh-sd-menu-item-icon { display: inline-flex; flex: none; width: 14px; height: 14px; align-items: center; justify-content: center; color: inherit; }
.dsh-sd-menu-item-icon svg { width: 14px; height: 14px; }
.dsh-sd-menu-item-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-sd-title { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
.dsh-sd-desc { margin: 0 0 14px; font-size: 15.5px; line-height: 23px; color: var(--dsw-alias-label-secondary, #aaa); word-break: break-all; }
.dsh-sd-note { margin: -6px 0 14px; font-size: 15px; line-height: 21px; color: var(--dsw-alias-label-secondary, #999); white-space: pre-line; }
.dsh-sd-warn { margin: 0 0 14px; font-size: 15.5px; color: var(--dsw-alias-state-error-primary, #f85149); white-space: pre-line; word-break: break-all; }
.dsh-sd-footer { display: flex; justify-content: flex-end; gap: 8px; }
.dsh-sd-btn { padding: 7px 16px; border-radius: 8px; border: .5px solid var(--dsw-alias-border-l2, #444); background: transparent; color: inherit; font: inherit; font-size: 15.5px; cursor: pointer; }
.dsh-sd-btn:disabled { opacity: .55; cursor: default; }
.dsh-sd-btn[data-danger="true"] { border-color: transparent; background: var(--dsw-alias-state-error-primary, #d1242f); color: #fff; }
.dsh-sd-toast { position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%); z-index: 10000; padding: 10px 18px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2, #1f1f1f); border: .5px solid var(--dsw-alias-border-l2, #333); color: var(--dsw-alias-label-primary, #eee); font-size: 15.5px; box-shadow: 0 6px 24px rgba(0,0,0,.35); }
.dsh-sd-toast[data-ok="false"] { color: var(--dsw-alias-state-error-primary, #f85149); }
.dsh-sd-foot { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 7px 10px; border: 0; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-secondary, #bbb); font: inherit; font-size: 14.5px; cursor: pointer; }
.dsh-sd-foot:hover { background: var(--dsw-alias-bg-layer-1, #2a2a2a); color: var(--dsw-alias-label-primary, #eee); }
.dsh-sd-panel { width: min(520px, calc(100vw - 48px)); max-height: min(70vh, 560px); display: flex; flex-direction: column; }
.dsh-sd-groups { overflow: auto; margin: 4px 0 12px; border-top: .5px solid var(--dsw-alias-border-l2, #333); }
.dsh-sd-group { display: flex; align-items: center; gap: 10px; padding: 9px 2px; border-bottom: .5px solid var(--dsw-alias-border-l2, #2c2c2c); }
.dsh-sd-group-main { min-width: 0; flex: 1; }
.dsh-sd-group-title { font-size: 16px; color: var(--dsw-alias-label-primary, #eee); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-sd-group-meta { font-size: 14.5px; color: var(--dsw-alias-label-secondary, #999); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-sd-count { font-size: 15px; color: var(--dsw-alias-label-secondary, #aaa); white-space: nowrap; }
.dsh-sd-mini { padding: 5px 12px; border-radius: 7px; border: .5px solid var(--dsw-alias-border-l2, #444); background: transparent; color: var(--dsw-alias-state-error-primary, #f85149); font: inherit; font-size: 15px; cursor: pointer; white-space: nowrap; }
.dsh-sd-mini:disabled { opacity: .45; cursor: default; color: var(--dsw-alias-label-secondary, #888); }
.dsh-sd-empty { padding: 14px 2px; color: var(--dsw-alias-label-secondary, #999); font-size: 15.5px; }
`
      document.head.appendChild(style)
      return () => style.remove()
    }

    /**
     * Register one locale namespace and return its translator.
     *
     * The effect owns the disposer, so unload/reload registers cleanly.
     * Tolerate only the host's duplicate-locale error on concurrent load.
     * @param {object} ctx - the client plugin context.
     * @returns {(key: string, params?: object) => string} the translator.
     */
    function bindLocale(ctx) {
      ctx.effect(() => {
        try {
          return ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en })
        } catch (error) {
          if (!String(error?.message).includes('already has locale')) throw error
        }
      }, 'dsh-session-clean: locale')
      return ctx.locale.bind(NS)
    }

    /* ------------------------------------------------------------------ *
     * Plain HTTP helpers (no React) — shared by the single and the batch
     * flows, and exercised directly by tools/smoke-client.mjs.
     * ------------------------------------------------------------------ */

    const API = '/_dsh-session-clean'
    /** Ids per pre-flight request; the Host accepts up to 5000. */
    const PRECHECK_CHUNK = 1000
    const messageOf = (reason) => (reason instanceof Error ? reason.message : String(reason))

    /** POST one JSON body; never throws for HTTP errors, only for transport failures. */
    async function postJson(fetchImpl, path, body) {
      const response = await fetchImpl(`${API}${path}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const payload = await response.json().catch(() => ({}))
      return { status: response.status, ok: response.ok, payload }
    }

    /**
     * Bulk pre-flight. Keeps "some member is running" apart from "the
     * pre-flight itself failed" — the old build reported both as running.
     * @returns {Promise<{kind: 'ok'} | {kind: 'busy', busy: object[]} | {kind: 'failed', message: string}>}
     */
    async function precheckBatch(fetchImpl, sessionIds) {
      const busy = []
      for (let start = 0; start < sessionIds.length; start += PRECHECK_CHUNK) {
        const chunk = sessionIds.slice(start, start + PRECHECK_CHUNK)
        let result
        try {
          result = await postJson(fetchImpl, '/precheck', { sessionIds: chunk })
        } catch (reason) {
          return { kind: 'failed', message: messageOf(reason) }
        }
        const report = result.payload
        const requested = new Set(chunk)
        if (!result.ok) return { kind: 'failed', message: report?.error ?? `HTTP ${result.status}` }
        if (!Array.isArray(report?.busy) || report.ok !== (report.busy.length === 0) ||
            report.busy.some((entry) => !requested.has(entry?.sessionId) || !Array.isArray(entry.active) || entry.active.length === 0 ||
              entry.active.some((member) => typeof member?.sessionId !== 'string' || !Array.isArray(member.activity) || member.activity.length === 0))) {
          return { kind: 'failed', message: 'Invalid precheck response' }
        }
        busy.push(...report.busy)
      }
      return busy.length === 0 ? { kind: 'ok' } : { kind: 'busy', busy }
    }

    /** A newly busy root or subtree member requires another confirmation. */
    function batchStopIds(busy, confirmed) {
      const shown = new Map(confirmed.map(({ sessionId, active }) => [sessionId, new Set(active.map((member) => member.sessionId))]))
      const ids = new Set()
      for (const { sessionId, active } of busy) {
        const members = shown.get(sessionId)
        if (!members || active.some((member) => !members.has(member.sessionId))) return null
        ids.add(sessionId)
      }
      return ids
    }

    function deletionOutcome(sessionId, payload) {
      const hidden = new Set(Array.isArray(payload.resident) ? payload.resident.filter((id) => typeof id === 'string') : [])
      if (payload.hidden === true && hidden.size === 0) {
        // Without per-member residency, do not count any member as fully removed.
        for (const id of [sessionId, ...payload.deleted]) if (typeof id === 'string') hidden.add(id)
      }
      if (payload.live === true) hidden.add(sessionId)
      return { hidden, removed: payload.deleted.filter((id) => typeof id === 'string' && !hidden.has(id)) }
    }

    /** Delete in order, retaining the Host's per-session outcomes even on partial failure. */
    async function deleteSerially(fetchImpl, sessionIds, onProgress, stopIds = new Set()) {
      const removed = new Set()
      const hidden = new Set()
      const failed = []
      for (let index = 0; index < sessionIds.length; index += 1) {
        const sessionId = sessionIds[index]
        try {
          if (!removed.has(sessionId)) {
            const result = await postJson(fetchImpl, '/delete', stopIds.has(sessionId) ? { sessionId, stopActivity: true } : { sessionId })
            const { payload } = result
            if (result.ok && Array.isArray(payload?.deleted)) {
              const outcome = deletionOutcome(sessionId, payload)
              for (const id of outcome.hidden) if (!removed.has(id)) hidden.add(id)
              for (const id of outcome.removed) {
                removed.add(id)
                hidden.delete(id)
              }
            }
            if (!result.ok || payload?.ok !== true || !(removed.has(sessionId) || hidden.has(sessionId))) {
              failed.push({ sessionId, error: payload?.error ?? `HTTP ${result.status}` })
            }
          }
        } catch (reason) {
          failed.push({ sessionId, error: messageOf(reason) })
        }
        onProgress?.(index + 1, sessionIds.length)
      }
      return { removed, hidden, failed }
    }

    /** Skip a subagent only when its parent is also in this batch. */
    function selectTopLevel(sessionIds, subagents) {
      const selected = new Set(sessionIds.filter((id) => typeof id === 'string' && id !== ''))
      return [...selected].filter((id) => !selected.has(subagents.get(id)))
    }

    function readWorkspaceItems(ctx) {
      const snapshot = ctx?.get?.('workspaces')?.list?.getSnapshot?.()
      if (snapshot?.phase !== 'ready' || snapshot.state !== 'idle') return undefined
      return Array.isArray(snapshot.items) ? snapshot.items : undefined
    }

    /** Refuse a stale confirmation if a selected session moved to another scope. */
    function stillInCleanupScope(target, items) {
      if (!Array.isArray(items)) return false
      if (target.ungrouped) {
        const owned = new Set(items.flatMap((item) => item.sessionIds))
        return target.sessionIds.every((id) => !owned.has(id))
      }
      const group = items.find((item) => item.workspaceId === target.workspaceId)
      if (!Array.isArray(group?.sessionIds)) return false
      const current = new Set(group.sessionIds)
      return current.size === target.sessionIds.length && target.sessionIds.every((id) => current.has(id))
    }

    /** Refuse to unregister on partial, hidden, or newly added members. */
    function shouldRemoveGroup(result, confirmedIds, currentWorkspace) {
      return result.failed.length === 0 && result.hidden.size === 0 && confirmedIds.length > 0 &&
        confirmedIds.every((id) => result.removed.has(id)) && Array.isArray(currentWorkspace?.sessionIds) &&
        currentWorkspace.sessionIds.every((id) => result.removed.has(id))
    }

    /**
     * Session rows are keyed by id, not by a `row.sessionId` field. Subagent
     * and side-conversation rows are never sidebar rows: they ride with the
     * parent they name, and never count as "Ungrouped".
     */
    function bucketSessions(byId, owned) {
      const entries = byId instanceof Map ? byId : Object.entries(byId ?? {})
      const ungrouped = []
      const subagents = new Map()
      for (const [key, row] of entries) {
        if (row === null || typeof row !== 'object') continue
        const id = typeof row.id === 'string' && row.id !== '' ? row.id : key
        if (typeof id !== 'string' || id === '') continue
        if (row.origin === 'subagent' || row.origin === 'side') subagents.set(id, row.parentId)
        else if (!owned.has(id)) ungrouped.push(id)
      }
      return { ungrouped, subagents }
    }

    /** Short human list of failed entries for the panel. */
    function describeFailures(failed, limit = 3) {
      const head = failed.slice(0, limit).map((entry) => `${entry.sessionId.slice(0, 17)}…（${entry.error}）`)
      return head.join('；') + (failed.length > limit ? ` +${failed.length - limit}` : '')
    }

    /** Activity kinds → readable words. */
    function describeActivity(active, t) {
      const kinds = new Set()
      for (const member of Array.isArray(active) ? active : []) {
        for (const entry of member?.activity ?? []) kinds.add(entry?.kind)
      }
      const word = { turn: 'kindTurn', subagent: 'kindSubagent', job: 'kindJob', schedule: 'kindSchedule' }
      return [...kinds].map((kind) => t(word[kind] ?? 'kindUnknown')).join('、')
    }

    /** Refresh because deleting a cold session does not emit a live-store event. */
    function refreshSessions(ctx) {
      try { void Promise.resolve(ctx?.get?.('sessions')?.refresh?.()).catch(() => {}) } catch { /* best effort */ }
    }

    function mainSessionId(ctx) {
      try {
        const byId = ctx?.get?.('sessions')?.list?.getSnapshot?.()?.byId
        const rows = byId instanceof Map ? byId.values() : Object.values(byId ?? {})
        for (const row of rows) if (row?.retainedBy?.mainView > 0) return row.id
        return undefined
      } catch { return undefined }
    }

    function leaveDeletedConversation(ctx, opened, removed, workspaceId) {
      if (opened === undefined || !removed.has(opened)) return
      const current = mainSessionId(ctx)
      if (current !== undefined && current !== opened) return // user already navigated
      try { ctx?.get?.('uiWorkspace')?.startSession?.(workspaceId) } catch { /* best effort */ }
    }

    /* ------------------------------------------------------------------ *
     * Module-level request store: the menu row files a delete request here,
     * the shell.overlay occupant renders it. Outliving the menu is the
     * whole point.
     * ------------------------------------------------------------------ */

    /**
     * @typedef {{ sessionId: string, displayTitle: string, workspaceId?: string }} DeleteRequest
     */

    /** @type {DeleteRequest | null} */
    let pendingRequest = null
    const pendingListeners = new Set()

    function requestDelete(sessionId, displayTitle, workspaceId) {
      pendingRequest = { sessionId, displayTitle, workspaceId }
      for (const listener of pendingListeners) listener()
    }

    function settleRequest() {
      pendingRequest = null
      for (const listener of pendingListeners) listener()
    }

    function usePendingRequest() {
      const [request, setRequest] = React.useState(pendingRequest)
      React.useEffect(() => {
        const listener = () => setRequest(pendingRequest)
        pendingListeners.add(listener)
        return () => pendingListeners.delete(listener)
      }, [])
      return request
    }

    /**
     * The native menu row's trash glyph, copied from the shipped
     * `trash-outline` artwork. Menu icons are line icons: a filled glyph here
     * would sit visibly heavier than pin / rename / fork / archive.
     * @returns the 16px-viewBox outline glyph.
     */
    function TrashIcon() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1,
        'aria-hidden': true,
        style: { flex: 'none' },
      },
        h('path', { d: 'M1.28149 3.88831H14.7187' }),
        h('path', { d: 'M5.41602 3.88833V2.47962C5.41602 2.29282 5.52492 2.11366 5.71876 1.98157C5.9126 1.84948 6.17551 1.77527 6.44964 1.77527H9.55053C9.82466 1.77527 10.0876 1.84948 10.2814 1.98157C10.4753 2.11366 10.5842 2.29282 10.5842 2.47962V3.88833' }),
        h('path', { d: 'M2.57349 3.88831L3.19366 13.2943C3.21937 13.5502 3.33952 13.7872 3.53065 13.9593C3.72178 14.1313 3.97016 14.2259 4.22729 14.2246H11.7728C12.0299 14.2259 12.2783 14.1313 12.4694 13.9593C12.6605 13.7872 12.7807 13.5502 12.8064 13.2943L13.4266 3.88831' }),
        h('path', { d: 'M6.44946 6.98926V11.1238' }),
        h('path', { d: 'M9.55054 6.98926V11.1238' }),
      )
    }

    /** The menu row only files a request; the dialog outlives it. */
    function DeleteSessionMenuItem({ sessionId, displayTitle, useMenuOpenState, useSessionStatus, useWorkspaces, t }) {
      const [, setMenuOpen] = useMenuOpenState()
      const status = useSessionStatus((snapshot) =>
        snapshot instanceof Map ? snapshot.get(sessionId) : snapshot?.[sessionId],
      )
      const busy =
        status?.running === true ||
        (status?.pendingInteraction !== undefined && status?.pendingInteraction !== null)
      // Owning workspace, so the post-delete jump lands in the same group.
      const workspaceId = typeof useWorkspaces === 'function'
        ? useWorkspaces((state) => {
          const items = Array.isArray(state?.items) ? state.items : []
          return items.find((workspace) => (workspace?.sessionIds ?? []).includes(sessionId))?.workspaceId
        })
        : undefined

      return h('button', {
        type: 'button',
        role: 'menuitem',
        // A running session stays reachable: the dialog shows what runs and
        // offers a confirmed stop-and-delete; the Host enforces either way.
        // Upstream's native-row styling, minus aria-disabled: busy only dims.
        className: 'dsh-sd-menu-item',
        'data-danger': 'true',
        'data-busy': busy ? 'true' : undefined,
        title: busy ? t('menuBusy') : undefined,
        onClick: () => {
          setMenuOpen(false)
          requestDelete(sessionId, displayTitle, workspaceId)
        },
      },
        h('span', { className: 'dsh-sd-menu-item-icon', 'aria-hidden': 'true' }, h(TrashIcon)),
        h('span', { className: 'dsh-sd-menu-item-label' }, t('menu')),
      )
    }

    /**
     * The shell.overlay occupant: nothing while no request is pending, then
     * one confirm dialog per request plus the result toast. Survives the
     * menu closing because this seat is frame-wide.
     */
    function DeleteSessionOverlay({ t, ctx }) {
      const request = usePendingRequest()
      const [deleting, setDeleting] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [toast, setToast] = React.useState(null)
      // Host facts for the open request: subtree size, kept forks, activity.
      const [info, setInfo] = React.useState(null)
      // Second confirmation for "stop and delete".
      const [stopStage, setStopStage] = React.useState(false)

      React.useEffect(() => {
        if (toast === null) return
        const timer = window.setTimeout(() => setToast(null), 3600)
        return () => window.clearTimeout(timer)
      }, [toast])

      // A fresh request opens with clean state and asks the Host what the
      // deletion covers (subagents go with it, forks stay) and whether it
      // still owns work.
      React.useEffect(() => {
        setError(null)
        setDeleting(false)
        setInfo(null)
        setStopStage(false)
        const sessionId = request?.sessionId
        if (typeof sessionId !== 'string') return
        let alive = true
        fetch(`${API}/status?sessionId=${encodeURIComponent(sessionId)}`, { credentials: 'same-origin' })
          .then((response) => response.json())
          .then((payload) => {
            if (!alive || typeof payload?.busy !== 'boolean') return
            setInfo({
              subagents: Number(payload.subagents) || 0,
              sides: Number(payload.sides) || 0,
              forks: Number(payload.forks) || 0,
              active: payload.busy ? payload.active ?? [] : [],
            })
          })
          .catch(() => {})
        return () => { alive = false }
      }, [request?.sessionId])

      const callDelete = async (sessionId, stopActivity) => {
        setDeleting(true)
        setError(null)
        const opened = mainSessionId(ctx)
        const workspaceId = request?.workspaceId
        try {
          const { status, ok, payload } = await postJson(fetch, '/delete', stopActivity ? { sessionId, stopActivity: true } : { sessionId })
          if (status === 409) {
            // The Host found work the menu did not know about (or a stop did
            // not finish): show what is running and offer stop-and-delete.
            setInfo((current) => ({ subagents: 0, sides: 0, forks: 0, ...(current ?? {}), active: payload?.active ?? [] }))
            setStopStage(false)
            if (payload?.code === 'stop-timeout') setError(t('stopTimeout'))
            return
          }
          if (!ok || !Array.isArray(payload?.deleted)) throw new Error(payload?.error ?? `HTTP ${status}`)
          const outcome = deletionOutcome(sessionId, payload)
          if (payload.ok === true && !outcome.removed.includes(sessionId) && !outcome.hidden.has(sessionId)) {
            throw new Error('Invalid delete response')
          }
          settleRequest()
          refreshSessions(ctx)
          leaveDeletedConversation(ctx, opened, new Set(outcome.removed), workspaceId)
          if (payload.ok !== true) {
            setToast({ ok: false, text: t('donePartial', { message: payload.error ?? '' }) })
            return
          }
          // Three honest outcomes, never one blanket "deleted": unloaded for
          // real / still resident and only hidden / already cold.
          const hidden = outcome.hidden.size > 0
          const unloaded = Array.isArray(payload.unloaded) && payload.unloaded.length > 0
          setToast({ ok: true, text: t(hidden ? 'doneLive' : unloaded ? 'doneUnloaded' : 'done') })
        } catch (reason) {
          setError(messageOf(reason))
        } finally {
          setDeleting(false)
        }
      }

      const active = info?.active ?? []
      const busy = active.length > 0
      return h(React.Fragment, null,
        request !== null && h('div', { className: 'dsh-sd-overlay', role: 'presentation' },
          h('div', { className: 'dsh-sd-dialog', role: 'dialog', 'aria-modal': true, 'aria-label': t('confirmTitle') },
            h('h2', { className: 'dsh-sd-title' }, t('confirmTitle')),
            h('p', { className: 'dsh-sd-desc' },
              t('confirmDesc', { title: request.displayTitle || request.sessionId })),
            (info?.subagents ?? 0) > 0 && h('p', { className: 'dsh-sd-note' }, t('confirmSubtree', { n: info.subagents })),
            (info?.sides ?? 0) > 0 && h('p', { className: 'dsh-sd-note' }, t('confirmSides', { n: info.sides })),
            (info?.forks ?? 0) > 0 && h('p', { className: 'dsh-sd-note' }, t('confirmForks', { n: info.forks })),
            h('p', { className: 'dsh-sd-note' }, t('confirmNote')),
            busy && h('p', { className: 'dsh-sd-warn' },
              stopStage ? t('stopConfirm') : t('confirmActive', { kinds: describeActivity(active, t) })),
            error !== null && h('p', { className: 'dsh-sd-warn' }, t('failed', { message: error })),
            h('div', { className: 'dsh-sd-footer' },
              h('button', {
                type: 'button', className: 'dsh-sd-btn', disabled: deleting,
                onClick: () => { if (!deleting) settleRequest() },
              }, t('cancel')),
              h('button', {
                type: 'button', className: 'dsh-sd-btn', 'data-danger': true,
                disabled: deleting,
                onClick: () => {
                  if (!busy) void callDelete(request.sessionId, false)
                  else if (!stopStage) setStopStage(true)
                  else void callDelete(request.sessionId, true)
                },
              }, deleting ? t('deleting') : busy ? t('stopAndDelete') : t('confirmAction')),
            ),
          ),
        ),
        toast !== null && h('div', { className: 'dsh-sd-toast', 'data-ok': String(toast.ok) }, toast.text),
      )
    }

    /* ------------------------------------------------------------------ *
     * Group cleanup is separate from DSH's Delete workspace action, which
     * leaves sessions intact. The footer publishes the cleanup snapshot.
     * ------------------------------------------------------------------ */

    const cleanupBridge = {
      /** @type {boolean} manual panel visibility */
      open: false,
      /** @type {Array<{workspaceId: string, title?: string, path?: string, sessionIds: string[]}>} */
      workspaces: [],
      /** @type {Map<string, object> | Record<string, object> | null} */
      statuses: null,
      /** @type {string[]} sessions owned by no workspace (the "Ungrouped" bucket) */
      ungroupedSessionIds: [],
      /** Child → direct parent in the sidebar session list. */
      subagents: new Map(),
    }
    const cleanupBridgeListeners = new Set()

    /** @param {Partial<typeof cleanupBridge>} patch - fields to merge. */
    function publishCleanup(patch) {
      Object.assign(cleanupBridge, patch)
      for (const listener of cleanupBridgeListeners) listener()
    }

    function useCleanupBridge() {
      const [value, setValue] = React.useState(() => ({ ...cleanupBridge }))
      React.useEffect(() => {
        const listener = () => setValue({ ...cleanupBridge })
        cleanupBridgeListeners.add(listener)
        return () => cleanupBridgeListeners.delete(listener)
      }, [])
      return value
    }

    /** Minimal broom glyph; inline so no icon package is required. */
    function BroomIcon() {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none',
        'aria-hidden': true,
        style: { flex: 'none' },
      },
        h('path', {
          d: 'M9.6 1.7 14.3 6.4 12.6 8.1 7.9 3.4 9.6 1.7ZM6.9 4.4l4.7 4.7-1.2 1.2-1.2-.3-3.5 3.5c-.9.9-2.4.9-3.3 0-.9-.9-.9-2.4 0-3.3l3.5-3.5-.3-1.2 1.3-1.1Z',
          fill: 'currentColor',
        }))
    }

    /** Sidebar-footer entry and publisher of the cleanup snapshot. */
    function CleanupFooterAction({ wide, useWorkspaces, useSessionStatus, useSessions, t }) {
      const workspaces = useWorkspaces((state) => (Array.isArray(state?.items) ? state.items : []))
      const archivedSessionIds = useWorkspaces((state) => state?.archivedSessionIds)
      const archivedSet = new Set(Array.isArray(archivedSessionIds) ? archivedSessionIds : [])
      const statuses = useSessionStatus((snapshot) => snapshot)
      const summaries = typeof useSessions === 'function'
        ? useSessions((state) => state?.byId)
        : undefined
      // Sessions owned by no workspace are what the sidebar shows as
      // "Ungrouped"; subagent children never belong in that bucket.
      const owned = new Set()
      for (const workspace of workspaces) for (const id of workspace?.sessionIds ?? []) owned.add(id)
      const { ungrouped: ungroupedSessionIds, subagents } = bucketSessions(summaries, owned)
      /** @param {string} sessionId - id to classify. @returns {boolean} hidden inside a workspace row. */
      const isArchived = (sessionId) => archivedSet.has(sessionId)
      /** @param {string[]} sessionIds - a group's members. @returns {{visible: number, archived: number}} */
      const splitCount = (sessionIds) => {
        let visible = 0
        let archived = 0
        for (const sessionId of sessionIds) {
          if (isArchived(sessionId) || subagents.has(sessionId)) archived += 1
          else visible += 1
        }
        return { visible, archived }
      }
      const ungroupedSplit = splitCount(ungroupedSessionIds)
      const total = workspaces.reduce((count, workspace) => count + (workspace?.sessionIds?.length ?? 0), 0) +
        ungroupedSessionIds.length

      // Archive updates can leave the workspace rows unchanged.
      React.useEffect(() => {
        publishCleanup({
          subagents,
          workspaces: workspaces.map((workspace) => {
            const sessionIds = [...(workspace.sessionIds ?? [])]
            return {
              workspaceId: workspace.workspaceId,
              title: workspace.title,
              path: workspace.path,
              sessionIds,
              ...splitCount(sessionIds),
            }
          }),
          statuses,
          ungroupedSessionIds,
          ungroupedVisible: ungroupedSplit.visible,
          ungroupedArchived: ungroupedSplit.archived,
        })
      }, [workspaces, archivedSessionIds, statuses, summaries])

      if (total === 0) return null
      return h('button', {
        type: 'button',
        className: 'dsh-sd-foot',
        title: t('cleanupFooter'),
        'aria-label': t('cleanupFooter'),
        onClick: () => publishCleanup({ open: true }),
      },
        h(BroomIcon),
        wide ? h('span', null, t('cleanupFooter')) : null,
      )
    }

    /** Overlay that owns confirmation, the serial runner and its result. */
    function CleanupPanel({ t, ctx }) {
      const bridge = useCleanupBridge()
      const [target, setTarget] = React.useState(null)
      const [progress, setProgress] = React.useState(null)
      const [working, setWorking] = React.useState(false)
      const inFlight = React.useRef(false)
      const [error, setError] = React.useState(null)
      const [toast, setToast] = React.useState(null)
      // Activity the pre-flight found: the second click stops it and deletes.
      const [busy, setBusy] = React.useState(null)

      React.useEffect(() => {
        if (toast === null) return
        const timer = window.setTimeout(() => setToast(null), 3600)
        return () => window.clearTimeout(timer)
      }, [toast])

      React.useEffect(() => {
        if (!bridge.open) {
          setTarget(null)
          setProgress(null)
          setError(null)
          setBusy(null)
        }
      }, [bridge.open])

      /** @param {string} sessionId - id to classify. @returns {boolean} busy. */
      const isBusy = (sessionId) => {
        const statuses = bridge.statuses
        const status = statuses instanceof Map ? statuses.get(sessionId) : statuses?.[sessionId]
        return status?.running === true ||
          (status?.pendingInteraction !== undefined && status?.pendingInteraction !== null)
      }

      const runCleanup = async (removeGroup) => {
        if (inFlight.current || target === null) return
        inFlight.current = true
        setWorking(true)
        setError(null)
        setBusy(null)
        try {
          const confirmed = target.sessionIds
          const ids = selectTopLevel(confirmed, bridge.subagents)
          if (ids.length === 0) {
            setError(t('cleanupIncomplete'))
            return
          }
          const precheck = await precheckBatch(fetch, ids)
          if (precheck.kind === 'failed') {
            setError(t('cleanupPrecheckFailed', { message: precheck.message }))
            return
          }
          const busyNow = precheck.kind === 'busy' ? precheck.busy : []
          const stopIds = batchStopIds(busyNow, busy ?? [])
          if (stopIds === null) {
            setBusy(busyNow)
            setError(t('cleanupBusyStop', { n: busyNow.length, kinds: describeActivity(busyNow.flatMap((entry) => entry.active), t) }))
            return
          }

          if (!stillInCleanupScope(target, readWorkspaceItems(ctx))) {
            setError(t('cleanupScopeChanged'))
            return
          }

          const opened = mainSessionId(ctx)
          setProgress({ done: 0, total: ids.length })
          const result = await deleteSerially(fetch, ids, (done, total) => setProgress({ done, total }), stopIds)
          refreshSessions(ctx)
          const problems = []
          if (result.failed.length > 0) problems.push(t('cleanupFailedItems', { items: describeFailures(result.failed) }))
          if (result.hidden.size > 0) problems.push(t('cleanupHidden', { n: result.hidden.size }))
          if (problems.length === 0 && confirmed.some((id) => !result.removed.has(id))) problems.push(t('cleanupIncomplete'))
          setToast(result.failed.length > 0
            ? t('cleanupPartial', { n: result.removed.size, m: result.failed.length })
            : t('cleanupDone', { n: result.removed.size }))

          let removedGroup = false
          if (removeGroup) {
            try {
              const workspaces = ctx?.get?.('workspaces')
              const current = readWorkspaceItems(ctx)?.find((workspace) => workspace.workspaceId === target.workspaceId)
              if (!shouldRemoveGroup(result, confirmed, current)) {
                problems.unshift(t('cleanupRemoveSkipped'))
              } else if (typeof workspaces?.delete !== 'function') {
                problems.push(t('cleanupRemoveUnavailable'))
              } else {
                await workspaces.delete(target.workspaceId)
                removedGroup = true
                setToast(t('cleanupRemoveDone', { title: target.title || target.path || target.workspaceId }))
              }
            } catch (reason) {
              problems.push(messageOf(reason))
            }
          }
          if (problems.length > 0) setError(problems.join('\n'))
          else {
            setTarget(null)
            publishCleanup({ open: false })
          }
          leaveDeletedConversation(ctx, opened, result.removed, removedGroup ? undefined : target.workspaceId)
        } catch (reason) {
          setError(messageOf(reason))
        } finally {
          setProgress(null)
          setWorking(false)
          inFlight.current = false
        }
      }

      const groups = (bridge.workspaces ?? []).filter((workspace) => (workspace?.sessionIds?.length ?? 0) > 0)
      const ungroupedIds = (bridge.ungroupedSessionIds ?? []).filter((sessionId) => typeof sessionId === 'string')
      const showUngrouped = ungroupedIds.length > 0
      const ungroupedBusy = ungroupedIds.filter(isBusy).length
      const toastNode = toast !== null ? h('div', { className: 'dsh-sd-toast' }, toast) : null

      if (!bridge.open) return toastNode

      return h(React.Fragment, null,
        h('div', { className: 'dsh-sd-overlay', role: 'presentation' },
          h('div', {
            className: 'dsh-sd-dialog dsh-sd-panel',
            role: 'dialog', 'aria-modal': true, 'aria-label': t('cleanupTitle'),
          },
            target === null
              ? h(React.Fragment, null,
                h('h2', { className: 'dsh-sd-title' }, t('cleanupTitle')),
                h('p', { className: 'dsh-sd-desc' }, t('cleanupDesc')),
                progress !== null ? h('p', { className: 'dsh-sd-note' }, t('cleanupWorking', progress)) : null,
                error !== null ? h('p', { className: 'dsh-sd-warn' }, error) : null,
                h('div', { className: 'dsh-sd-groups' },
                  groups.length === 0
                    ? h('div', { className: 'dsh-sd-empty' }, t('cleanupEmpty'))
                    : groups.map((workspace) => {
                      const count = workspace?.sessionIds?.length ?? 0
                      const busy = (workspace?.sessionIds ?? []).filter(isBusy).length
                      return h('div', { className: 'dsh-sd-group', key: workspace.workspaceId },
                        h('div', { className: 'dsh-sd-group-main' },
                          h('div', { className: 'dsh-sd-group-title' }, workspace.title || workspace.path || workspace.workspaceId),
                          h('div', { className: 'dsh-sd-group-meta' }, workspace.path ?? ''),
                        ),
                        h('span', { className: 'dsh-sd-count' },
                          // Hidden members are part of the batch the dialog
                          // will delete, so spell out the total instead of
                          // showing "0 sessions" for an archive-only group.
                          (workspace.archived ?? 0) > 0
                            ? t('cleanupCountTotal', { n: count })
                            : t('cleanupCount', { n: workspace.visible ?? count }),
                          (workspace.archived ?? 0) > 0
                            ? ` · ${t('cleanupArchivedTag', { m: workspace.archived })}`
                            : '',
                          busy > 0 ? ` · ${t('cleanupBusyTag', { n: busy })}` : ''),
                        h('button', {
                          type: 'button',
                          className: 'dsh-sd-mini',
                          disabled: working,
                          title: busy > 0 ? t('cleanupBusyHint', { n: busy }) : undefined,
                          onClick: () => { setError(null); setBusy(null); setTarget(workspace) },
                        }, t('cleanupAction')),
                      )
                    }),
                ),
                // "Ungrouped" is a sidebar bucket, not a workspace: sessions
                // spilled from a deleted group (or created outside any
                // workspace) live there and nothing else can clear them.
                showUngrouped
                  ? h('div', { className: 'dsh-sd-groups' },
                    h('div', { className: 'dsh-sd-group', key: 'dsh-sd-ungrouped' },
                      h('div', { className: 'dsh-sd-group-main' },
                        h('div', { className: 'dsh-sd-group-title' }, t('cleanupUngrouped')),
                        h('div', { className: 'dsh-sd-group-meta' }, t('cleanupUngroupedHint')),
                      ),
                      h('span', { className: 'dsh-sd-count' },
                        (bridge.ungroupedArchived ?? 0) > 0
                          ? t('cleanupCountTotal', { n: ungroupedIds.length })
                          : t('cleanupCount', { n: bridge.ungroupedVisible ?? ungroupedIds.length }),
                        (bridge.ungroupedArchived ?? 0) > 0
                          ? ` · ${t('cleanupArchivedTag', { m: bridge.ungroupedArchived })}`
                          : '',
                        ungroupedBusy > 0 ? ` · ${t('cleanupBusyTag', { n: ungroupedBusy })}` : ''),
                      h('button', {
                        type: 'button',
                        className: 'dsh-sd-mini',
                        disabled: working,
                        title: ungroupedBusy > 0
                          ? t('cleanupBusyHint', { n: ungroupedBusy })
                          : undefined,
                        onClick: () => {
                          setError(null)
                          setBusy(null)
                          setTarget({ ungrouped: true, title: t('cleanupUngrouped'), sessionIds: ungroupedIds })
                        },
                      }, t('cleanupAction')),
                    ),
                  )
                  : null,
                h('div', { className: 'dsh-sd-footer' },
                  h('button', {
                    type: 'button', className: 'dsh-sd-btn',
                    onClick: () => publishCleanup({ open: false }),
                  }, t('cleanupClose')),
                ),
              )
              : h(React.Fragment, null,
                h('h2', { className: 'dsh-sd-title' },
                  t('cleanupConfirmTitle', { title: target.title || target.path || target.workspaceId || '' })),
                h('p', { className: 'dsh-sd-desc' }, t('cleanupConfirmDesc', { n: target?.sessionIds?.length ?? 0 })),
                target?.ungrouped === true
                  ? ((bridge.ungroupedArchived ?? 0) > 0
                    ? h('p', { className: 'dsh-sd-note' }, t('cleanupArchivedNote', { m: bridge.ungroupedArchived }))
                    : null)
                  : ((target?.archived ?? 0) > 0
                    ? h('p', { className: 'dsh-sd-note' }, t('cleanupArchivedNote', { m: target.archived }))
                    : null),
                progress !== null ? h('p', { className: 'dsh-sd-note' }, t('cleanupWorking', progress)) : null,
                error !== null ? h('p', { className: 'dsh-sd-warn' }, error) : null,
                target?.ungrouped === true
                  ? null
                  : h('p', { className: 'dsh-sd-note' }, t('cleanupButtonHints')),
                h('div', { className: 'dsh-sd-footer' },
                  h('button', {
                    type: 'button', className: 'dsh-sd-btn', disabled: working,
                    onClick: () => { if (!inFlight.current) { setTarget(null); setError(null); setBusy(null) } },
                  }, t('cancel')),
                  target?.ungrouped === true
                    ? null
                    : h('button', {
                      type: 'button', className: 'dsh-sd-btn', disabled: working,
                      onClick: () => { void runCleanup(true) },
                    }, working ? t('deleting') : busy !== null ? t('stopAndRemove') : t('cleanupActionRemove')),
                  h('button', {
                    type: 'button', className: 'dsh-sd-btn', 'data-danger': true, disabled: working,
                    onClick: () => { void runCleanup(false) },
                  }, working ? t('deleting') : busy !== null ? t('stopAndDelete') : t('confirmAction')),
                ),
              ),
          ),
        ),
        toastNode,
      )
    }

    return {
      // Pure helpers for tools/smoke-client.mjs; the plugin loader reads only inject/apply.
      __internals: { precheckBatch, batchStopIds, deleteSerially, shouldRemoveGroup, stillInCleanupScope, describeFailures, describeActivity, selectTopLevel, bucketSessions, leaveDeletedConversation },
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = bindLocale(ctx)
        ctx.effect(installStyles, 'dsh-session-clean: styles')

        ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register(
            { name: 'sidebar.footer.action', id: 'dsh-session-clean', order: 20, label: () => t('cleanupFooter') },
            (props) => h(CleanupFooterAction, { ...props, t }),
          ),
        )

        ctx.slots.inject('sidebar.workspaces.session.menu.item', () =>
          ctx.slots.register(
            { name: 'sidebar.workspaces.session.menu.item', id: 'dsh-session-clean', order: 500 },
            (props) => h(DeleteSessionMenuItem, { ...props, t }),
          ),
        )

        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register(
            { name: 'shell.overlay', id: 'dsh-session-clean' },
            () => h(DeleteSessionOverlay, { t, ctx }),
          ),
        )

        // Cleanup panel rides its own overlay cell (order 10) so it sits above
        // the per-session dialog layer and reads as a separate surface.
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register(
            { name: 'shell.overlay', id: 'dsh-session-clean-cleanup', order: 10 },
            () => h(CleanupPanel, { t, ctx }),
          ),
        )
      },
    }
  },
})
