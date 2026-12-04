import { StrictMode, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import SiteMap from './site-map.jsx'
import './styles.css'

const dayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
})

const timeFormat = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit',
})

async function attendance(path = '', options) {
  const response = await fetch('/api/attendance' + path, options)
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('Attendance server is unavailable.')
  }
  const result = await response.json()
  if (!response.ok) {
    const error = new Error(result.error)
    error.status = response.status
    throw error
  }
  return result
}

function findPlaces(query, signal) {
  return attendance('/site-search?' + new URLSearchParams({ q: query }), { signal })
}

function postAttendance(path, data) {
  return attendance(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
}

function getLocation() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('Location is unavailable in this browser. Open the localhost preview or use HTTPS.'))
      return
    }
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => resolve(coords),
      ({ code }) => reject(new Error(code === 1
        ? 'Allow location access in your browser and try again.'
        : 'Location could not be read. Check your device location settings and try again.')),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
    )
  })
}

function encodePhoto(file) {
  if (file.size > 2 * 1024 * 1024) {
    throw new Error('The photo must be 2 MB or smaller.')
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result.split(',')[1])
    reader.onerror = () => reject(new Error('The photo could not be read. Choose the file again.'))
    reader.readAsDataURL(file)
  })
}

function duration(start, end) {
  const minutes = Math.floor(Math.max(0, Date.parse(end) - Date.parse(start)) / 60000)
  if (minutes === 0) return '< 1 min'
  const hours = Math.floor(minutes / 60)
  return hours ? hours + ' h ' + minutes % 60 + ' min' : minutes + ' min'
}

function LoginGate() {
  const [user, setUser] = useState(null)
  const [loading, setLoading] = useState(true)
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    attendance('/session', { signal: controller.signal })
      .then(({ user }) => {
        if (!controller.signal.aborted) setUser(user)
      })
      .catch(() => {
        if (!controller.signal.aborted) setMessage('Could not reach the attendance server.')
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [])

  async function login(event) {
    event.preventDefault()
    const credentials = Object.fromEntries(new FormData(event.currentTarget))
    setPending(true)
    setMessage('')
    try {
      const result = await postAttendance('/login', credentials)
      setUser(result.user)
    } catch (error) {
      setMessage(error.message)
    } finally {
      setPending(false)
    }
  }

  async function logout() {
    setPending(true)
    try {
      await postAttendance('/logout', {})
      setUser(null)
      setMessage('')
    } catch (error) {
      setMessage(error.message)
    } finally {
      setPending(false)
    }
  }

  function expire() {
    setUser(null)
    setMessage('Your session ended. Sign in again.')
  }

  if (user) return <App user={user} onLogout={logout} onExpire={expire} signingOut={pending} sessionMessage={message} />

  return (
    <main className="login-page">
      <header className="page-header"><h1>Tracking System</h1><p>Site attendance and reporting</p></header>
      <section className="panel" aria-labelledby="signin-title">
        <h2 id="signin-title">Sign in</h2>
        <form onSubmit={login}>
          <label>Login ID<input name="loginId" autoComplete="username" autoCapitalize="none" required /></label>
          <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
          <button disabled={pending || loading}>{pending ? 'Signing in…' : 'Sign in'}</button>
        </form>
        <p className="message" role="status">{message}</p>
      </section>
    </main>
  )
}

function EmployeeAccess({ onChange }) {
  const [result, setResult] = useState(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  async function generate(event) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    setPending(true)
    setError('')
    try {
      setResult(await postAttendance('/employee-access', Object.fromEntries(fields)))
      onChange()
    } catch (error) {
      setError(error.message)
    } finally {
      setPending(false)
    }
  }

  return (
    <details className="employee-access">
      <summary>Employee credentials</summary>
      <form onSubmit={generate}>
        <label>Employee ID<input name="employeeId" required maxLength={32} pattern="[A-Za-z0-9][A-Za-z0-9_\-]*" /></label>
        <label>Employee name<input name="employee" required maxLength={80} /></label>
        <p>Generating a new password replaces the employee's previous password.</p>
        <button disabled={pending}>Generate password</button>
      </form>
      {result && <label>Password for {result.employee} · Login ID {result.employeeId}<input readOnly value={result.password} onFocus={(event) => event.target.select()} /></label>}
      {error && <p className="message" role="status">{error}</p>}
    </details>
  )
}

const correctionDateFormat = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short',
})

