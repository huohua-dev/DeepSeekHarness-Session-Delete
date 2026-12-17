/**
 * Host half of the `dsh-session-clean` bundle.
 *
 * DSH ships archive/pin/rename/fork for sidebar sessions but no way to delete
 * one. This plugin adds exactly that, behind a small private HTTP surface the
 * client half calls:
 *
 *   GET  /_dsh-session-clean/status?sessionId=…      → one session's activity,
 *        residency, subagent subtree size and kept-fork count;
 *   POST /_dsh-session-clean/precheck {sessionIds}   → bulk pre-flight, one
 *        activity report per id (no 200 cap; 5000 hard limit);
 *   POST /_dsh-session-clean/delete {sessionId, stopActivity?}
 *        → { ok, deleted, removedPaths, workspaces, reminders, autoResume,
 *            unloaded, resident, hidden, sides, forksKept, errors }.
 *
 * A deletion covers one top-level session AND its dependent subtree: every
 * descendant whose header says `origin: 'subagent'` (at any depth — a
 * `subagent_fork` child carries a full copy of its parent's history), plus
 * every `origin: 'side'` side conversation, which DSH hides from the sidebar
 * and lists only from its source session, so it would be orphaned otherwise.
 * A user fork (and a `rewind` child, which is its own sidebar row) is an
 * independent conversation and is never deleted; it is only counted. 0.2.1
 * recorded forks as `parentSession` without an origin, 0.2.2 dropped
 * `parentSession` from ordinary forks — either way they sit outside the
 * subtree, and the count only reflects lineage that is still recorded.
 *
 * The delete path, in order:
 *
 *   1. busy gate — the official archive admission
 *      (`workspace/session-activity` waterfall: turn / subagent / job /
 *      schedule) plus `agent.status === 'running'`, for every subtree member.
 *      Active work answers 409 unless the request says `stopActivity: true`;
 *   2. `workspaceRegistry.archiveSession(id, { stopActivity })` for every
 *      member — the official flow stops activity, drops pins, and freezes the
 *      session (archived sessions refuse `agent/pre-step`, so nothing can wake
 *      them mid-deletion). With `stopActivity` the plugin then waits for the
 *      activity report to drain;
 *   3. every reminder bound to a member (active AND the leftover ones —
 *      0.2.1 `inactive`, 0.2.2 `paused` / `ended`) is removed through the
 *      schedule service; a startup auto-resume marker (`session_auto_resume`
 *      `running` table) is dropped through its open domain, so a deleted
 *      session is never offered for resumption again;
 *   4. resident members are flushed and then detached from the live store
 *      (leaf first) — the one step resting on internals, see
 *      {@link unloadLiveSession};
 *   5. members leave every workspace account through `WorkspaceEntity
 *      .detachSession` — never a raw storage-domain write, so the registry's
 *      cached state can never resurrect an id later;
 *   6. durable payload: the session directory (from the listing's `location`,
 *      the backend's own `locate`/`root`, or a root scan), the
 *      `session_projcache` record, the spill directory — each removal retried
 *      a bounded number of times; then `sessionPersistence.stat` must no
 *      longer report the member, or it counts as failed (a non-JSONL store);
 *   7. fully removed members are unarchived again (the registry tolerates
 *      gone ids); a member that is still resident stays archived as an honest
 *      "hidden until restart" fallback, and the response says `hidden: true`.
 *      A member whose archive started a worktree reclamation (0.3
 *      `worktrees`) is unarchived in the background once that reclamation
 *      settles — never in the request, see {@link pendingWorktreeCleanup}.
 *
 * Runtime contracts verified against app.asar 0.2.1-rc.3 and 0.2.2-rc.1
 * (0.2.2 rewrote the schedule service: `delete` → `edit({action:'delete'})`
 * and `sessionId` → `target.sessionId`; both shapes are handled), and against
 * the 0.3.0-rc.1 sources (session store split into `dsh-session-store`,
 * Session data / persisted write handles, listing snapshots with a public
 * `location`, `connection.admit` peers with a principal, route auth that
 * defaults to `required`). See docs/compat-0.3.0.md.
 */

import { homedir, tmpdir } from 'node:os'
import { join, dirname, relative, isAbsolute, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { rm, readdir, mkdir, appendFile, stat, rename, readFile } from 'node:fs/promises'
import { zstdDecompressSync } from 'node:zlib'
import { existsSync } from 'node:fs'

const TAG = '[session-delete]'

/** Private route prefix. `/api` and `/plugins` belong to other hosts. */
const ROUTE_PREFIX = '/_dsh-session-clean'

/** Hard ceiling for one bulk pre-flight; the body stays far below MAX_BODY_BYTES. */
const PRECHECK_LIMIT = 5000

/** Pre-flight members probed between two event-loop yields. */
const PRECHECK_CHUNK = 50

/** Request bodies are small JSON objects; 5000 ids fit comfortably. */
const MAX_BODY_BYTES = 1024 * 1024

/** Operation log rotates once past this size (one `.1` generation is kept). */
const LOG_MAX_BYTES = 1024 * 1024

/** Defaults; `apply(ctx, config)` may override them (tests do). */
const DEFAULTS = {
  /** How long a stop-and-delete waits for the activity report to drain. */
  stopTimeoutMs: 15000,
  /** Poll interval while waiting for activity to drain. */
  stopPollMs: 250,
  /** Attempts for one durable removal (EBUSY/ENOTEMPTY/EPERM on Windows). */
  removeAttempts: 5,
  /** Base back-off between removal attempts. */
  removeRetryMs: 120,
  /** Delay before re-purging the cache of a session that stayed resident. */
  residualPurgeMs: 8000,
  /** Lifetime of the cached persistence header listing. */
  headerCacheMs: 30000,
}

/**
 * Session ids accepted over HTTP and followed inside a subtree. DSH does NOT
 * require a shape: \`session-<uuid>\` and a subagent's bare uuid are the
 * common cases, but any explicit id a caller passes to \`session/create\` is
 * stored verbatim (observed in the wild: \`od-<uuid>\` sessions minted by a
 * connector). What matters is that the id is safe to use as ONE path segment —
 * no separators, no dot-only segments — because it is joined into the session
 * root and compared against the basename of a located directory.
 */
const SESSION_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,199}$/
/** Subtree members are ids of the same kind (children are usually bare uuids). */
const MEMBER_ID_RE = SESSION_ID_RE

/** DSH home, for the fallback locations only; tests redirect it. */
const dshHome = () => {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? homedir()
  return process.env.DSH_SESSION_DELETE_HOME ?? process.env.DSH_HOME ?? join(home, '.dsh')
}

/** Projection-cache per-record documents (`<storages>/session_projcache/sessions/<id>.json`). */
const projcacheSessionsDir = () => join(dshHome(), 'storages', 'session_projcache', 'sessions')

/** Storage domain of `@deepseek-ai/dsh-session-auto-resume` and its per-session marker table. */
const AUTO_RESUME_DOMAIN = 'session_auto_resume'
const AUTO_RESUME_TABLE = 'running'

