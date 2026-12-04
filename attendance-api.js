import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createAccess } from './access.js'
import { createCorrections } from './attendance-corrections.js'
import { searchPlaces } from './site-search.js'
import { createTileProxy } from './map-tiles.js'
import { employeeIdKey, normalizeEmployeeId } from './employee-id.js'

const dayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
})

function distanceInMetres(site, position) {
  const radians = (degrees) => degrees * Math.PI / 180
  const lat = radians(position.latitude - site.latitude)
  const lon = radians(position.longitude - site.longitude)
  const h = Math.sin(lat / 2) ** 2
    + Math.cos(radians(site.latitude)) * Math.cos(radians(position.latitude)) * Math.sin(lon / 2) ** 2
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, h)))
}

function inRange(value, min, max) {
  return Number.isFinite(value) && value >= min && value <= max
}

function validCoordinates(value) {
  return inRange(value.latitude, -90, 90) && inRange(value.longitude, -180, 180)
}

const maxPhotoBytes = 2 * 1024 * 1024
const reportBodyLimit = Math.ceil(maxPhotoBytes / 3) * 4 + 16384

function siteDetails(body) {
  const name = typeof body?.site === 'string' ? body.site.trim() : ''
  if (!name || name.length > 100 || !validCoordinates(body)
    || !inRange(body.radius, 1, 10000) || !Number.isInteger(body.radius)) return null
  return name
}

async function readJson(request, limit) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new Error('Expected an application/json request.')
  }
  request.setEncoding('utf8')
  let body = ''
  for await (const chunk of request) {
    body += chunk
    if (body.length > limit) throw new Error('Request exceeds the size limit.')
  }
  const value = JSON.parse(body)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object.')
  return value
}

function readPhoto(value) {
  if (value === undefined) return { bytes: null, type: null }
  if (typeof value !== 'string' || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error('Choose a valid JPEG, PNG or WebP photo.')
  }
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length > maxPhotoBytes) throw new Error('The photo must be 2 MB or smaller.')

  let type
  if (bytes.length >= 12 && bytes.toString('hex', 0, 3) === 'ffd8ff') {
    type = 'image/jpeg'
  } else if (bytes.length >= 24 && bytes.toString('hex', 0, 8) === '89504e470d0a1a0a') {
    type = 'image/png'
  } else if (bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF'
    && bytes.toString('ascii', 8, 12) === 'WEBP') {
    type = 'image/webp'
  }
  if (!type) throw new Error('Choose a JPEG, PNG or WebP photo.')
  return { bytes, type }
}

function send(response, status, data) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  response.end(JSON.stringify(data))
}

function attendanceDay(query) {
  const value = query.get('date')
  return value === null ? dayFormat.format(new Date()) : parseDay(value)
}

function parseDay(value) {
  if (typeof value !== 'string') return
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) return
  const parsed = new Date(value + 'T00:00:00Z')
  if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value) return value
}

const exportTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})

function csvCell(value) {
  const text = String(value ?? '')
  const safe = /^[\s\uFEFF]*[=+\-@＝＋－＠]|^[\t\r\n]/u.test(text) ? "'" + text : text
  return '"' + safe.replaceAll('"', '""') + '"'
}

function shiftStatus(record, now) {
  if (!record.shiftStart) return ''
  const start = Date.parse(record.day + 'T' + record.shiftStart + ':00+05:30')
  if (record.checkedInAt) {
    return Date.parse(record.checkedInAt) <= start ? 'On time' : 'Late arrival'
  }
  if (record.day < dayFormat.format(now)) return 'Missed check-in'
  return now.getTime() > start ? 'Check-in overdue' : ''
}

function withShiftStatus(records) {
  const now = new Date()
  return records.map((record) => ({ ...record, shiftStatus: shiftStatus(record, now) }))
}

function workDetails(body) {
  const title = typeof body.workTitle === 'string' ? body.workTitle.trim() : ''
  const instructions = typeof body.workInstructions === 'string' ? body.workInstructions.trim() : ''
  if (title.length > 120 || instructions.length > 1000 || (instructions && !title)) return null
  return { title, instructions }
}