function AssignmentSiteEditor({ item, pending, setPending, onSave }) {
  const [open, setOpen] = useState(false)
  const [original, setOriginal] = useState(null)
  const [site, setSite] = useState(null)
  const [message, setMessage] = useState('')
  const path = '/' + item.id + '/site'

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    attendance(path, { signal: controller.signal })
      .then((location) => {
        if (controller.signal.aborted) return
        setOriginal(location)
        setSite(location)
      })
      .catch((error) => {
        if (!controller.signal.aborted) setMessage(error.message)
      })
    return () => controller.abort()
  }, [open, path])

  async function useLocation() {
    setPending('site-location:' + item.id)
    setMessage('')
    try {
      const { latitude, longitude } = await getLocation()
      setSite((previous) => ({ ...previous, latitude: latitude.toFixed(6), longitude: longitude.toFixed(6) }))
    } catch (error) {
      setMessage(error.message)
    } finally {
      setPending('')
    }
  }

  async function save(event) {
    event.preventDefault()
    setPending('site-update:' + item.id)
    setMessage('')
    try {
      const updated = {
        site: site.site.trim(),
        latitude: Number(site.latitude),
        longitude: Number(site.longitude),
        radius: Number(site.radius),
      }
      onSave(await postAttendance(path, { ...updated, expected: original }))
      setOriginal(updated)
      setSite(updated)
      setMessage('Assigned site updated.')
    } catch (error) {
      setMessage(error.message)
    } finally {
      setPending('')
    }
  }

  return (
    <details className="site-report" onToggle={(event) => {
      const opened = event.currentTarget.open
      if (opened) {
        setSite(null)
        setMessage('')
      }
      setOpen(opened)
    }}>
      <summary>Edit assigned site</summary>
      {open && site && (
        <form className="report-form" onSubmit={save}>
          <label>Site name<input required maxLength={100} value={site.site}
            onChange={(event) => setSite({ ...site, site: event.target.value })} /></label>
          <div className="coordinates">
            <label>Latitude<input type="number" step="any" min="-90" max="90" required value={site.latitude}
              onChange={(event) => setSite({ ...site, latitude: event.target.value })} /></label>
            <label>Longitude<input type="number" step="any" min="-180" max="180" required value={site.longitude}
              onChange={(event) => setSite({ ...site, longitude: event.target.value })} /></label>
          </div>

          <label>Allowed radius (m)<input type="number" min="1" max="10000" required value={site.radius}
            onChange={(event) => setSite({ ...site, radius: event.target.value })} /></label>
          <SiteMap latitude={site.latitude} longitude={site.longitude} radius={site.radius} searchPlaces={findPlaces}
            useLocation={useLocation} locationBusy={pending === 'site-location:' + item.id} disabled={Boolean(pending)}
            onSelect={({ latitude, longitude }) => setSite((previous) => ({ ...previous, latitude, longitude }))} />
          <button disabled={Boolean(pending)}>Save assigned site</button>
        </form>
      )}
      {open && !site && !message && <p className="empty">Loading site location…</p>}
      {open && message && <p className="message" role="status">{message}</p>}
    </details>
  )
}

