import { defaultCSPDirectives, type ContentSecurityPolicyConfig } from '@caffeinejs/http'

export interface ViteCSPOptions {
  /**
   * Whether Vite serves the front end: the value `ViteBuilder.dev` is given. Never `true` in production, where a page
   * could then run scripts from any port of the visitor's machine.
   */
  readonly dev: boolean
  /** Where the browser reaches Vite, written as a CSP source. Default `'http://localhost:*'`, any port. */
  readonly origin?: string
}

type Directives = NonNullable<ContentSecurityPolicyConfig['directives']>

/**
 * Allows Vite's development server in the policy given to `helmet()`, whose defaults still apply. Changes nothing when
 * `dev` is `false`.
 */
export function viteCSP(
  csp: ContentSecurityPolicyConfig | boolean | undefined,
  { dev, origin = 'http://localhost:*' }: ViteCSPOptions,
): ContentSecurityPolicyConfig | boolean {
  const policy = csp ?? true
  if (!dev || policy === false) {
    return policy
  }

  const config = policy === true ? {} : policy
  const written: Directives = config.directives ?? {}
  const defaults: Directives = config.useDefaults === false ? {} : defaultCSPDirectives()
  const directives: Record<string, readonly string[] | null> = { ...written }

  // The application may have written `scriptSrc` or `script-src`: two spellings in one policy are refused.
  const keyOf = (name: string): string => Object.keys(written).find(key => wireName(key) === name) ?? name
  const sourcesOf = (name: string): readonly string[] | null | undefined => {
    const key = keyOf(name)

    return Object.hasOwn(written, key) ? written[key] : defaults[name]
  }
  // `names` holds the directive, then those a browser reads in its place when the policy lacks it.
  const allow = (names: readonly [string, ...string[]], ...added: string[]): void => {
    const sources = names.map(sourcesOf).find(found => found !== undefined && found !== null) ?? []
    // A browser ignores 'none' beside another source.
    const none = sources.length === 1 && sources[0]!.toLowerCase() === "'none'"
    directives[keyOf(names[0])] = none ? added : [...sources, ...added]
  }

  for (const name of ['script-src', 'style-src', 'font-src', 'img-src', 'media-src']) {
    allow([name, 'default-src'], origin)
  }
  // Where the policy has one, a browser reads it instead of `script-src` or `style-src` for a tag.
  for (const name of ['script-src-elem', 'style-src-elem']) {
    if (sourcesOf(name)) {
      allow([name], origin)
    }
  }
  // Vite's client listens on a socket, which a source for `http` or without a scheme does not cover, and waits for a
  // restart in a worker.
  const secure = /^https:/i.test(origin)
  const socket = `${secure ? 'wss' : 'ws'}://${origin.replace(/^https?:\/\//i, '')}`
  allow(['connect-src', 'default-src'], origin, socket)
  allow(['worker-src', 'child-src', 'script-src', 'default-src'], 'blob:')

  // Safari follows it on localhost, and every browser does elsewhere: Vite answers no HTTPS there.
  if (!secure) {
    directives[keyOf('upgrade-insecure-requests')] = null
  }

  // Each setting is read by name: a class may hold it in a getter, which a spread leaves out.
  const { useDefaults, reportOnly, nonceDirectives } = config

  return { ...config, useDefaults, reportOnly, nonceDirectives, directives }
}

/** `scriptSrc` as `script-src`. */
function wireName(key: string): string {
  return key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)
}
