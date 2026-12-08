/** The part of a reply {@link appendVary} touches, so a reply of any server parameterization fits. */
export interface VaryReply {
  getHeader(name: string): unknown
  header(name: string, value: string): unknown
}

/**
 * Adds `names` to the reply's `Vary` header, keeping what is already there.
 *
 * Field names compare without regard to case and the first spelling is kept. `*` covers every header: one
 * already on the reply is left alone, and one among `names` replaces the list.
 */
export function appendVary(reply: VaryReply, names: readonly string[]): void {
  const current = reply.getHeader('vary')
  // Nothing to keep and one name to add: the merge below would set that name as it stands, `*` included.
  if (names.length === 1 && typeof current !== 'string' && !Array.isArray(current)) {
    reply.header('vary', names[0]!)
    return
  }

  // A header set from a list is handed back as one.
  const merged = (Array.isArray(current) ? current : [current])
    .filter(value => typeof value === 'string')
    .flatMap(value => value.split(','))
    .map(token => token.trim())
    .filter(Boolean)

  if (merged.includes('*')) {
    return
  }

  if (names.includes('*')) {
    reply.header('vary', '*')
    return
  }

  const seen = new Set(merged.map(name => name.toLowerCase()))
  for (const name of names) {
    const lower = name.toLowerCase()
    if (!seen.has(lower)) {
      seen.add(lower)
      merged.push(name)
    }
  }

  reply.header('vary', merged.join(', '))
}
