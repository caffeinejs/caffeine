/**
 * Whether to run the tests that take more than half a minute each. Off unless `CAFFEINE_E2E_LONG=1`, which
 * `.github/workflows/e2e.yml` sets on Mondays and Thursdays.
 */
export const LONG = process.env.CAFFEINE_E2E_LONG === '1'