/**
 * Directory holding the spill backend's private per-process roots. The real
 * default is the OS temp dir; tests redirect it.
 */
const spillBase = () => process.env.DSH_SESSION_DELETE_TMP ?? tmpdir()

/**
 * Default spill-root name, as minted by `mkdtempSync(join(tmpdir(),
 * 'dsh-spill-'))`: the prefix plus exactly six random characters — the same
 * shape the backend's own startup sweep matches.
 */
const SPILL_ROOT_RE = /^dsh-spill-[A-Za-z0-9_-]{6}$/

/**
 * Session-scoped spill directory name — byte-for-byte the backend's
 * `sessionDir()`: `session-` plus the first 12 hex digits of
 * `sha256(sessionId)`.
 * @param {string} sessionId - any session id.
 * @returns {string} that session's spill directory name.
 */
const spillSessionDirName = (sessionId) =>
  `session-${createHash('sha256').update(sessionId).digest('hex').slice(0, 12)}`

const opLogPath = () => join(dshHome(), 'logs', 'session-delete.log')

/** Serialized, asynchronous log writer: diagnostics never block or break a request. */
let logTail = Promise.resolve()

/**
 * Append one timestamped line (ids and outcomes only — never titles).
 * @param {string} line - the message.
 * @returns {Promise<void>} settles once this line was written (or dropped).
 */
function opLog(line) {
  logTail = logTail.then(async () => {
    const path = opLogPath()
    await mkdir(dirname(path), { recursive: true })
    try {
      if ((await stat(path)).size > LOG_MAX_BYTES) await rename(path, `${path}.1`)
    } catch {
      /* absent log: nothing to rotate */
    }
    await appendFile(path, `${new Date().toISOString()} ${line}\n`, 'utf8')
  }).catch(() => {})
  return logTail
}

export const name = 'session-delete'
export const inject = ['webServer', 'connection', 'storageDomain', 'workspaceRegistry', 'sessionPersistence']

/**
 * Resolve one Host service without turning it into a load-time dependency.
 * @param {object} ctx - the Host plugin context.
 * @param {string} key - the service key.
 * @returns {object|undefined} the service when it is mounted.
 */
function serviceOf(ctx, key) {
  try {
    return ctx.get?.(key) ?? ctx[key]
  } catch {
    return undefined
  }
}

const messageOf = (error) => (error instanceof Error ? error.message : String(error))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const httpError = (status, message, extra) => Object.assign(new Error(message), { statusCode: status, extra })

/* ------------------------------------------------------------------------ *
 * Live store
 * ------------------------------------------------------------------------ */

/** @returns {object|undefined} the session the Host still holds in memory. */
function residentSession(ctx, sessionId) {
  const sessions = serviceOf(ctx, 'sessions')
  if (!sessions || typeof sessions.get !== 'function') return undefined
  try {
    return sessions.get(sessionId) ?? undefined
  } catch {
    return undefined
  }
}

const isResident = (ctx, sessionId) => residentSession(ctx, sessionId) !== undefined

/**
 * Durability barrier before an unload: the persistence backend drains its
 * routed buffer on `session/flush`, so nothing is still being written when
 * the directory is removed afterwards.
 * @returns {Promise<string|undefined>} an error message, when the flush failed.
 */
async function flushResident(ctx, session) {
  const sessions = serviceOf(ctx, 'sessions')
  if (typeof sessions?.flush !== 'function') return undefined
  try {
    await sessions.flush(session)
    return undefined
  } catch (error) {
    return messageOf(error)
  }
}

/**
 * Make a resident session stop existing for real, instead of faking it.
 *
 * DSH ships no documented unload API (the catalog for `sessions` ends at
 * create/prepare/enter/announce/flush/get/list/fork), so this calls the one
 * framework-owned primitive that removes a live session from memory:
 * `SessionStore.liveEntryFor(session)` + `detachEntered(entry)` — store
 * delete + `session/disposed`. The framework's own reactions follow: the
 * browser gets `api-session/removed` and drops the row, the projection cache
 * runs its detach checkpoint, and the log writer closes.
 *
 * Reach-through caveat: `liveEntryFor`/`detachEntered` are prototype methods,
 * not catalogued API. Every step is probed and contained; a miss returns
 * `{unloaded:false}` and the caller degrades honestly (the member stays
 * archived). The session's Agent stays registered until restart — there is no
 * public detach for it. Call only for a session whose activity has drained.
 *
 * @returns {Promise<{ unloaded: boolean, detail: string }>} what happened.
 */
async function unloadLiveSession(ctx, sessionId) {
  const sessions = serviceOf(ctx, 'sessions')
  if (!sessions || typeof sessions.get !== 'function') return { unloaded: false, detail: 'sessions-unavailable' }
  const session = residentSession(ctx, sessionId)
  if (session === undefined) return { unloaded: false, detail: 'not-resident' }
  if (typeof sessions.liveEntryFor !== 'function') return { unloaded: false, detail: 'no-liveEntryFor' }
  if (typeof sessions.detachEntered !== 'function') return { unloaded: false, detail: 'no-detachEntered' }
  try {
    const entry = sessions.liveEntryFor(session)
    if (entry === undefined || entry === null) return { unloaded: false, detail: 'no-entry' }
    sessions.detachEntered(entry)
  } catch (error) {
    return { unloaded: false, detail: `unload-failed: ${messageOf(error)}` }
  }
  return isResident(ctx, sessionId)
    ? { unloaded: false, detail: 'still-resident' }
    : { unloaded: true, detail: 'detached' }
}

/* ------------------------------------------------------------------------ *
 * Session headers and the subagent subtree
 * ------------------------------------------------------------------------ */

/**
 * Header index over persistence (`sessionPersistence.list()`, the documented
 * listing) unioned with the live store (live wins). The persistence listing is
 * unpaginated, so it is cached briefly; the live union keeps the cache safe —
 * a new session is always live before it can be cold.
 */
