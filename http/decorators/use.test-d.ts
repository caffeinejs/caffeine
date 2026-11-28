import type { HTTPSetupContext, IContext, Next } from '../index.js'
import { Use } from './use.js'

class Stamp {
  register(_context: HTTPSetupContext): void {
    return undefined
  }
}
class Audit {
  register(_context: HTTPSetupContext<{ audit: { on: boolean } }>): void {
    return undefined
  }
  handle(_ctx: IContext, next: Next): void {
    next()
  }
}

// @Use takes one target, a middleware or a plugin; a controller's plugin sees the configuration as `unknown`.
Use({
  register() {
    return undefined
  },
  handle(_ctx, next) {
    next()
  },
})

Use(new Stamp())

// @ts-expect-error A function given to use() is a middleware: it may not return a plugin
Use(() => new Stamp())
// @ts-expect-error A register typed for another configuration
Use(new Audit())
