import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { previewGuard, cloudProxy, previewPlugin, isSamePreview, existingPreview, CLOUD_ORIGIN } from '../start-web-preview.mjs'
async function listen(server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}
function request(url, method = 'GET', headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: { host: '127.0.0.1:5173', ...headers } }, (res) => {
      let body = ''; res.on('data', (chunk) => { body += chunk }); res.on('end', () => resolve({ status: res.statusCode, body }))
    }); req.on('error', reject); req.end()
  })
}
test('writes blocked before local upstream; safe reads forwarded with sanitized headers', async (t) => {
  const received = []
  const upstream = http.createServer((req, res) => { received.push({ method: req.method, headers: req.headers }); res.end('stub') })
  const upstreamUrl = await listen(upstream); t.after(() => upstream.close())
  let proxyRequest
  cloudProxy('Basic fixture-only').configure({ on(event, callback) { assert.equal(event, 'proxyReq'); proxyRequest = callback } })
  const guard = previewGuard('/fixture/source')
  const preview = http.createServer((req, res) => guard(req, res, () => {
    const outgoing = http.request(upstreamUrl + req.url, { method: req.method, headers: req.headers }, (response) => { res.writeHead(response.statusCode); response.pipe(res) })
    proxyRequest(outgoing); outgoing.on('error', () => { res.statusCode = 502; res.end() }); outgoing.end()
  }))
  const url = await listen(preview); t.after(() => preview.close())
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'TRACE']) {
    const result = await request(url + '/api/tasks/abc/cancel', method)
    assert.equal(result.status, 403); assert.match(result.body, /只读模式/)
  }
  assert.equal(received.length, 0)
  for (const method of ['GET', 'HEAD', 'OPTIONS']) assert.equal((await request(url + '/api/devices', method, { 'X-Tenant-Id': 'injected', 'X-User-Id': 'injected', 'X-Roles': 'security_admin', 'X-MFA': 'true', authorization: 'Bearer injected', cookie: 'bad=1' })).status, 200)
  assert.equal(received.length, 3)
  for (const { headers } of received) {
    assert.equal(headers.authorization, 'Basic fixture-only')
    for (const name of ['x-tenant-id', 'x-user-id', 'x-roles', 'x-mfa', 'cookie']) assert.equal(headers[name], undefined)
  }
  for (const headers of [{ origin: 'https://evil.example' }, { host: 'evil.example:5173' }, { 'sec-fetch-site': 'cross-site' }]) assert.equal((await request(url + '/api/devices', 'GET', headers)).status, 403)
  assert.equal(received.length, 3)
  const identity = JSON.parse((await request(url + '/__cloudctl_preview')).body)
  assert.equal(isSamePreview(identity, '/fixture/source'), true)
  assert.equal(isSamePreview(identity, '/other/source'), false)
  assert.equal(JSON.stringify(identity).includes('Basic'), false)
  assert.equal(received.length, 3)
})
test('credentials restricted to exact HTTPS origin with TLS and no redirect/websocket forwarding', () => {
  for (const target of ['http://127.0.0.1:9999', CLOUD_ORIGIN + '/', CLOUD_ORIGIN + '.evil.example', 'http://43.133.243.154.sslip.io']) assert.throws(() => cloudProxy('Basic fixture', target))
  const proxy = cloudProxy('Basic fixture')
  assert.equal(proxy.target, CLOUD_ORIGIN); assert.equal(proxy.secure, true)
  assert.equal(proxy.followRedirects, false); assert.equal(proxy.ws, false)
  assert.throws(() => cloudProxy('Bearer fixture'))
})
test('non-loopback rejected before identification or forwarding', () => {
  let next = false; let status
  previewGuard('/fixture')({ socket: { remoteAddress: '192.168.1.2' }, headers: {}, url: '/__cloudctl_preview' }, { set statusCode(value) { status = value }, setHeader() {}, end() {} }, () => { next = true })
  assert.equal(status, 403); assert.equal(next, false)
})
test('banner normal-flow text and pre-proxy middleware', () => {
  const plugin = previewPlugin('/fixture'); let handler
  plugin.configureServer({ middlewares: { use(value) { handler = value } } })
  assert.equal(typeof handler, 'function'); assert.equal(plugin.enforce, 'pre')
  const [banner] = plugin.transformIndexHtml()
  assert.equal(banner.injectTo, 'body-prepend'); assert.match(banner.children, /云端真实数据（只读）/)
  assert.match(banner.attrs.style, /position:relative/); assert.doesNotMatch(banner.attrs.style, /fixed|absolute/)
})

test('existing same-source preview reused; unrelated, malformed, timeout ports fail closed', async () => {
  const matching = { kind: 'cloudctl-readonly-live-preview-v1', sourceRoot: '/fixture', readOnly: true }
  assert.equal(await existingPreview('/fixture', async () => ({ ok: true, json: async () => matching })), true)
  for (const response of [{ ok: false }, { ok: true, json: async () => ({ ...matching, sourceRoot: '/other' }) }, { ok: true, json: async () => { throw new Error('invalid json') } }]) {
    await assert.rejects(existingPreview('/fixture', async () => response), /不会终止进程/)
  }
  await assert.rejects(existingPreview('/fixture', async () => { throw new Error('timeout') }), /不会终止进程/)
  assert.equal(await existingPreview('/fixture', async () => { throw Object.assign(new Error('refused'), { cause: { code: 'ECONNREFUSED' } }) }), false)
})
