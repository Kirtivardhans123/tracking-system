import { useEffect, useRef, useState } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'

const pinIcon = L.divIcon({
  className: 'site-location-pin',
  html: '<span></span>',
  iconSize: [28, 36],
  iconAnchor: [14, 34],
})

function coordinatePair(value) {
  const numbers = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(value)
  if (!numbers) return null
  const latitude = Number(numbers[1])
  const longitude = Number(numbers[2])
  return { latitude, longitude }
}

export default function SiteMap({ latitude, longitude, radius, onSelect, searchPlaces, useLocation, locationBusy, disabled }) {
  const container = useRef(null)
  const mapRef = useRef(null)
  const tileLayer = useRef(null)
  const pinLayer = useRef(null)
  const selection = useRef(onSelect)
  const searchRequest = useRef(null)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState(null)
  const [message, setMessage] = useState('')
  const [tilesUnavailable, setTilesUnavailable] = useState(false)

  const lat = latitude === '' ? NaN : Number(latitude)
  const lon = longitude === '' ? NaN : Number(longitude)
  const hasPin = Number.isFinite(lat) && Math.abs(lat) <= 90 && Number.isFinite(lon) && Math.abs(lon) <= 180
  const metres = Number(radius)
  const hasRadius = metres > 0 && metres <= 10000

  useEffect(() => {
    selection.current = onSelect
  }, [onSelect])

  useEffect(() => {
    const map = L.map(container.current, { scrollWheelZoom: false }).setView([22.5, 79], 5)
    const tiles = L.tileLayer('/api/attendance/tiles/{z}/{x}/{y}.png', {
      maxZoom: 19,
      referrerPolicy: 'strict-origin-when-cross-origin',
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
    })
    let loadedTiles = 0
    let failedTiles = 0
    tiles.on('loading', () => { loadedTiles = 0; failedTiles = 0 })
    tiles.on('tileload', () => { loadedTiles += 1; setTilesUnavailable(false) })
    tiles.on('tileerror', () => { failedTiles += 1 })
    tiles.on('load', () => setTilesUnavailable(failedTiles > 0 && loadedTiles === 0
      && !container.current?.querySelector('.leaflet-tile-loaded')))
    tiles.addTo(map)
    tileLayer.current = tiles
    pinLayer.current = L.layerGroup().addTo(map)
    mapRef.current = map

    function choosePoint(latlng) {
      const { lat, lng } = latlng.wrap()
      selection.current({ latitude: lat.toFixed(6), longitude: lng.toFixed(6) })
      setMessage('Site pin moved. Save the assignment to use this location.')
    }
    map.on('click', ({ latlng }) => choosePoint(latlng))

    const resize = new ResizeObserver(() => map.invalidateSize({ pan: false }))
    resize.observe(container.current)
    return () => {
      resize.disconnect()
      searchRequest.current?.abort()
      map.remove()
      mapRef.current = null
      tileLayer.current = null
      pinLayer.current = null
    }
  }, [])

  function fitRadius() {
    if (!hasPin) return
    const map = mapRef.current
    const circle = pinLayer.current.getLayers().find((layer) => layer instanceof L.Circle)
    if (circle) {
      map.fitBounds(circle.getBounds(), { padding: [25, 25], maxZoom: 17, animate: false })
    } else {
      map.setView([lat, lon], Math.max(map.getZoom(), 15), { animate: false })
    }
  }

  useEffect(() => {
    const map = mapRef.current
    const layer = pinLayer.current
    layer.clearLayers()
    if (!hasPin) return

    const point = [lat, lon]
    let circle
    if (hasRadius) {
      circle = L.circle(point, { radius: metres, color: '#126950', weight: 2, fillOpacity: .17, interactive: false }).addTo(layer)
    }
    const marker = L.marker(point, { icon: pinIcon, draggable: true, title: 'Drag to adjust the site pin', alt: 'Site pin' })
    marker.on('drag', () => circle?.setLatLng(marker.getLatLng()))
    marker.on('dragend', () => {
      const { lat, lng } = marker.getLatLng().wrap()
      selection.current({ latitude: lat.toFixed(6), longitude: lng.toFixed(6) })
      setMessage('Site pin moved. Save the assignment to use this location.')
    })
    marker.addTo(layer)
    const bounds = map.getBounds().pad(-0.1)
    if (circle && (map.getZoom() < 13 || !bounds.contains(circle.getBounds()))) {
      map.fitBounds(circle.getBounds(), { padding: [25, 25], maxZoom: 17, animate: false })
    } else if (!bounds.contains(point)) {
      if (map.getZoom() < 13) map.setView(point, 15, { animate: false })
      else map.panTo(point, { animate: false })
    }
  }, [lat, lon, metres, hasPin, hasRadius])

  function choose(place) {
    onSelect({ latitude: place.latitude.toFixed(6), longitude: place.longitude.toFixed(6), name: place.name })
    setResult(null)
    setMessage('Site pin selected. Drag it to fine-tune the location.')
  }

  async function search() {
    const value = query.trim()
    if (busy || value.length < 3) return
    setMessage('')
    setResult(null)
    const point = coordinatePair(value)
    if (point) {
      if (Math.abs(point.latitude) > 90 || Math.abs(point.longitude) > 180) {
        setMessage('Latitude must be between -90 and 90. Longitude must be between -180 and 180.')
      } else {
        choose(point)
      }
      return
    }

    const controller = new AbortController()
    searchRequest.current = controller
    setBusy(true)
    try {
      const places = await searchPlaces(value, controller.signal)
      if (controller.signal.aborted) return
      setResult(places)
      if (!places.length) setMessage('No matching places. Add the city or PIN code, or paste latitude, longitude.')
    } catch (error) {
      if (!controller.signal.aborted) setMessage(error.message)
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  return (
    <div className="site-map-picker">
      <div className="site-map-search">
        <label>Find a place or address
          <input type="search" placeholder="Landmark, city or PIN code" value={query} maxLength={160} onChange={(event) => {
            if (busy) searchRequest.current?.abort()
            setBusy(false)
            setQuery(event.target.value)
            setResult(null)
            setMessage('')
          }} onKeyDown={(event) => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            search()
          }} />
        </label>
        <button type="button" className="secondary" onClick={search} disabled={busy || query.trim().length < 3}>
          {busy ? 'Searching…' : 'Search map'}
        </button>
      </div>
      {result?.length > 0 && (
        <ul className="place-results" aria-label="Matching places">
          {result.map((place, index) => (
            <li key={place.latitude + ':' + place.longitude + ':' + index}>
              <button type="button" className="secondary" onClick={() => choose(place)}>{place.label}</button>
            </li>
          ))}
        </ul>
      )}
      <div className="site-map-tools">
        <button type="button" className="secondary" disabled={disabled} onClick={useLocation}>
          {locationBusy ? 'Reading location…' : 'Use my location for site'}
        </button>
        <button type="button" className="secondary" disabled={!hasPin} onClick={fitRadius}>
          {hasRadius ? 'Fit GPS radius' : 'Center pin'}
        </button>
        {hasPin && <span>{lat.toFixed(5)}, {lon.toFixed(5)}</span>}
      </div>
      <div ref={container} className="site-map" aria-label="Site location and GPS check-in radius" />
      {tilesUnavailable && (
        <div className="site-map-tools" role="status">
          <span>Map tiles could not load. Search and coordinates are still available.</span>
          <button type="button" className="secondary" onClick={() => tileLayer.current?.redraw()}>Retry map</button>
        </div>
      )}
      <p className="empty" role="status">{message || 'Tap the map or drag the pin to adjust the site. The circle is the allowed check-in area.'}</p>
    </div>
  )
}