function createHeaderIndex(ctx, cacheMs) {
  let cached
  return {
    /**
     * @returns {Promise<{headers: Map<string, object>, locations: Map<string, string>, fallback?: {stored: Map<string, object>, message: string}}>}
     *   one header snapshot, the artefact path each listed session reported
     *   (0.3 listings carry a public `location`), and its provenance.
     */
    async load({ fresh = false } = {}) {
      const persistence = serviceOf(ctx, 'sessionPersistence')
      if (typeof persistence?.list !== 'function') throw httpError(503, '会话持久化服务不可用，无法确认要删除的范围')
      if (fresh || cached === undefined || Date.now() - cached.at > cacheMs) {
        let stored, fallback
        const locations = new Map()
        try {
          const snapshots = await persistence.list()
          stored = new Map()
          for (const snapshot of snapshots ?? []) {
            const header = snapshot?.header
            if (typeof header?.id !== 'string') continue
            stored.set(header.id, header)
            const path = snapshot?.location?.path
            if (typeof path === 'string' && isAbsolute(path)) locations.set(header.id, path)
          }
        } catch (error) {
          // A broken backend listing need not block deletion of readable logs.
          const message = messageOf(error)
          void opLog(`persistence listing failed, using header scan: ${message}`)
          stored = await scanStoredHeaders(sessionsRoot(ctx))
          fallback = { stored, message }
        }
        cached = { at: Date.now(), stored, fallback, locations }
      }
      const { stored, fallback, locations } = cached
      const headers = new Map(stored)
      const sessions = serviceOf(ctx, 'sessions')
      try {
        for (const session of sessions?.list?.() ?? []) {
          const header = session?.header
          if (typeof header?.id === 'string') headers.set(header.id, header)
        }
      } catch {
        /* the live union is an addition, not a requirement */
      }
      return { headers, locations, fallback }
    },
    forget(ids) {
      if (cached === undefined) return
      for (const id of ids) {
        cached.stored.delete(id)
        cached.locations.delete(id)
      }
    },
    /** Drop the snapshot so the next load re-lists (a session appeared or went away). */
    invalidate() {
      cached = undefined
    },
  }
}

/**
 * Best-effort header index read straight from the persistence root, used only
 * when `sessionPersistence.list()` rejects (one corrupt or foreign log makes
 * the whole listing fail). Each session directory's highest canonical
 * generation is decompressed far enough to parse its first line; anything
 * unreadable is skipped, and `id` must match the directory name.
 * @param {string} root - the persistence root.
 * @returns {Promise<Map<string, object>>} id → header.
 */
async function scanStoredHeaders(root) {
  const headers = new Map()
  let projects
  try {
    projects = await readdir(root)
  } catch {
    return headers
  }
  for (const project of projects) {
    let ids
    try {
      ids = await readdir(join(root, project))
    } catch {
      continue
    }
    for (const id of ids) {
      if (!MEMBER_ID_RE.test(id)) continue
      const header = await readStoredHeader(join(root, project, id), id)
      if (header !== undefined) headers.set(id, header)
    }
  }
  return headers
}

/** @returns {Promise<object|undefined>} the newest readable header of one session dir. */
async function readStoredHeader(dir, id) {
  let names
  try {
    names = await readdir(dir)
  } catch {
    return undefined
  }
  const generations = names
    .map((name) => ({ name, version: Number(/\.v(\d+)\./.exec(name)?.[1] ?? 0) }))
    .filter((entry) => /^session(\.[A-Za-z0-9]+)*\.jsonl(\.zstd)?$/.test(entry.name))
    .sort((left, right) => right.version - left.version)
  for (const { name } of generations) {
    try {
      const raw = await readFile(join(dir, name))
      // The header is its own frame, so decompressing the buffer yields it first.
      const text = name.endsWith('.zstd') ? zstdDecompressSync(raw).toString('utf8') : raw.toString('utf8')
      const end = text.indexOf('\n')
      const header = JSON.parse(end < 0 ? text : text.slice(0, end))
      if (header?.id === id) return header
    } catch {
      /* try the next generation */
    }
  }
  return undefined
}

const isSubagentHeader = (header) => header?.origin === 'subagent' && typeof header?.parentSession === 'string'

/**
 * A side conversation (`origin: 'side'`, 0.2.2+ format v4): forked from its
 * source session, which records itself as `parentSession`. DSH keeps it out
 * of the sidebar and lists it only from that source, so it belongs to the
 * source's subtree the way a subagent does.
 */
const isSideHeader = (header) => header?.origin === 'side' && typeof header?.parentSession === 'string'

/** A descendant that is deleted together with its parent. */
const isDependentHeader = (header) => isSubagentHeader(header) || isSideHeader(header)

/**
 * The root plus every dependent descendant — `origin: 'subagent'` at any
 * depth and `origin: 'side'` side conversations with their own subagents —
 * (loops visited once), root first. Forks — lineage with neither origin,
 * `rewind` children included — are counted, never collected.
 * @param {Map<string, object>} headers - the header index.
 * @param {string} rootId - the top-level session.
 * @returns {{ members: string[], forks: string[], sides: string[] }}
 */
function collectSubtree(headers, rootId) {
  const { children, lineageChildren } = lineageOf(headers)
  const members = []
  const seen = new Set([rootId])
  const queue = [rootId]
  while (queue.length > 0) {
    const id = queue.shift()
    members.push(id)
    for (const child of children.get(id) ?? []) {
      if (seen.has(child) || !MEMBER_ID_RE.test(child)) continue
      seen.add(child)
      queue.push(child)
    }
  }
  const forks = []
  for (const id of members) {
    for (const header of lineageChildren.get(id) ?? []) {
      if (!isDependentHeader(header) && !seen.has(header.id)) forks.push(header.id)
    }
  }
  const sides = members.filter((id) => id !== rootId && isSideHeader(headers.get(id)))
  return { members, forks, sides }
}

/** Parent → children indexes, built once per header snapshot (a bulk pre-flight reuses them). */
const lineageCache = new WeakMap()
function lineageOf(headers) {
  let lineage = lineageCache.get(headers)
  if (lineage !== undefined) return lineage
  const children = new Map()
  const lineageChildren = new Map()
  for (const header of headers.values()) {
    if (typeof header?.parentSession !== 'string') continue
    const all = lineageChildren.get(header.parentSession) ?? []
    all.push(header)
    lineageChildren.set(header.parentSession, all)
    if (!isDependentHeader(header)) continue
    const siblings = children.get(header.parentSession) ?? []
    siblings.push(header.id)
    children.set(header.parentSession, siblings)
  }
  lineage = { children, lineageChildren }
  lineageCache.set(headers, lineage)
  return lineage
}

/* ------------------------------------------------------------------------ *
 * Activity (the official archive admission)
 * ------------------------------------------------------------------------ */

/** Wire-safe copy of one activity family entry. */
function cleanActivity(entry) {
  const out = { kind: typeof entry?.kind === 'string' ? entry.kind : 'unknown' }
  if (Array.isArray(entry?.items)) {
    out.items = entry.items.map((item) => ({
      ...(item?.id === undefined ? {} : { id: String(item.id) }),
      ...(item?.label === undefined ? {} : { label: String(item.label) }),
    }))
  }
  if (typeof entry?.detail === 'string') out.detail = entry.detail
  return out
}

/**
 * Everything that keeps one session active: the `workspace/session-activity`
 * waterfall (turn / subagent / job / schedule families) plus the Agent's own
 * `status === 'running'` (which includes waiting for an approval or answer).
 * A probe that cannot run fails CLOSED: it reports activity.
 * @returns {Promise<object[]>} activity entries; empty means idle.
 */