function AttendanceCorrection({ item, pending, setPending, onSave }) {
  const [open, setOpen] = useState(false)
  const [baseline, setBaseline] = useState(item)
  const [history, setHistory] = useState([])
  const [historyError, setHistoryError] = useState(false)
  const [message, setMessage] = useState('')
  const path = '/' + item.id + '/corrections'

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    attendance(path, { signal: controller.signal })
      .then((records) => {
        if (controller.signal.aborted) return
        setHistory(records)
        setHistoryError(false)
      })
      .catch(() => {
        if (!controller.signal.aborted) setHistoryError(true)
      })
    return () => controller.abort()
  }, [open, path, item.checkedInAt, item.checkedOutAt])

  async function submit(event) {
    event.preventDefault()
    const form = event.currentTarget
    setPending('correction:' + item.id)
    setMessage('')
    try {
      const fields = Object.fromEntries(new FormData(form))
      const result = await postAttendance(path, {
        ...fields,
        expectedArrival: baseline.checkedInAt,
        expectedDeparture: baseline.checkedOutAt,
      })
      setBaseline(result.records.find((record) => record.id === item.id))
      onSave(result.records)
      setHistory(result.history)
      setHistoryError(false)
      form.reset()
      setMessage('Correction saved.')
    } catch (error) {
      setMessage(error.message)
    } finally {
      setPending('')
    }
  }

  const format = (timestamp) => timestamp ? timeFormat.format(new Date(timestamp)) : '—'
  return (
    <details className="site-report correction" onToggle={(event) => {
      if (event.currentTarget.open) {
        setBaseline(item)
        setMessage('')
      }
      setOpen(event.currentTarget.open)
    }}>
      <summary>{item.wasCorrected ? 'Correct attendance · audit history' : 'Correct attendance'}</summary>
      {open && (
        <>
          <form className="report-form" onSubmit={submit}>
            <div className="coordinates">
              <label>New arrival (IST)<input type="time" name="arrival" required={!baseline.checkedInAt} /></label>
              <label>New departure (IST)<input type="time" name="departure" /></label>
            </div>
            <p>Times apply to {item.day}. Blank fields keep their saved time.</p>
            <label>Reason<textarea name="reason" rows={2} required maxLength={500} /></label>
            <button disabled={Boolean(pending)}>Save correction</button>
          </form>
          {message && <p className="message" role="status">{message}</p>}
          {historyError && <p className="empty">Correction history is unavailable.</p>}
          {history.length > 0 && <ul className="correction-history">
            {history.map((entry) => (
              <li key={entry.correctionId}>
                <p>{entry.reason}</p>
                <p>Arrival {format(entry.previousArrival)} → {format(entry.arrival)} · Departure {format(entry.previousDeparture)} → {format(entry.departure)}</p>
                <time dateTime={entry.correctedAt}>{correctionDateFormat.format(new Date(entry.correctedAt))} IST</time>
              </li>
            ))}
          </ul>}
        </>
      )}
    </details>
  )
}

