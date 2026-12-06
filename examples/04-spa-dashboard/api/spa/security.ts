import { helmet } from '@caffeinejs/http'

/**
 * Security headers on every answer, written by the framework's `helmet()`.
 *
 * Helmet's defaults already suit this application: `script-src 'self'` covers the module bundle, `style-src`
 * covers the stylesheet, and a same-origin `fetch` falls through to `default-src 'self'`. The directives below
 * are stated rather than inherited so the policy is readable. `upgrade-insecure-requests` is off because this demo
 * runs over plain http, where it would rewrite every subresource to `https:` on any host that is not localhost.
 * `Strict-Transport-Security` needs no override: the plugin writes it on HTTPS answers only.
 */
export const securityHeaders = helmet(h =>
  h.contentSecurityPolicy({
    directives: {
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      manifestSrc: ["'self'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: null,
    },
  }),
)
