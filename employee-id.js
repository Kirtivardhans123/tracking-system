const idPrefix = '#employee-id#:'

export function normalizeEmployeeId(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(trimmed) ? trimmed.toUpperCase() : null
}

export function employeeIdKey(employeeId) {
  return idPrefix + employeeId
}