async function activityOf(ctx, sessionId) {
  const entries = []
  if (typeof ctx.waterfall === 'function') {
    try {
      const reported = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
      if (Array.isArray(reported)) entries.push(...reported.map(cleanActivity))
      else entries.push({ kind: 'unknown', detail: 'invalid-activity-report' })
    } catch (error) {
      entries.push({ kind: 'unknown', detail: `activity-probe-failed: ${messageOf(error)}` })
    }
  } else {
    entries.push({ kind: 'unknown', detail: 'activity-probe-unavailable' })
  }
  const agents = serviceOf(ctx, 'agents')
  let agent
  try {
    agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
  } catch {
    agent = undefined
  }
  if (agent?.status === 'running' && !entries.some((entry) => entry.kind === 'turn')) entries.unshift({ kind: 'turn' })
  return entries
}

/** @returns {Promise<Array<{sessionId: string, activity: object[]}>>} active members only. */
async function subtreeActivity(ctx, members) {
  const active = []
  for (const sessionId of members) {
    const activity = await activityOf(ctx, sessionId)
    if (activity.length > 0) active.push({ sessionId, activity })
  }
  return active
}

/* ------------------------------------------------------------------------ *
 * Durable payload
 * ------------------------------------------------------------------------ */

/**
 * Remove one path with bounded retries (Windows answers EBUSY/EPERM while a
 * just-closed handle lingers; a late writer can leave ENOTEMPTY), then verify
 * it is really gone.
 * @returns {Promise<boolean>} whether the path no longer exists.
 */
async function removeWithRetry(path, options, recursive) {
  let lastError
  for (let attempt = 0; attempt < options.removeAttempts; attempt += 1) {
    try {
      await rm(path, { recursive, force: true, maxRetries: 2, retryDelay: 50 })
      if (!existsSync(path)) return true
    } catch (error) {
      lastError = error
    }
    await sleep(options.removeRetryMs * (attempt + 1))
  }
  if (!existsSync(path)) return true
  throw lastError ?? new Error(`路径删除后仍存在: ${path}`)
}

/** Whether `child` is a `<root>/<project>/<id>` session directory for `id`. */
function isSessionDirOf(root, child, id) {
  const rel = relative(root, child)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return false
  const parts = rel.split(sep)
  return parts.length === 2 && parts[1] === id
}

/**
 * The persistence root: the JSONL backend's configured `root` when exposed,
 * otherwise `<DSH home>/sessions`.
 */
function sessionsRoot(ctx) {
  const persistence = serviceOf(ctx, 'sessionPersistence')
  const root = persistence?.root
  if (typeof root === 'string' && isAbsolute(root)) return root
  return join(dshHome(), 'sessions')
}

/**
 * Session directories for one id: the artefact location the listing
 * reported (public since 0.3), the backend's own `locate(header)` (an
 * internal method on 0.2.x), plus a root scan. Every candidate must be a
 * `<root>/<project>/<id>` directory.
 */
async function sessionDirsOf(ctx, id, header, location) {
  const root = sessionsRoot(ctx)
  const dirs = new Set()
  if (typeof location === 'string') {
    const dir = dirname(location)
    if (isSessionDirOf(root, dir, id) && existsSync(dir)) dirs.add(dir)
  }
  const persistence = serviceOf(ctx, 'sessionPersistence')
  if (header !== undefined && typeof persistence?.locate === 'function') {
    try {
      const located = persistence.locate(header)?.path
      if (typeof located === 'string') {
        const dir = dirname(located)
        if (isSessionDirOf(root, dir, id) && existsSync(dir)) dirs.add(dir)
      }
    } catch {
      /* fall through to the scan */
    }
  }
  let projects = []
  try {
    projects = await readdir(root)
  } catch {
    return [...dirs]
  }
  for (const project of projects) {
    const dir = join(root, project, id)
    if (existsSync(dir)) dirs.add(dir)
  }
  return [...dirs]
}

/**
 * Ask the persistence backend whether it still stores a member the plugin
 * believes it erased. A file-backed (JSONL) backend that still reports an
 * artefact `location` kept a file outside the directories the plugin may
 * remove; a backend without per-session directories (the opt-in SQLite
 * store) keeps the session in its own database, which the plugin cannot
 * delete. Either way the member is reported as failed — never as deleted.
 * A pending, never-materialized JSONL session reports no location and passes.
 * @param {Set<string>} payloadFailed - members already failed; extended in place.
 */
async function verifyNotStored(ctx, members, payloadFailed, errors) {
  const persistence = serviceOf(ctx, 'sessionPersistence')
  if (typeof persistence?.stat !== 'function') return
  const fileBacked = typeof persistence.root === 'string'
  for (const id of members) {
    if (payloadFailed.has(id)) continue
    let still
    try {
      still = await persistence.stat(id)
    } catch (error) {
      void opLog(`verify ${id} skipped: ${messageOf(error)}`)
      continue
    }
    if (still === undefined || still === null || (fileBacked && still.location === undefined)) continue
    payloadFailed.add(id)
    errors.push({
      sessionId: id,
      step: 'still-stored',
      message: typeof still.location?.path === 'string'
        ? `会话数据仍在 ${still.location.path}`
        : '会话持久化后端仍保存着这个会话（非 JSONL 存储，本插件无法删除）',
    })
  }
}

/** Delete the projection-cache record through its live domain, then its backing file. */
async function eraseProjcache(ctx, sessionId, options, errors) {
  const removed = []
  try {
    const cacheDomain = serviceOf(ctx, 'storageDomain')?.get?.('session_projcache')
    const table = typeof cacheDomain?.table === 'function' ? cacheDomain.table('sessions') : undefined
    if (typeof table?.delete === 'function') {
      // The domain's delete answers false for an absent key; durable first.
      if (await table.delete(sessionId)) removed.push(`session_projcache#sessions:${sessionId}`)
    }
  } catch (error) {
    errors?.push({ sessionId, step: 'projcache', message: messageOf(error) })
  }
  const cacheFile = join(projcacheSessionsDir(), `${sessionId}.json`)
  if (existsSync(cacheFile)) {
    try {
      await removeWithRetry(cacheFile, options, false)
      removed.push(cacheFile)
    } catch (error) {
      errors?.push({ sessionId, step: 'projcache-file', message: messageOf(error) })
    }
  }
  return removed
}

/** Delete the session's spill directory under every backend-shaped spill root. */
async function eraseSpill(sessionId, options, errors) {
  const removed = []
  let entries
  try {
    entries = await readdir(spillBase())
  } catch {
    return removed
  }
  const dirName = spillSessionDirName(sessionId)
  for (const entry of entries) {
    if (!SPILL_ROOT_RE.test(entry)) continue
    const target = join(spillBase(), entry, dirName)
    if (!existsSync(target)) continue
    try {
      await removeWithRetry(target, options, true)
      removed.push(target)
    } catch (error) {
      errors.push({ sessionId, step: 'spill', message: messageOf(error) })
    }
  }
  return removed
}

/* ------------------------------------------------------------------------ *
 * Startup auto-resume markers
 * ------------------------------------------------------------------------ */

