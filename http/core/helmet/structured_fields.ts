import { originProblem } from '../csrf/origin.js'
import { isSafeReturnPath } from '../security/auth/internal/remote/config.js'
import { configurationError } from '../server/error.js'

/**
 * The features of a `Permissions-Policy`, each named as on the wire (`clipboard-write`) or in camelCase
 * (`clipboardWrite`), mapped to the origins it is allowed for: `[]` for none, `['*']` for every origin, or `self` and
 * origins such as `https://maps.example`.
 */
export type PermissionsPolicyConfig = Readonly<Record<string, readonly string[]>>

/**
 * The endpoints of `Reporting-Endpoints`, each name (lower-case, as CSP's `report-to` names it) mapped to the URL
 * reports go to: an `https:` URL, an `http:` one on `localhost`, or a path on this server, such as `/reports`.
 */
export type ReportingEndpointsConfig = Readonly<Record<string, string>>

// An RFC 8941 key: what a dictionary member's name must be.
const KEY = /^[a-z*][a-z0-9_\-.*]*$/
const FEATURE_KEY = /^[a-z*][a-zA-Z0-9_\-.*]*$/
const VISIBLE = /^[\x21-\x7E]+$/
const LOOPBACK: ReadonlySet<string> = new Set(['localhost', '[::1]'])
// 127.0.0.0/8, as the URL parser writes an IPv4 host.
const IPV4_LOOPBACK = /^127(\.\d{1,3}){3}$/

/**
 * The `Permissions-Policy` value, an RFC 8941 dictionary: `camera=(), fullscreen=*, geolocation=(self
 * "https://maps.example")`.
 *
 * @throws ErrConfiguration naming `where` for a feature name or an allowlist the header cannot carry.
 */
export function permissionsPolicyValue(config: PermissionsPolicyConfig, where: string): string {
  const features = entriesOf(config, where, '"permissionsPolicy"', 'Write false to send no Permissions-Policy')

  const seen = new Set<string>()
  const members: string[] = []
  for (const [key, allowlist] of features) {
    const name = FEATURE_KEY.test(key) ? key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`) : key
    if (!KEY.test(name)) {
      throw refusal(
        where,
        `"${key}" is not a Permissions-Policy feature name`,
        'Write it as on the wire, such as "geolocation", or in camelCase, such as "clipboardWrite"',
      )
    }
    if (seen.has(name)) {
      throw refusal(where, `feature "${name}" is written twice`, `Write "${name}" once, in one spelling`)
    }
    seen.add(name)

    members.push(`${name}=${allowlistOf(name, allowlist, where)}`)
  }

  return members.join(', ')
}

/**
 * The `Reporting-Endpoints` value, an RFC 8941 dictionary of strings: `csp="https://reports.example/csp"`.
 *
 * @throws ErrConfiguration naming `where` for an endpoint name the header cannot carry, or a URL a browser would not
 * send reports to.
 */
export function reportingEndpointsValue(config: ReportingEndpointsConfig, where: string): string {
  const endpoints = entriesOf(config, where, '"reportingEndpoints"', 'Write false to send no Reporting-Endpoints')

  const members: string[] = []
  for (const [name, url] of endpoints) {
    if (!KEY.test(name)) {
      throw refusal(
        where,
        `"${name}" is not a reporting endpoint name: it is lower-case letters, digits, "_", "-", "." and "*"`,
        'Name it in lower case, such as "csp-endpoint"',
      )
    }
    if (typeof url !== 'string' || !VISIBLE.test(url) || !(isSafeReturnPath(url) || trustworthy(url))) {
      throw refusal(
        where,
        `reporting endpoint "${name}" must be an https URL, an http URL on localhost, or a path on this server`,
        'Write a URL such as "https://reports.example/csp"',
        'Write a path such as "/reports"',
      )
    }

    members.push(`${name}=${sfString(url)}`)
  }

  return members.join(', ')
}

function entriesOf(config: unknown, where: string, member: string, off: string): [string, unknown][] {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw refusal(where, `${member} must be an object, or false`, off)
  }

  const entries = Object.entries(config)
  if (entries.length === 0) {
    throw refusal(where, `${member} is empty`, off)
  }
  return entries
}

function allowlistOf(name: string, allowlist: unknown, where: string): string {
  if (!Array.isArray(allowlist) || !allowlist.every(item => typeof item === 'string')) {
    throw refusal(
      where,
      `feature "${name}" must be a list of origins`,
      `Write "${name}: []" to allow it nowhere`,
      `Write "${name}: ['self']" to allow it on this origin`,
    )
  }

  const items = allowlist as string[]
  if (items.includes('*')) {
    if (items.length > 1) {
      throw refusal(where, `feature "${name}" names "*" beside other origins`, `Write "${name}: ['*']" alone`)
    }
    return '*'
  }

  const out: string[] = []
  for (const item of items) {
    if (item === 'self') {
      out.push('self')
      continue
    }
    if (item === "'self'") {
      throw refusal(
        where,
        `feature "${name}" names "'self'": Permissions-Policy writes it without quotes`,
        'Write self, without quotes',
      )
    }

    const read = originProblem(item)
    if ('problem' in read) {
      // The item is left out of the message: a URL with credentials would print them.
      throw refusal(where, `an item of feature "${name}" is not an origin: ${read.problem}`, ...read.solutions)
    }
    out.push(sfString(read.origin))
  }

  return `(${out.join(' ')})`
}

// A browser sends reports only to a potentially trustworthy URL: `https:`, or `http:` on a loopback host.
function trustworthy(url: string): boolean {
  if (!URL.canParse(url)) {
    return false
  }

  const parsed = new URL(url)
  return (
    parsed.protocol === 'https:' ||
    (parsed.protocol === 'http:' && (LOOPBACK.has(parsed.hostname) || IPV4_LOOPBACK.test(parsed.hostname)))
  )
}

// An RFC 8941 string: in double quotes, with `\` and `"` escaped.
function sfString(text: string): string {
  return `"${text.replace(/[\\"]/g, char => `\\${char}`)}"`
}

function refusal(where: string, reason: string, ...solutions: string[]) {
  return configurationError(`Cannot ${where}: ${reason}`, ...solutions)
}
