const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/

function adjustedTime(value, day, original) {
  if (value === '') return original
  if (typeof value !== 'string' || !timePattern.test(value)) return undefined
  return new Date(day + 'T' + value + (value.length === 5 ? ':00' : '') + '+05:30').toISOString()
}

export function createCorrections(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS attendance_corrections (
      correctionId INTEGER PRIMARY KEY,
      assignmentId TEXT NOT NULL REFERENCES assignments(id),
      previousArrival TEXT,
      previousDeparture TEXT,
      arrival TEXT NOT NULL,
      departure TEXT,
      reason TEXT NOT NULL,
      correctedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS attendance_corrections_assignment
    ON attendance_corrections (assignmentId, correctionId);
  `)
  const find = database.prepare(`
    SELECT day, checkedInAt, checkedOutAt FROM assignments
    LEFT JOIN departures ON departures.assignmentId = assignments.id
    WHERE assignments.id = ?
  `)
  const historyQuery = database.prepare(`
    SELECT correctionId, previousArrival, previousDeparture, arrival, departure, reason, correctedAt
    FROM attendance_corrections WHERE assignmentId = ? ORDER BY correctionId DESC
  `)
  const updateArrival = database.prepare('UPDATE assignments SET checkedInAt = ? WHERE id = ?')
  const updateDeparture = database.prepare(`
    INSERT INTO departures (assignmentId, checkedOutAt) VALUES (?, ?)
    ON CONFLICT(assignmentId) DO UPDATE SET checkedOutAt = excluded.checkedOutAt
  `)
  const log = database.prepare(`
    INSERT INTO attendance_corrections
      (assignmentId, previousArrival, previousDeparture, arrival, departure, reason, correctedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  const history = (id) => historyQuery.all(id)

  function correct(id, body) {
    const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
    if (!reason || reason.length > 500) return { status: 400, error: 'Enter a correction reason of up to 500 characters.' }

    database.exec('BEGIN IMMEDIATE')
    let committed = false
    try {
      const record = find.get(id)
      if (!record) return { status: 404, error: 'Assignment not found.' }
      if (body.expectedArrival !== record.checkedInAt || body.expectedDeparture !== record.checkedOutAt) {
        return { status: 409, error: 'Attendance changed. Review the latest times before submitting again.' }
      }
      const arrival = adjustedTime(body.arrival, record.day, record.checkedInAt)
      const departure = adjustedTime(body.departure, record.day, record.checkedOutAt)
      const now = new Date()
      if (!arrival || departure === undefined || Date.parse(arrival) > now.getTime()
        || (departure && (Date.parse(departure) < Date.parse(arrival) || Date.parse(departure) > now.getTime()))) {
        return { status: 400, error: 'Enter a valid arrival and an optional later departure. Times must be on this assignment date and cannot be in the future.' }
      }
      if (arrival === record.checkedInAt && departure === record.checkedOutAt) {
        return { status: 400, error: 'Enter a different arrival or departure time.' }
      }
      updateArrival.run(arrival, id)
      if (departure) updateDeparture.run(id, departure)
      log.run(id, record.checkedInAt, record.checkedOutAt, arrival, departure, reason, now.toISOString())
      database.exec('COMMIT')
      committed = true
      return { status: 200, day: record.day }
    } finally {
      if (!committed) database.exec('ROLLBACK')
    }
  }
  return { correct, history }
}