function exportAttendance(response, period, records) {
  const headings = ['Date (IST)', 'Employee ID', 'Employee', 'Site', 'Status', 'Arrival (IST)', 'Departure (IST)',
    'Minutes on site', 'Shift start (IST)', 'Shift status', 'Report time (IST)', 'Work progress', 'Materials used', 'Site issues', 'Attendance corrected', 'Assigned work', 'Work instructions', 'Work completed (IST)']
  const time = (timestamp) => timestamp && exportTime.format(new Date(timestamp))
  const today = dayFormat.format(new Date())
  const rows = records.map((record) => [
    record.day, record.employeeId, record.employee, record.site,
    record.checkedOutAt ? 'Checked out' : record.checkedInAt ? 'Checked in' : record.day > today ? 'Scheduled' : 'Awaiting check-in',
    time(record.checkedInAt), time(record.checkedOutAt),
    record.checkedOutAt ? Math.floor((Date.parse(record.checkedOutAt) - Date.parse(record.checkedInAt)) / 60000) : '',
    record.shiftStart, record.shiftStatus, time(record.reportedAt), record.progress, record.materials, record.issues, record.wasCorrected ? 'Yes' : '',
    record.workTitle, record.workInstructions, time(record.workCompletedAt),
  ])
  response.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename="attendance-' + period + '.csv"',
    'Cache-Control': 'no-store',
  })
  response.end('\uFEFF' + [headings, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n')
}

export function createAttendanceHandler({ dataDirectory = '.data', publicOrigin, logError }) {
  mkdirSync(dataDirectory, { recursive: true })
  const database = new DatabaseSync(join(dataDirectory, 'attendance.sqlite'))
  database.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS assignments (
      id TEXT PRIMARY KEY,
      day TEXT NOT NULL,
      employee TEXT NOT NULL,
      employeeKey TEXT NOT NULL,
      site TEXT NOT NULL,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      radius INTEGER NOT NULL,
      checkedInAt TEXT,
      UNIQUE(day, employeeKey)
    );
    CREATE TABLE IF NOT EXISTS departures (
      assignmentId TEXT PRIMARY KEY REFERENCES assignments(id),
      checkedOutAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS site_reports (
      assignmentId TEXT PRIMARY KEY REFERENCES assignments(id),
      progress TEXT NOT NULL,
      materials TEXT NOT NULL,
      issues TEXT NOT NULL,
      reportedAt TEXT NOT NULL
    );
  `)
  database.exec('BEGIN IMMEDIATE')
  try {
    const columns = database.prepare('PRAGMA table_info(assignments)').all()
    if (!columns.some((column) => column.name === 'shiftStart')) {
      database.exec('ALTER TABLE assignments ADD COLUMN shiftStart TEXT')
    }
    if (!columns.some((column) => column.name === 'employeeId')) {
      database.exec('ALTER TABLE assignments ADD COLUMN employeeId TEXT')
    }
    if (!columns.some((column) => column.name === 'workTitle')) {
      database.exec('ALTER TABLE assignments ADD COLUMN workTitle TEXT; ALTER TABLE assignments ADD COLUMN workInstructions TEXT; ALTER TABLE assignments ADD COLUMN workCompletedAt TEXT')
    }
    if (!columns.some((column) => column.name === 'siteUpdatedAt')) {
      database.exec('ALTER TABLE assignments ADD COLUMN siteUpdatedAt TEXT')
    }
    const reportColumns = database.prepare('PRAGMA table_info(site_reports)').all()
    if (!reportColumns.some((column) => column.name === 'photo')) {
      database.exec('ALTER TABLE site_reports ADD COLUMN photo BLOB; ALTER TABLE site_reports ADD COLUMN photoType TEXT')
    }
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    database.close()
    throw error
  }
  const savedSites = database.prepare(`
    SELECT id, site, latitude, longitude, radius
    FROM (
      SELECT id, site, latitude, longitude, radius,
        ROW_NUMBER() OVER (PARTITION BY lower(trim(site)) ORDER BY siteUpdatedAt DESC NULLS LAST, rowid DESC) AS newest
      FROM assignments
    )
    WHERE newest = 1 ORDER BY site COLLATE NOCASE
  `)
  const corrections = createCorrections(database)
  const selectRows = (filter) => database.prepare(`
    SELECT assignments.id, day, employeeId, employee, site, shiftStart, workTitle, workInstructions, workCompletedAt, checkedInAt, checkedOutAt, progress, materials, issues, reportedAt, photo IS NOT NULL AS hasPhoto, EXISTS (SELECT 1 FROM attendance_corrections WHERE attendance_corrections.assignmentId = assignments.id) AS wasCorrected
    FROM assignments LEFT JOIN site_reports ON site_reports.assignmentId = assignments.id
    LEFT JOIN departures ON departures.assignmentId = assignments.id
    WHERE ${filter} ORDER BY day, assignments.rowid
  `)
  const listRange = selectRows('day BETWEEN ? AND ?')
  const employeeRows = selectRows('day = ? AND employeeKey = ? AND employeeId IS ?')
  const list = (day) => withShiftStatus(listRange.all(day, day))
  const findPhoto = database.prepare('SELECT photo, photoType, employeeKey, employeeId FROM site_reports JOIN assignments ON assignmentId = assignments.id WHERE assignmentId = ? AND photo IS NOT NULL')
  const saveReport = database.prepare(`
    INSERT INTO site_reports (assignmentId, progress, materials, issues, reportedAt, photo, photoType)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(assignmentId) DO NOTHING
  `)
  const find = database.prepare('SELECT assignments.*, checkedOutAt FROM assignments LEFT JOIN departures ON departures.assignmentId = assignments.id WHERE id = ? AND day = ?')
  const insert = database.prepare(`
    INSERT INTO assignments (id, day, employee, employeeKey, site, latitude, longitude, radius, shiftStart, employeeId, workTitle, workInstructions, siteUpdatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(day, employeeKey) DO NOTHING
  `)
  const checkOut = database.prepare(`
    INSERT INTO departures (assignmentId, checkedOutAt) VALUES (?, ?)
    ON CONFLICT(assignmentId) DO NOTHING
  `)
  const assignedSite = database.prepare('SELECT day, site, latitude, longitude, radius FROM assignments WHERE id = ?')
  const saveAssignedSite = database.prepare(`
    UPDATE assignments SET site = ?, latitude = ?, longitude = ?, radius = ?, siteUpdatedAt = ?
    WHERE id = ? AND day >= ? AND checkedInAt IS NULL
      AND site = ? AND latitude = ? AND longitude = ? AND radius = ?
  `)
  const findWork = database.prepare('SELECT day FROM assignments WHERE id = ?')
  const updateWork = database.prepare('UPDATE assignments SET workTitle = ?, workInstructions = ? WHERE id = ? AND workCompletedAt IS NULL')
  const completeWork = database.prepare(`
    UPDATE assignments SET workCompletedAt = ?
    WHERE id = ? AND workTitle = ? AND COALESCE(workInstructions, '') = ? AND workCompletedAt IS NULL
  `)
  const checkIn = database.prepare('UPDATE assignments SET checkedInAt = ? WHERE id = ? AND checkedInAt IS NULL AND latitude = ? AND longitude = ? AND radius = ?')

  const access = createAccess(database, readJson, send, dataDirectory, Boolean(publicOrigin))

  const getTile = createTileProxy(database)

  async function handle(request, response) {
    const [route, query] = request.url.split('?')
    const origin = request.headers.origin
    const expectedOrigin = publicOrigin ?? (request.socket.encrypted ? 'https://' : 'http://') + request.headers.host
    if (request.method === 'POST' && origin && origin !== expectedOrigin) {
      send(response, 403, { error: 'Cross-origin changes are not allowed.' })
      return
    }
    const user = access.currentUser(request)
    if (await access.handle(request, response, route, user)) return
    if (!user) {
      send(response, 401, { error: 'Sign in to view attendance.' })
      return
    }
    const isAdmin = user.role === 'admin'
    const personalList = (day) => isAdmin ? list(day) : withShiftStatus(employeeRows.all(day, user.employeeKey, user.employeeId))
    const tileRoute = route.match(/^\/tiles\/(\d{1,2})\/(\d{1,6})\/(\d{1,6})\.png$/)
    if (request.method === 'GET' && tileRoute) {
      if (!isAdmin) {
        send(response, 403, { error: 'Admin access is required.' })
        return
      }
      const referer = request.headers.referer
      const safeReferer = referer?.startsWith(expectedOrigin + '/') ? expectedOrigin + '/' : undefined
      const [, z, x, y] = tileRoute
      const tile = await getTile(Number(z), Number(x), Number(y), safeReferer)
      if (tile.status !== 200) {
        send(response, tile.status, { error: 'Map tile unavailable.' })
        return
      }
      response.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': tile.bytes.length,
        'Cache-Control': tile.maxAge ? 'private, max-age=' + tile.maxAge : 'no-store',
      })
      response.end(tile.bytes)
      return
    }

    if (request.method === 'GET' && route === '/site-search') {
      if (!isAdmin) {
        send(response, 403, { error: 'Admin access is required.' })
        return
      }
      const result = await searchPlaces(new URLSearchParams(query).get('q'))
      send(response, result.status, result.error ? { error: result.error } : result.results)
      return
    }
    const siteRoute = route.match(/^\/([0-9a-f-]{36})\/site$/)
    if (siteRoute && (request.method === 'GET' || request.method === 'POST')) {
      if (!isAdmin) {
        send(response, 403, { error: 'Admin access is required.' })
        return
      }
      const id = siteRoute[1]
      const current = assignedSite.get(id)
      if (!current) {
        send(response, 404, { error: 'Assignment not found.' })
        return
      }
      if (request.method === 'GET') {
        send(response, 200, { site: current.site, latitude: current.latitude, longitude: current.longitude, radius: current.radius })
        return
      }

      let body
      try {
        body = await readJson(request, 8192)
      } catch (error) {
        send(response, 400, { error: error.message })
        return
      }
      const site = siteDetails(body)
      if (!site) {
        send(response, 400, { error: 'Enter a valid site, coordinates, and radius.' })
        return
      }
      const now = new Date()
      const expected = siteDetails(body.expected)
      if (!expected || !saveAssignedSite.run(site, body.latitude, body.longitude, body.radius, now.toISOString(),
        id, dayFormat.format(now), expected, body.expected.latitude, body.expected.longitude, body.expected.radius).changes) {
        send(response, 409, { error: 'Site changed or check-in has started. Reload the assignment before editing.' })
        return
      }
      send(response, 200, list(current.day))
      return
    }
    const editWorkRoute = route.match(/^\/([0-9a-f-]{36})\/work$/)
    if (request.method === 'POST' && editWorkRoute) {
      if (!isAdmin) {
        send(response, 403, { error: 'Admin access is required.' })
        return
      }
      let body
      try {
        body = await readJson(request, 8192)
      } catch (error) {
        send(response, 400, { error: error.message })
        return
      }
      const work = workDetails(body)
      if (!work?.title) {
        send(response, 400, { error: 'Enter a work title (up to 120 characters) and optional instructions (up to 1,000).' })
        return
      }
      const id = editWorkRoute[1]
      const assignment = findWork.get(id)
      if (!assignment) {
        send(response, 404, { error: 'Assignment not found.' })
        return
      }
      if (assignment.day < dayFormat.format(new Date()) || !updateWork.run(work.title, work.instructions, id).changes) {
        send(response, 409, { error: 'Work can only be edited for current or future incomplete assignments.' })
        return
      }
      send(response, 200, list(assignment.day))
      return
    }
    const correctionRoute = route.match(/^\/([0-9a-f-]{36})\/corrections$/)
    if (correctionRoute && (request.method === 'GET' || request.method === 'POST')) {
      if (!isAdmin) {
        send(response, 403, { error: 'Admin access is required.' })
        return
      }
      const id = correctionRoute[1]
      if (request.method === 'GET') {
        send(response, 200, corrections.history(id))
        return
      }
      let body
      try {
        body = await readJson(request, 8192)
      } catch (error) {
        send(response, 400, { error: error.message })
        return
      }
      try {
        const result = corrections.correct(id, body)
        if (result.error) send(response, result.status, { error: result.error })
        else send(response, 200, { records: list(result.day), history: corrections.history(id) })
      } catch (error) {
        logError(error.message)
        send(response, 500, { error: 'Attendance correction could not be saved.' })
      }
      return
    }
    const photoRoute = route.match(/^\/([0-9a-f-]{36})\/photo$/)
    if (request.method === 'GET' && photoRoute) {
      const attachment = findPhoto.get(photoRoute[1])
      if (!attachment || (!isAdmin && (attachment.employeeKey !== user.employeeKey || attachment.employeeId !== user.employeeId))) {
        send(response, 404, { error: 'Site report photo not found.' })
        return
      }
      response.writeHead(200, {
        'Content-Type': attachment.photoType,
        'Content-Length': attachment.photo.byteLength,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      })
      response.end(Buffer.from(attachment.photo))
      return
    }
    if (!isAdmin && (route === '/sites' || route === '/export' || route === '/employees' || route === '/bulk-assign' || (request.method === 'POST' && route === '/'))) {
      send(response, 403, { error: 'Admin access is required.' })
      return
    }
    if (request.method === 'GET' && route === '/employees') {
      send(response, 200, access.directory())
      return
    }
    if (request.method === 'GET' && route === '/sites') {
      try {
        send(response, 200, savedSites.all())
      } catch (error) {
        logError(error.message)
        send(response, 500, { error: 'Saved sites could not be loaded.' })
      }
      return
    }
    if (request.method === 'GET' && (route === '/' || route === '/export')) {
      const params = new URLSearchParams(query)
      const month = params.get('month')
      if (month !== null && (route !== '/export' || params.has('date') || !/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month))) {
        send(response, 400, { error: 'Use a valid YYYY-MM month for monthly export.' })
        return
      }
      const day = month === null ? attendanceDay(params) : null
      if (month === null && !day) {
        send(response, 400, { error: 'Use a valid YYYY-MM-DD attendance date.' })
        return
      }
      try {
        const rows = month === null ? personalList(day) : withShiftStatus(listRange.all(month + '-01', month + '-31'))
        if (route === '/export') {
          exportAttendance(response, month ?? day, rows)
        } else {
          send(response, 200, rows)
        }
      } catch (error) {
        logError(error.message)
        send(response, 500, { error: 'Attendance could not be loaded. Try again.' })
      }
      return
    }

    const match = route.match(/^\/([0-9a-f-]{36})\/(check-in|check-out|report|complete-work)$/)
    if (request.method !== 'POST' || (route !== '/' && route !== '/bulk-assign' && !match)) {
      send(response, 404, { error: 'Attendance endpoint not found.' })
      return
    }

    let body
    try {
      body = await readJson(request, match?.[2] === 'report' ? reportBodyLimit : 8192)
    } catch (error) {
      send(response, 400, { error: error.message })
      return
    }
    const now = new Date()
    const day = dayFormat.format(now)

    try {
      if (!match) {
        const assignmentDay = body.day === undefined ? day : parseDay(body.day)
        if (!assignmentDay || assignmentDay < day) {
          send(response, 400, { error: 'Choose today or a future assignment date (IST).' })
          return
        }
        const site = siteDetails(body)
        if (!site) {
          send(response, 400, { error: 'Enter a valid site, coordinates, and radius.' })
          return
        }

        const shiftStart = body.shiftStart === undefined || body.shiftStart === '' ? null : body.shiftStart
        if (shiftStart !== null && (typeof shiftStart !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(shiftStart))) {
          send(response, 400, { error: 'Enter a valid shift start time (IST).' })
          return
        }

        const work = workDetails(body)
        if (!work) {
          send(response, 400, { error: 'Use a title of up to 120 characters and optional instructions of up to 1,000 characters.' })
          return
        }

        function assignEmployee(employeeId, employee) {
          return Number(insert.run(randomUUID(), assignmentDay, employee, employeeIdKey(employeeId), site,
            body.latitude, body.longitude, body.radius, shiftStart, employeeId, work.title || null, work.instructions || null, now.toISOString()).changes)
        }

        if (route === '/bulk-assign') {
          if (!Array.isArray(body.employeeIds) || body.employeeIds.length < 1 || body.employeeIds.length > 200) {
            send(response, 400, { error: 'Select between 1 and 200 employees.' })
            return
          }
          const ids = new Set(body.employeeIds.map(normalizeEmployeeId))
          const directory = new Map(access.directory().map((entry) => [entry.employeeId, entry.employee]))
          if ([...ids].some((id) => !directory.has(id))) {
            send(response, 400, { error: 'One or more employee IDs are invalid or missing from Employee access.' })
            return
          }
          let assigned = 0
          database.exec('BEGIN IMMEDIATE')
          try {
            for (const id of ids) assigned += assignEmployee(id, directory.get(id))
            database.exec('COMMIT')
          } catch (error) {
            database.exec('ROLLBACK')
            throw error
          }
          send(response, 200, { records: list(assignmentDay), day: assignmentDay, assigned, skipped: ids.size - assigned })
          return
        }

        const employeeId = normalizeEmployeeId(body.employeeId)
        const employee = access.employeeName(employeeId)
        if (!employee) {
          send(response, 400, { error: 'Enter an employee ID registered under Employee credentials.' })
          return
        }

        if (!assignEmployee(employeeId, employee)) {
          send(response, 409, { error: 'This employee already has an assignment on that date.' })
          return
        }
        const records = list(assignmentDay)
        send(response, 201, body.day === undefined ? records : { records, day: assignmentDay })
        return
      }

      const assignment = find.get(match[1], day)
      if (isAdmin) {
        send(response, 403, { error: 'Employees record their own check-in, check-out and site report.' })
        return
      }
      if (!assignment || assignment.employeeKey !== user.employeeKey || assignment.employeeId !== user.employeeId) {
        send(response, 404, { error: 'This assignment is unavailable today.' })
        return
      }
      if (match[2] === 'complete-work') {
        if (!assignment.workTitle || !assignment.checkedInAt) {
          send(response, 409, { error: 'An assigned task and check-in are required before completing work.' })
          return
        }
        if (assignment.workTitle !== body.expectedTitle || (assignment.workInstructions ?? '') !== body.expectedInstructions) {
          send(response, 409, { error: 'Work instructions changed. Review the latest assignment before completing it.' })
          return
        }
        const result = completeWork.run(now.toISOString(), assignment.id, body.expectedTitle, body.expectedInstructions)
        if (!result.changes && !assignment.workCompletedAt) {
          send(response, 409, { error: 'Work changed. Review the latest assignment.' })
          return
        }
        send(response, 200, personalList(day))
        return
      }
      if (match[2] === 'report') {
        if (!assignment.checkedInAt) {
          send(response, 409, { error: 'Check in before submitting a site report.' })
          return
        }
        const progress = typeof body.progress === 'string' ? body.progress.trim() : ''
        const materials = typeof body.materials === 'string' ? body.materials.trim() : ''
        const issues = typeof body.issues === 'string' ? body.issues.trim() : ''
        if (!progress || progress.length > 1000 || materials.length > 500 || issues.length > 500) {
          send(response, 400, { error: 'Progress is required and allows 1,000 characters. Materials and issues allow 500 each.' })
          return
        }
        let photo
        try {
          photo = readPhoto(body.photo)
        } catch (error) {
          send(response, 400, { error: error.message })
          return
        }
        const result = saveReport.run(assignment.id, progress, materials, issues, now.toISOString(), photo.bytes, photo.type)
        if (result.changes === 0) {
          send(response, 409, { error: 'A site report has already been submitted for this assignment.' })
          return
        }
        send(response, 201, personalList(day))
        return
      }

      const isDeparture = match[2] === 'check-out'
      if (isDeparture && !assignment.checkedInAt) {
        send(response, 409, { error: 'Check in before checking out.' })
        return
      }
      if (isDeparture ? assignment.checkedOutAt : assignment.checkedInAt) {
        send(response, 200, personalList(day))
        return
      }
      if (!validCoordinates(body) || !Number.isFinite(body.accuracy) || body.accuracy < 0) {
        send(response, 400, { error: 'Valid GPS coordinates and accuracy are required.' })
        return
      }

      const distance = distanceInMetres(assignment, body)
      if (distance > assignment.radius) {
        send(response, 422, { error: 'Attendance update declined. You are about ' + Math.round(distance) + ' m from the site centre.' })
        return
      }
      if (distance + body.accuracy > assignment.radius) {
        send(response, 422, { error: 'GPS accuracy is too low. Move closer to the site centre or try again outdoors.' })
        return
      }

      if (isDeparture) {
        const departure = new Date(Math.max(now.getTime(), Date.parse(assignment.checkedInAt)))
        checkOut.run(assignment.id, departure.toISOString())
      } else {
        const checked = checkIn.run(now.toISOString(), assignment.id, assignment.latitude, assignment.longitude, assignment.radius)
        if (!checked.changes && !find.get(assignment.id, day)?.checkedInAt) {
          send(response, 409, { error: 'The site location changed. Try check-in again.' })
          return
        }
      }
      send(response, 200, personalList(day))
    } catch (error) {
      logError(error.message)
      send(response, 500, { error: 'Attendance could not be saved. Try again.' })
    }
  }

  return { handle, close: () => database.close() }
}

function openAttendance(server) {
  const attendance = createAttendanceHandler({ logError: (message) => server.config.logger.error(message) })
  server.middlewares.use('/api/attendance', (request, response, next) => attendance.handle(request, response).catch(next))
  server.httpServer?.once('close', attendance.close)
}

export default function attendanceApi() {
  return {
    name: 'tracking-attendance-api',
    configureServer: openAttendance,
    configurePreviewServer: openAttendance,
  }
}