/**
 * Drop the `@deepseek-ai/dsh-session-auto-resume` marker of every member.
 * The service keeps one `running` row per session whose latest turn was open
 * or interrupted and offers those sessions for resumption at the next start
 * (an `ask` policy keeps an undecided row across restarts), so a deleted
 * session would otherwise come back as a failed resumption. The row is
 * removed through the domain the service itself opened — the same in-memory
 * state it reads — and only when present. Best effort: a miss is logged, it
 * never fails the deletion.
 * @returns {Promise<string[]>} the members whose marker was removed.
 */
async function eraseAutoResumeMarkers(ctx, members) {
  let table
  try {
    const domain = serviceOf(ctx, 'storageDomain')?.get?.(AUTO_RESUME_DOMAIN)
    table = typeof domain?.table === 'function' ? domain.table(AUTO_RESUME_TABLE) : undefined
  } catch {
    table = undefined
  }
  if (typeof table?.get !== 'function' || typeof table?.delete !== 'function') return []
  const removed = []
  for (const id of members) {
    try {
      if (table.get(id) === undefined) continue
      if (await table.delete(id)) removed.push(id)
    } catch (error) {
      void opLog(`auto-resume marker ${id} not removed: ${messageOf(error)}`)
    }
  }
  return removed
}

/* ------------------------------------------------------------------------ *
 * Registry (public methods only)
 * ------------------------------------------------------------------------ */

const registryOf = (ctx) => {
  const registry = serviceOf(ctx, 'workspaceRegistry')
  if (typeof registry?.archiveSession !== 'function' || typeof registry?.unarchiveSession !== 'function') {
    throw httpError(503, '工作区注册表服务不可用')
  }
  return registry
}

/* ------------------------------------------------------------------------ *
 * Archive-triggered worktree reclamation (0.3)
 * ------------------------------------------------------------------------ */

/**
 * The revision of a worktree reclamation that the archive in step 2 started
 * for one member and that is still running, if any.
 *
 * 0.3's `worktrees` service (`dsh-experimental-worktree`) listens to
 * `workspace/session-archived`: when the archived Session created a checkout,
 * it checks every other Session for a reference to that checkout
 * (`sessionQuery.listSessions`, plus one full log observation per Session
 * whose projection cache lacks the `worktree` row — tens of seconds on a
 * large history), then removes the checkout if it is clean and unreferenced.
 * Its `workspace/session-unarchiving` listener CANCELS that attempt and then
 * awaits it, inside the registry's serialized operation queue. Unarchiving in
 * the request therefore (a) held the delete — and every other registry
 * operation — for the whole scan, and (b) cancelled the reclamation, so the
 * deleted Session's checkout was left behind. Such members are unarchived
 * after the reclamation settles instead (`state.unarchiveAfterCleanup`).
 * @param {object} ctx - the Host plugin context.
 * @param {string} sessionId - an archived member.
 * @returns {Promise<number|undefined>} the attempt revision while it is still running.
 */
async function pendingWorktreeCleanup(ctx, sessionId) {
  const worktrees = serviceOf(ctx, 'worktrees')
  if (typeof worktrees?.cleanupOf !== 'function') return undefined
  try {
    // `null` reads at once; the status stays `scheduled` until the attempt settles.
    const attempt = await worktrees.cleanupOf(sessionId, null)
    return attempt?.status === 'scheduled' && typeof attempt.revision === 'number' ? attempt.revision : undefined
  } catch {
    return undefined
  }
}

const idsOf = (value) => (Array.isArray(value) ? value : [])

/** Workspace entities in registry order; tolerates a registry without `list`. */
function workspacesOf(registry) {
  try {
    return typeof registry.list === 'function' ? registry.list() : []
  } catch {
    return []
  }
}

/** Whether a workspace accounts for an id (filtered view or raw record). */
const accounts = (entity, id) =>
  idsOf(entity?.sessionIds).includes(id) || idsOf(entity?.record?.sessionIds).includes(id)

/** Detach members from every workspace account through the entity. */
async function detachFromWorkspaces(registry, members, errors) {
  const touched = new Set()
  for (const entity of workspacesOf(registry)) {
    for (const id of members) {
      if (!accounts(entity, id)) continue
      if (typeof entity.detachSession !== 'function') {
        errors.push({ sessionId: id, step: 'workspace', message: 'detachSession unavailable' })
        continue
      }
      try {
        await entity.detachSession(id)
        touched.add(entity.id)
      } catch (error) {
        errors.push({ sessionId: id, step: 'workspace', message: messageOf(error) })
      }
    }
  }
  return [...touched]
}

/* ------------------------------------------------------------------------ *
 * Schedule
 * ------------------------------------------------------------------------ */

/**
 * The session a reminder delivers to.
 *
 * 0.2.1 kept it as a top-level `sessionId`; 0.2.2 rewrote the catalog entry
 * and moved it into `target` (`{kind: 'session' | 'new_once' | 'new'}`). A
 * `new` target has no session of its own and is never bound to a member.
 * @param {object} task - one catalog entry.
 * @returns {string|undefined} the target session id, if the entry names one.
 */
const reminderSessionId = (task) => {
  const target = task?.target
  if (target && typeof target === 'object' && typeof target.sessionId === 'string' && target.sessionId !== '') {
    return target.sessionId
  }
  if (typeof task?.sessionId === 'string' && task.sessionId !== '') return task.sessionId
  return undefined
}

/**
 * Remove every reminder bound to a member. The archive stop already deletes
 * ACTIVE rows; the remaining rows (0.2.1 `inactive`, 0.2.2 `paused` / `ended`)
 * stay in the catalog with their delivery history until deleted explicitly.
 *
 * 0.2.2 replaced `delete({sessionId, id})` with `edit({id, action: 'delete'})`
 * and dropped the top-level `sessionId`; both are handled here so one build
 * keeps working across the two service contracts. The `edit` delete branch
 * validates no target, so a reminder whose session is already gone is still
 * removable.
 * @returns {Promise<string[]>} the ids of the removed reminders.
 */
async function eraseReminders(ctx, members, errors) {
  const schedule = serviceOf(ctx, 'schedule')
  const canDelete = typeof schedule?.delete === 'function'
  const canEdit = typeof schedule?.edit === 'function'
  if (typeof schedule?.catalog !== 'function' || (!canDelete && !canEdit)) return []
  const memberSet = new Set(members)
  let catalog
  try {
    catalog = await schedule.catalog()
  } catch (error) {
    errors.push({ sessionId: members[0], step: 'schedule', message: messageOf(error) })
    return []
  }
  const removed = []
  for (const task of catalog ?? []) {
    const sessionId = reminderSessionId(task)
    if (sessionId === undefined || !memberSet.has(sessionId)) continue
    try {
      const result = canDelete
        ? await schedule.delete({ sessionId, id: task.id })
        : await schedule.edit({ id: task.id, action: 'delete' })
      // Both contracts answer a completed removal with `deleted: true`; a
      // missing task answers `deleted: false` (0.2.1) or a `code` (0.2.2).
      if (result?.deleted === true) removed.push(task.id)
    } catch (error) {
      errors.push({ sessionId, step: 'schedule', message: messageOf(error) })
    }
  }
  return removed
}

