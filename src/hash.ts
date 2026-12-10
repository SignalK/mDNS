/**
 * Deterministic JSON.stringify for resource record stuff
 *
 * Object keys are sorted so strings are always the same independent of
 * what order properties were added in. Strings are lowercased because
 * record names, TXT keys, SRV target names, etc. need to be compared
 * case-insensitively.
 *
 * @param  {*} val
 * @return {string}
 */
function stringify(val: unknown): string {
  if (typeof val === 'string') return JSON.stringify(val.toLowerCase())

  if (Array.isArray(val)) return `[${val.map(stringify)}]`

  // the type tag, not String(val): an object with its own toString or
  // valueOf, like a TXT key of that name, cannot be turned into a string
  if (
    typeof val === 'object' &&
    val !== null &&
    Object.prototype.toString.call(val) === '[object Object]'
  ) {
    // keys are compared in lower case, so sort them that way too: {B, a} and
    // {b, A} must give the same string
    const lower = (key: string) => key.toLowerCase()
    const str = Object.keys(val)
      .sort((a, b) =>
        lower(a) < lower(b) ? -1 : lower(a) > lower(b) ? 1 : a < b ? -1 : a > b ? 1 : 0
      )
      .map((key) => stringify(key) + ':' + stringify((val as Record<string, unknown>)[key]))
      .join(',')

    return `{${str}}`
  }

  return JSON.stringify(val)
}

/**
 * djb2 string hashing function
 *
 * @param  {string} str
 * @return {string} - 32b unsigned hex
 */
function djb2(str: string) {
  let hash = 5381
  let i = str.length

  // hash stays signed 32b with XOR operator
  while (i) hash = (hash * 33) ^ str.charCodeAt(--i)

  // coerce to unsigned to get strings without -'s
  return (hash >>> 0).toString(16)
}

/**
 * Takes any number of parameters and makes a string hash of them.
 * @return {...*} arguments
 */
export function hash(...args: unknown[]) {
  return djb2(stringify(args))
}

hash.stringify = stringify
