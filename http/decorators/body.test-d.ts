import { Body } from './body.js'

/** Nothing at run time checks the mode, so `npm run test:typecheck` is the test. */

Body('buffer')
Body('stream')
// @ts-expect-error The mode is required
Body()
// @ts-expect-error Not a mode
Body('bytes')
