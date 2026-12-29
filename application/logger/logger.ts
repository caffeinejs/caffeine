import { token } from '@caffeinejs/di'

/** The severity levels every {@link Logger} understands, in ascending order of importance. */
export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'silent'

/** The levels a record is written at: every level but `silent`, which is a threshold only. */
export type EmitLevel = Exclude<LogLevel, 'silent'>

/** Fields a child logger merges into every record it writes. */
export type Bindings = Record<string, unknown>

/** Transforms a field's value before it is written. */
export type SerializerFn = (value: unknown) => unknown

/** The fields a logger redacts, in the shape of Pino's own options. */
export interface RedactOptions {
  paths: string[]
  censor?: string | ((value: unknown, path: string[]) => unknown)
  remove?: boolean
}

/**
 * What a child logger may override, in the shape of Pino's own options. A `ConsoleLogger` applies `level` alone, so it
 * redacts nothing.
 */
export interface ChildOptions<TLevel extends string = string> {
  level?: string
  serializers?: Record<string, SerializerFn>
  customLevels?: Record<TLevel, number>
  formatters?: {
    level?: (label: string, number: number) => object
    bindings?: (bindings: Bindings) => object
    log?: (object: object) => object
  }
  redact?: string[] | RedactOptions
  msgPrefix?: string
}

/**
 * Writes a record: the fields first, then the message and the arguments that format it. A string in the first position
 * is the message.
 *
 * @example
 * ```ts
 * log.error({ err }, 'cannot load order %s', orderID)
 * ```
 */
export interface LogFn {
  <T extends object>(obj: T, msg?: string, ...args: unknown[]): void
  (obj: unknown, msg?: string, ...args: unknown[]): void
  (msg: string, ...args: unknown[]): void
}

/** The numbers of a logger's levels by name, and their names by number. */
export interface LevelMapping<TLevel extends string = string> {
  values: Record<TLevel, number>
  labels: Record<number, TLevel>
}

/**
 * The logging contract, in Pino's shape: a `pino.Logger` satisfies it as it stands. `level` is a plain string because
 * an implementation may define levels of its own.
 */
export interface Logger<TLevel extends string = string, TBindings extends Bindings = Bindings> {
  level: string
  /** The levels this instance understands, by name and by number. */
  readonly levels: LevelMapping<TLevel>
  trace: LogFn
  debug: LogFn
  info: LogFn
  warn: LogFn
  error: LogFn
  fatal: LogFn
  /** Writes nothing, whatever the level. */
  silent: LogFn
  /** Whether a record at `level` would be written, given the current level. */
  isLevelEnabled(level: string): boolean
  /** The fields merged into every record this instance writes. */
  bindings(): TBindings
  /** Derives a logger that merges `bindings` into every record it writes. */
  child(bindings: Bindings, options?: ChildOptions<TLevel>): Logger<TLevel, TBindings>
  /** Writes out whatever the implementation has buffered. A synchronous implementation does nothing. */
  flush(cb?: (err?: Error) => void): void
}

/**
 * The injection key of the application's logger, configured with `.logger(...)`. Binding it yourself fails with
 * `ErrDuplicateBinding`.
 */
export const Logger = token<Logger>(Symbol.for('@caffeinejs/application:logger'))

/** The numeric severity of each {@link LogLevel}, matching Pino's. */
export const LOG_LEVELS: Readonly<Record<LogLevel, number>> = Object.freeze({
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  silent: Number.POSITIVE_INFINITY,
})

/** Whether `level` names one of the {@link LOG_LEVELS}. */
export function isLogLevel(level: string): level is LogLevel {
  return Object.hasOwn(LOG_LEVELS, level)
}
