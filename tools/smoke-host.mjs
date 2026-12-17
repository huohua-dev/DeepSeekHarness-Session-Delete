// Smoke test for the host half: drive /status, /precheck and /delete through
// the registered route against a FAKE Host — fake workspace registry, live
// store, agents, persistence, schedule, jobs and storage domains that follow
// the 0.2.1-rc.3 and 0.2.2-rc.1 contracts. Every file lives under a throwaway
// temp dir; the real DSH home is never read or written.
//
// The schedule contract is switchable because 0.2.2 rewrote it:
//   0.2.1 — `delete({sessionId, id})`; catalog entries carry a top-level
//           `sessionId` and `status: 'active' | 'inactive'`;
//   0.2.2 — no `delete` at all, only `edit({id, action: 'delete'})`; catalog
//           entries carry `target: {kind: 'session', sessionId}` and
//           `status: 'active' | 'paused' | 'ended'`.
// The default is the current upstream (0.2.2); run with
// `DSH_SMOKE_SCHEDULE=0.2.1 node tools/smoke-host.mjs` for the older one.
//
// `node tools/smoke-host.mjs 0.3.0-rc.1` switches the host surfaces to the
// 0.3.0-rc.1 shapes (schedule as 0.2.2):
//   - `sessionPersistence.list()` snapshots carry the public `location`, and
//     the backend's `locate` is not reachable;
//   - `ctx.sessions.liveEntryFor()` returns the 0.3 entry (with `detach`);
//   - `connection` only offers `admit(req)` → `{peer}` | `{rejection}`, and the
//     webserver hands the admitted peer (with a `principal`) to the handler;
//   - the registry dispatches `workspace/session-archived` after an archive
//     and `workspace/session-unarchiving` before an unarchive.
// Side conversations (`origin: 'side'`) and the `session_auto_resume`
// markers are exercised in every mode: the code probes, it does not branch.
//
// Pinned behaviours (numbers follow the 1.7.0 audit list):
//   1  busy gate = `workspace/session-activity` waterfall + agent.status
//   2  subagent subtree (nested, seeded) deleted; user forks kept + counted
//   3  registry touched only through archive/unarchive/pin/unpin/detachSession
//   4  POST precheck, no 200 cap, 5000 hard limit, malformed/empty rejected
//   5  route disposer owned by ctx.effect → re-apply after dispose works;
//      a host without ctx.effect gets the disposer back from apply()
//   6  reminders (active via stop, inactive via delete) removed, others kept
//   7  flush before detach, leaf first; bounded removal retry
//   8  (client — see smoke-client.mjs)
//   9  persistence root from the backend; startup prune guarded + via registry
//   10 trust check fails closed; POST requires application/json
//   11 degraded unload → stays archived (hidden) via the registry, cache re-purged
//   12 async log, rotation past 1 MiB, no titles
//   13 side conversations go with their source; rewind children / forks stay
//   14 auto-resume markers of members are dropped, others kept
//   15 (0.3) route auth `required`, owner-only principal, unarchiving event
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, chmodSync, statSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const FAKE_HOME = join(tmpdir(), `dsh-session-clean-smoke-${process.pid}`)
rmSync(FAKE_HOME, { recursive: true, force: true })
const ROOT = join(FAKE_HOME, 'sessions')
const FAKE_TMP = join(FAKE_HOME, 'tmp')
const PROJCACHE = join(FAKE_HOME, 'storages', 'session_projcache', 'sessions')
mkdirSync(ROOT, { recursive: true })
mkdirSync(PROJCACHE, { recursive: true })
mkdirSync(join(FAKE_TMP, 'dsh-spill-abc123'), { recursive: true })
mkdirSync(join(FAKE_TMP, 'dsh-spill-test-fixture'), { recursive: true })
process.env.DSH_SESSION_DELETE_HOME = FAKE_HOME
process.env.DSH_SESSION_DELETE_TMP = FAKE_TMP
const LOG = join(FAKE_HOME, 'logs', 'session-delete.log')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const top = () => `session-${randomUUID()}`
const bare = () => randomUUID()
const spillDirName = (id) => `session-${createHash('sha256').update(id).digest('hex').slice(0, 12)}`
const projectKey = (cwd) => `--${cwd.replace(/[\\/]+/g, '-').replace(/^-+/, '')}--`

/* The host contract the fake host emulates (see the header).
   `node tools/smoke-host.mjs 0.2.1` or DSH_SMOKE_SCHEDULE=0.2.1 selects the
   older schedule contract; `0.3…` selects the 0.3.0-rc.1 surfaces; anything
   else means 0.2.2. */
const CONTRACT_ARG = String(process.argv[2] ?? process.env.DSH_SMOKE_SCHEDULE ?? '')
const HOST_CONTRACT = CONTRACT_ARG === '0.2.1' ? '0.2.1' : CONTRACT_ARG.startsWith('0.3') ? '0.3' : '0.2.2'
const IS_03 = HOST_CONTRACT === '0.3'
const SCHEDULE_CONTRACT = HOST_CONTRACT === '0.2.1' ? '0.2.1' : '0.2.2'
console.log(`fake host contract: ${HOST_CONTRACT === '0.3' ? '0.3.0-rc.1' : HOST_CONTRACT} (schedule ${SCHEDULE_CONTRACT})`)
/** Status of a reminder that the archive stop leaves behind. */
const LEFTOVER_STATUS = SCHEDULE_CONTRACT === '0.2.2' ? 'ended' : 'inactive'
/** The session a stored reminder delivers to, per contract. */
const taskSessionId = (task) =>
  SCHEDULE_CONTRACT === '0.2.2' ? task?.target?.sessionId : task?.sessionId

/* ------------------------------------------------------------------------ *
 * The fake world
 * ------------------------------------------------------------------------ */

const WORK = join(FAKE_HOME, 'work', 'a')
mkdirSync(WORK, { recursive: true })
const headers = new Map()
const projcache = new Map()
const resident = new Map()
const agents = new Map()
const jobs = new Map()
const tasks = new Map()
/** `session_auto_resume` domain, `running` table: session id → marker. */
const autoResume = new Map()
const calls = []
const directWrites = []
let listCalls = 0

const dirOf = (id, cwd = WORK) => join(ROOT, projectKey(cwd), id)
const spillOf = (id) => join(FAKE_TMP, 'dsh-spill-abc123', spillDirName(id))

/** Create one stored session with every durable artefact the plugin removes. */
function addSession(id, { parentSession, origin, isSeeded = false, workspace = true, live = false } = {}) {
  const header = {
    type: 'session', version: 4, id, cwd: WORK, createdAt: Date.now(), isSeeded,
    ...(parentSession ? { parentSession } : {}),
    ...(origin ? { origin, delegationDepth: 1 } : {}),
  }
  headers.set(id, header)
  registry.knownIds.add(id)
  mkdirSync(dirOf(id), { recursive: true })
  writeFileSync(join(dirOf(id), 'session.v4.jsonl.zstd'), 'payload')
  writeFileSync(join(PROJCACHE, `${id}.json`), '{}')
  projcache.set(id, {})
  mkdirSync(spillOf(id), { recursive: true })
  writeFileSync(join(spillOf(id), 'r.txt'), 'spilled')
  if (workspace) wsRecord().sessionIds.unshift(id)
  if (live) resident.set(id, { id, header })
  emit('session/created', { id, header })
  return id
}

/**
 * Same artefacts as {@link addSession}, but WITHOUT the `session/created`
 * event — models a session another process/connector put on disk while this
 * Host was running, which is exactly what the freshness rule must survive.
 */
