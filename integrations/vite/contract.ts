import type { FrontEnd } from './front_end.js'

/** The name of the Vite plugin the application looks for. */
export const FRONT_END_PLUGIN = 'caffeine:front-end'
/** Under the build folder: the browser's files. */
export const CLIENT_DIRECTORY = 'client'
/** Under the build folder: the code that renders. */
export const SERVER_DIRECTORY = 'server'
/** Under the client directory: what the build recorded for the application, a dotfile so that it is never served. */
export const BUILD_FILE = '.vite/caffeine.json'
/** Under the server directory. */
export const SERVER_FILE = 'entry.mjs'

/** What `caffeine()` was given, its paths but `outDir` relative to Vite's root. */
export interface FrontEndEntries {
  readonly client: string
  readonly server: string
  readonly styles: readonly string[]
  /** The build folder, absolute. */
  readonly outDir: string
}

/** What a build records for the application. */
export interface FrontEndBuild extends Omit<FrontEnd, 'server'> {
  readonly base: string
}
