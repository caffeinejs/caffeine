import {
  createWebApplication,
  cspNonce,
  ErrConfiguration,
  helmet,
  Router,
  type ContentSecurityPolicyConfig,
} from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { afterEach, describe, expect, it } from 'vitest'

import { viteCSP } from './csp.js'

/** What the helper adds unless it is given an address. */
const VITE = 'http://localhost:*'

describe('viteCSP()', () => {
  let app: { close(): Promise<void> } | undefined

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  async function headersOf(csp: ContentSecurityPolicyConfig | boolean): Promise<Headers> {
    await app?.close()
    const server = createWebApplication({ adapter: node() })
      .use(helmet(h => h.contentSecurityPolicy(csp)))
      .mount(new Router('/').get('/').handler(() => 'ok'))
    app = server
    await server.bootstrap()

    return (await server.request('/')).headers
  }

  async function directivesOf(csp: ContentSecurityPolicyConfig | boolean): Promise<Record<string, string>> {
    const header = (await headersOf(csp)).get('content-security-policy')!

    return Object.fromEntries(
      header.split('; ').map(directive => {
        const [name, ...sources] = directive.split(' ')

        return [name, sources.join(' ')]
      }),
    )
  }

  it('allows Vite beside the default sources, in each directive that loads from it', async () => {
    expect(await directivesOf(viteCSP(undefined, { dev: true }))).toEqual({
      'default-src': "'self'",
      'base-uri': "'self'",
      'font-src': `'self' https: data: ${VITE}`,
      'form-action': "'self'",
      'frame-ancestors': "'self'",
      'img-src': `'self' data: ${VITE}`,
      'object-src': "'none'",
      'script-src': `'self' ${VITE}`,
      'script-src-attr': "'none'",
      'style-src': `'self' https: 'unsafe-inline' ${VITE}`,
      'media-src': `'self' ${VITE}`,
      'connect-src': `'self' ${VITE} ws://localhost:*`,
      'worker-src': "'self' blob:",
    })
  })

  it.each<{ csp: ContentSecurityPolicyConfig | true | undefined }>([
    { csp: undefined },
    { csp: true },
    { csp: { directives: { scriptSrc: ["'self'", 'https://cdn.test'] } } },
  ])('changes nothing outside development ($csp)', async ({ csp }) => {
    const helped = await headersOf(viteCSP(csp, { dev: false, origin: 'http://vite.test' }))
    const alone = await headersOf(csp ?? true)

    expect(helped.get('content-security-policy')).toBe(alone.get('content-security-policy'))
  })

  it('keeps a policy that is off, off', async () => {
    const headers = await headersOf(viteCSP(false, { dev: true }))

    expect(headers.get('content-security-policy')).toBe(null)
  })

  it('keeps the sources the application wrote, in either spelling', async () => {
    const directives = await directivesOf(
      viteCSP({ directives: { scriptSrc: ['https://cdn.test'], 'connect-src': ['https://api.test'] } }, { dev: true }),
    )

    expect(directives['script-src']).toBe(`https://cdn.test ${VITE}`)
    expect(directives['connect-src']).toBe(`https://api.test ${VITE} ws://localhost:*`)
  })

  it("replaces 'none', which a browser ignores beside another source", async () => {
    const directives = await directivesOf(viteCSP({ directives: { fontSrc: ["'none'"] } }, { dev: true }))

    expect(directives['font-src']).toBe(VITE)
  })

  it.each<{ name: string; csp: ContentSecurityPolicyConfig }>([
    { name: 'dropped', csp: { directives: { defaultSrc: ['https://a.test'], fontSrc: null } } },
    { name: 'without defaults', csp: { useDefaults: false, directives: { defaultSrc: ['https://a.test'] } } },
  ])('starts from default-src, as a browser does, where the policy lacks a directive ($name)', async ({ csp }) => {
    const directives = await directivesOf(viteCSP(csp, { dev: true }))

    expect(directives['font-src']).toBe(`https://a.test ${VITE}`)
  })

  it.each<{ name: string; directives: ContentSecurityPolicyConfig['directives']; from: string }>([
    {
      name: 'its own directive',
      directives: { workerSrc: ['https://w.test'], childSrc: ['https://c.test'], scriptSrc: ['https://s.test'] },
      from: 'https://w.test',
    },
    {
      name: 'child-src',
      directives: { childSrc: ['https://c.test'], scriptSrc: ['https://s.test'] },
      from: 'https://c.test',
    },
    { name: 'script-src', directives: { scriptSrc: ['https://s.test'] }, from: 'https://s.test' },
  ])(
    'allows the worker that reloads the page, from what a browser reads for one ($name)',
    async ({ directives, from }) => {
      const { 'worker-src': worker } = await directivesOf(viteCSP({ directives }, { dev: true }))

      expect(worker).toBe(`${from} blob:`)
    },
  )

  it('allows Vite in the directives a browser reads first for a tag', async () => {
    const directives = await directivesOf(
      viteCSP({ directives: { scriptSrcElem: ["'self'"], styleSrcElem: ["'self'"] } }, { dev: true }),
    )

    expect(directives['script-src-elem']).toBe(`'self' ${VITE}`)
    expect(directives['style-src-elem']).toBe(`'self' ${VITE}`)
  })

  it('keeps the other settings of the policy, those a class holds in getters included', async () => {
    class Policy implements ContentSecurityPolicyConfig {
      readonly directives = { defaultSrc: ["'self'"], scriptSrc: ["'self'"] }
      get useDefaults() {
        return false
      }
      get reportOnly() {
        return true
      }
      get nonceDirectives() {
        return ['script-src'] as const
      }
    }

    const server = createWebApplication({ adapter: node() })
      .use(helmet(h => h.contentSecurityPolicy(viteCSP(new Policy(), { dev: true }))))
      .mount(new Router('/').get('/').handler(ctx => cspNonce(ctx)))
    app = server
    await server.bootstrap()
    const res = await server.request('/')
    const nonce = await res.text()

    expect(res.headers.get('content-security-policy')).toBe(null)
    expect(res.headers.get('content-security-policy-report-only')).toBe(
      [
        "default-src 'self'",
        `script-src 'self' ${VITE} 'nonce-${nonce}'`,
        `style-src 'self' ${VITE}`,
        `font-src 'self' ${VITE}`,
        `img-src 'self' ${VITE}`,
        `media-src 'self' ${VITE}`,
        `connect-src 'self' ${VITE} ws://localhost:*`,
        "worker-src 'self' blob:",
      ].join('; '),
    )
  })

  it.each(['https://192.168.1.20:5173', 'HTTPS://192.168.1.20:5173'])(
    'allows the address it is given and its socket, and keeps the upgrade to HTTPS when that address has it (%s)',
    async origin => {
      const directives = await directivesOf(viteCSP(true, { dev: true, origin }))

      expect(directives['script-src']).toBe(`'self' ${origin}`)
      expect(directives['connect-src']).toBe(`'self' ${origin} wss://192.168.1.20:5173`)
      expect(directives['upgrade-insecure-requests']).toBe('')
    },
  )

  it.each(['192.168.1.20:5173', 'httpbox.test:5173'])(
    'allows the socket of an address written without its scheme, and drops the upgrade to HTTPS (%s)',
    async origin => {
      const directives = await directivesOf(viteCSP(true, { dev: true, origin }))

      expect(directives['connect-src']).toBe(`'self' ${origin} ws://${origin}`)
      expect(directives).not.toHaveProperty('upgrade-insecure-requests')
    },
  )

  it('drops the upgrade to HTTPS the application wrote, in either spelling', async () => {
    const camel = await directivesOf(viteCSP({ directives: { upgradeInsecureRequests: [] } }, { dev: true }))
    const wire = await directivesOf(viteCSP({ directives: { 'upgrade-insecure-requests': [] } }, { dev: true }))

    expect(camel).not.toHaveProperty('upgrade-insecure-requests')
    expect(wire).not.toHaveProperty('upgrade-insecure-requests')
  })

  it('leaves the policy it is given as it was, so another listener can still use it', async () => {
    const csp = { directives: { scriptSrc: ["'self'"], fontSrc: ["'none'"], upgradeInsecureRequests: [] } }
    const before = (await headersOf(csp)).get('content-security-policy')

    viteCSP(csp, { dev: true })

    expect((await headersOf(csp)).get('content-security-policy')).toBe(before)
  })

  it("replaces a 'none' that default-src hands down, and keeps it in default-src", async () => {
    const directives = await directivesOf(
      viteCSP({ useDefaults: false, directives: { defaultSrc: ["'NONE'"] } }, { dev: true }),
    )

    expect(directives).toEqual({
      'default-src': "'NONE'",
      'script-src': VITE,
      'style-src': VITE,
      'font-src': VITE,
      'img-src': VITE,
      'media-src': VITE,
      'connect-src': `${VITE} ws://localhost:*`,
      'worker-src': 'blob:',
    })
  })

  it.each<{ name: string; csp: ContentSecurityPolicyConfig }>([
    {
      name: 'one directive in two spellings',
      csp: { directives: { scriptSrc: ["'self'"], 'script-src': ["'self'"] } },
    },
    { name: "'none' beside a source", csp: { directives: { fontSrc: ["'none'", 'https://a.test'] } } },
  ])('leaves a mistake for helmet() to refuse, as it does in production ($name)', async ({ csp }) => {
    await expect(headersOf(viteCSP(csp, { dev: true }))).rejects.toThrow(ErrConfiguration)
  })
})
