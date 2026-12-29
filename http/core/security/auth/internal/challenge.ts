/**
 * `value` as an RFC 9110 §5.6.4 quoted-string, the quotes included, without the characters no header value can carry.
 */
export function quotedString(value: string): string {
  return `"${value.replace(/[^\t\x20-\x7E\x80-\xFF]/g, '').replace(/["\\]/g, '\\$&')}"`
}

/** One RFC 9110 §11.6.1 challenge: the scheme, then the parameters that have a value. */
export function challenge(scheme: string, parameters: Record<string, string | undefined> = {}): string {
  const rendered = Object.entries(parameters)
    .filter((parameter): parameter is [string, string] => parameter[1] !== undefined)
    .map(([name, value]) => `${name}=${quotedString(value)}`)

  return rendered.length === 0 ? scheme : `${scheme} ${rendered.join(', ')}`
}
