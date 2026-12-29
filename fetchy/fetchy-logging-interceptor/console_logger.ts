import type { Logger } from './logger.js'

export class ConsoleLogger implements Logger {
  info(message: string): void {
    console.info(message)
  }

  error(message: string, error?: Error): void {
    if (error) {
      console.error(message, error)
      return
    }

    console.error(message)
  }
}
