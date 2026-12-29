import type { OIDCMeta } from './index.js'

/** What the OIDC routes are built from, for the first authentication gate that claims them. */
export class OIDCRoutesRef {
  // Set by the gate that registers the routes, so that no other gate registers them again.
  claimed = false

  constructor(readonly meta: OIDCMeta) {}
}
