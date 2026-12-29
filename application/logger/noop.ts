import type { Logger } from './logger.js'

const noop = () => {
  // Writes nothing.
}

/** The {@link Logger} a disabled logger resolves to, which writes nothing. */
const noopLogger: Logger = {
  level: 'silent',
  levels: { values: {}, labels: {} },
  trace: noop,
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
  fatal: noop,
  silent: noop,
  isLevelEnabled: () => false,
  bindings: () => ({}),
  child: () => noopLogger,
  flush: cb => cb?.(),
}

/** A {@link Logger} that writes nothing, anywhere. */
export function newNoopLogger(): Logger {
  return noopLogger
}

export { noopLogger }
