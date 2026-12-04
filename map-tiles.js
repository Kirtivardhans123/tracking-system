const maxTileBytes = 512 * 1024
const defaultMaxAge = 7 * 24 * 60 * 60
const maxParallel = 6
const maxWaiting = 60

function maxAgeFrom(headers) {
  const control = headers.get('cache-control')
  const seconds = /(?:^|,)\s*max-age=(\d+)/i.exec(control ?? '')?.[1]
  if (/\b(?:no-cache|no-store)\b/i.test(control ?? '')) return 0
  if (seconds !== undefined && Number.isSafeInteger(Number(seconds))) {
    const age = Number(headers.get('age')) || 0
    return Math.max(0, Number(seconds) - age)
  }
  const expires = Date.parse(headers.get('expires') ?? '')
  return Number.isFinite(expires) ? Math.max(0, Math.floor((expires - Date.now()) / 1000)) : defaultMaxAge
}

export function createTileProxy(database) {
  const provider = new URL(process.env.TRACKING_TILE_BASE || 'https://tile.openstreetmap.org/')
  database.exec(`
    CREATE TABLE IF NOT EXISTS map_tiles (
      key TEXT PRIMARY KEY,
      bytes BLOB NOT NULL,
      expires INTEGER NOT NULL,
      etag TEXT,
      modified TEXT,
      fetchedAt INTEGER NOT NULL
    );
  `)
  const read = database.prepare('SELECT bytes, expires, etag, modified FROM map_tiles WHERE key = ?')
  const write = database.prepare(`
    INSERT INTO map_tiles (key, bytes, expires, etag, modified, fetchedAt) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      bytes = excluded.bytes, expires = excluded.expires, etag = excluded.etag,
      modified = excluded.modified, fetchedAt = excluded.fetchedAt
  `)
  const prune = database.prepare(`
    DELETE FROM map_tiles WHERE key IN (SELECT key FROM map_tiles ORDER BY fetchedAt DESC LIMIT -1 OFFSET 750)
  `)
  const remove = database.prepare('DELETE FROM map_tiles WHERE key = ?')
  const pending = new Map()
  const waiting = []
  let parallel = 0

  function run(work) {
    return new Promise((resolve, reject) => {
      function start() {
        parallel += 1
        work().then(resolve, reject).finally(() => {
          parallel -= 1
          waiting.shift()?.()
        })
      }
      if (parallel < maxParallel) start()
      else if (waiting.length < maxWaiting) waiting.push(start)
      else reject(new Error('Tile queue full.'))
    })
  }

  async function fetchTile(url, saved, referer) {
    const headers = new Headers({
      Accept: 'image/png',
      'User-Agent': 'TrackingSystemSiteMap/1.0',
    })
    if (referer) headers.set('Referer', referer)
    if (saved?.etag) headers.set('If-None-Match', saved.etag)
    if (saved?.modified) headers.set('If-Modified-Since', saved.modified)
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(8000), redirect: 'error' })
    const maxAge = maxAgeFrom(response.headers)
    let bytes
    if (response.status === 304 && saved) {
      bytes = Buffer.from(saved.bytes)
    } else {
      if (!response.ok || !response.headers.get('content-type')?.startsWith('image/png')
        || Number(response.headers.get('content-length')) > maxTileBytes) {
        await response.body?.cancel()
        throw new Error('Map upstream did not deliver a PNG tile.')
      }
      bytes = Buffer.from(await response.arrayBuffer())
      if (!bytes.length || bytes.length > maxTileBytes) throw new Error('Invalid PNG tile size.')
    }

    const etag = response.headers.get('etag') ?? (response.status === 304 ? saved.etag : null)
    const modified = response.headers.get('last-modified') ?? (response.status === 304 ? saved.modified : null)
    const fetchedAt = Date.now()
    if (maxAge > 0) {
      write.run(url.href, bytes, fetchedAt + maxAge * 1000, etag, modified, fetchedAt)
      prune.run()
    } else if (saved) {
      remove.run(url.href)
    }
    return { bytes, maxAge }
  }

  return async function getTile(z, x, y, referer) {
    if (z > 19 || x >= 2 ** z || y >= 2 ** z) return { status: 404 }
    const url = new URL(z + '/' + x + '/' + y + '.png', provider)
    const saved = read.get(url.href)
    if (saved?.expires > Date.now()) {
      return { status: 200, bytes: Buffer.from(saved.bytes), maxAge: Math.floor((saved.expires - Date.now()) / 1000) }
    }
    let inflight = pending.get(url.href)
    if (!inflight) {
      inflight = run(() => fetchTile(url, saved, referer)).finally(() => pending.delete(url.href))
      pending.set(url.href, inflight)
    }
    try {
      return { status: 200, ...await inflight }
    } catch {
      return { status: 503 }
    }
  }
}