function addSilentSession(id, { parentSession, origin, isSeeded = false, workspace = false } = {}) {
  const header = {
    type: 'session', version: 4, id, cwd: WORK, createdAt: Date.now(), isSeeded,
    ...(parentSession ? { parentSession } : {}),
    ...(origin ? { origin, delegationDepth: 1 } : {}),
  }
  headers.set(id, header)
  mkdirSync(dirOf(id), { recursive: true })
  writeFileSync(join(dirOf(id), 'session.v4.jsonl.zstd'), 'payload')
  writeFileSync(join(PROJCACHE, `${id}.json`), '{}')
  projcache.set(id, {})
  mkdirSync(spillOf(id), { recursive: true })
  writeFileSync(join(spillOf(id), 'r.txt'), 'spilled')
  if (workspace) wsRecord().sessionIds.unshift(id)
  return id
}

/** Every durable artefact of one session is gone. */
const goneOnDisk = (id) =>
  !existsSync(dirOf(id)) && !existsSync(join(PROJCACHE, `${id}.json`)) && !projcache.has(id) && !existsSync(spillOf(id))
const intactOnDisk = (id) =>
  existsSync(dirOf(id)) && existsSync(join(PROJCACHE, `${id}.json`)) && projcache.has(id) && existsSync(spillOf(id))

// ---- events: waterfall / parallel / on, as the cordis context exposes them --
const listeners = {
  'workspace/session-activity': [], 'workspace/session-stop': [],
  'workspace/session-archived': [], 'workspace/session-unarchiving': [],
}
const on = (name, fn) => listeners[name].push(fn)
/** Plain `ctx.on` subscriptions (session/created, session/disposed…). */
const subscriptions = new Map()
const subscribe = (name, fn) => {
  const list = subscriptions.get(name) ?? []
  list.push(fn)
  subscriptions.set(name, list)
  return () => subscriptions.set(name, (subscriptions.get(name) ?? []).filter((f) => f !== fn))
}
const emit = (name, arg) => { for (const fn of subscriptions.get(name) ?? []) fn(arg) }
async function waterfall(name, arg, fallback) {
  const chain = listeners[name] ?? []
  const run = (index) => (index < chain.length ? chain[index](arg, () => run(index + 1)) : fallback())
  return run(0)
}
async function parallel(name, arg) {
  await Promise.all((listeners[name] ?? []).map((fn) => fn(arg)))
}

// turn family (dsh-agent): agent.status === 'running'
on('workspace/session-activity', async ({ sessionId }, next) => {
  const running = agents.get(sessionId)?.status === 'running'
  const rest = await next()
  return running ? [{ kind: 'turn' }, ...rest] : rest
})
on('workspace/session-stop', ({ sessionId }) => {
  const agent = agents.get(sessionId)
  if (agent?.status === 'running') agent.cancel()
})
// subagent family: running descendants by header lineage
const runningDescendants = (rootId) => {
  const out = []
  const walk = (id) => {
    for (const header of headers.values()) {
      if (header.parentSession !== id || header.origin !== 'subagent') continue
      if (agents.get(header.id)?.status === 'running') out.push(header.id)
      walk(header.id)
    }
  }
  walk(rootId)
  return out
}
on('workspace/session-activity', async ({ sessionId }, next) => {
  const running = runningDescendants(sessionId)
  const rest = await next()
  return running.length ? [{ kind: 'subagent', items: running.map((id) => ({ id, label: 'child' })) }, ...rest] : rest
})
on('workspace/session-stop', ({ sessionId }) => {
  for (const id of runningDescendants(sessionId)) agents.get(id).cancel()
})
// job family
on('workspace/session-activity', async ({ sessionId }, next) => {
  const running = (jobs.get(sessionId) ?? []).filter((job) => job.status === 'running' || job.status === 'stopping')
  const rest = await next()
  return running.length ? [{ kind: 'job', items: running.map((job) => ({ id: job.id, label: 'sleep' })) }, ...rest] : rest
})
on('workspace/session-stop', ({ sessionId }) => {
  for (const job of jobs.get(sessionId) ?? []) job.kill()
})
// schedule family: active rows; stop DELETES active rows only
on('workspace/session-activity', async ({ sessionId }, next) => {
  const active = [...tasks.values()].filter((task) => taskSessionId(task) === sessionId && task.status === 'active')
  const rest = await next()
  return active.length ? [{ kind: 'schedule', items: active.map((task) => ({ id: task.id, label: task.title })) }, ...rest] : rest
})
on('workspace/session-stop', async ({ sessionId }) => {
  for (const task of [...tasks.values()]) if (taskSessionId(task) === sessionId && task.status === 'active') tasks.delete(task.id)
})
// 0.3 archive follow-up / unarchive admission (the worktree plugin listens here)
on('workspace/session-archived', ({ sessionId }) => { calls.push(`archived-followup:${sessionId}`) })
on('workspace/session-unarchiving', ({ sessionId }) => { calls.push(`unarchiving:${sessionId}`) })

const runningAgent = (id, { stoppable = true } = {}) => {
  const agent = {
    status: 'running',
    // 0.2.0-era shape the old probe read; it must not matter any more.
    getSnapshot: () => ({ running: false, pendingInteraction: null }),
    cancel() { if (stoppable) setTimeout(() => { agent.status = 'idle' }, 30) },
  }
  agents.set(id, agent)
  return agent
}
const runningJob = (sessionId, { stoppable = true } = {}) => {
  const job = { id: `job-${randomUUID().slice(0, 8)}`, status: 'running', kill() { if (!stoppable) return; job.status = 'stopping'; setTimeout(() => { job.status = 'killed' }, 40) } }
  jobs.set(sessionId, [...(jobs.get(sessionId) ?? []), job])
  return job
}
const addTask = (sessionId, status, title = 'SECRET-REMINDER-TITLE') => {
  const id = `task-${randomUUID().slice(0, 8)}`
  const base = { id, status, title, scheduledAt: new Date().toISOString() }
  // 0.2.2 moved the destination into `target`; 0.2.1 kept it top-level.
  tasks.set(id, SCHEDULE_CONTRACT === '0.2.2'
    ? { ...base, target: { kind: 'session', sessionId } }
    : { ...base, sessionId })
  return id
}

// ---- schedule service -------------------------------------------------------
const schedule = SCHEDULE_CONTRACT === '0.2.2'
  ? {
      // 0.2.2: no `delete` at all — the only removal path is `edit`.
      async catalog() { return [...tasks.values()].map((task) => ({ ...task })) },
      async edit({ id, action }) {
        const task = tasks.get(id)
        if (!task) return { id, code: 'schedule_not_found' }
        if (action !== 'delete') return { id, code: 'schedule_not_found' }
        tasks.delete(id)
        calls.push(`schedule.edit:${id}`)
        return { id, deleted: true }
      },
    }
  : {
      async catalog() { return [...tasks.values()].map((task) => ({ ...task })) },
      async delete({ sessionId, id }) {
        const task = tasks.get(id)
        if (!task || task.sessionId !== sessionId) return { id, deleted: false, code: 'schedule_not_found' }
        tasks.delete(id)
        calls.push(`schedule.delete:${id}`)
        return { id, deleted: true }
      },
    }

// ---- live store -------------------------------------------------------------
let unloadSupported = true
const sessionStore = {
  get: (id) => resident.get(id),
  list: () => [...resident.values()],
  async flush(session) { calls.push(`flush:${session.id}`); return true },
  liveEntryFor(session) {
    for (const [id, s] of resident) {
      if (s !== session) continue
      // 0.3 entries carry their own single-shot `detach` beside the private method.
      if (IS_03) {
        const entry = { id, session, carrier: {}, announcement: 'complete', appending: false, detachRequested: false }
        entry.detach = () => sessionStore.detachEntered(entry)
        return entry
      }
      return { id, session }
    }
    throw new Error(`session "${session?.id}" is not live in this store`)
  },
  detachEntered(entry) {
    if (resident.get(entry.id) !== entry.session) return // stale capability, as in 0.3
    resident.delete(entry.id); calls.push(`detach:${entry.id}`); emit('session/disposed', entry.session)
  },
}
const strippedStore = { get: sessionStore.get, list: sessionStore.list, flush: sessionStore.flush }

