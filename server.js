import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { createAttendanceHandler } from './attendance-api.js'

const env = process.env
const host = env.TRACKING_HOST || '127.0.0.1'
const key = env.TRACKING_TLS_KEY
const cert = env.TRACKING_TLS_CERT
const originSetting = env.TRACKING_PUBLIC_ORIGIN
  ?? (env.TRACKING_RENDER_PROXY === '1' ? env.RENDER_EXTERNAL_URL : undefined)
const publicOrigin = originSetting ? new URL(originSetting) : null
if (env.TRACKING_RENDER_PROXY === '1' && !publicOrigin) {
  throw new Error('RENDER_EXTERNAL_URL is required for the Render HTTPS proxy.')
}
if (publicOrigin && (publicOrigin.protocol !== 'https:' || publicOrigin.origin !== originSetting.replace(/\/$/, ''))) {
  throw new Error('TRACKING_PUBLIC_ORIGIN must be a single HTTPS origin without a path.')
}
const loopback = ['127.0.0.1', '::1', 'localhost'].includes(host)
const port = Number(env.TRACKING_PORT || (publicOrigin && env.PORT) || (key && cert ? 8443 : 4173))
const dist = fileURLToPath(new URL('./dist/', import.meta.url))
const dataDirectory = resolve(env.TRACKING_DATA_DIR || fileURLToPath(new URL('./.data/', import.meta.url)))

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('TRACKING_PORT must be a valid port number.')
}
if (Boolean(key) !== Boolean(cert)) {
  throw new Error('Set both TRACKING_TLS_KEY and TRACKING_TLS_CERT to enable HTTPS.')
}
if (!loopback && !key && !publicOrigin) {
  throw new Error('A network-facing bind requires HTTPS. Configure direct TLS or an HTTPS reverse proxy.')
}
if (!existsSync(join(dist, 'index.html'))) {
  throw new Error('Build the website first with npm run build.')
}

const tls = key ? { key: readFileSync(key), cert: readFileSync(cert), minVersion: 'TLSv1.2' } : null
const attendance = createAttendanceHandler({
  dataDirectory,
  publicOrigin: publicOrigin?.origin,
  logError: (message) => console.error(message),
})
const assetTypes = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' }
const publicFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json; charset=utf-8']],
  ['/icons/tracking-180.png', ['icons/tracking-180.png', 'image/png']],
  ['/icons/tracking-192.png', ['icons/tracking-192.png', 'image/png']],
  ['/icons/tracking-512.png', ['icons/tracking-512.png', 'image/png']],
])

function text(response, status, message) {
  response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' })
  response.end(message)
}

async function handleRequest(request, response) {
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('Referrer-Policy', 'same-origin')
  response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
  response.setHeader('Permissions-Policy', 'geolocation=(self)')

  const requestTarget = request.url ?? '/'
  const [path] = requestTarget.split('?')
  if (path === '/api/attendance' || path.startsWith('/api/attendance/')) {
    request.url = requestTarget.slice('/api/attendance'.length)
    if (!request.url.startsWith('/')) request.url = '/' + request.url
    await attendance.handle(request, response)
    return
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.setHeader('Allow', 'GET, HEAD')
    text(response, 405, 'Method not allowed.')
    return
  }

  const asset = path.match(/^\/assets\/([A-Za-z0-9_-]+\.(js|css))$/)
  const publicFile = asset ? ['assets/' + asset[1], assetTypes[asset[2]]] : publicFiles.get(path)
  const filename = publicFile && join(dist, publicFile[0])
  if (!filename || !existsSync(filename)) {
    text(response, 404, 'Not found.')
    return
  }
  const file = statSync(filename)
  if (!file.isFile()) {
    text(response, 404, 'Not found.')
    return
  }

  response.writeHead(200, {
    'Content-Type': publicFile[1],
    'Content-Length': file.size,
    'Cache-Control': asset ? 'public, max-age=31536000, immutable' : 'no-cache',
  })
  if (request.method === 'HEAD') response.end()
  else await pipeline(createReadStream(filename), response)
}

function listener(request, response) {
  handleRequest(request, response).catch((error) => {
    console.error(error.message)
    if (response.destroyed) return
    if (response.headersSent) response.destroy()
    else text(response, 500, 'Request could not be completed.')
  })
}

const server = tls ? createHttpsServer(tls, listener) : createHttpServer(listener)
server.once('close', attendance.close)
server.once('error', (error) => {
  console.error('Tracking System could not start: ' + error.message)
  process.exitCode = 1
  attendance.close()
})
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => server.close())
}
server.listen(port, host, () => {
  const displayHost = host.includes(':') ? '[' + host + ']' : host
  console.log('Tracking System running at ' + (publicOrigin?.origin ?? ((tls ? 'https' : 'http') + '://' + displayHost + ':' + port)))
})