/* ------------------------------------------------------------------------ *
 * The deletion
 * ------------------------------------------------------------------------ */

/**
 * Header index fresh enough for one operation: the cached snapshot is reused
 * for the bulk path, but an id it does not know (a session created seconds ago,
 * a subagent that just spawned) buys exactly one fresh listing — a subtree is
 * only complete if the snapshot is.
 */
async function loadHeadersFor(ctx, state, sessionId) {
  const snapshot = await state.headers.load()
  if (snapshot.headers.has(sessionId) || isResident(ctx, sessionId)) return snapshot
  return await state.headers.load({ fresh: true })
}

/**
 * Delete one top-level session and its subagent subtree. See the module
 * comment for the order.
 * @returns {Promise<{status: number, body: object}>}
 */
async function deleteSession(ctx, state, rootId, stopActivity) {
  const { options } = state
  const started = Date.now()
  const registry = registryOf(ctx)
  const { headers, locations, fallback } = await loadHeadersFor(ctx, state, rootId)
  const rootKnown = headers.has(rootId) || isResident(ctx, rootId)
  const { members, forks, sides } = collectSubtree(headers, rootId)
  const known = members.filter((id) => headers.has(id) || isResident(ctx, id))
  const errors = []

  // 1. Busy gate over the whole subtree.
  const active = await subtreeActivity(ctx, members)
  void opLog(`delete ${rootId} members=${members.length} sides=${sides.length} forks=${forks.length} active=${active.map((entry) => `${entry.sessionId}:${entry.activity.map((a) => a.kind).join('+')}`).join(',') || '-'} stop=${stopActivity}`)
  if (active.length > 0 && !stopActivity) {
    return { status: 409, body: { ok: false, code: 'active', error: '会话仍有进行中的工作，无法删除', active } }
  }

  // 2. Archive every known member through the registry (stops activity,
  //    drops pins, freezes the session).
  const preArchived = new Set(idsOf(registry.archivedSessionIds))
  const prePinned = idsOf(registry.pinnedSessionIds).filter((id) => members.includes(id))
  const archivedByUs = []
  // Undo a refused/timed-out delete. Pins cannot be re-inserted at their exact
  // index through the public API (`pinSession` prepends), so a previously
  // pinned member comes back at the FRONT of the pin list — pinned again, which
  // is what matters, but not byte-identical order.
  const rollback = async () => {
    for (const id of archivedByUs.reverse()) {
      try { await registry.unarchiveSession(id) } catch { /* best effort */ }
    }
    for (const id of [...prePinned].reverse()) {
      try { await registry.pinSession?.(id) } catch { /* best effort */ }
    }
  }
  const archiveSkipped = []
  try {
    for (const id of known) {
      try {
        await registry.archiveSession(id, { stopActivity })
        if (!preArchived.has(id)) archivedByUs.push(id)
      } catch (error) {
        // A cold log verified by the fallback may be invisible to the registry.
        // Only that lookup failure is recoverable, not an activity refusal or a
        // failed registry write. Never proceed without archiving a live session.
        const message = messageOf(error)
        if (error?.name === 'WorkspaceActiveSessionError' || !fallback?.stored.has(id) || isResident(ctx, id) ||
            (error?.name !== 'WorkspaceUnknownSessionError' && message !== fallback.message)) throw error
        archiveSkipped.push({ sessionId: id, message })
        void opLog(`archive skipped (degraded listing) ${id}: ${message}`)
      }
    }
  } catch (error) {
    await rollback()
    if (error?.name === 'WorkspaceActiveSessionError') {
      const activity = idsOf(error.activity).map(cleanActivity)
      return {
        status: 409,
        body: { ok: false, code: 'active', error: '会话仍有进行中的工作，无法删除', active: [{ sessionId: error.sessionId, activity }] },
      }
    }
    throw error
  }

  if (stopActivity) {
    // An id that was already archived resolves without stopping; ask the
    // stop providers for it directly when it still reports work.
    for (const id of known) {
      if (!preArchived.has(id)) continue
      if ((await activityOf(ctx, id)).length === 0) continue
      try {
        await ctx.parallel?.('workspace/session-stop', { sessionId: id })
      } catch (error) {
        void opLog(`session-stop ${id} failed: ${messageOf(error)}`)
      }
    }
    const deadline = Date.now() + options.stopTimeoutMs
    let remaining = await subtreeActivity(ctx, members)
    while (remaining.length > 0 && Date.now() < deadline) {
      await sleep(options.stopPollMs)
      remaining = await subtreeActivity(ctx, members)
    }
    if (remaining.length > 0) {
      await rollback()
      return {
        status: 409,
        body: { ok: false, code: 'stop-timeout', error: '已请求停止，但活动未在时限内结束，本次未删除', active: remaining },
      }
    }
  } else {
    // When a cold member could not be archived (or was already archived), the
    // archive call provided no second admission check. Recheck before removal.
    const unchecked = [...archiveSkipped.map(({ sessionId }) => sessionId), ...members.filter((id) => preArchived.has(id))]
    const remaining = await subtreeActivity(ctx, new Set(unchecked))
    if (remaining.length > 0) {
      await rollback()
      return { status: 409, body: { ok: false, code: 'active', error: '会话仍有进行中的工作，无法删除', active: remaining } }
    }
  }
  if (archiveSkipped.some(({ sessionId }) => isResident(ctx, sessionId))) {
    await rollback()
    throw httpError(503, '会话已加载但未能归档，本次未删除')
  }

  // 3. Reminders bound to any member, ended ones included; then the startup
  //    auto-resume markers.
  const reminders = await eraseReminders(ctx, members, errors)
  const autoResume = await eraseAutoResumeMarkers(ctx, members)

  // 4. Flush, then unload resident members — leaf first.
  const unloaded = []
  for (const id of [...members].reverse()) {
    const session = residentSession(ctx, id)
    if (session === undefined) continue
    const flushError = await flushResident(ctx, session)
    if (flushError !== undefined) void opLog(`flush ${id} failed: ${flushError}`)
    const unload = await unloadLiveSession(ctx, id)
    void opLog(`unload ${id}: ${unload.unloaded} (${unload.detail})`)
    if (unload.unloaded) unloaded.push(id)
  }

  // 5. Workspace accounts.
  const workspaces = await detachFromWorkspaces(registry, members, errors)
  if (!rootKnown) {
    // A ghost entry (no stored or live session): clear its markers directly.
    try { await registry.unpinSession?.(rootId) } catch (error) { errors.push({ sessionId: rootId, step: 'unpin', message: messageOf(error) }) }
  }

  // 6. Durable payload, per member.
  const removedPaths = []
  const payloadFailed = new Set()
  for (const id of members) {
    for (const dir of await sessionDirsOf(ctx, id, headers.get(id), locations?.get(id))) {
      try {
        await removeWithRetry(dir, options, true)
        removedPaths.push(dir)
      } catch (error) {
        payloadFailed.add(id)
        errors.push({ sessionId: id, step: 'session-dir', message: messageOf(error) })
      }
    }
    removedPaths.push(...(await eraseProjcache(ctx, id, options, errors)))
    removedPaths.push(...(await eraseSpill(id, options, errors)))
  }
  await verifyNotStored(ctx, members, payloadFailed, errors)

  // 7. Gone members leave the archive set; resident ones stay hidden. A member
  //    whose worktree reclamation is still running leaves it once that
  //    settles, in the background (see pendingWorktreeCleanup).
  const stillResident = members.filter((id) => isResident(ctx, id))
  const worktreeCleanup = []
  for (const id of members) {
    if (stillResident.includes(id) || payloadFailed.has(id)) continue
    const revision = await pendingWorktreeCleanup(ctx, id)
    if (revision !== undefined) {
      worktreeCleanup.push(id)
      state.unarchiveAfterCleanup(id, revision)
      continue
    }
    try {
      await registry.unarchiveSession(id)
    } catch (error) {
      errors.push({ sessionId: id, step: 'unarchive', message: messageOf(error) })
    }
  }
  for (const id of stillResident) state.scheduleResidualPurge(id)
  const deleted = members.filter((id) => !payloadFailed.has(id))
  state.headers.forget(deleted)

  const hidden = stillResident.length > 0
  void opLog(`deleted ${rootId}: members=${deleted.length} paths=${removedPaths.length} unloaded=${unloaded.length} hidden=${hidden} reminders=${reminders.length} autoResume=${autoResume.length} worktreeCleanup=${worktreeCleanup.length} ms=${Date.now() - started} errors=${errors.map((e) => `${e.sessionId}:${e.step}`).join(',') || '-'}`)
  return {
    status: 200,
    body: {
      ok: errors.length === 0,
      ...(errors.length === 0 ? {} : { error: errors.map((e) => `${e.step}: ${e.message}`).join('; ') }),
      sessionId: rootId,
      deleted,
      removedPaths,
      workspaces,
      reminders,
      autoResume,
      unloaded,
      resident: stillResident,
      ...(worktreeCleanup.length === 0 ? {} : { worktreeCleanup }),
      ...(archiveSkipped.length === 0 ? {} : { archiveSkipped }),
      live: stillResident.includes(rootId),
      hidden,
      sides: sides.length,
      forksKept: forks.length,
      errors,
    },
  }
}

