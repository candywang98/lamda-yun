import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { realpath } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const exec = promisify(execFile)
export const CLOUD_ORIGIN = 'https://43.133.243.154.sslip.io'
export const PREVIEW_URL = 'http://127.0.0.1:5173'
const KIND = 'cloudctl-readonly-live-preview-v1'
const identityHeaders = ['x-tenant-id', 'x-user-id', 'x-roles', 'x-mfa', 'x-dev-auth', 'x-forwarded-user', 'x-forwarded-roles', 'x-forwarded-tenant-id']

function json(res, status, body) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(body))
}

export function previewGuard(sourceRoot) {
  return (req, res, next) => {
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
      return json(res, 403, { detail: '仅允许本机访问预览。' })
    }
    const host = req.headers.host
    if (host !== '127.0.0.1:5173' && host !== 'localhost:5173') {
      return json(res, 403, { detail: '预览主机名无效。' })
    }
    if (req.url?.split('?')[0] === '/__cloudctl_preview') {
      return json(res, 200, { kind: KIND, sourceRoot, readOnly: true })
    }
    if (req.url?.startsWith('/api')) {
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        return json(res, 403, { detail: '本地实时预览为只读模式，禁止提交、修改、取消或删除云端数据。' })
      }
      if (req.headers['sec-fetch-site'] === 'cross-site' || (req.headers.origin && ![PREVIEW_URL, 'http://localhost:5173'].includes(req.headers.origin))) {
        return json(res, 403, { detail: '仅允许本地预览页面读取云端数据。' })
      }
      for (const header of identityHeaders) delete req.headers[header]
      delete req.headers.authorization
    }
    next()
  }
}

export function cloudProxy(authorization, target = CLOUD_ORIGIN) {
  if (target !== CLOUD_ORIGIN) throw new Error('预览代理仅允许固定 HTTPS 云端来源。')
  if (!authorization?.startsWith('Basic ')) throw new Error('缺少预览服务端认证。')
  return {
    target, changeOrigin: true, secure: true, ws: false, followRedirects: false,
    configure(proxy) {
      proxy.on('proxyReq', (request) => {
        for (const header of identityHeaders) request.removeHeader(header)
        request.removeHeader('cookie')
        request.setHeader('authorization', authorization)
      })
    },
  }
}

export function previewPlugin(sourceRoot) {
  return {
    name: 'cloudctl-readonly-preview', enforce: 'pre',
    configureServer(server) { server.middlewares.use(previewGuard(sourceRoot)) },
    transformIndexHtml() {
      return [{ tag: 'div', attrs: { id: 'cloudctl-preview-banner', role: 'status', style: 'position:relative;z-index:1;padding:10px 16px;background:#fff3cd;color:#513c00;font:14px/1.5 system-ui;text-align:center;' }, children: '本地实时预览 · 云端真实数据（只读） · 保存代码后自动更新', injectTo: 'body-prepend' }]
    },
  }
}

export function isSamePreview(value, sourceRoot) {
  return value?.kind === KIND && value?.sourceRoot === sourceRoot && value?.readOnly === true
}

export async function existingPreview(sourceRoot, fetcher = fetch) {
  try {
    const response = await fetcher(PREVIEW_URL + '/__cloudctl_preview', { signal: AbortSignal.timeout(1200), redirect: 'error' })
    if (response.ok && isSamePreview(await response.json(), sourceRoot)) return true
    throw new Error('端口 5173 已被其他服务占用；请自行检查，该启动器不会终止进程。')
  } catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') return false
    throw new Error('端口 5173 无法确认是同一源码的预览；请检查占用，该启动器不会终止进程。')
  }
}

async function credentials() {
  const options = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10', 'seoul']
  try {
    const { stdout: passwordText } = await exec('ssh', [...options, 'cat /home/ubuntu/cloudctl-mobile/shared/web-basic-password.txt'], { timeout: 15000, maxBuffer: 16384 })
    const { stdout: usersText } = await exec('ssh', [...options, 'sudo -n cat /etc/nginx/.cloudctl_htpasswd'], { timeout: 15000, maxBuffer: 16384 })
    const users = usersText.trim().split(/\r?\n/)
    const user = users[0]?.split(':')[0]
    const password = passwordText.trim()
    if (users.length !== 1 || !user || !password || /[\r\n:]/.test(user) || /[\r\n]/.test(password)) throw new Error('invalid credential')
    return 'Basic ' + Buffer.from(user + ':' + password).toString('base64')
  } catch {
    throw new Error('无法读取云端预览认证，请检查 ssh seoul 连接及既有凭据文件；未输出认证内容。')
  }
}

export async function main(args = process.argv.slice(2)) {
  if (args.some((arg) => arg !== '--no-open')) throw new Error('用法：node scripts/start-web-preview.mjs [--no-open]')
  const sourceRoot = await realpath(resolve(dirname(fileURLToPath(import.meta.url)), '..'))
  const open = async () => { if (!args.includes('--no-open')) await exec('open', [PREVIEW_URL + '/fleet']) }
  if (await existingPreview(sourceRoot)) {
    console.log('已复用同一源码的本地只读预览：' + PREVIEW_URL + '/fleet')
    await open(); return
  }
  const authorization = await credentials()
  process.env.VITE_CONTROL_API_DEV_AUTH = 'false'
  process.env.VITE_OPERATIONS_MOCK_ENABLED = 'false'
  process.env.VITE_CONTROL_API_URL = CLOUD_ORIGIN
  const appRoot = resolve(sourceRoot, 'apps/web')
  const require = createRequire(resolve(appRoot, 'package.json'))
  const { createServer, loadConfigFromFile } = await import(pathToFileURL(require.resolve('vite')).href)
  const loaded = await loadConfigFromFile({ command: 'serve', mode: 'development' }, resolve(appRoot, 'vite.config.ts'))
  if (!loaded) throw new Error('无法读取现有 Web Vite 配置。')
  const server = await createServer({
    ...loaded.config, configFile: false, root: appRoot, mode: 'development', base: '/',
    plugins: [previewPlugin(sourceRoot), ...(loaded.config.plugins ?? [])],
    server: { ...loaded.config.server, host: '127.0.0.1', port: 5173, strictPort: true, open: false, cors: false, proxy: { '/api': cloudProxy(authorization) } },
  })
  const stop = async () => { await server.close(); process.exit(0) }
  process.once('SIGINT', stop); process.once('SIGTERM', stop)
  try { await server.listen() } catch { await server.close(); throw new Error('无法启动本地预览，端口可能已被占用；不会终止其他进程。') }
  console.log('本地实时预览 · 云端真实数据（只读）：' + PREVIEW_URL + '/fleet')
  console.log('源码：' + sourceRoot + '\n请保持此窗口打开；保存代码后自动更新。按 Ctrl-C 停止。')
  await open()
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1 })
}