// ---- persistence -------------------------------------------------------------
const persistence = {
  root: ROOT,
  emptyListing: false,
  /** When set, `list()` rejects the way one corrupt log makes the backend listing fail. */
  failure: null,
  async list() {
    listCalls += 1
    if (this.failure !== null) throw new Error(this.failure)
    if (this.emptyListing) return []
    // 0.3 snapshots name the selected artefact (public `location`).
    return [...headers.values()].map((header) => (IS_03
      ? { header, revision: 'r', location: { kind: 'jsonl', path: join(this.root ?? ROOT, projectKey(header.cwd ?? WORK), header.id, 'session.v4.jsonl.zstd') } }
      : { header }))
  },
  locate(header) { return { kind: 'jsonl', path: join(ROOT, projectKey(header.cwd), header.id, 'session.v4.jsonl.zstd') } },
}
// 0.3: `locate` is a private backend method; the plugin must not need it.
if (IS_03) delete persistence.locate
// 0.3 `stat(id)`: a snapshot (with the artefact location) while the log file exists.
if (IS_03) {
  persistence.stat = async function (id) {
    const header = headers.get(id)
    if (header === undefined) return undefined
    const path = join(this.root, projectKey(header.cwd ?? WORK), id, 'session.v4.jsonl.zstd')
    return existsSync(path) ? { header, revision: 'r', location: { kind: 'jsonl', path } } : undefined
  }
}

// ---- workspace registry (public surface of dsh-workspace 0.2.1) ----------------
class ActiveError extends Error {
  constructor(sessionId, activity) { super(`active ${sessionId}`); this.name = 'WorkspaceActiveSessionError'; this.sessionId = sessionId; this.activity = activity }
}
const registry = {
  state: { archivedSessionIds: [], pinnedSessionIds: [] },
  tail: Promise.resolve(),
  entities: new Map(),
  queue(fn) { const result = this.tail.then(fn); this.tail = result.then(() => {}, () => {}); return result },
  get archivedSessionIds() { return this.state.archivedSessionIds },
  get pinnedSessionIds() { return this.state.pinnedSessionIds },
  list() { return [...this.entities.values()] },
  get(id) { return this.entities.get(id) },
  /** The registry's own header cache (built at startup) — independent of a broken listing. */
  knownIds: new Set(),
  known: (id) => resident.has(id) || registry.knownIds.has(id) || headers.has(id),
  archiveSession(id, options = {}) {
    return this.queue(async () => {
      calls.push(`archive:${id}:${options.stopActivity === true}`)
      if (this.state.archivedSessionIds.includes(id)) return
      if (!this.known(id)) throw Object.assign(new Error('unknown'), { name: 'WorkspaceUnknownSessionError' })
      if (options.stopActivity !== true) {
        const activity = await waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]))
        if (activity.length > 0) throw new ActiveError(id, activity)
      }
      this.state = { ...this.state, archivedSessionIds: [...this.state.archivedSessionIds, id], pinnedSessionIds: this.state.pinnedSessionIds.filter((x) => x !== id) }
      if (options.stopActivity === true) await parallel('workspace/session-stop', { sessionId: id })
      if (IS_03) await parallel('workspace/session-archived', { sessionId: id })
    })
  },
  unarchiveSession(id) {
    return this.queue(async () => {
      calls.push(`unarchive:${id}`)
      if (IS_03 && this.state.archivedSessionIds.includes(id)) await parallel('workspace/session-unarchiving', { sessionId: id })
      this.state = { ...this.state, archivedSessionIds: this.state.archivedSessionIds.filter((x) => x !== id) }
    })
  },
  pinSession(id) {
    return this.queue(async () => {
      if (this.state.pinnedSessionIds.includes(id)) return
      if (this.state.archivedSessionIds.includes(id)) throw new Error('archived')
      this.state = { ...this.state, pinnedSessionIds: [id, ...this.state.pinnedSessionIds] }
    })
  },
  unpinSession(id) {
    return this.queue(async () => {
      calls.push(`unpin:${id}`)
      this.state = { ...this.state, pinnedSessionIds: this.state.pinnedSessionIds.filter((x) => x !== id) }
    })
  },
}
const makeEntity = (id, title) => {
  const entity = {
    id,
    record: { path: WORK, title, sessionIds: [] },
    get sessionIds() { return [...entity.record.sessionIds] },
    async detachSession(sessionId) {
      calls.push(`detachSession:${id}:${sessionId}`)
      entity.record = { ...entity.record, sessionIds: entity.record.sessionIds.filter((x) => x !== sessionId) }
    },
  }
  registry.entities.set(id, entity)
  return entity
}
makeEntity('ws-1', 'SECRET-WORKSPACE-TITLE')
makeEntity('ws-2', 'other')
const wsRecord = (id = 'ws-1') => registry.entities.get(id).record

// ---- storage domains: projcache is real; the workspace domain must never be written
const storageDomain = {
  get(name) {
    if (name === 'workspace') {
      return {
        global: { get: () => ({ ...registry.state }), async set(v) { directWrites.push(['global.set', v]) } },
        table: () => ({ entries: () => [], async update(k) { directWrites.push(['table.update', k]) }, async put(k) { directWrites.push(['table.put', k]) } }),
      }
    }
    if (name === 'session_projcache') {
      return {
        table(t) {
          if (t !== 'sessions') throw new Error('no table ' + t)
          return { async delete(k) { const had = projcache.delete(k); return had } }
        },
      }
    }
    if (name === 'session_auto_resume') {
      return {
        table(t) {
          if (t !== 'running') throw new Error('no table ' + t)
          return {
            get: (k) => autoResume.get(k),
            async delete(k) { calls.push(`autoResume.delete:${k}`); return autoResume.delete(k) },
          }
        },
      }
    }
    return undefined
  },
}

// ---- web server with the real duplicate-path rule ------------------------------
const routes = new Map()
const webServer = {
  register(route) {
    if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  },
}

let trust = 'ok'
/** Principal kind the 0.3 `connection.admit` attaches to an admitted peer. */
let admittedKind = 'owner'
let admitCalls = 0
const connection = IS_03
  ? {
      // 0.3: only `admit(request)` → `{ peer }` | `{ rejection }`.
      admit() {
        admitCalls += 1
        // Real cordis 4.2: `admit` read through the plugin's own context throws this.
        if (trust === 'throw-inject') throw new Error('cannot get property "connection.authentication" without inject')
        if (trust === 'throw') throw new Error('fence exploded')
        if (trust !== 'ok') return { rejection: 401 }
        return { peer: { principal: { kind: admittedKind } } }
      },
    }
  : {
      requestRejection() {
        if (trust === 'ok') return undefined
        if (trust === 'throw') throw new Error('fence exploded')
        return 401
      },
    }

function makeCtx(overrides = {}) {
  const disposers = []
  const services = () => ({
    webServer, connection, storageDomain, agents: { get: (id) => agents.get(id) },
    sessions: unloadSupported ? sessionStore : strippedStore,
    sessionPersistence: persistence, workspaceRegistry: registry, schedule, ...overrides,
  })
  return {
    get: (key) => services()[key],
    waterfall, parallel,
    on: subscribe,
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
    dispose() { while (disposers.length) disposers.pop()() },
  }
}

const OPTIONS = { stopTimeoutMs: 400, stopPollMs: 20, removeAttempts: 5, removeRetryMs: 60, residualPurgeMs: 120, headerCacheMs: 5000 }
const mod = await import('../index.js')

