const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i

export function isName(value) {
  return typeof value === 'string' && NAME.test(value)
}

export function assertName(value, what) {
  if (!isName(value)) throw new Error(`${what} must be 1 to 32 letters, digits, "_" or "-"`)
}
