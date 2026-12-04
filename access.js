import { createHash, randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { employeeIdKey, normalizeEmployeeId } from './employee-id.js'

const cookieName = 'tracking_access'

function newCode() {
  return randomBytes(24).toString('base64url')
}

function digest(code) {
  return createHash('sha256').update(code).digest('hex')
}

function adminDigest(dataDirectory) {
  const adminPath = join(dataDirectory, 'admin-access.txt')
  try {
    writeFileSync(adminPath, newCode() + '\n', { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  const code = readFileSync(adminPath, 'utf8').trim()
  if (!/^[A-Za-z0-9_-]{32}$/.test(code)) throw new Error('Invalid admin access file.')
  return digest(code)
}

function setAccessCookie(request, response, code, maxAge, secureCookies) {
  const secure = (secureCookies || request.socket.encrypted) ? '; Secure' : ''
  response.setHeader('Set-Cookie',
    cookieName + '=' + code + '; Path=/api/attendance; Max-Age=' + maxAge + '; HttpOnly; SameSite=Strict' + secure)
}

export function createAccess(database, readJson, send, dataDirectory, secureCookies) {
  const admin = adminDigest(dataDirectory)
  database.exec(`
    CREATE TABLE IF NOT EXISTS employee_access (
      employeeKey TEXT PRIMARY KEY,
      employee TEXT NOT NULL,
      codeHash TEXT NOT NULL UNIQUE
    );
  `)
  database.exec('BEGIN IMMEDIATE')
  try {
    const columns = database.prepare('PRAGMA table_info(employee_access)').all()
    if (!columns.some((column) => column.name === 'employeeId')) {
      database.exec('ALTER TABLE employee_access ADD COLUMN employeeId TEXT')
    }
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
  const lookup = database.prepare('SELECT employeeKey, employee, employeeId FROM employee_access WHERE codeHash = ?')
  const grant = database.prepare(`
    INSERT INTO employee_access (employeeKey, employee, codeHash, employeeId) VALUES (?, ?, ?, ?)
    ON CONFLICT(employeeKey) DO UPDATE SET employee = excluded.employee, codeHash = excluded.codeHash, employeeId = excluded.employeeId
  `)

  function identify(code) {
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(code)) return null
    const hash = digest(code)
    if (hash === admin) return { role: 'admin' }
    const employee = lookup.get(hash)
    return employee ? { role: 'employee', ...employee } : null
  }

  function currentUser(request) {
    const cookie = request.headers.cookie?.split(/;\s*/).find((entry) => entry.startsWith(cookieName + '='))
    return identify(cookie?.slice(cookieName.length + 1))
  }

  async function handle(request, response, route, user) {
    if (route === '/session' && request.method === 'GET') {
      send(response, 200, { user })
      return true
    }
    if (route === '/logout' && request.method === 'POST') {
      setAccessCookie(request, response, '', 0, secureCookies)
      send(response, 200, { user: null })
      return true
    }
    if (request.method !== 'POST' || (route !== '/login' && route !== '/employee-access')) return false
    if (route === '/employee-access' && user?.role !== 'admin') {
      send(response, 403, { error: 'Admin access is required.' })
      return true
    }

    let body
    try {
      body = await readJson(request, 8192)
    } catch (error) {
      send(response, 400, { error: error.message })
      return true
    }
    if (route === '/login') {
      const code = typeof body.password === 'string' ? body.password.trim() : ''
      const loginId = typeof body.loginId === 'string' ? body.loginId.trim().toLowerCase() : ''
      const identity = identify(code)
      const expectedLogin = identity?.role === 'admin' ? 'admin' : (identity?.employeeId ?? identity?.employee)?.toLowerCase()
      if (!identity || !loginId || loginId !== expectedLogin) {
        send(response, 401, { error: 'Invalid login ID or password.' })
      } else {
        setAccessCookie(request, response, code, 12 * 60 * 60, secureCookies)
        send(response, 200, { user: identity })
      }
      return true
    }

    const employee = typeof body.employee === 'string' ? body.employee.trim() : ''
    if (!employee || employee.length > 80) {
      send(response, 400, { error: 'Enter the employee name.' })
      return true
    }
    const code = newCode()
    const employeeId = normalizeEmployeeId(body.employeeId)
    if (!employeeId || employeeId === 'ADMIN') {
      send(response, 400, { error: 'Enter a valid employee ID using letters, numbers, underscores or hyphens.' })
      return true
    }
    grant.run(employeeIdKey(employeeId), employee, digest(code), employeeId)
    send(response, 201, { employee, employeeId, password: code })
    return true
  }

  const directoryQuery = database.prepare(`
    SELECT employeeId, employee FROM employee_access
    WHERE employeeId IS NOT NULL ORDER BY employee COLLATE NOCASE, employeeId
  `)
  const employeeById = database.prepare('SELECT employee FROM employee_access WHERE employeeKey = ? AND employeeId = ?')
  return {
    currentUser, handle,
    directory: () => directoryQuery.all(),
    employeeName: (employeeId) => employeeId && employeeById.get(employeeIdKey(employeeId), employeeId)?.employee,
  }
}
