import { CaffeineIoC } from '@caffeinejs/di'
import {
  AuthenticateResult,
  AuthenticationTicket,
  BaseAuthenticationHandler,
  Claim,
  ErrHTTPNotFound,
  Identity,
  Principal,
  type IContext,
  createWebApplication,
} from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { inject } from 'vitest'

import { isDocumentRequest, sendFile } from '../../index.js'

const built = inject('fixtures')

/** The built site every scenario serves: `index.html` with `<div id="root">`, hashed assets and `favicon.svg`. */
export const dist = built.spa
/** A second built site, for an administration shell: `<div id="admin-root">` and `assets/admin-Zz9.js`. */
export const admin = built.admin
/** Plain files, for a `.serve()` mount next to a shell. */
export const fixtures = built.fixtures
/** A directory holding no `index.html`. */
export const noShell = built.fixtures2
/** The built blog: posts as HTML and Markdown, an HTML-only and a Markdown-only page, drafts, a hashed stylesheet. */
export const blog = built.blog

// The header sets a browser sends, mirroring test/e2e/internal/browser/index.ts so the two layers agree on what
// a navigation, a fetch and a script request look like.

/** The address bar, a link, a form: what gets a document. */
export const NAVIGATION: Record<string, string> = {
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
  'sec-fetch-user': '?1',
  'upgrade-insecure-requests': '1',
}

/** `fetch()` / `XMLHttpRequest` from a page. */
export const XHR: Record<string, string> = {
  accept: 'application/json',
  'sec-fetch-mode': 'cors',
  'sec-fetch-dest': 'empty',
}

/** A `<script src>` or `<link>` the shell references. */
export const SCRIPT: Record<string, string> = {
  accept: '*/*',
  'sec-fetch-mode': 'no-cors',
  'sec-fetch-dest': 'script',
}

/** A document loaded into an `<iframe>`: a navigation whose destination is not `document`. */
export const IFRAME: Record<string, string> = {
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'iframe',
}

/** kube-probe: no Fetch Metadata, a bare wildcard `Accept`. */
export const PROBE: Record<string, string> = {
  accept: '*/*',
  'user-agent': 'kube-probe/1.30',
}

/** curl's defaults, which are also what most HTTP client libraries send. */
export const CURL: Record<string, string> = {
  accept: '*/*',
  'user-agent': 'curl/8.7.1',
}

/**
 * An application that routes only what is mounted on it.
 *
 * The container has decorators off, so a `@Controller` declared anywhere in the module graph is not routed and each
 * scenario's routers are its whole surface.
 */
export function isolated() {
  return createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
}

/** The `caf.session=...` pair to send back, read off a login response. */
export function sessionCookie(res: Response): string {
  const m = /caf\.session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')
  if (!m) {
    throw new Error(`no session cookie in Set-Cookie: ${res.headers.get('set-cookie')}`)
  }

  return `caf.session=${m[1]}`
}

/** A signed-in principal named `subject`, holding `roles`. */
export function principal(subject: string, roles: readonly string[] = [], scheme = 'header'): Principal {
  const claims = [new Claim('sub', subject, ''), ...roles.map(role => new Claim('roles', role, ''))]

  return new Principal(true, [new Identity(scheme, true, claims)])
}

/**
 * A strategy that trusts `x-user` and `x-roles` request headers, for scenarios about authorization rather than
 * about where an identity comes from. No header, no identity.
 */
export class HeaderAuthenticationHandler extends BaseAuthenticationHandler<{}> {
  constructor() {
    super({})
  }

  async authenticate(ctx: IContext): Promise<AuthenticateResult> {
    const user = ctx.req.header('x-user')
    if (user === undefined) {
      return AuthenticateResult.none()
    }

    const roles = (ctx.req.header('x-roles') ?? '').split(',').filter(Boolean)

    return AuthenticateResult.success(new AuthenticationTicket(principal(user, roles), 'header'))
  }
}

/** Asserts the problem the error pipeline renders for a 404, which is what "not HTML" means here. */
export async function expectNotFoundJSON(res: Response): Promise<void> {
  if (res.status !== 404) {
    throw new Error(`expected 404, got ${res.status}: ${await res.text()}`)
  }

  const type = res.headers.get('content-type') ?? ''
  // Neither a navigation nor a fetch asks for a problem or Markdown by name, so the problem comes as plain JSON.
  if (!type.startsWith('application/json')) {
    throw new Error(`expected a problem 404, got content-type "${type}"`)
  }

  const body = (await res.json()) as { status?: number; code?: string }
  if (body.status !== 404 || body.code !== 'ERR_HTTP_NOT_FOUND') {
    throw new Error(`expected the ERR_HTTP_NOT_FOUND problem, got ${JSON.stringify(body)}`)
  }
}

// The two handlers every recipe is built from. Kept here so each scenario shows its own *routing* — which is
// the part under test — rather than repeating the handlers.

/** Refuses a request the way a handler does, so the miss renders through the error pipeline. */
export function notFound(ctx: IContext): never {
  throw new ErrHTTPNotFound(`Route ${ctx.req.method}:${ctx.req.url} not found`)
}

/** Sends `root`'s shell document. For a path the application declared, which answers any client. */
export function shellOf(root: string) {
  return (ctx: IContext) => sendFile(ctx, 'index.html', root)
}

/** Sends `root`'s shell document to a document request, and refuses anything else. For a wildcard. */
export function clientRouteOf(root: string) {
  const shell = shellOf(root)

  return (ctx: IContext) => (isDocumentRequest(ctx) ? shell(ctx) : notFound(ctx))
}