/** The peer a 0.3 webserver hands to an admitted handler. */
let handlerPeer = IS_03 ? { principal: { kind: 'owner' } } : undefined
function call(method, url, body, { contentType = 'application/json' } = {}) {
  return new Promise((resolve) => {
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const req = {
      method, url,
      headers: contentType ? { 'content-type': contentType } : {},
      async *[Symbol.asyncIterator]() { for (const c of chunks) yield c },
    }
    const res = {
      statusCode: 0, headers: {},
      setHeader(k, v) { this.headers[k] = v },
      end(text) { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }) },
    }
    Promise.resolve(routes.get('/_dsh-session-clean')?.handler(req, res, handlerPeer)).catch((error) => resolve({ status: -1, body: { error: String(error) } }))
  })
}
const del = (sessionId, extra = {}) => call('POST', '/_dsh-session-clean/delete', { sessionId, ...extra })

const checks = []
const check = (label, ok, detail) => {
  checks.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined || ok ? '' : `  (${detail})`}`)
}

/* ------------------------------------------------------------------------ *
 * 5. route disposer
 * ------------------------------------------------------------------------ */
{
  const first = makeCtx()
  mod.apply(first, OPTIONS)
  check('[5] apply registers the prefix route', routes.has('/_dsh-session-clean'))
  let threw = false
  try { webServer.register({ path: '/_dsh-session-clean' }) } catch { threw = true }
  check('[5] the fake server rejects duplicate paths like the real one', threw)
  first.dispose()
  check('[5] disposing the plugin context removes the route', !routes.has('/_dsh-session-clean'))
  let reapplied = true
  try { mod.apply(makeCtx(), OPTIONS) } catch { reapplied = false }
  check('[5] re-applying after dispose does not throw', reapplied && routes.has('/_dsh-session-clean'))
  await sleep(50) // startup prune of the empty registry
}

/* A host without ctx.effect (upstream 1.6.4): the registration's disposer goes
   back to the loader as apply()'s return value, so a bare register() can never
   squat on the prefix table and fail the next update with "duplicate route". */
{
  routes.clear()
  const legacy = makeCtx()
  delete legacy.effect
  const disposer = mod.apply(legacy, OPTIONS)
  check('[5] without ctx.effect, apply() hands the route disposer back to the loader', typeof disposer === 'function' && routes.has('/_dsh-session-clean'))
  if (typeof disposer === 'function') disposer()
  check('[5] the loader calling it removes the route', !routes.has('/_dsh-session-clean'))
  let reapplied = true
  try { mod.apply(makeCtx(), OPTIONS) } catch { reapplied = false }
  check('[5] re-applying after that does not hit "duplicate route"', reapplied && routes.has('/_dsh-session-clean'))
  routes.clear()
  check('[5] with ctx.effect the disposer stays with the context (apply returns nothing)', mod.apply(makeCtx(), OPTIONS) === undefined)
  await sleep(50) // startup prune of the empty registry
}

/* ------------------------------------------------------------------------ *
 * 10. trust + wire hygiene
 * ------------------------------------------------------------------------ */
{
  const id = top()
  // The fence only decides when the host hands over no admitted peer (0.2.x).
  const savedPeer = handlerPeer
  handlerPeer = undefined
  trust = 'reject'
  check('[10] a rejecting fence answers its status', (await call('GET', `/_dsh-session-clean/status?sessionId=${id}`)).status === 401)
  trust = 'throw'
  check('[10] a throwing fence fails CLOSED with 403', (await call('GET', `/_dsh-session-clean/status?sessionId=${id}`)).status === 403)
  trust = 'ok'
  const noFence = makeCtx({ connection: {} })
  routes.clear()
  mod.apply(noFence, OPTIONS)
  check('[10] a connection without a fence API fails CLOSED', (await call('GET', `/_dsh-session-clean/status?sessionId=${id}`)).status === 403)
  noFence.dispose()
  mod.apply(makeCtx(), OPTIONS)
  handlerPeer = savedPeer
  check('[10] POST without application/json → 415', (await call('POST', '/_dsh-session-clean/delete', { sessionId: id }, { contentType: 'text/plain' })).status === 415)
  check('[10] POST with a non-object JSON body → 400', (await call('POST', '/_dsh-session-clean/delete', '[1]')).status === 400)
  // Ids are not required to look like `session-<uuid>`: DSH stores whatever
  // explicit id a caller passed (e.g. connector sessions named `od-<uuid>`),
  // so only PATH SAFETY is enforced.
  check('[10] a bare uuid is accepted (subagent ids are safe ids)', (await del(bare())).status === 200)
  check('[10] a custom-prefix id is accepted', (await del('od-' + bare())).status === 200)
  for (const bad of ['rm -rf /', '../evil', 'a/b', 'a\\b', '.', '..', '', 'x'.repeat(201), 'has space', 'null\u0000byte']) {
    const rejected = (await del(bad)).status === 400
    if (!rejected) check(`[10] unsafe id rejected: ${JSON.stringify(bad.slice(0, 20))}`, false, 'status != 400')
  }
  check('[10] unsafe ids (separators, dot segments, over-long, spaces, NUL) are rejected', true)
  check('[4] GET precheck is gone (405)', (await call('GET', `/_dsh-session-clean/precheck?sessionIds=${id}`)).status === 405)
}

/* ------------------------------------------------------------------------ *
 * 2 + 1. subtree status and the busy gate
 * ------------------------------------------------------------------------ */
const A = addSession(top(), { live: true })
const A_CHILD = addSession(bare(), { parentSession: A, origin: 'subagent', isSeeded: true, live: true })
const A_GRAND = addSession(bare(), { parentSession: A_CHILD, origin: 'subagent' })
const A_FRESH = addSession(bare(), { parentSession: A, origin: 'subagent', workspace: false })
const A_FORK = addSession(top(), { parentSession: A, isSeeded: true })
const UNRELATED = addSession(top())
{
  const st = await call('GET', `/_dsh-session-clean/status?sessionId=${A}`)
  check('[2] status counts 3 subagent descendants (nested + seeded)', st.body?.subagents === 3, JSON.stringify(st.body))
  check('[2] status counts 1 kept fork', st.body?.forks === 1)
  check('[1] idle subtree reports busy=false', st.body?.busy === false)

  const agent = runningAgent(A)
  const busy = await del(A)
  check('[1] agent.status=running → 409 even though getSnapshot says idle', busy.status === 409 && busy.body?.active?.[0]?.activity?.[0]?.kind === 'turn', JSON.stringify(busy.body))
  agent.status = 'idle'

  const job = runningJob(A_GRAND)
  const jobBusy = await del(A)
  check('[1] a job owned by a grandchild blocks the root (409)', jobBusy.status === 409 && jobBusy.body.active.some((entry) => entry.sessionId === A_GRAND && entry.activity[0].kind === 'job'))
  job.status = 'done'

  const child = runningAgent(A_CHILD)
  const childBusy = await call('GET', `/_dsh-session-clean/status?sessionId=${A}`)
  check('[1] a running subagent shows up on the root status', childBusy.body?.busy === true && childBusy.body.active.some((entry) => entry.activity.some((a) => a.kind === 'subagent')))
  child.status = 'idle'
  check('[1] refused deletes archived nothing and deleted nothing', registry.archivedSessionIds.length === 0 && intactOnDisk(A) && intactOnDisk(A_GRAND))
}

/* ------------------------------------------------------------------------ *
 * 2 + 3 + 7. full delete of an idle subtree
 * ------------------------------------------------------------------------ */
{
  wsRecord('ws-2').sessionIds.push(A_GRAND) // a stray second accounting
  registry.state.pinnedSessionIds = [A, UNRELATED]
  calls.length = 0
  const res = await del(A)
  const body = res.body
  check('[2] delete succeeds', res.status === 200 && body?.ok === true, JSON.stringify(body))
  check('[2] every subtree member is reported deleted', [A, A_CHILD, A_GRAND, A_FRESH].every((id) => body.deleted.includes(id)) && body.deleted.length === 4)
  check('[2] root + subagent dirs, projcache (domain+file), spill all gone', [A, A_CHILD, A_GRAND, A_FRESH].every(goneOnDisk))
  check('[2] the user fork survives and is counted', intactOnDisk(A_FORK) && body.forksKept === 1)
  check('[2] unrelated session untouched', intactOnDisk(UNRELATED))
  check('[3] archive went through registry.archiveSession for every member', [A, A_CHILD, A_GRAND, A_FRESH].every((id) => calls.includes(`archive:${id}:false`)))
  check('[3] membership removed via entity.detachSession', calls.includes(`detachSession:ws-1:${A}`) && calls.includes(`detachSession:ws-1:${A_CHILD}`) && calls.includes(`detachSession:ws-2:${A_GRAND}`))
  check('[3] no workspace account still names a member', registry.list().every((entity) => entity.record.sessionIds.every((id) => ![A, A_CHILD, A_GRAND, A_FRESH].includes(id))))
  check('[3] pin dropped (by archive) and archive marker cleared again', !registry.pinnedSessionIds.includes(A) && registry.pinnedSessionIds.includes(UNRELATED) && registry.archivedSessionIds.length === 0)
  check('[3] ZERO direct writes to the workspace storage domain', directWrites.length === 0, JSON.stringify(directWrites))
  await registry.pinSession(UNRELATED) // an official op after us must not resurrect anything
  check('[3] a later official registry write keeps the deleted ids gone', !registry.archivedSessionIds.includes(A) && !registry.pinnedSessionIds.includes(A))
  const flushChild = calls.indexOf(`flush:${A_CHILD}`)
  const detachChild = calls.indexOf(`detach:${A_CHILD}`)
  const detachRoot = calls.indexOf(`detach:${A}`)
  check('[7] resident members flushed before detach', flushChild >= 0 && flushChild < detachChild && calls.indexOf(`flush:${A}`) < detachRoot)
  check('[7] detach runs leaf first', detachChild >= 0 && detachChild < detachRoot)
  check('[7] response reports the unloaded members, hidden=false', body.unloaded.includes(A) && body.unloaded.includes(A_CHILD) && body.hidden === false && body.live === false)
  check('response shape', ['ok', 'deleted', 'removedPaths', 'workspaces', 'unloaded', 'hidden', 'forksKept', 'errors'].every((key) => key in body) && body.errors.length === 0)
  check('[2] foreign dsh-spill-* roots are never swept', existsSync(join(FAKE_TMP, 'dsh-spill-abc123')))
}

/* ------------------------------------------------------------------------ *
 * 6 + 1. stop-and-delete with turn, subagent, job and reminders
 * ------------------------------------------------------------------------ */
{
  const B = addSession(top(), { live: true })
  const B_CHILD = addSession(bare(), { parentSession: B, origin: 'subagent', live: true })
  registry.state.pinnedSessionIds = [B, ...registry.state.pinnedSessionIds]
  runningAgent(B)
  runningAgent(B_CHILD)
  const job = runningJob(B)
  const active = addTask(B, 'active')
  const ended = addTask(B, LEFTOVER_STATUS)
  const foreign = addTask(UNRELATED, 'active')
  const refused = await del(B)
  check('[6] an active reminder alone is activity: plain delete refused', refused.status === 409 && refused.body.active.some((entry) => entry.activity.some((a) => a.kind === 'schedule')))
  check('[6] refusal leaves pin and data intact', registry.pinnedSessionIds.includes(B) && intactOnDisk(B))
  const res = await del(B, { stopActivity: true })
  check('[1] stopActivity=true stops and deletes', res.status === 200 && res.body.ok === true, JSON.stringify(res.body))
  check('[1] turn, subagent and job were stopped first', agents.get(B).status === 'idle' && agents.get(B_CHILD).status === 'idle' && job.status === 'killed')
  check('[6] the active reminder is gone (archive stop)', !tasks.has(active))
  const removalCall = SCHEDULE_CONTRACT === '0.2.2' ? `schedule.edit:${ended}` : `schedule.delete:${ended}`
  check(`[6] the leftover reminder is gone (${removalCall})`, !tasks.has(ended) && calls.includes(removalCall))
  check('[6] another session’s reminder survives', tasks.has(foreign))
  check('[6] subtree data gone, pin gone, not archived', goneOnDisk(B) && goneOnDisk(B_CHILD) && !registry.pinnedSessionIds.includes(B) && !registry.archivedSessionIds.includes(B))
  tasks.delete(foreign)
}

/* ------------------------------------------------------------------------ *
 * stop timeout → rollback
 * ------------------------------------------------------------------------ */
{
  const T = addSession(top())
  registry.state.pinnedSessionIds = [T, ...registry.state.pinnedSessionIds]
  runningJob(T, { stoppable: false })
  const res = await del(T, { stopActivity: true })
  check('[1] work that never stops → 409 stop-timeout', res.status === 409 && res.body.code === 'stop-timeout', JSON.stringify(res.body))
  check('[1] timeout rolls back: unarchived, pin restored, data intact', !registry.archivedSessionIds.includes(T) && registry.pinnedSessionIds.includes(T) && intactOnDisk(T))
  jobs.delete(T)
}

/* ------------------------------------------------------------------------ *
 * race: activity appears between the gate and the archive
 * ------------------------------------------------------------------------ */
{
  const R = addSession(top())
  const original = registry.archiveSession.bind(registry)
  registry.archiveSession = (id, options) => { runningAgent(R); return original(id, options) }
  const res = await del(R)
  registry.archiveSession = original
  check('[1] archive-time activity (WorkspaceActiveSessionError) → 409, nothing deleted', res.status === 409 && intactOnDisk(R) && !registry.archivedSessionIds.includes(R), JSON.stringify(res.body))
  agents.get(R).status = 'idle'
}

/* The activity probe must not read a malformed result as idle. */
{
  const R = addSession(top())
  const ctx = makeCtx()
  ctx.waterfall = async () => null
  routes.clear()
  mod.apply(ctx, OPTIONS)
  const res = await del(R)
  check('[1] malformed activity report refuses deletion', res.status === 409 && res.body.active?.[0]?.activity?.[0]?.kind === 'unknown' && intactOnDisk(R))
  ctx.dispose()
  mod.apply(makeCtx(), OPTIONS)
  await del(R)
}

/* ------------------------------------------------------------------------ *
 * 11. degraded unload: stays archived (hidden) through the registry
 * ------------------------------------------------------------------------ */
{
  unloadSupported = false
  const D = addSession(top(), { live: true })
  directWrites.length = 0
  const res = await del(D)
  check('[11] degraded delete answers hidden=true, unloaded=[]', res.status === 200 && res.body.hidden === true && res.body.unloaded.length === 0 && res.body.live === true, JSON.stringify(res.body))
  check('[11] it stays archived via registry.archiveSession (no direct writes)', registry.archivedSessionIds.includes(D) && directWrites.length === 0)
  check('[11] payload still erased', goneOnDisk(D))
  projcache.set(D, {}) // a pending write-behind rewrites the record once
  await sleep(OPTIONS.residualPurgeMs + 80)
  check('[11] residual purge deletes the rewritten cache record', !projcache.has(D))
  unloadSupported = true
  resident.delete(D)
}

/* ------------------------------------------------------------------------ *
 * 7. bounded removal retry
 * ------------------------------------------------------------------------ */
if (typeof process.getuid === 'function' && process.getuid() === 0) {
  console.log('SKIP  [7] removal retry (running as root ignores permissions)')
} else {
  const W = addSession(top())
  const project = join(ROOT, projectKey(WORK))
  chmodSync(project, 0o555) // EACCES on the first attempts…
  setTimeout(() => chmodSync(project, 0o755), 150) // …until the "handle" goes away
  const res = await del(W)
  chmodSync(project, 0o755)
  check('[7] a transiently undeletable dir is removed after retries', res.status === 200 && res.body.ok === true && !existsSync(dirOf(W)), JSON.stringify(res.body?.errors))
}

/* ------------------------------------------------------------------------ *
 * the header snapshot must not hide a subtree that appeared a moment ago
 * ------------------------------------------------------------------------ */
{
  const S1 = top()
  const S1_CHILD = bare()
  // Both appear WITHOUT a session/created event and after the snapshot is warm:
  // the only way to see them is the freshness rule for an id the cache lacks.
  const first = await call('GET', `/_dsh-session-clean/status?sessionId=${top()}`) // warms the cache with neither
  addSilentSession(S1)
  addSilentSession(S1_CHILD, { parentSession: S1, origin: 'subagent' })
  const before = listCalls
  const st = await call('GET', `/_dsh-session-clean/status?sessionId=${S1}`)
  check('freshness: an unknown id re-lists, so its whole subtree is seen', first.status === 200 && listCalls === before + 1 && st.body.subagents === 1, `subagents=${st.body.subagents}`)
  const res = await del(S1)
  check('freshness: and it is deleted with its parent', res.body.deleted.length === 2 && goneOnDisk(S1_CHILD), JSON.stringify(res.body.deleted))
}

/* ------------------------------------------------------------------------ *
 * non-standard session ids (regression: `od-<uuid>` connector sessions)
 * ------------------------------------------------------------------------ */
{
  const O = 'od-' + bare()
  const O_CHILD = bare()
  addSession(O, { live: true })
  addSession(O_CHILD, { parentSession: O, origin: 'subagent' })
  emit('session/created', { id: O }) // keep the snapshot warm-correct
  const st = await call('GET', `/_dsh-session-clean/status?sessionId=${O}`)
  check('custom-id session: status counts its subagent child', st.status === 200 && st.body.subagents === 1, JSON.stringify(st.body))
  const res = await del(O)
  check('custom-id session: delete succeeds with its subtree', res.status === 200 && res.body.ok === true && res.body.deleted.length === 2, JSON.stringify(res.body))
  check('custom-id session: payload + cache gone', goneOnDisk(O) && goneOnDisk(O_CHILD) && !wsRecord().sessionIds.includes(O))
  const pre = await call('POST', '/_dsh-session-clean/precheck', { sessionIds: ['od-' + bare(), top()] })
  check('custom-id session: pre-flight accepts mixed id shapes', pre.status === 200 && pre.body.ok === true)
}

/* ------------------------------------------------------------------------ *
 * degraded header index: sessionPersistence.list() rejects (one corrupt log)
 * ------------------------------------------------------------------------ */
{
  const P = `od-${bare()}`
  const P_CHILD = bare()
  // Real on-disk artefacts: the fallback parses the first (header) frame.
  const write = (id, header) => {
    mkdirSync(dirOf(id), { recursive: true })
    writeFileSync(join(dirOf(id), 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(JSON.stringify({ type: 'session', version: 4, ...header }) + '\n')))
  }
  write(P, { id: P, cwd: WORK, createdAt: Date.now(), isSeeded: false })
  write(P_CHILD, { id: P_CHILD, cwd: WORK, createdAt: Date.now(), parentSession: P, origin: 'subagent', delegationDepth: 1, isSeeded: true })
  persistence.failure = 'corrupt session log "/x/y/session.v4.jsonl.zstd"'
  registry.knownIds.add(P); registry.knownIds.add(P_CHILD)
  const st = await call('GET', `/_dsh-session-clean/status?sessionId=${P}`)
  check('degraded index: status still answers and finds the subagent subtree', st.status === 200 && st.body.subagents === 1, JSON.stringify(st.body))
  const res = await del(P)
  check('degraded index: delete still works through the scan fallback', res.status === 200 && res.body.ok === true && res.body.deleted.length === 2, JSON.stringify(res.body))
  check('degraded index: both session dirs removed', !existsSync(dirOf(P)) && !existsSync(dirOf(P_CHILD)))
  // A readable cold log not known to the registry can still be removed.
  const Q = `od-${bare()}`
  write(Q, { id: Q, cwd: WORK, createdAt: Date.now(), isSeeded: false })
  const res2 = await del(Q)
  check('degraded index: unknown-to-registry session still deletes and reports archiveSkipped',
    res2.status === 200 && res2.body.deleted.includes(Q) && res2.body.archiveSkipped?.length === 1,
    JSON.stringify(res2.body))

  const C = top()
  const C_CHILD = bare()
  write(C, { id: C, cwd: WORK, createdAt: Date.now(), isSeeded: false })
  write(C_CHILD, { id: C_CHILD, cwd: WORK, createdAt: Date.now(), isSeeded: false, origin: 'subagent', parentSession: C })
  registry.knownIds.add(C); registry.knownIds.add(C_CHILD)
  registry.state.pinnedSessionIds = [C, ...registry.state.pinnedSessionIds]
  const originalArchive = registry.archiveSession
  try {
    // Start work after the plugin's own check but before the registry checks the child.
    registry.archiveSession = function (id, options) {
      if (id === C_CHILD) throw new ActiveError(id, [{ kind: 'job' }])
      return originalArchive.call(this, id, options)
    }
    const late = await del(C)
    check('degraded index: archive-time activity is refused and rolls back already-archived members',
      late.status === 409 && late.body.active?.[0]?.sessionId === C_CHILD && existsSync(dirOf(C)) && existsSync(dirOf(C_CHILD)) && !registry.archivedSessionIds.includes(C) && registry.pinnedSessionIds.includes(C), JSON.stringify(late.body))
    registry.archiveSession = function (id, options) {
      if (id === C_CHILD) throw new Error('registry write failed')
      return originalArchive.call(this, id, options)
    }
    const writeFailure = await del(C)
    check('degraded index: a failed registry write is not treated like a lookup miss',
      writeFailure.status === 500 && existsSync(dirOf(C)) && existsSync(dirOf(C_CHILD)) && !registry.archivedSessionIds.includes(C), JSON.stringify(writeFailure.body))
    registry.archiveSession = function (id) { throw new Error(persistence.failure) }
    const lookupFailure = await del(C)
    check('degraded index: the same listing failure in the registry can still be recovered for cold logs',
      lookupFailure.status === 200 && lookupFailure.body.archiveSkipped?.length === 2 && !existsSync(dirOf(C_CHILD)), JSON.stringify(lookupFailure.body))
  } finally {
    registry.archiveSession = originalArchive
  }
  persistence.failure = null
  const ok = await call('GET', `/_dsh-session-clean/status?sessionId=${top()}`)
  check('degraded index: recovers once the backend listing works again', ok.status === 200)
}

/* ------------------------------------------------------------------------ *
 * ghost entry: registry markers without any stored session
 * ------------------------------------------------------------------------ */
{
  const G = top()
  registry.state = { ...registry.state, archivedSessionIds: [...registry.state.archivedSessionIds, G], pinnedSessionIds: [G, ...registry.state.pinnedSessionIds] }
  wsRecord().sessionIds.push(G)
  const res = await del(G)
  check('ghost id: markers and accounting cleared through the registry', res.status === 200 && !registry.archivedSessionIds.includes(G) && !registry.pinnedSessionIds.includes(G) && !wsRecord().sessionIds.includes(G), JSON.stringify(res.body))
}

/* ------------------------------------------------------------------------ *
 * 4. bulk pre-flight
 * ------------------------------------------------------------------------ */
{
  const many = Array.from({ length: 600 }, top)
  const BUSY = addSession(top())
  runningAgent(BUSY)
  const okRes = await call('POST', '/_dsh-session-clean/precheck', { sessionIds: many })
  check('[4] 600 ids pre-flight fine (old cap was 200)', okRes.status === 200 && okRes.body.ok === true && okRes.body.total === 600, `status=${okRes.status}`)
  const busyRes = await call('POST', '/_dsh-session-clean/precheck', { sessionIds: [...many.slice(0, 5), BUSY] })
  check('[4] a busy member flips ok=false and is reported with its activity', busyRes.body.ok === false && busyRes.body.busy.length === 1 && busyRes.body.busy[0].active[0].activity[0].kind === 'turn')
  for (let i = 0; i < 3000; i += 1) headers.set(`h-${i}`, { id: `h-${i}`, cwd: WORK, parentSession: i % 3 === 0 ? `h-${i - 1}` : undefined, origin: i % 3 === 0 ? 'subagent' : undefined })
  const started = Date.now()
  const full = await call('POST', '/_dsh-session-clean/precheck', { sessionIds: Array.from({ length: 5000 }, top) })
  const elapsed = Date.now() - started
  for (let i = 0; i < 3000; i += 1) headers.delete(`h-${i}`)
  check('[4] 5000 ids over 3000 headers pre-flight in bounded time', full.status === 200 && full.body.total === 5000 && elapsed < 5000, `${elapsed}ms status=${full.status}`)
  check('[4] 5001 ids → 413', (await call('POST', '/_dsh-session-clean/precheck', { sessionIds: Array.from({ length: 5001 }, top) })).status === 413)
  check('[4] empty → 400', (await call('POST', '/_dsh-session-clean/precheck', { sessionIds: [] })).status === 400)
  check('[4] unsafe member (path traversal) → 400', (await call('POST', '/_dsh-session-clean/precheck', { sessionIds: ['../x'] })).status === 400)
  check('[4] a short custom id is a valid member', (await call('POST', '/_dsh-session-clean/precheck', { sessionIds: ['x'] })).status === 200)
  agents.get(BUSY).status = 'idle'
}

/* ------------------------------------------------------------------------ *
 * 9. startup prune, guarded, through the registry
 * ------------------------------------------------------------------------ */
{
  const GONE = top()
  const GONE_PIN = top()
  registry.state = { ...registry.state, archivedSessionIds: [GONE, UNRELATED], pinnedSessionIds: [GONE_PIN, UNRELATED] }
  persistence.emptyListing = true
  routes.clear()
  mod.apply(makeCtx(), OPTIONS)
  await sleep(60)
  check('[9] empty persistence listing → prune does nothing', registry.archivedSessionIds.includes(GONE) && registry.pinnedSessionIds.includes(GONE_PIN))
  persistence.emptyListing = false
  persistence.root = join(FAKE_HOME, 'nowhere')
  routes.clear()
  mod.apply(makeCtx(), OPTIONS)
  await sleep(60)
  check('[9] missing persistence root → prune does nothing', registry.archivedSessionIds.includes(GONE))
  persistence.root = ROOT
  routes.clear()
  calls.length = 0
  directWrites.length = 0
  mod.apply(makeCtx(), OPTIONS)
  await sleep(60)
  check('[9] dangling markers dropped via unarchive/unpin, live ones kept',
    !registry.archivedSessionIds.includes(GONE) && !registry.pinnedSessionIds.includes(GONE_PIN) &&
    registry.archivedSessionIds.includes(UNRELATED) && registry.pinnedSessionIds.includes(UNRELATED) &&
    calls.includes(`unarchive:${GONE}`) && calls.includes(`unpin:${GONE_PIN}`) && directWrites.length === 0)
  // root from the backend: a session under a non-default root is found
  const altRoot = join(FAKE_HOME, 'alt-sessions')
  const X = top()
  const altDir = join(altRoot, projectKey(WORK), X)
  mkdirSync(altDir, { recursive: true })
  writeFileSync(join(altDir, 'session.v4.jsonl.zstd'), 'x')
  headers.set(X, { id: X, cwd: WORK, isSeeded: false })
  persistence.root = altRoot
  const res = await del(X)
  check('[9] the session dir is resolved from the backend root, not ~/.dsh/sessions', res.status === 200 && !existsSync(altDir), JSON.stringify(res.body))
  persistence.root = ROOT
}

/* ------------------------------------------------------------------------ *
 * 13 + 14. side conversations and auto-resume markers
 * ------------------------------------------------------------------------ */
{
  const S = addSession(top(), { live: true })
  const S_SUB = addSession(bare(), { parentSession: S, origin: 'subagent' })
  // A side conversation names its source as parentSession and is not a sidebar row.
  const S_SIDE = addSession(top(), { parentSession: S, origin: 'side', isSeeded: true })
  const S_SIDE_SUB = addSession(bare(), { parentSession: S_SIDE, origin: 'subagent' })
  const S_FORK = addSession(top(), { parentSession: S, isSeeded: true })
  const S_REWIND = addSession(top(), { parentSession: S, origin: 'rewind', isSeeded: true })
  emit('session/created', { id: S })
  autoResume.set(S, { title: 'SECRET-TITLE' })
  autoResume.set(S_SIDE, {})
  autoResume.set(UNRELATED, {})
  const st = await call('GET', `/_dsh-session-clean/status?sessionId=${S}`)
  check('[13] status: 2 subagents (one under the side conversation), 1 side conversation, 2 kept forks (plain + rewind)',
    st.status === 200 && st.body.subagents === 2 && st.body.sides === 1 && st.body.forks === 2, JSON.stringify(st.body))
  const pre = await call('POST', '/_dsh-session-clean/precheck', { sessionIds: [S] })
  check('[13] pre-flight reports the side conversation separately', pre.status === 200 && pre.body.sessions?.[0]?.sides === 1 && pre.body.sessions[0].subagents === 2, JSON.stringify(pre.body))
  calls.length = 0
  const res = await del(S)
  check('[13] delete succeeds', res.status === 200 && res.body.ok === true, JSON.stringify(res.body))
  check('[13] the side conversation and its subagent go with the source', [S, S_SUB, S_SIDE, S_SIDE_SUB].every((id) => res.body.deleted.includes(id) && goneOnDisk(id)) && res.body.sides === 1)
  check('[13] the plain fork and the rewind child are kept and counted', intactOnDisk(S_FORK) && intactOnDisk(S_REWIND) && res.body.forksKept === 2 && !res.body.deleted.includes(S_FORK) && !res.body.deleted.includes(S_REWIND))
  check('[14] auto-resume markers of members are dropped through the domain', !autoResume.has(S) && !autoResume.has(S_SIDE) && res.body.autoResume?.length === 2 && calls.includes(`autoResume.delete:${S}`))
  check('[14] another session’s auto-resume marker is kept, and members without one are not touched', autoResume.has(UNRELATED) && !calls.includes(`autoResume.delete:${S_SUB}`))
  autoResume.delete(UNRELATED)
}

/* ------------------------------------------------------------------------ *
 * 15. 0.3.0-rc.1 surfaces: route auth, owner-only principal, archive events
 * ------------------------------------------------------------------------ */
if (IS_03) {
  check('[15] the route declares auth: required', routes.get('/_dsh-session-clean')?.auth === 'required')
  const V = addSession(top())
  handlerPeer = { principal: { kind: 'share-viewer', shareId: 's' } }
  const viewer = await del(V)
  check('[15] a non-owner peer handed to the handler is refused (403) and nothing is deleted', viewer.status === 403 && intactOnDisk(V), JSON.stringify(viewer.body))
  handlerPeer = { principal: { kind: 'owner' } }
  // Regression (fixed in 1.7.4): re-admitting a webserver-admitted request made every
  // call fail with 「无法完成连接信任检查」, because the real `admit` throws
  // `... without inject` when read through the plugin's context.
  trust = 'throw-inject'
  admitCalls = 0
  const admittedOwner = await call('GET', `/_dsh-session-clean/status?sessionId=${V}`)
  check('[15] an owner peer handed over by the webserver is trusted without re-admission', admittedOwner.status === 200 && admitCalls === 0, JSON.stringify(admittedOwner.body))
  trust = 'ok'
  handlerPeer = undefined
  admittedKind = 'share-viewer'
  const admitted = await del(V)
  check('[15] without a handler peer, a non-owner peer from connection.admit is refused (403)', admitted.status === 403 && intactOnDisk(V))
  admittedKind = 'owner'
  check('[15] without a handler peer the connection fence still decides', (await call('GET', `/_dsh-session-clean/status?sessionId=${V}`)).status === 200)
  handlerPeer = { principal: { kind: 'owner' } }
  calls.length = 0
  const res = await del(V)
  check('[15] owner deletes; archive follow-up and unarchiving admission are dispatched', res.status === 200 && res.body.ok === true && goneOnDisk(V) &&
    calls.includes(`archived-followup:${V}`) && calls.includes(`unarchiving:${V}`) && !registry.archivedSessionIds.includes(V), JSON.stringify(res.body))
  check('[15] the session dir came from the listing location (no backend locate)', typeof persistence.locate === 'undefined' && res.body.removedPaths.includes(dirOf(V)))
  const L = addSession(top(), { live: true })
  calls.length = 0
  const live = await del(L)
  check('[15] a resident session unloads through the 0.3 live entry', live.status === 200 && live.body.unloaded.includes(L) && !resident.has(L) && calls.includes(`detach:${L}`), JSON.stringify(live.body))
}

/* ------------------------------------------------------------------------ *
 * 16. a backend that still stores the session is never reported as deleted
 *     (the opt-in SQLite store has no per-session directory and no `root`)
 * ------------------------------------------------------------------------ */
{
  const Z = addSession(top())
  const saved = { root: persistence.root, stat: persistence.stat }
  delete persistence.root
  persistence.stat = async (id) => (id === Z ? { header: headers.get(Z), revision: 'r' } : undefined)
  const res = await del(Z)
  Object.assign(persistence, saved)
  if (saved.stat === undefined) delete persistence.stat
  check('[16] a member the backend still stores is a failure, not "deleted"',
    res.status === 200 && res.body.ok === false && !res.body.deleted.includes(Z) && res.body.errors.some((e) => e.sessionId === Z && e.step === 'still-stored'), JSON.stringify(res.body))
  check('[16] it stays archived (hidden), so the sidebar does not show a half-deleted row', registry.archivedSessionIds.includes(Z), JSON.stringify({ archived: registry.archivedSessionIds, body: res.body }))
  await registry.unarchiveSession(Z)
}

/* ------------------------------------------------------------------------ *
 * 17. 0.3 worktree reclamation: the delete must not wait for it, nor cancel it
 *
 * Mirrors `dsh-experimental-worktree`: archiving a Session that created a
 * checkout starts a reclamation that scans every Session (tens of seconds on
 * a real history); its `workspace/session-unarchiving` listener cancels the
 * attempt and awaits it inside the registry queue. Regression: unarchiving
 * in the request kept the dialog on 「正在删除…」 for the whole scan and left
 * the checkout behind.
 * ------------------------------------------------------------------------ */
if (IS_03) {
  const owners = new Set()
  const attempts = new Map()
  let revisions = 0
  let releaseScan
  const scanGate = new Promise((resolve) => { releaseScan = resolve })
  on('workspace/session-archived', ({ sessionId }) => {
    if (!owners.has(sessionId)) return
    const attempt = { revision: ++revisions, status: 'scheduled', cancelled: false }
    attempt.done = scanGate.then(() => {
      attempt.status = attempt.cancelled ? 'retained' : 'removed'
      calls.push(`worktree-${attempt.status}:${sessionId}`)
    })
    attempts.set(sessionId, attempt)
  })
  on('workspace/session-unarchiving', async ({ sessionId }) => {
    const attempt = attempts.get(sessionId)
    if (attempt === undefined) return
    attempt.cancelled = true
    await attempt.done
    attempts.delete(sessionId)
  })
  const worktrees = {
    async cleanupOf(sessionId, revision) {
      const attempt = attempts.get(sessionId)
      if (attempt === undefined || (revision !== null && revision !== attempt.revision)) return null
      if (revision !== null) await attempt.done
      return attempts.get(sessionId) === attempt ? { revision: attempt.revision, status: attempt.status } : null
    },
  }
  routes.clear()
  mod.apply(makeCtx({ worktrees }), OPTIONS)
  await sleep(50) // startup prune (its listing must not race the sessions below)

  const W = addSession(top(), { live: true })
  const W_CHILD = addSession(bare(), { parentSession: W, origin: 'subagent' })
  owners.add(W)
  emit('session/created', { id: W })
  calls.length = 0
  const timedOut = Symbol('timeout')
  const res = await Promise.race([del(W), sleep(1500).then(() => timedOut)])
  check('[17] delete answers while the worktree reclamation is still scanning', res !== timedOut && res.status === 200 && res.body.ok === true, res === timedOut ? 'still waiting after 1.5s' : JSON.stringify(res.body))
  if (res !== timedOut) {
    check('[17] the member is reported as deleted and its pending reclamation is named', res.body.deleted.includes(W) && res.body.deleted.includes(W_CHILD) && goneOnDisk(W) && res.body.worktreeCleanup?.length === 1 && res.body.worktreeCleanup[0] === W, JSON.stringify(res.body))
    check('[17] a member without a reclamation is unarchived at once', !registry.archivedSessionIds.includes(W_CHILD))
  }
  check('[17] the reclamation was not cancelled by the delete', attempts.get(W)?.cancelled === false && !calls.includes(`unarchive:${W}`))
  check('[17] the reclaiming member stays archived (hidden) meanwhile', registry.archivedSessionIds.includes(W))

  // The registry queue is not held: another delete goes through meanwhile.
  const OTHER = addSession(top())
  const other = await Promise.race([del(OTHER), sleep(1500).then(() => timedOut)])
  check('[17] another delete is not blocked behind the running reclamation', other !== timedOut && other.status === 200 && other.body.ok === true && !registry.archivedSessionIds.includes(OTHER), other === timedOut ? 'blocked' : JSON.stringify(other.body))

  releaseScan()
  await sleep(60)
  check('[17] once the reclamation settles (checkout removed), the member is unarchived',
    calls.includes(`worktree-removed:${W}`) && !calls.includes(`worktree-retained:${W}`) && !registry.archivedSessionIds.includes(W) &&
    calls.indexOf(`worktree-removed:${W}`) < calls.indexOf(`unarchive:${W}`), JSON.stringify({ calls: calls.filter((c) => c.includes(W)), archived: registry.archivedSessionIds }))
  await sleep(30)
  check('[17] the deferred unarchive is logged with the cleanup outcome', readFileSync(LOG, 'utf8').includes(`deferred unarchive ${W}: worktree cleanup removed`))
  routes.clear()
  mod.apply(makeCtx(), OPTIONS)
  await sleep(30)
}

/* ------------------------------------------------------------------------ *
 * 12. log: async, rotated, no titles
 * ------------------------------------------------------------------------ */
{
  await sleep(50)
  const text = readFileSync(LOG, 'utf8')
  check('[12] the log never carries workspace, reminder or session titles', !text.includes('SECRET-WORKSPACE-TITLE') && !text.includes('SECRET-REMINDER-TITLE') && !text.includes('SECRET-TITLE'))
  writeFileSync(LOG, 'x'.repeat(1024 * 1024 + 10))
  await call('GET', `/_dsh-session-clean/status?sessionId=${UNRELATED}`)
  await del(top())
  await sleep(80)
  check('[12] past 1 MiB the log rotates to .1', existsSync(`${LOG}.1`) && statSync(LOG).size < 64 * 1024)
}

rmSync(FAKE_HOME, { recursive: true, force: true })
const failed = checks.filter((c) => !c.ok)
console.log(`\nhost: ${checks.length - failed.length}/${checks.length} checks passed`)
process.exitCode = failed.length === 0 ? 0 : 1
