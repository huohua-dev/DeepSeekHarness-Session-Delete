// End-to-end HTTP check against a REAL DeepSeek Harness installation's
// webserver + connection plugins (cordis, dsh-host-webserver,
// dsh-client-connection). A fake authentication provider admits an owner peer
// for requests carrying `x-test-auth: 1`; storage services are fakes and the
// DSH home is redirected to a temp dir, so nothing real is read or written.
//
//   node tools/smoke-real-http.mjs [<DSH package dir>]   (run with a Node ≥ 24;
//   the Desktop app's Electron works via ELECTRON_RUN_AS_NODE=1)
//
// Regression guard for 1.7.3, which re-admitted webserver-admitted requests
// and answered every one with 403 「无法完成连接信任检查」 on 0.3.
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const DEFAULT_DIR = '/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh/node_modules/@deepseek-ai/dsh'
const DSH_DIR = resolve(process.argv[2] ?? process.env.DSH_INSTALL_DIR ?? DEFAULT_DIR)
const SCOPE = resolve(DSH_DIR, '..')
const lib = (name) => pathToFileURL(join(SCOPE, name, 'lib', 'index.js')).href
if (!existsSync(join(SCOPE, 'dsh-host-webserver', 'lib', 'index.js')) || !existsSync(join(SCOPE, 'dsh-client-connection', 'lib', 'index.js'))) {
  console.log(`SKIP  no DSH webserver/connection packages under ${SCOPE}`)
  process.exit(0)
}
const home = mkdtempSync(join(tmpdir(), 'sd-http-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.DSH_HOME = join(home, '.dsh')

const { Context, Service } = await import(lib('cordis'))
const connection = await import(lib('dsh-client-connection'))
const { WebServer } = await import(lib('dsh-host-webserver'))
const plugin = await import('../index.js')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const checks = []
const check = (label, ok, detail) => {
  checks.push(ok)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || detail === undefined ? '' : `  (${detail})`}`)
}

const root = new Context()
root.plugin(WebServer, { port: 0, host: '127.0.0.1' })
root.plugin(connection, {})
await sleep(300)
root.plugin({
  name: 'test-auth',
  inject: ['connection.authentication'],
  apply(ctx) {
    ctx['connection.authentication'].register({
      authenticate: (req) => (req.headers['x-test-auth'] === '1' ? new connection.Peer(ctx, { principal: { kind: 'owner' } }) : undefined),
    })
  },
})
class Fake extends Service { constructor(ctx, name, impl) { super(ctx, name); Object.assign(this, impl) } }
root.plugin({
  name: 'fakes',
  apply(ctx) {
    new Fake(ctx, 'storageDomain', { get: () => ({ get: async () => undefined, set: async () => {}, delete: async () => {}, keys: async () => [] }) })
    new Fake(ctx, 'workspaceRegistry', { list: () => [], archivedSessionIds: [], pinnedSessionIds: [] })
    new Fake(ctx, 'sessionPersistence', { list: async () => [] })
  },
})
await sleep(200)
root.plugin(plugin, {})
await sleep(400)

const server = root.get('webServer')
const port = server?.port ?? server?.listenedPort
const url = `http://127.0.0.1:${port}/_dsh-session-clean/status?sessionId=session-00000000-0000-4000-8000-000000000000`
const anon = await fetch(url)
check('real webserver: a request without credentials is refused before the handler (401)', anon.status === 401, anon.status)
const owner = await fetch(url, { headers: { 'x-test-auth': '1' } })
const body = await owner.text()
check('real webserver: an admitted owner reaches the handler and is not re-admitted (200)', owner.status === 200 && !body.includes('连接信任检查'), `${owner.status} ${body.slice(0, 120)}`)

await root.registry.get?.(plugin)?.dispose?.()
rmSync(home, { recursive: true, force: true })
const passed = checks.filter(Boolean).length
console.log(`real HTTP: ${passed}/${checks.length} checks passed`)
process.exit(passed === checks.length ? 0 : 1)
