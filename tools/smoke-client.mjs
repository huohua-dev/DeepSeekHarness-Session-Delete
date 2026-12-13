// Smoke test for the client half's plain HTTP helpers (audit items 4 and 8):
// load client.js with a stub module loader, take the pure helpers it exposes
// as `__internals`, and run them against a scripted fetch. No browser, no
// React rendering.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
let registration
globalThis.window = { __ModuleLoader__: { load(entry) { registration = entry } } }
new Function(readFileSync(join(ROOT, 'client.js'), 'utf8'))()
const exportsOf = registration.factory((name) => {
  if (name === 'react') return { createElement: () => null, Fragment: 'fragment' }
  throw new Error(`unexpected require ${name}`)
})
const { precheckBatch, batchStopIds, deleteSerially, shouldRemoveGroup, stillInCleanupScope, describeFailures, describeActivity, selectTopLevel, bucketSessions, leaveDeletedConversation } = exportsOf.__internals

const checks = []
const check = (label, ok, detail) => {
  checks.push(ok)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined || ok ? '' : `  (${detail})`}`)
}
const reply = (status, payload) => ({ ok: status >= 200 && status < 300, status, json: async () => payload })
const ids = (n) => Array.from({ length: n }, (_, i) => `session-${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`)

check('client exposes the helpers and keeps inject/apply', typeof exportsOf.apply === 'function' && Array.isArray(exportsOf.inject))

{
  const seen = []
  const result = await precheckBatch(async (url, init) => {
    seen.push({ url, init, body: JSON.parse(init.body) })
    return reply(200, { ok: true, busy: [], total: JSON.parse(init.body).sessionIds.length })
  }, ids(2500))
  check('[4] pre-flight is a POST with a JSON body', seen.every((entry) => entry.init.method === 'POST' && entry.init.headers['content-type'] === 'application/json' && entry.url === '/_dsh-session-clean/precheck'))
  check('[4] 2500 ids go in 3 chunks, nothing in the query string', seen.length === 3 && seen.reduce((n, e) => n + e.body.sessionIds.length, 0) === 2500 && seen.every((e) => !e.url.includes('?')))
  check('[4] all idle → ok', result.kind === 'ok')
}
{
  const result = await precheckBatch(async () => reply(400, { error: '一次最多预检 200 个会话' }), ids(3))
  check('[4] an HTTP error is "pre-flight failed", NOT "N running"', result.kind === 'failed' && result.message.includes('200'), JSON.stringify(result))
  const network = await precheckBatch(async () => { throw new Error('network down') }, ids(3))
  check('[4] a transport error is "pre-flight failed"', network.kind === 'failed' && network.message === 'network down')
  const garbage = await precheckBatch(async () => reply(200, {}), ids(3))
  check('[4] a malformed answer is "pre-flight failed"', garbage.kind === 'failed')
  const [id] = ids(1)
  const busy = await precheckBatch(async () => reply(200, { ok: false, busy: [{ sessionId: id, active: [{ sessionId: id, activity: [{ kind: 'turn' }] }] }] }), ids(3))
  check('[4] a busy member is "busy" with its entries', busy.kind === 'busy' && busy.busy[0]?.sessionId === id)
  const inconsistent = await precheckBatch(async () => reply(200, { ok: false, busy: [] }), [id])
  check('[4] a refusal with no activity detail is a pre-flight failure, not idle', inconsistent.kind === 'failed')
}
{
  const [a, b, c] = ids(3)
  const outcomes = new Map([
    [a, reply(200, { ok: true, deleted: [a, 'child'], resident: ['child'], hidden: true })],
    [b, reply(200, { ok: false, deleted: [b], error: 'projcache: EBUSY' })],
    [c, reply(409, { ok: false, error: 'active' })],
  ])
  const progress = []
  const result = await deleteSerially(async (url, init) => outcomes.get(JSON.parse(init.body).sessionId), [a, b, c], (done, total) => progress.push(`${done}/${total}`))
  check('[8] serial delete records removed, hidden and per-request failures separately', result.removed.size === 2 && result.removed.has(b) && !result.removed.has('child') && result.hidden.has('child') && result.failed.length === 2)
  check('[8] progress reported per request', progress.join(',') === '1/3,2/3,3/3')
  check('[8] any failure keeps the group and is listed', !shouldRemoveGroup(result, [a, b, c], { sessionIds: [] }) && describeFailures(result.failed).includes('EBUSY'))
  const ok = { removed: new Set([a, b]), hidden: new Set(), failed: [] }
  check('[8] a fully verified batch allows group removal', shouldRemoveGroup(ok, [a, b], { sessionIds: [b] }))
  check('[8] a new or unverified member, or a missing snapshot, keeps the group', !shouldRemoveGroup(ok, [a, b], { sessionIds: [c] }) && !shouldRemoveGroup(ok, [a, c], { sessionIds: [] }) && !shouldRemoveGroup(ok, [a, b], undefined))
  check('[8] hidden members keep the group even if the registry already shows it empty', !shouldRemoveGroup({ ...ok, hidden: new Set(['child']) }, [a, b], { sessionIds: [] }))
  const malformed = await deleteSerially(async () => reply(200, { ok: true, deleted: [] }), [a])
  check('[8] a response without evidence of removal is not a success', malformed.failed.length === 1 && !malformed.removed.has(a))
}
{
  const [a, b] = ids(2)
  const busy = (root, ...members) => ({ sessionId: root, active: members.map((sessionId) => ({ sessionId, activity: [{ kind: 'turn' }] })) })
  const confirmed = [busy(a, a)]
  check('[1] the original busy batch requires confirmation', batchStopIds(confirmed, []) === null)
  check('[1] newly busy roots or subagent members require another confirmation', batchStopIds([...confirmed, busy(b, b)], confirmed) === null && batchStopIds([busy(a, a, 'child')], confirmed) === null)
  const bodies = []
  await deleteSerially(async (url, init) => {
    const body = JSON.parse(init.body)
    bodies.push(body)
    return reply(200, { ok: true, deleted: [body.sessionId] })
  }, [a, b], undefined, batchStopIds(confirmed, confirmed))
  check('[1] only confirmed, still-busy roots get stopActivity', bodies[0]?.stopActivity === true && bodies[1]?.stopActivity === undefined && batchStopIds([], confirmed)?.size === 0)
}
{
  const t = (key) => key
  check('activity kinds are named', describeActivity([{ activity: [{ kind: 'turn' }, { kind: 'job' }] }, { activity: [{ kind: 'schedule' }] }], t) === 'kindTurn、kindJob、kindSchedule')
  // a precheck `busy` entry nests its members under `active`
  const busyEntries = [{ sessionId: 'a', active: [{ sessionId: 'a', activity: [{ kind: 'schedule' }] }] }]
  check('precheck busy entries flatten before describing (the wording cannot end up empty)',
    describeActivity(busyEntries.flatMap((entry) => entry.active), t) === 'kindSchedule')
  const child = '8a7bf4fb-cc0d-4f2c-a11c-164ad20a71c4'
  const parent = 'od-166881ad-7e33-40ff-a0ea-2e1bbeddc012'
  const lineage = new Map([[child, parent]])
  const sent = selectTopLevel(['session-x', parent, child, '', undefined], lineage)
  check('subagent children ride with a selected parent, whatever the id shape', sent.length === 2 && sent.includes(parent) && !sent.includes(child), JSON.stringify(sent))
  check('a workspace with only the child does not drop it from the batch', selectTopLevel([child], lineage)[0] === child)
}
{
  // The session-list rows carry `id`, not `sessionId` — reading `row.sessionId`
  // silently empties the "Ungrouped" bucket and the subagent list.
  const rows = {
    'session-a': { id: 'session-a', origin: undefined },
    'session-b': { id: 'session-b', origin: undefined },
    'session-child': { id: 'session-child', origin: 'subagent', parentId: 'session-a' },
  }
  const bucketed = bucketSessions(rows, new Set(['session-b']))
  check('the "Ungrouped" bucket lists sessions no group owns',
    bucketed.ungrouped.length === 1 && bucketed.ungrouped[0] === 'session-a', JSON.stringify(bucketed))
  check('subagent children retain their parent and are never counted as ungrouped',
    bucketed.subagents.get('session-child') === 'session-a' && !bucketed.ungrouped.includes('session-child'))
  check('a row without an id still resolves through the map key',
    bucketSessions({ 'session-c': { origin: undefined } }, new Set()).ungrouped[0] === 'session-c')
  check('an empty list yields empty buckets', bucketSessions(undefined, new Set()).ungrouped.length === 0)
  // 0.3: side conversations (`origin: 'side'`) are not sidebar rows either; the
  // Host deletes them with their source, and a rewind child is its own row.
  const withSide = bucketSessions({
    ...rows,
    'session-side': { id: 'session-side', origin: 'side', parentId: 'session-a' },
    'session-rewind': { id: 'session-rewind', origin: 'rewind', parentId: 'session-a' },
  }, new Set(['session-b']))
  check('[13] a side conversation rides with its source and is never counted as ungrouped',
    withSide.subagents.get('session-side') === 'session-a' && !withSide.ungrouped.includes('session-side'), JSON.stringify(withSide))
  check('[13] a rewind child stays a row of its own', withSide.ungrouped.includes('session-rewind') && !withSide.subagents.has('session-rewind'))
  const sentWithSide = selectTopLevel(['session-a', 'session-side', 'session-b'], withSide.subagents)
  check('[13] a batch with the source does not send its side conversation separately', sentWithSide.length === 2 && !sentWithSide.includes('session-side'))
}
{
  const target = { workspaceId: 'group', sessionIds: ['a', 'b'] }
  const workspace = (workspaceId, ...sessionIds) => ({ workspaceId, sessionIds })
  check('[8] a reordered group still matches its confirmation', stillInCleanupScope(target, [workspace('group', 'b', 'a')]))
  check('[8] a changed group or missing snapshot requires another confirmation',
    !stillInCleanupScope(target, [workspace('group', 'a', 'c')]) && !stillInCleanupScope(target, undefined))
  const ungrouped = { ungrouped: true, sessionIds: ['a'] }
  check('[8] an ungrouped session attached to a group is no longer in scope',
    stillInCleanupScope(ungrouped, [workspace('group', 'b')]) && !stillInCleanupScope(ungrouped, [workspace('group', 'a')]))
}
{
  let current = 'other'
  const opens = []
  const services = {
    sessions: { list: { getSnapshot: () => ({ byId: { [current]: { id: current, retainedBy: { mainView: 1 } } } }) } },
    uiWorkspace: { startSession: (id) => opens.push(id) },
  }
  const ctx = { get: (key) => services[key] }
  leaveDeletedConversation(ctx, 'opened', new Set(['opened']), 'group')
  current = 'opened'
  leaveDeletedConversation(ctx, 'opened', new Set(['different']), 'group')
  check('navigation does not steal a newer selection or jump on an incomplete deletion', opens.length === 0)
  leaveDeletedConversation(ctx, 'opened', new Set(['opened']), 'group')
  check('a verified deletion of the open conversation can return to its group', opens.length === 1 && opens[0] === 'group')
}

{
  // Locale registration must ride a ctx.effect (upstream 1.6.3, Issue #1): a
  // plugin reload re-applies on the same runtime, and a bare register() either
  // leaks the dictionaries or throws "already has locale". The fake runtime
  // mirrors dsh-client-locale: the object form of register(), duplicate
  // (ns, locale) → throw, idempotent disposers.
  class FakeLocale {
    dicts = new Map()
    register(ns, dicts) {
      const bucket = this.dicts.get(ns) ?? new Map()
      this.dicts.set(ns, bucket)
      for (const locale of Object.keys(dicts)) {
        if (bucket.has(locale)) throw new Error(`locale namespace "${ns}" already has locale "${locale}"`)
      }
      for (const [locale, dict] of Object.entries(dicts)) bucket.set(locale, dict)
      return () => { for (const locale of Object.keys(dicts)) bucket.delete(locale) }
    }
    bind(ns) { return (key) => this.dicts.get(ns)?.get('en')?.[key] ?? key }
    count(ns) { return this.dicts.get(ns)?.size ?? 0 }
  }
  const nodes = new Map()
  globalThis.document = {
    getElementById: (id) => nodes.get(id) ?? null,
    createElement: () => ({ textContent: '', remove() { nodes.delete(this.id) } }),
    head: { appendChild(node) { nodes.set(node.id, node) } },
  }
  const mount = (locale) => {
    const disposers = []
    const ctx = {
      locale,
      effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
      slots: { inject() {}, register() {} },
    }
    let thrown = null
    try { exportsOf.apply(ctx) } catch (error) { thrown = error }
    return { ctx, thrown, dispose: () => { while (disposers.length > 0) disposers.pop()() } }
  }
  const locale = new FakeLocale()
  const first = mount(locale)
  check('[locale] apply registers zh + en under the plugin namespace', first.thrown === null && locale.count('dsh-session-clean') === 2, String(first.thrown))
  first.dispose()
  check('[locale] disposing the plugin removes its dictionaries (no leak)', locale.count('dsh-session-clean') === 0)
  const second = mount(locale)
  check('[locale] re-applying after dispose does not throw "already has locale"', second.thrown === null && locale.count('dsh-session-clean') === 2, String(second.thrown))
  const doubled = mount(locale)
  check('[locale] a concurrent double apply swallows only the owner clash', doubled.thrown === null, String(doubled.thrown))
  doubled.dispose()
  check('[locale] disposing a duplicate leaves the owning stylesheet and dictionaries alone', nodes.size === 1 && locale.count('dsh-session-clean') === 2)
  second.dispose()
  check('[locale] the stylesheet goes away with its owner', nodes.size === 0, `${nodes.size} left`)
  const broken = new FakeLocale()
  broken.register = () => { throw new Error('locale id "zh" is not a BCP 47-style tag') }
  check('[locale] other registration errors still surface without leaking a stylesheet', mount(broken).thrown?.message.includes('BCP 47') === true && nodes.size === 0)
}

const failed = checks.filter((ok) => !ok).length
console.log(`\nclient: ${checks.length - failed}/${checks.length} checks passed`)
process.exitCode = failed === 0 ? 0 : 1
