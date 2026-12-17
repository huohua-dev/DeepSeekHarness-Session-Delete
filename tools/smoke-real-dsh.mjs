// Contract + smoke test against a REAL DeepSeek Harness installation.
//
//   node tools/smoke-real-dsh.mjs [<DSH package dir>]
//
// The DSH package dir is `.../node_modules/@deepseek-ai/dsh` of an installed
// DSH (default: the macOS Desktop app; or $DSH_INSTALL_DIR). Without one the
// test prints SKIP and exits 0, so `npm test` stays portable.
//
// Two halves:
//   A. static contract — every Host service method, event, storage domain,
//      path rule, Client slot, standard prop and Client service the plugin
//      relies on is read from the installed packages (their shipped `lib`
//      classes where exported, their shipped `src` otherwise);
//   B. live smoke — the plugin's own `apply` runs inside a real cordis
//      Context next to the real `@deepseek-ai/dsh-session-store`: a resident
//      Session created through the real store is deleted over the route and
//      must leave the store with a real `session/disposed`; plugin disposal
//      must release the route. Every other Host service is a fake, and every
//      file lives under a throwaway temp dir — the real DSH home is never
//      read or written.
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const DEFAULT_DIR = '/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh/node_modules/@deepseek-ai/dsh'
const DSH_DIR = resolve(process.argv[2] ?? process.env.DSH_INSTALL_DIR ?? DEFAULT_DIR)
if (!existsSync(join(DSH_DIR, 'package.json'))) {
  console.log(`SKIP  no DSH installation at ${DSH_DIR} (pass its @deepseek-ai/dsh dir or set DSH_INSTALL_DIR)`)
  process.exit(0)
}
const SCOPE = resolve(DSH_DIR, '..')
const VERSION = JSON.parse(readFileSync(join(DSH_DIR, 'package.json'), 'utf8')).version
console.log(`real DSH: ${VERSION} (${SCOPE})`)

