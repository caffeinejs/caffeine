import pino, { type Logger as PinoInstance, type LoggerOptions } from 'pino'

import type { Logger } from '../logger.js'

/** A {@link Logger} that writes through pino, given pino's options or an instance the application already has. */
export class PinoLogger implements Logger {
  /** The options `new PinoLogger()` builds pino with. */
  static readonly DEFAULT_OPTIONS: LoggerOptions = { level: 'info' }

  private readonly pino: PinoInstance

  constructor(options: LoggerOptions | PinoInstance = PinoLogger.DEFAULT_OPTIONS) {
    this.pino = isPinoInstance(options) ? options : pino(options)
  }

  info(message: string): void {
    this.pino.info(message)
  }

  /** Logs `error`, when given, under the `err` key. */
  error(message: string, error?: Error): void {
    if (error === undefined) {
      this.pino.error(message)
      return
    }

    this.pino.error({ err: error }, message)
  }
}

function isPinoInstance(options: LoggerOptions | PinoInstance): options is PinoInstance {
  return typeof (options as PinoInstance).child === 'function'
}
