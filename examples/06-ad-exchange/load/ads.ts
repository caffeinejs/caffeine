import type { AdRequest } from '../src/auction/auction.schemas.js'

const SIZES = [
  [300, 250],
  [728, 90],
  [160, 600],
  [320, 50],
] as const

/** The `n`th ad request of a load: slots, sites and users repeat, the floor is random. */
export function adRequest(n: number): AdRequest {
  const [w, h] = SIZES[n % SIZES.length] ?? SIZES[0]
  return {
    slot: { id: `slot-${n % 16}`, w, h },
    floor: Math.round((0.5 + Math.random()) * 100) / 100,
    site: { domain: `site-${n % 32}.test` },
    user: { id: `user-${n % 1024}` },
  }
}