const checks = []
const check = (label, ok, detail) => {
  checks.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined || ok ? '' : `  (${detail})`}`)
}
const pkg = (name) => join(SCOPE, name)
const has = (name) => existsSync(join(pkg(name), 'package.json'))
const src = (name, file) => {
  const path = join(pkg(name), 'src', file)
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}
const lib = async (name) => import(pathToFileURL(join(pkg(name), 'lib', 'index.js')).href)

/* ------------------------------------------------------------------------ *
 * A. static contract (Host)
 * ------------------------------------------------------------------------ */
const { SessionStore } = await lib('dsh-session-store')
{
  const p = SessionStore.prototype
  check('host: ctx.sessions comes from @deepseek-ai/dsh-session-store (0.2.3-alpha.3 split)', typeof SessionStore === 'function')
  check('host: SessionStore keeps get / list / flush', ['get', 'list', 'flush'].every((m) => typeof p[m] === 'function'))
  check('host: SessionStore keeps the liveEntryFor / detachEntered teardown primitive', typeof p.liveEntryFor === 'function' && typeof p.detachEntered === 'function')
}
{
  const ws = await lib('dsh-workspace')
  const p = ws.WorkspaceRegistry.prototype
  check('host: workspaceRegistry archive / unarchive / pin / unpin / list', ['archiveSession', 'unarchiveSession', 'pinSession', 'unpinSession', 'list'].every((m) => typeof p[m] === 'function'))
  check('host: workspaceRegistry archived / pinned id getters', ['archivedSessionIds', 'pinnedSessionIds'].every((k) => typeof Object.getOwnPropertyDescriptor(p, k)?.get === 'function'))
  check('host: registry error names the plugin matches on', new ws.WorkspaceActiveSessionError('s', []).name === 'WorkspaceActiveSessionError' && new ws.WorkspaceUnknownSessionError('s', 'archive').name === 'WorkspaceUnknownSessionError')
  const entity = src('dsh-workspace', 'entity.ts')
  check('host: WorkspaceEntity.detachSession and filtered sessionIds', /async detachSession\(sessionId: SessionId\)/.test(entity) && /get sessionIds\(\)/.test(entity))
  const index = src('dsh-workspace', 'index.ts')
  check('host: archive admission events (session-activity waterfall, session-stop, archived, unarchiving)',
    ['workspace/session-activity', 'workspace/session-stop', 'workspace/session-archived', 'workspace/session-unarchiving'].every((e) => index.includes(`'${e}'`)))
}
{
  const { ScheduleService } = await lib('dsh-schedule')
  const p = ScheduleService.prototype
  check('host: schedule offers catalog + edit({action:"delete"}) and no delete()', typeof p.catalog === 'function' && typeof p.edit === 'function' && p.delete === undefined)
  const types = src('dsh-schedule', 'types.ts')
  check('host: schedule catalog entries name their session in target.sessionId', /readonly target: ScheduleTarget/.test(types) && /readonly kind: 'session'\s*\n\s*\/\*\*[^*]*\*\/\s*\n\s*readonly sessionId: SessionId/.test(types))
}
{
  const { DomainFacility } = await lib('dsh-storage-domain')
  check('host: storageDomain.get(name) returns an open domain', typeof DomainFacility.prototype.get === 'function')
  const spec = src('dsh-session-projection-cache', 'spec.ts')
  check("host: projection cache domain 'session_projcache', table 'sessions', per-record documents", spec.includes("name: 'session_projcache'") && /sessions:/.test(spec) && spec.includes('session_projcache/sessions/'))
  const auto = src('dsh-session-auto-resume', 'domain.ts')
  check("host: auto-resume domain 'session_auto_resume' with its 'running' marker table", !has('dsh-session-auto-resume') || (auto.includes("name: 'session_auto_resume'") && /tables: \{ running, runs \}/.test(auto)))
}
{
  const jsonl = src('dsh-session-persistence-jsonl', 'index.ts')
  const format = src('dsh-session-persistence-jsonl', 'format.ts')
  check('host: JSONL listing snapshots carry location { kind: "jsonl", path }', /location: \{ kind: 'jsonl', path: /.test(jsonl))
  check('host: JSONL root config + <root>/<projectKey(cwd)>/<encodeSegment(id)>/ layout', /root: string/.test(jsonl) && /join\(projectDir\(root, cwd\), encodeSegment\(id\)\)/.test(format) && /return `--\$\{slug\.slice\(0, 251\)\}--`/.test(format))
  check('host: JSONL ids made of [A-Za-z0-9._-] are stored verbatim (the plugin only accepts those)', /\^\[A-Za-z0-9\._-\]\$/.test(format.replace(/\\/g, '')))
  const persistence = src('dsh-session-persistence', 'index.ts')
  check('host: sessionPersistence.list() is the documented listing', /abstract list\(options\?: SessionPersistenceListOptions\)/.test(persistence))
  check('host: sessionPersistence.stat(id) answers undefined for a session that does not exist', /abstract stat\(id: SessionId, options\?: SessionPersistenceStatOptions\): Promise<SessionPersistenceSnapshot \| undefined>/.test(persistence) && /@returns the snapshot, or `undefined` when the session does not exist/.test(persistence))
  check('host: the JSONL backend keeps its root as a plain instance field', /this\.root = resolve\(config\.root\)/.test(readFileSync(join(pkg('dsh-session-persistence-jsonl'), 'lib', 'index.js'), 'utf8')))
}
{
  const cleanup = src('dsh-spill-local', 'cleanup.ts')
  check('host: spill roots dsh-spill-<6>, session dirs session-<sha256[0:12]>', cleanup.includes('/^session-[0-9a-f]{12}$/') && /dsh-spill-/.test(cleanup))
}
{
  const { WebServer } = await lib('dsh-host-webserver')
  check('host: webServer.register(route) returns its disposer', typeof WebServer.prototype.register === 'function')
  const web = src('dsh-host-webserver', 'index.ts')
  check("host: route auth defaults to 'required' and the handler receives the admitted peer", /auth \?\? 'required'/.test(web) && /responder\.handler\(req, res, admission\.peer\)/.test(web))
  const connection = src('dsh-client-connection', 'rpc-host.ts')
  check('host: connection.admit(request) → { peer } | { rejection }', /admit\(request: ConnectionTrustRequest\): PeerAdmission/.test(connection))
  check("host: shipped exact routes admit only the 'owner' principal", /peer\.principal\.kind !== 'owner'/.test(connection))
}
{
  const agent = src('dsh-agent', 'archive-admission.ts')
  check("host: agents answer the 'turn' activity family and cancel on session-stop", agent.includes("kind: 'turn'") && agent.includes("'workspace/session-stop'"))
  const child = src('dsh-subagent', 'child-agent.ts')
  check("host: subagent sessions are origin 'subagent' + parentSession", /parentSession: parentHeader\.id/.test(child) && /origin: 'subagent'/.test(child))
  const commands = src('dsh-api-session-controller', 'commands.ts')
  check("host: side conversations are origin 'side' + parentSession = source", commands.includes("origin: request.origin, parentSession: request.sessionId"))
  const controller = src('dsh-api-session-controller', 'index.ts')
  check('host: session/disposed becomes api-session/removed for the browser', /ctx\.on\('session\/disposed'[\s\S]{0,80}api-session\/removed/.test(controller))
}
{
  // The deferred unarchive (step 7 of a delete) rests on this contract: archiving starts a
  // reclamation that `workspace/session-unarchiving` cancels and awaits, and
  // `worktrees.cleanupOf(id, null | revision)` reads / awaits it.
  const archive = src('dsh-experimental-worktree', 'archive.ts')
  const service = src('dsh-experimental-worktree', 'index.ts')
  const types = src('dsh-experimental-worktree', 'types.ts')
  check("host: worktree reclamation — archived schedules, unarchiving cancels and awaits, cleanupOf(id, revision) on 'worktrees'",
    !has('dsh-experimental-worktree') || (
      /ctx\.on\('workspace\/session-archived', \(\{ sessionId \}\) => \{ this\.schedule\(sessionId\) \}\)/.test(archive) &&
      /'workspace\/session-unarchiving'[\s\S]{0,200}attempt\.cancelled = true\s*\n\s*await attempt\.done/.test(archive) &&
      /async cleanupOf\(sessionId: SessionId, revision: number \| null\): Promise<WorktreeCleanup \| null>/.test(service) &&
      /super\(ctx, 'worktrees'\)/.test(service) &&
      /readonly status: 'scheduled' \| 'retained' \| 'removed' \| 'failed'/.test(types)))
}

/* ------------------------------------------------------------------------ *
 * A. static contract (Client)
 * ------------------------------------------------------------------------ */
{
  const catalog = src('dsh-cordis-client-runner', 'client/slot-catalog.ts')
  for (const key of ['sidebar.workspaces.session.menu.item', 'sidebar.footer.action', 'shell.overlay']) {
    check(`client: slot '${key}' is in the shipped catalog`, catalog.includes(`key: '${key}'`))
  }
  const slots = src('dsh-client-ui-workspace', 'client/contract/slots.ts')
  check('client: session menu rows get sessionId + displayTitle and the menuOpenState hook', /interface SessionRowOwnerProps \{[\s\S]*sessionId: SessionId[\s\S]*displayTitle: string/.test(slots) && /menuOpenState: SlotHookFactory<'sidebar\.workspaces\.session\.menu\.item', UseMenuOpenState>/.test(slots))
  const sidebar = src('dsh-client-ui-sidebar', 'client/contract/slots.ts')
  check('client: sidebar footer actions receive `wide`', /'sidebar\.footer\.action': \{ kind: 'list'; scope: 'root'; owner: SidebarFooterActionOwnerProps \}/.test(sidebar))
  const status = src('dsh-client-ui-session-status', 'client/status.ts')
  check('client: useSessionStatus is a global standard prop over a Map of { running, pendingInteraction }', /useSessionStatus: UseSessionStatus/.test(status) && /ReadonlyMap<SessionId, SessionStatus>/.test(status) && /readonly running: boolean \| undefined/.test(status) && /readonly pendingInteraction:/.test(status))
  const uiWorkspace = src('dsh-client-ui-workspace', 'client/index.ts')
  check('client: useWorkspaces is a global standard prop', /useWorkspaces: SnapshotSelectorHook<WorkspaceSnapshot>/.test(uiWorkspace))
  const model = src('dsh-api-workspace-controller', 'client/model.ts')
  check('client: workspace snapshot = { items, archivedSessionIds, state, phase }', ['readonly items: readonly WorkspaceView[]', 'readonly archivedSessionIds', "readonly state: 'idle' | 'loading' | 'error'", 'readonly phase: WorkspaceListPhase'].every((s) => model.includes(s)))
  const service = src('dsh-api-workspace-controller', 'client/service.ts')
  check("client: ctx.get('workspaces') has delete(workspaceId) and list.getSnapshot()", /delete\(workspaceId: WorkspaceId\): Promise<void>/.test(service) && /readonly list: WorkspaceSource/.test(service) && /getSnapshot\(\): WorkspaceSnapshot/.test(service))
  const sessions = src('dsh-api-session-controller', 'client/sessions/service.ts')
  check("client: ctx.get('sessions') has refresh() and list rows { id, origin, parentId, retainedBy } in byId", /refresh\(\): Promise<void>/.test(sessions) && /byId: Record<SessionId, SessionSummary>/.test(sessions) && /parentId\?: SessionId/.test(sessions) && /origin\?: SessionOrigin/.test(sessions) && /retainedBy:/.test(sessions))
  const nav = src('dsh-client-ui-workspace', 'client/navigation.ts')
  check("client: ctx.get('uiWorkspace').startSession(workspaceId) and the 'mainView' retain source", /super\(ctx, 'uiWorkspace'\)/.test(nav) && /startSession\(workspaceId\?: WorkspaceId, options\?: StartSessionOptions\): void \{/.test(nav) && /source: 'mainView'/.test(nav))
  const injected = ['dsh-client-ui-workspace', 'dsh-client-locale']
  check('client: the injected client packages are installed and declare dsh.client',
    injected.every((name) => has(name) && JSON.parse(readFileSync(join(pkg(name), 'package.json'), 'utf8')).dsh?.client !== undefined),
    injected.filter((name) => !has(name)).join(','))
}

/* ------------------------------------------------------------------------ *
 * B. live smoke: the plugin inside a real cordis Context + real SessionStore
 * ------------------------------------------------------------------------ */
const FAKE_HOME = join(tmpdir(), `dsh-session-clean-real-${process.pid}`)
rmSync(FAKE_HOME, { recursive: true, force: true })
process.env.DSH_SESSION_DELETE_HOME = FAKE_HOME
process.env.DSH_SESSION_DELETE_TMP = join(FAKE_HOME, 'tmp')
const ROOT = join(FAKE_HOME, 'sessions')
const WORK = join(FAKE_HOME, 'work')
mkdirSync(WORK, { recursive: true })
mkdirSync(join(FAKE_HOME, 'tmp'), { recursive: true })
{
  const { Context } = await lib('cordis')
  const { ArraySessionData } = await lib('dsh-session-data')
  const { checkSessionLog, buildSessionHeader } = await lib('dsh-session')
  const format = await import(pathToFileURL(join(pkg('dsh-session-persistence-jsonl'), 'lib', 'index.js')).href).catch(() => ({}))
  const projectKey = typeof format.projectKey === 'function'
    ? format.projectKey
    : (cwd) => `--${cwd.replace(/[\\/:]+/g, '-').replace(/^-+/, '')}--`

  const ctx = new Context()
  ctx.plugin(SessionStore)
  await new Promise((r) => setTimeout(r, 30))
  const sessions = ctx.get('sessions')
  const disposed = []
  ctx.on('session/disposed', (session) => { disposed.push(session.id) })

  // Fakes for the services the plugin injects; the session store is real.
  const routes = new Map()
  const registry = {
    state: { archivedSessionIds: [], pinnedSessionIds: [] },
    get archivedSessionIds() { return this.state.archivedSessionIds },
    get pinnedSessionIds() { return this.state.pinnedSessionIds },
    list: () => [],
    async archiveSession(id) { this.state = { ...this.state, archivedSessionIds: [...this.state.archivedSessionIds, id] } },
    async unarchiveSession(id) { this.state = { ...this.state, archivedSessionIds: this.state.archivedSessionIds.filter((x) => x !== id) } },
    async pinSession() {},
    async unpinSession() {},
  }
  const headers = new Map()
  ctx.provide('webServer', { register(route) { if (routes.has(route.path)) throw new Error('duplicate'); routes.set(route.path, route); return () => routes.delete(route.path) } })
  ctx.provide('connection', { admit: () => ({ peer: { principal: { kind: 'owner' } } }) })
  ctx.provide('storageDomain', { get: () => undefined })
  ctx.provide('workspaceRegistry', registry)
  ctx.provide('sessionPersistence', {
    root: ROOT,
    async list() { return [...headers.values()].map((header) => ({ header, revision: 'r', location: { kind: 'jsonl', path: join(ROOT, projectKey(header.cwd), header.id, 'session.v4.jsonl.zstd') } })) },
  })

  const plugin = await import(pathToFileURL(resolve('index.js')).href)
  const fork = ctx.plugin({ name: plugin.name, inject: plugin.inject, apply: (c) => plugin.apply(c, { stopTimeoutMs: 300, stopPollMs: 20, residualPurgeMs: 60_000 }) })
  await new Promise((r) => setTimeout(r, 50))
  check('live: apply() inside a real cordis Context registers the route with auth: required', routes.get('/_dsh-session-clean')?.auth === 'required')

  // A resident Session published through the real store's prepare/enter/announce.
  const id = `session-real-${process.pid}`
  const header = buildSessionHeader(id, { cwd: WORK })
  const data = new ArraySessionData(checkSessionLog(id, header, [], undefined, 'create'), {
    getState: () => undefined, getStates: () => ({ asOfSeq: -1, states: {}, meta: {} }),
  })
  const session = sessions.prepare(data, { mode: 'create' })
  sessions.enter(session)
  sessions.announce(session)
  headers.set(id, header)
  const dir = join(ROOT, projectKey(WORK), id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), 'x')

  const call = (method, url, body) => new Promise((resolveCall) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req = { method, url, headers: { 'content-type': 'application/json' }, async *[Symbol.asyncIterator]() { for (const c of chunks) yield c } }
    const res = { statusCode: 0, setHeader() {}, end(text) { resolveCall({ status: this.statusCode, body: text ? JSON.parse(text) : null }) } }
    routes.get('/_dsh-session-clean').handler(req, res, { principal: { kind: 'owner' } })
  })
  const status = await call('GET', `/_dsh-session-clean/status?sessionId=${id}`)
  check('live: status sees the resident Session as idle', status.status === 200 && status.body.resident === true && status.body.busy === false, JSON.stringify(status.body))
  const res = await call('POST', '/_dsh-session-clean/delete', { sessionId: id })
  check('live: delete unloads it from the real SessionStore (not merely hidden)', res.status === 200 && res.body.ok === true && res.body.unloaded.includes(id) && res.body.hidden === false && sessions.get(id) === undefined, JSON.stringify(res.body))
  check('live: the real store emitted session/disposed (→ api-session/removed in the browser)', disposed.includes(id))
  check('live: its directory (from the listing location) is gone, archive marker cleared', !existsSync(dir) && !registry.archivedSessionIds.includes(id))
  await fork.dispose()
  check('live: disposing the plugin releases the route (reload / reinstall safe)', !routes.has('/_dsh-session-clean'))
  let reapplied = true
  try {
    const again = ctx.plugin({ name: plugin.name, inject: plugin.inject, apply: (c) => plugin.apply(c, {}) })
    await new Promise((r) => setTimeout(r, 30))
    reapplied = routes.has('/_dsh-session-clean')
    await again.dispose()
  } catch {
    reapplied = false
  }
  check('live: re-applying after disposal registers again without "duplicate route"', reapplied)
}

await new Promise((r) => setTimeout(r, 50))
rmSync(FAKE_HOME, { recursive: true, force: true })
const failed = checks.filter((c) => !c.ok)
console.log(`\nreal DSH ${VERSION}: ${checks.length - failed.length}/${checks.length} checks passed`)
process.exitCode = failed.length === 0 ? 0 : 1