function App({ user, onLogout, onExpire, signingOut, sessionMessage }) {
  const isAdmin = user.role === 'admin'
  const [assignments, setAssignments] = useState([])
  const [selectedDate, setSelectedDate] = useState('')
  const [employeeSearch, setEmployeeSearch] = useState('')
  const [siteSearch, setSiteSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [bulk, setBulk] = useState(false)
  const [directory, setDirectory] = useState([])
  const [directoryStatus, setDirectoryStatus] = useState('loading')
  const [directoryRevision, setDirectoryRevision] = useState(0)
  const [directorySearch, setDirectorySearch] = useState('')
  const [selectedEmployees, setSelectedEmployees] = useState([])
  const [sites, setSites] = useState([])
  const [sitesError, setSitesError] = useState(false)
  const [siteRevision, setSiteRevision] = useState(0)
  const [siteChoice, setSiteChoice] = useState('')
  const [siteName, setSiteName] = useState('')
  const [radius, setRadius] = useState(150)
  const [coordinates, setCoordinates] = useState({ latitude: '', longitude: '' })
  const [pending, setPending] = useState('')
  const [message, setMessage] = useState('')
  const [connectionError, setConnectionError] = useState(false)
  const [loading, setLoading] = useState(true)
  const revision = useRef(0)
  const today = dayFormat.format(new Date())
  const dateQuery = selectedDate ? '?date=' + selectedDate : ''
  const isOtherDate = Boolean(selectedDate)
  const isFuture = selectedDate > today
  const waitingLabel = isFuture ? 'Scheduled' : 'Awaiting check-in'
  const active = assignments
  const checkedIn = active.filter((assignment) => assignment.checkedInAt).length
  const checkedOut = active.filter((assignment) => assignment.checkedOutAt).length

  const employeeQuery = employeeSearch.trim().toLowerCase()
  const siteQuery = siteSearch.trim().toLowerCase()
  const hasFilters = Boolean(employeeQuery || siteQuery || statusFilter)
  const visible = active.filter((item) => {
    const status = item.checkedOutAt ? 'out' : item.checkedInAt ? 'on-site' : 'awaiting'
    const matchesStatus = !statusFilter || status === statusFilter || item.shiftStatus === statusFilter
    return (item.employee.toLowerCase().includes(employeeQuery) || item.employeeId?.toLowerCase().includes(employeeQuery))
      && item.site.toLowerCase().includes(siteQuery)
      && matchesStatus
  })

  useEffect(() => {
    const controller = new AbortController()
    let timer

    async function refresh() {
      const requestedRevision = revision.current
      try {
        const records = await attendance(dateQuery, { signal: controller.signal })
        if (controller.signal.aborted) return
        if (requestedRevision === revision.current) setAssignments(records)
        setConnectionError(false)
        setLoading(false)
      } catch (error) {
        if (!controller.signal.aborted) {
          if (error.status === 401) onExpire()
          else setConnectionError(true)
        }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, dateQuery ? 15000 : 3000)
      }
    }

    refresh()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [dateQuery, onExpire])

  useEffect(() => {
    const controller = new AbortController()
    if (!isAdmin) return
    attendance('/sites', { signal: controller.signal })
      .then((records) => {
        if (controller.signal.aborted) return
        setSites(records)
        setSitesError(false)
      })
      .catch(() => {
        if (!controller.signal.aborted) setSitesError(true)
      })
    return () => controller.abort()
  }, [isAdmin, siteRevision])

  useEffect(() => {
    if (!isAdmin || !bulk) return
    const controller = new AbortController()
    attendance('/employees', { signal: controller.signal })
      .then((records) => {
        if (controller.signal.aborted) return
        setDirectory(records)
        setDirectoryStatus('ready')
      })
      .catch(() => {
        if (!controller.signal.aborted) setDirectoryStatus('error')
      })
    return () => controller.abort()
  }, [bulk, isAdmin, directoryRevision])

  const directoryQuery = directorySearch.trim().toLowerCase()
  const matchingEmployees = directory.filter(({ employee, employeeId }) =>
    employee.toLowerCase().includes(directoryQuery) || employeeId.toLowerCase().includes(directoryQuery))

  function selectSite(id) {
    const saved = sites.find((site) => site.id === id)
    setSiteChoice(id)
    setSiteName(saved?.site ?? '')
    setCoordinates({ latitude: saved?.latitude ?? '', longitude: saved?.longitude ?? '' })
    setRadius(saved?.radius ?? 150)
  }

  function changeDate(value) {
    const next = value === today ? '' : value
    if (next === selectedDate) return
    revision.current += 1
    setSelectedDate(next)
    setAssignments([])
    setLoading(true)
    setConnectionError(false)
    setMessage('')
  }

  function updateAssignments(records) {
    revision.current += 1
    setAssignments(records)
    setConnectionError(false)
    setLoading(false)
  }

  async function assign(event) {
    event.preventDefault()
    const form = event.currentTarget
    const fields = new FormData(form)
    const site = fields.get('site').trim()
    setPending('assign')
    setMessage('')
    try {
      const details = {
        site,
        day: fields.get('day'),
        latitude: Number(fields.get('latitude')),
        longitude: Number(fields.get('longitude')),
        radius: Number(fields.get('radius')),
        shiftStart: fields.get('shiftStart'),
        workTitle: fields.get('workTitle'),
        workInstructions: fields.get('workInstructions'),
      }
      if (bulk) {
        const result = await postAttendance('/bulk-assign', { ...details, employeeIds: selectedEmployees })
        changeDate(result.day)
        updateAssignments(result.records)
        setMessage(result.assigned + ' assigned to ' + site + ' for ' + result.day + '. ' + result.skipped + ' already assigned on that date.')
        setSelectedEmployees([])
      } else {
        const employeeId = fields.get('employeeId').trim()
        const result = await postAttendance('', { ...details, employeeId })
        changeDate(result.day)
        updateAssignments(result.records)
        setMessage(employeeId.toUpperCase() + ' assigned to ' + site + ' for ' + result.day + '.')
      }
      form.reset()
      selectSite('')
      setSiteRevision((value) => value + 1)
    } catch (error) {
      setMessage(error.message)
    } finally {
      setPending('')
    }
  }

  async function usePosition() {
    setPending('site')
    setMessage('')
    try {
      const { latitude, longitude } = await getLocation()
      setSiteChoice('')
      setCoordinates({ latitude: latitude.toFixed(6), longitude: longitude.toFixed(6) })
      setMessage('Current coordinates added to the site form.')
    } catch (error) {
      setMessage(error.message)
    } finally {
      setPending('')
    }
  }

  async function submitReport(event, assignment) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    setPending(assignment.id)
    setMessage('')
    try {
      const file = fields.get('photo')
      const records = await postAttendance('/' + assignment.id + '/report', {
        progress: fields.get('progress'),
        materials: fields.get('materials'),
        issues: fields.get('issues'),
        photo: file?.size ? await encodePhoto(file) : undefined,
      })
      updateAssignments(records)
      setMessage('Site report submitted for ' + assignment.employee + '.')
    } catch (error) {
      setMessage(error.message)
    } finally {
      setPending('')
    }
  }

  async function saveWork(event, assignment) {
    event.preventDefault()
    const fields = Object.fromEntries(new FormData(event.currentTarget))
    setPending('work:' + assignment.id)
    setMessage('')
    try {
      updateAssignments(await postAttendance('/' + assignment.id + '/work', fields))
      setMessage('Work assigned to ' + assignment.employee + '.')
    } catch (error) {
      setMessage(error.message)
    } finally {
      setPending('')
    }
  }

  async function completeWork(assignment) {
    setPending('complete-work:' + assignment.id)
    setMessage('')
    try {
      const records = await postAttendance('/' + assignment.id + '/complete-work', {
        expectedTitle: assignment.workTitle,
        expectedInstructions: assignment.workInstructions ?? '',
      })
      updateAssignments(records)
      setMessage('Assigned work marked complete.')
    } catch (error) {
      setMessage(error.message)
    } finally {
      setPending('')
    }
  }

  async function recordAttendance(assignment, action) {
    setPending(action + ':' + assignment.id)
    setMessage('')
    try {
      const { latitude, longitude, accuracy } = await getLocation()
      const records = await postAttendance('/' + assignment.id + '/' + action, { latitude, longitude, accuracy })
      updateAssignments(records)
      setMessage((action === 'check-out' ? 'Check-out' : 'Check-in') + ' recorded for ' + assignment.employee + '.')
    } catch (error) {
      setMessage(error.message)
    } finally {
      setPending('')
    }
  }

  return (
    <main>
      <header className="page-header">
        <div className="session-bar">
          <h1>Tracking System</h1>
          <button type="button" className="secondary" onClick={onLogout} disabled={signingOut}>Sign out</button>
        </div>
        <p>{isAdmin ? 'Admin' : user.employee + (user.employeeId ? ' (' + user.employeeId + ')' : '')}</p>
        {sessionMessage && <p role="status">{sessionMessage}</p>}
        <p>{isFuture ? 'Upcoming assignments' : isOtherDate ? 'Attendance history' : "Today's site attendance"}</p>
      </header>

      <dl className="stats">
        <div><dt>Assigned</dt><dd>{active.length}</dd></div>
        <div><dt>{isOtherDate ? 'No check-out' : 'On site'}</dt><dd>{checkedIn - checkedOut}</dd></div>
        <div><dt>Checked out</dt><dd>{checkedOut}</dd></div>
        <div><dt>{waitingLabel}</dt><dd>{active.length - checkedIn}</dd></div>
      </dl>

      <div className={isOtherDate || !isAdmin ? undefined : "layout"}>
        {isAdmin && !isOtherDate && <section className="panel" aria-labelledby="assign-title">
          <h2 id="assign-title">Assign work and site</h2>
          <EmployeeAccess onChange={() => setDirectoryRevision((value) => value + 1)} />
          <form onSubmit={assign}>
            <label className="check-label">
              <input type="checkbox" checked={bulk} disabled={Boolean(pending)} onChange={(event) => {
                setBulk(event.target.checked)
                setSelectedEmployees([])
                setDirectorySearch('')
                setDirectoryStatus('loading')
              }} />
              Assign multiple employees
            </label>
            {bulk ? (
              <fieldset className="bulk-picker">
                <legend>Employees</legend>
                <label>Search employee name or ID
                  <input type="search" value={directorySearch} onChange={(event) => setDirectorySearch(event.target.value)} />
                </label>
                {directoryStatus === 'loading' && <p>Loading employees…</p>}
                {directoryStatus === 'error' && <p>Employee list could not be loaded.</p>}
                {directoryStatus === 'ready' && !directory.length && <p>Create employee passwords under Employee credentials first.</p>}
                {directoryStatus === 'ready' && directory.length > 0 && (
                  <>
                    <div className="bulk-toolbar">
                      <span>{selectedEmployees.length} selected</span>
                      <button type="button" className="secondary" disabled={Boolean(pending) || !matchingEmployees.length}
                        onClick={() => setSelectedEmployees((ids) => [...new Set([...ids, ...matchingEmployees.map((item) => item.employeeId)])].slice(0, 200))}>
                        Select matches (up to 200)
                      </button>
                      {selectedEmployees.length > 0 && <button type="button" className="secondary"
                        disabled={Boolean(pending)} onClick={() => setSelectedEmployees([])}>Clear selection</button>}
                    </div>
                    {!matchingEmployees.length && <p>No employees match this search.</p>}
                    <div className="bulk-options">
                      {matchingEmployees.map(({ employee, employeeId }) => (
                        <label className="check-label" key={employeeId}>
                          <input type="checkbox" checked={selectedEmployees.includes(employeeId)}
                            disabled={Boolean(pending) || (selectedEmployees.length === 200 && !selectedEmployees.includes(employeeId))}
                            onChange={(event) => {
                              const checked = event.target.checked
                              setSelectedEmployees((ids) => checked ? [...ids, employeeId] : ids.filter((id) => id !== employeeId))
                            }} />
                          {employee} ({employeeId})
                        </label>
                      ))}
                    </div>
                  </>
                )}
              </fieldset>
            ) : (
              <>
                <label>Employee ID<input name="employeeId" required maxLength={32} pattern="[A-Za-z0-9][A-Za-z0-9_\-]*" /></label>

              </>
            )}
            {sites.length > 0 && (
              <label>Saved site
                <select value={siteChoice} onChange={(event) => selectSite(event.target.value)} disabled={Boolean(pending)}>
                  <option value="">Manual entry</option>
                  {sites.map((site) => <option key={site.id} value={site.id}>{site.site}</option>)}
                </select>
              </label>
            )}
            {sitesError && <p className="empty">Saved sites could not be loaded. You can enter the site manually.</p>}
            <label>Site name<input name="site" required maxLength={100} value={siteName}
              onChange={(event) => { setSiteChoice(''); setSiteName(event.target.value) }} /></label>
            <div className="coordinates">
              <label>Latitude<input name="latitude" type="number" step="any" min="-90" max="90" required
                value={coordinates.latitude}
                onChange={(event) => { setSiteChoice(''); setCoordinates({ ...coordinates, latitude: event.target.value }) }} /></label>
              <label>Longitude<input name="longitude" type="number" step="any" min="-180" max="180" required
                value={coordinates.longitude}
                onChange={(event) => { setSiteChoice(''); setCoordinates({ ...coordinates, longitude: event.target.value }) }} /></label>
            </div>

            <label>Work title<input name="workTitle" maxLength={120} /></label>
            <label>Work instructions<textarea name="workInstructions" maxLength={1000} rows={3} /></label>
            <label>Assignment date (IST)<input name="day" type="date" defaultValue={today} min={today} required /></label>
            <label>Shift start (IST, optional)<input type="time" name="shiftStart" /></label>
            <label>Allowed radius (m)<input name="radius" type="number" value={radius} onChange={(event) => { setSiteChoice(''); setRadius(event.target.value) }} min="1" max="10000" required /></label>
            <SiteMap latitude={coordinates.latitude} longitude={coordinates.longitude} radius={radius} searchPlaces={findPlaces}
              useLocation={usePosition} locationBusy={pending === 'site'} disabled={Boolean(pending)}
              onSelect={({ latitude, longitude, name }) => {
                setSiteChoice('')
                setCoordinates({ latitude, longitude })
                if (name) setSiteName((previous) => previous || name.slice(0, 100))
              }} />
            <button disabled={Boolean(pending) || (bulk && !selectedEmployees.length)}>{bulk ? 'Assign selected employees' : 'Assign employee'}</button>
          </form>

        </section>}

        <section className="panel" aria-labelledby="attendance-title">
          <h2 id="attendance-title">{isAdmin ? 'Attendance and work' : 'My work and attendance'}</h2>
          <div className="attendance-tools">
            <label>Attendance date (IST)
              <input type="date" value={selectedDate || today} disabled={Boolean(pending)}
                onChange={(event) => changeDate(event.target.value)} />
            </label>
            {selectedDate && <button type="button" className="secondary" disabled={Boolean(pending)}
              onClick={() => changeDate('')}>Today</button>}
            {isAdmin && !loading && !connectionError && active.length > 0 && (
              <a className="export" href={'/api/attendance/export' + dateQuery}>Download daily CSV</a>
            )}
          </div>
          {isAdmin && <form className="monthly-export" action="/api/attendance/export" method="get">
            <label>Export month (IST)
              <input type="month" name="month" defaultValue={today.slice(0, 7)} max={today.slice(0, 7)} required />
            </label>
            <button className="secondary" type="submit">Download monthly CSV</button>
          </form>}
          {connectionError && <p className="empty" role="status">Attendance is unavailable. Reconnecting…</p>}
          {loading && !connectionError && <p className="empty">Loading attendance…</p>}
          {!loading && !connectionError && !active.length && <p className="empty">{isOtherDate ? isFuture ? 'No assignments are scheduled for this date.' : 'No attendance was recorded for this date.' : isAdmin ? 'Assign an employee to a site to start recording attendance.' : 'You have no site assignment today.'}</p>}
          {active.length > 0 && (
            <div className="attendance-filters">
              <label>Find employee name or ID
                <input type="search" value={employeeSearch} onChange={(event) => setEmployeeSearch(event.target.value)} />
              </label>
              <label>Find site
                <input type="search" value={siteSearch} onChange={(event) => setSiteSearch(event.target.value)} />
              </label>
              <label>Status
                <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
                  <option value="">All statuses</option>
                  <option value="awaiting">{waitingLabel}</option>
                  <option value="on-site">{isOtherDate ? 'No check-out' : 'On site'}</option>
                  <option value="out">Checked out</option>
                  <option value="On time">On time</option>
                  <option value="Late arrival">Late arrival</option>
                  <option value="Check-in overdue">Check-in overdue</option>
                  <option value="Missed check-in">Missed check-in</option>
                </select>
              </label>
              {hasFilters && <button type="button" className="secondary" onClick={() => {
                setEmployeeSearch('')
                setSiteSearch('')
                setStatusFilter('')
              }}>Clear filters</button>}
            </div>
          )}
          {hasFilters && active.length > 0 && (
            <p className="empty" role="status">{visible.length === 0 ? 'No matching attendance records.' : 'Showing ' + visible.length + ' of ' + active.length}</p>
          )}
          <ul className="attendance">
            {visible.map((item) => (
              <li key={item.id}>
                <div>
                  <strong>{item.employee}</strong>
                  {item.employeeId && <span>ID {item.employeeId}</span>}
                  <span>{item.site}</span>
                  {item.shiftStart && <span>Shift starts at {item.shiftStart} IST</span>}
                  {item.shiftStatus && (
                    <span className={item.shiftStatus === 'On time' ? 'shift-on-time' : 'shift-attention'}>
                      {item.shiftStatus}
                    </span>
                  )}
                </div>
                {item.checkedInAt
                  ? <span className="arrival">Arrived at <time dateTime={item.checkedInAt}>{timeFormat.format(new Date(item.checkedInAt))}</time></span>
                  : isOtherDate || isAdmin ? <span>{waitingLabel}</span> : <button onClick={() => recordAttendance(item, 'check-in')} disabled={Boolean(pending)}>
                      {pending === 'check-in:' + item.id ? 'Checking location…' : 'GPS check-in'}
                    </button>}
                {item.checkedOutAt && (
                  <span className="departure">
                    Left at <time dateTime={item.checkedOutAt}>{timeFormat.format(new Date(item.checkedOutAt))}</time>
                    {' · '}{duration(item.checkedInAt, item.checkedOutAt)} on site
                  </span>
                )}
                {!isAdmin && !isOtherDate && item.checkedInAt && !item.checkedOutAt && (
                  <button className="secondary" onClick={() => recordAttendance(item, 'check-out')} disabled={Boolean(pending)}>
                    {pending === 'check-out:' + item.id ? 'Checking location…' : 'GPS check-out'}
                  </button>
                )}
                {isAdmin && item.day >= today && !item.checkedInAt && (
                  <AssignmentSiteEditor item={item} pending={pending} setPending={setPending} onSave={(records) => {
                    updateAssignments(records)
                    setSiteRevision((value) => value + 1)
                  }} />
                )}
                {isAdmin && item.day >= today && !item.workCompletedAt && (
                  <details className="site-report">
                    <summary>{item.workTitle ? 'Edit assigned work' : 'Add assigned work'}</summary>
                    <form className="report-form" key={JSON.stringify([item.workTitle, item.workInstructions])}
                      onSubmit={(event) => saveWork(event, item)}>
                      <label>Work title<input name="workTitle" required maxLength={120} defaultValue={item.workTitle ?? ''} /></label>
                      <label>Work instructions<textarea name="workInstructions" maxLength={1000} rows={3} defaultValue={item.workInstructions ?? ''} /></label>
                      <button disabled={Boolean(pending)}>Save work assignment</button>
                    </form>
                  </details>
                )}
                {item.workTitle && (
                  <section className="work-brief" aria-label="Assigned work">
                    <h3>{item.workTitle}</h3>
                    {item.workInstructions && <p>{item.workInstructions}</p>}
                    {item.workCompletedAt
                      ? <p className="arrival">Work completed at <time dateTime={item.workCompletedAt}>{timeFormat.format(new Date(item.workCompletedAt))}</time> IST</p>
                      : <p>{item.checkedInAt ? 'Work pending' : isFuture ? 'Scheduled work' : 'Check-in pending'}</p>}
                    {!isAdmin && !isOtherDate && item.checkedInAt && !item.workCompletedAt && (
                      <button disabled={Boolean(pending)} onClick={() => completeWork(item)}>Mark work complete</button>
                    )}
                  </section>
                )}
                {isAdmin && !isFuture && <AttendanceCorrection item={item} pending={pending} setPending={setPending} onSave={updateAssignments} />}
                {item.reportedAt && (
                  <details className="site-report">
                    <summary>Site report at <time dateTime={item.reportedAt}>{timeFormat.format(new Date(item.reportedAt))}</time></summary>
                    <dl>
                      <dt>Work progress</dt><dd>{item.progress}</dd>
                      {item.materials && <><dt>Materials used</dt><dd>{item.materials}</dd></>}
                      {item.issues && <><dt>Site issues</dt><dd>{item.issues}</dd></>}
                    </dl>
                    {Boolean(item.hasPhoto) && (
                      <a className="report-photo" href={'/api/attendance/' + item.id + '/photo'}>
                        <img src={'/api/attendance/' + item.id + '/photo'} alt={'Site report photo for ' + item.site} loading="lazy" />
                      </a>
                    )}
                  </details>
                )}
                {!isAdmin && !isOtherDate && item.checkedInAt && !item.reportedAt && (
                  <details className="site-report">
                    <summary>Write site report</summary>
                    <form className="report-form" onSubmit={(event) => submitReport(event, item)}>
                      <label>Work progress<textarea name="progress" required maxLength={1000} rows={3} /></label>
                      <label>Materials used<textarea name="materials" maxLength={500} rows={2} /></label>
                      <label>Site issues<textarea name="issues" maxLength={500} rows={2} /></label>
                      <label>Site photo (optional, up to 2 MB)
                        <input name="photo" type="file" accept="image/jpeg,image/png,image/webp" />
                      </label>
                      <button disabled={Boolean(pending)}>Submit site report</button>
                    </form>
                  </details>
                )}
              </li>
            ))}
          </ul>
          <p className="message" role="status">{message}</p>
        </section>
      </div>
      <footer>Local prototype. Attendance times use IST.</footer>
    </main>
  )
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <LoginGate />
  </StrictMode>,
)
