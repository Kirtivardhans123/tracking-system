const cache = new Map()
const maxCacheEntries = 150
const cacheLifetime = 15 * 60 * 1000
let nextRequestAt = 0

function resultFromFeature(feature) {
  const [longitude, latitude] = feature?.geometry?.coordinates ?? []
  const properties = feature?.properties ?? {}
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) return null

  const street = [properties.housenumber, properties.street].filter(Boolean).join(' ')
  const parts = [properties.name, street, properties.district, properties.city, properties.state,
    properties.postcode, properties.country].filter((part) => typeof part === 'string' && part.trim())
  const label = [...new Set(parts)].join(', ')
  return label ? { label, name: properties.name || street || label, latitude, longitude } : null
}

export async function searchPlaces(value) {
  const query = value?.trim().replace(/\s+/g, ' ')
  if (!query || query.length < 3 || query.length > 160) {
    return { status: 400, error: 'Enter a place or address between 3 and 160 characters.' }
  }

  const key = query.toLowerCase()
  const saved = cache.get(key)
  const now = Date.now()
  if (saved?.expires > now) return { status: 200, results: saved.results }
  if (now < nextRequestAt) return { status: 429, error: 'Wait a moment and try the search again.' }
  nextRequestAt = now + 1000

  try {
    const url = new URL(process.env.TRACKING_GEOCODER_URL || 'https://photon.komoot.io/api/')
    url.searchParams.set('q', query)
    url.searchParams.set('limit', '5')
    const response = await fetch(url, { signal: AbortSignal.timeout(6000), redirect: 'error' })
    if (!response.ok) throw new Error('Search provider unavailable.')
    const payload = await response.json()
    const results = payload.features.slice(0, 5).map(resultFromFeature).filter(Boolean)
    if (cache.size >= maxCacheEntries) cache.delete(cache.keys().next().value)
    cache.set(key, { results, expires: Date.now() + cacheLifetime })
    return { status: 200, results }
  } catch {
    return { status: 503, error: 'Address search is temporarily unavailable. Pick a point on the map or enter coordinates.' }
  }
}