/**
 * Startup self-heal: drop archived/pinned ids that no stored or live session
 * backs any more (left by a "hidden until restart" deletion), through the
 * registry's own unarchive/unpin. Does nothing unless the persistence listing
 * is available and non-empty and the root exists — a wrong root must never
 * read as "everything is gone".
 */
async function pruneDanglingIds(ctx, state) {
  const registry = serviceOf(ctx, 'workspaceRegistry')
  if (typeof registry?.unarchiveSession !== 'function') return 0
  const archived = idsOf(registry.archivedSessionIds)
  const pinned = idsOf(registry.pinnedSessionIds)
  if (archived.length === 0 && pinned.length === 0) return 0
  const root = sessionsRoot(ctx)
  if (!existsSync(root)) return 0
  const { headers, fallback } = await state.headers.load({ fresh: true })
  if (fallback !== undefined) {
    void opLog('startup prune skipped: session listing is degraded')
    return 0
  }
  if (headers.size === 0) return 0
  let dropped = 0
  for (const id of archived) {
    if (headers.has(id)) continue
    await registry.unarchiveSession(id)
    dropped += 1
  }
  for (const id of pinned) {
    if (headers.has(id) || typeof registry.unpinSession !== 'function') continue
    await registry.unpinSession(id)
    dropped += 1
  }
  if (dropped > 0) void opLog(`startup prune: dropped ${dropped} dangling markers`)
  return dropped
}

/* ------------------------------------------------------------------------ *
 * HTTP
 * ------------------------------------------------------------------------ */

/** Read one bounded JSON body; requires `content-type: application/json`. */
async function readJsonBody(req) {
  const type = String(req.headers?.['content-type'] ?? '').split(';')[0].trim().toLowerCase()
  if (type !== 'application/json') throw httpError(415, '请求体必须是 application/json')
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw httpError(413, '请求体过大')
    chunks.push(Buffer.from(chunk))
  }
  if (chunks.length === 0) return {}
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error('not an object')
    return body
  } catch {
    throw httpError(400, '请求体不是合法 JSON 对象')
  }
}

function sendJson(res, status, body) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

const requireSessionId = (sessionId) => {
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) throw httpError(400, '非法的 sessionId')
  return sessionId
}

