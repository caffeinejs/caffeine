import { newNoopLogger } from '@caffeinejs/application/logger'
import { Second } from '@caffeinejs/std/duration'
import type { TestProject } from 'vitest/node'

import { createWebApplication } from '../../../application.js'
import type { IContext } from '../../../context.js'
import { adapter } from '../../../platform/adapter.testkit.js'
import { Router } from '../../routing/programmatic/programmatic.js'
import { cspNonce, helmet, type HelmetConfig } from '../helmet.js'

// The origin the browser tests reach, injected with `inject('helmetOrigin')`: one server over cleartext HTTP/1.1.
declare module 'vitest' {
  export interface ProvidedContext {
    helmetOrigin: string
  }
}

// Plain http on 127.0.0.1: an upgrade to https would send every subresource to a port that speaks none.
const NO_UPGRADE = { upgradeInsecureRequests: null }
// A page any origin may frame, the test page's included.
const FRAMABLE_CSP = { ...NO_UPGRADE, frameAncestors: ['*'] }
const FRAMABLE: HelmetConfig = {
  xFrameOptions: false,
  contentSecurityPolicy: { directives: FRAMABLE_CSP, nonceDirectives: ['script-src'] },
}

// A 1×1 PNG.
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

// The script every page starts with: `post` to the framing page, and `pong` for its `ping`. Declared once per
// document: a second top-level `const post` would throw.
const PRELUDE =
  "const post = m => parent.postMessage(m, '*'); addEventListener('message', e => { if (e.data === 'ping') post('pong') });"

/** An HTML page whose scripts, each nonced unless `plain`, run in order. */
function page(ctx: IContext, scripts: readonly (string | { plain: string })[]): string {
  const nonce = cspNonce(ctx)
  const tags = [PRELUDE, ...scripts].map(script =>
    typeof script === 'string' ? `<script nonce="${nonce}">${script}</script>` : `<script>${script.plain}</script>`,
  )

  ctx.header('content-type', 'text/html; charset=utf-8')
  return `<!doctype html><html><head><meta charset="utf-8"></head><body>${tags.join('')}</body></html>`
}

function pixel(ctx: IContext): Uint8Array {
  ctx.header('content-type', 'image/png')
  return PIXEL
}

// A page that blocks an inline script, reports it, and says when it is done: `done` is posted after the inline
// script would have run.
const CSP_PAGE = [
  "addEventListener('securitypolicyviolation', e => post({ violated: e.effectiveDirective })); post({ ran: 'nonced' })",
  { plain: "parent.postMessage({ ran: 'inline' }, '*')" },
  'post({ done: true })',
]
const REFERRER_PAGE = ["fetch('/echo-referer').then(r => r.text()).then(t => post({ referer: t }))"]
const CAMERA_PAGE = ['post({ camera: document.featurePolicy ? document.featurePolicy.allowsFeature("camera") : null })']

const routes = [
  new Router('/csp/nonce')
    .config({ helmet: FRAMABLE })
    .get('/')
    .handler(ctx => page(ctx, CSP_PAGE)),
  new Router('/csp/report-only')
    .config({
      helmet: {
        xFrameOptions: false,
        contentSecurityPolicy: { directives: FRAMABLE_CSP, nonceDirectives: ['script-src'], reportOnly: true },
      },
    })
    .get('/')
    .handler(ctx => page(ctx, CSP_PAGE)),
  new Router('/frame/default')
    .config({ helmet: { contentSecurityPolicy: { directives: NO_UPGRADE, nonceDirectives: ['script-src'] } } })
    .get('/')
    .handler(ctx => page(ctx, ["post({ ran: 'default-frame' })"])),
  new Router('/frame/open')
    .config({ helmet: FRAMABLE })
    .get('/')
    .handler(ctx => page(ctx, ["post({ ran: 'open-frame' })"])),
  new Router('/pixel').get('/').handler(pixel),
  new Router('/pixel/cross-origin')
    .config({ helmet: { crossOriginResourcePolicy: 'cross-origin' } })
    .get('/')
    .handler(pixel),
  new Router('/referrer/default')
    .config({ helmet: FRAMABLE })
    .get('/')
    .handler(ctx => page(ctx, REFERRER_PAGE)),
  new Router('/referrer/origin')
    .config({ helmet: { ...FRAMABLE, referrerPolicy: 'origin' } })
    .get('/')
    .handler(ctx => page(ctx, REFERRER_PAGE)),
  new Router('/echo-referer').get('/').handler(ctx => ctx.req.header('referer') ?? ''),
  new Router('/permissions')
    .config({ helmet: { ...FRAMABLE, permissionsPolicy: { camera: [] } } })
    .get('/')
    .handler(ctx => page(ctx, CAMERA_PAGE)),
  new Router('/permissions/control')
    .config({ helmet: FRAMABLE })
    .get('/')
    .handler(ctx => page(ctx, CAMERA_PAGE)),
]

// Starts the Caffeine server the browser tests load pages from, and provides its origin. It ends with the returned
// function.
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const app = createWebApplication({ adapter: adapter() })
    .logger(b => b.use(newNoopLogger()))
    .use(helmet(h => h.contentSecurityPolicy({ directives: NO_UPGRADE })))
    .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
    .shutdown(s => s.shutdownTimeout(1 * Second))
    .mount(...routes)

  try {
    await app.run()
    project.provide('helmetOrigin', app.address!.origin)
  } catch (error) {
    await app.close()
    throw error
  }

  return () => app.close()
}