export function apply(ctx, config = {}) {
  const options = { ...DEFAULTS, ...(config ?? {}) }
  const log = (message, error) => {
    if (error === undefined) console.log(`${TAG} ${message}`)
    else console.warn(`${TAG} ${message}`, error)
  }

  const server = serviceOf(ctx, 'webServer')
  if (!server || typeof server.register !== 'function') {
    log('没有 webServer 服务，删除接口不可用（插件其余部分不受影响）')
    return
  }

  const timers = new Set()
  const state = {
    options,
    headers: createHeaderIndex(ctx, options.headerCacheMs),
    /** Re-purge the cache of a member that stayed resident (its write-behind may rewrite it once). */
    scheduleResidualPurge(sessionId) {
      const timer = setTimeout(() => {
        timers.delete(timer)
        void eraseProjcache(ctx, sessionId, options, [])
          .then((again) => opLog(`residual purge ${sessionId}: ${again.length}`))
      }, options.residualPurgeMs)
      timer.unref?.()
      timers.add(timer)
    },
    /**
     * Unarchive a deleted member once its archive-triggered worktree
     * reclamation settled — waited for OUTSIDE the registry queue, so neither
     * the delete request nor any other registry operation waits on the scan,
     * and the reclamation is not cancelled. A member still archived when DSH
     * stops is dropped by the next startup prune.
     */
    unarchiveAfterCleanup(sessionId, revision) {
      void (async () => {
        const since = Date.now()
        let outcome = 'gone'
        try {
          const settled = await serviceOf(ctx, 'worktrees')?.cleanupOf?.(sessionId, revision)
          if (typeof settled?.status === 'string') outcome = settled.status
        } catch (error) {
          outcome = `wait-failed (${messageOf(error)})`
        }
        try {
          await registryOf(ctx).unarchiveSession(sessionId)
          await opLog(`deferred unarchive ${sessionId}: worktree cleanup ${outcome} after ${Date.now() - since}ms`)
        } catch (error) {
          await opLog(`deferred unarchive ${sessionId} failed (worktree cleanup ${outcome}): ${messageOf(error)}`)
        }
      })()
    },
  }

  /**
   * A peer that speaks for anyone but the local owner (0.3 principals, e.g. a
   * LiveShare `share-viewer`) may not delete: the shipped exact routes apply
   * the same owner-only rule. A peer without a principal (0.2.x) passes.
   */
  const rejectNonOwner = (peer, res) => {
    const kind = peer?.principal?.kind
    if (kind === undefined || kind === 'owner') return false
    sendJson(res, 403, { error: '只有本机所有者可以删除会话' })
    return true
  }

  /** Same trust fence the shipped routes use. Fails CLOSED. */
  const rejectUntrusted = (req, res, peer) => {
    if (rejectNonOwner(peer, res)) return true
    // 0.3: a route with `auth: 'required'` only reaches the handler after the
    // webserver ran `webserver/authorize` — the connection plugin's own
    // Host/Origin fence plus credential authentication — and it hands over the
    // admitted peer. The shipped `/api` route trusts that peer the same way.
    // Re-admitting here is not only redundant but broken: under cordis 4.2,
    // `connection.admit()` read through this plugin's context throws
    // `cannot get property "connection.authentication" without inject`, which
    // made every request fail with 「无法完成连接信任检查」.
    if (peer !== undefined && peer !== null) return false
    const connection = serviceOf(ctx, 'connection')
    try {
      if (typeof connection?.requestRejection === 'function') {
        const rejection = connection.requestRejection(req)
        if (rejection === undefined || rejection === null) return false
        sendJson(res, Number(rejection) || 403, { error: '未通过连接信任检查' })
        return true
      }
      if (typeof connection?.admit === 'function') {
        const admission = connection.admit(req)
        if (admission !== null && typeof admission === 'object' && !('rejection' in admission)) {
          return rejectNonOwner(admission.peer, res)
        }
        sendJson(res, Number(admission?.rejection) || 403, { error: '未通过连接信任检查' })
        return true
      }
    } catch (error) {
      log('连接信任检查本身出错，拒绝本次请求', error)
      void opLog(`trust check threw: ${messageOf(error)}`)
    }
    sendJson(res, 403, { error: '无法完成连接信任检查' })
    return true
  }

  // 0.3 hands the admitted peer to the handler (route auth `required`).
  const handler = async (req, res, peer) => {
    if (rejectUntrusted(req, res, peer)) {
      void opLog(`REJECTED(trust) ${req.method} ${String(req.url).split('?')[0]}`)
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const route = url.pathname.slice(ROUTE_PREFIX.length)
    try {
      if (route === '/status') {
        if (req.method !== 'GET') throw httpError(405, '只支持 GET')
        const sessionId = requireSessionId(url.searchParams.get('sessionId') ?? '')
        const { headers } = await loadHeadersFor(ctx, state, sessionId)
        const { members, forks, sides } = collectSubtree(headers, sessionId)
        const active = await subtreeActivity(ctx, members)
        const rootActivity = active.find((entry) => entry.sessionId === sessionId)?.activity ?? []
        sendJson(res, 200, {
          busy: active.length > 0,
          detail: active.length > 0 ? active[0].activity.map((entry) => entry.kind).join('+') : 'idle',
          activity: rootActivity,
          active,
          resident: isResident(ctx, sessionId),
          subagents: members.length - 1 - sides.length,
          sides: sides.length,
          forks: forks.length,
        })
        return
      }
      if (route === '/precheck') {
        if (req.method !== 'POST') throw httpError(405, '只支持 POST')
        const body = await readJsonBody(req)
        const raw = body.sessionIds
        if (!Array.isArray(raw) || raw.length === 0) throw httpError(400, 'sessionIds 不能为空')
        const ids = [...new Set(raw)]
        if (ids.length > PRECHECK_LIMIT) throw httpError(413, `一次最多预检 ${PRECHECK_LIMIT} 个会话`)
        for (const id of ids) requireSessionId(id)
        const { headers } = await state.headers.load()
        const sessions = []
        for (let start = 0; start < ids.length; start += PRECHECK_CHUNK) {
          for (const sessionId of ids.slice(start, start + PRECHECK_CHUNK)) {
            const { members, sides } = collectSubtree(headers, sessionId)
            const active = await subtreeActivity(ctx, members)
            sessions.push({ sessionId, busy: active.length > 0, active, subagents: members.length - 1 - sides.length, sides: sides.length })
          }
          await new Promise((resolve) => setImmediate(resolve))
        }
        const busy = sessions.filter((entry) => entry.busy)
        void opLog(`precheck ${ids.length}: busy ${busy.length}`)
        sendJson(res, 200, { total: ids.length, ok: busy.length === 0, busy, sessions })
        return
      }
      if (route === '/delete') {
        if (req.method !== 'POST') throw httpError(405, '只支持 POST')
        const body = await readJsonBody(req)
        const sessionId = requireSessionId(body.sessionId)
        const result = await deleteSession(ctx, state, sessionId, body.stopActivity === true)
        if (result.status === 200) {
          log(`已删除会话 ${sessionId}（成员 ${result.body.deleted.length}，路径 ${result.body.removedPaths.length}，错误 ${result.body.errors.length}）`)
        }
        sendJson(res, result.status, result.body)
        return
      }
      sendJson(res, 404, { error: '未知接口' })
    } catch (error) {
      const status = Number(error?.statusCode) || 500
      void opLog(`ERROR ${req.method} ${url.pathname} → ${status}: ${messageOf(error)}`)
      if (status >= 500) log(`请求失败：${url.pathname}`, error)
      sendJson(res, status, { ok: false, error: messageOf(error), ...(error?.extra ?? {}) })
    }
  }

  // The registration returns a disposer; owning it through ctx.effect lets
  // the plugin be disabled, reloaded and re-enabled without a duplicate-path
  // throw. A host without ctx.effect gets the disposer back from apply()
  // instead (the cordis convention): a bare registration would squat on the
  // webserver prefix table for the life of the process and make every later
  // update or reinstall fail with "duplicate prefix route".
  // `auth: 'required'` is the 0.3 default spelled out: only an authenticated
  // peer reaches the handler. Older hosts ignore the field.
  const route = { kind: 'prefix', path: ROUTE_PREFIX, handler, auth: 'required' }
  let routeDisposer
  if (typeof ctx.effect === 'function') ctx.effect(() => server.register(route), `session-delete: ${ROUTE_PREFIX}`)
  else routeDisposer = server.register(route)
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
    }, 'session-delete: timers')
  }

  // A session that appears or goes away invalidates the header snapshot, so a
  // bulk pre-flight cannot silently work from a stale tree.
  if (typeof ctx.on === 'function') {
    const invalidate = () => state.headers.invalidate()
    const offCreated = ctx.on('session/created', invalidate)
    const offDisposed = ctx.on('session/disposed', invalidate)
    if (typeof ctx.effect === 'function') ctx.effect(() => () => { offCreated?.(); offDisposed?.() }, 'session-delete: header index')
  }

  log(`删除接口就绪：${ROUTE_PREFIX}/{status,precheck,delete}`)
  void opLog(`plugin activated, routes on ${ROUTE_PREFIX}`)
  void pruneDanglingIds(ctx, state).catch((error) => opLog(`startup prune failed: ${messageOf(error)}`))
  return routeDisposer
}
