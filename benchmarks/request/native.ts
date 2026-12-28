import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { ServerConfig } from '../load-harness.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DIST = resolve(__dirname, '..', 'dist', 'request')

export interface NativeServer extends ServerConfig {
  cmd: string
  builtPath: string
  toolchain: string
  /** The directory `toolchain` runs in. */
  source: string
  versionArgs: string[]
  buildArgs: string[]
}

const goServer = resolve(DIST, 'go-http', 'server')
const rustTarget = resolve(DIST, 'rust-axum')
const rustServer = resolve(rustTarget, 'release', 'rust-axum')

export const nativeServers: NativeServer[] = [
  {
    name: 'go (net/http)',
    port: 3042,
    cmd: goServer,
    args: [],
    builtPath: goServer,
    toolchain: 'go',
    source: resolve(__dirname, 'go-http'),
    versionArgs: ['version'],
    buildArgs: ['build', '-o', goServer, '.'],
  },
  {
    name: 'rust (axum)',
    port: 3043,
    cmd: rustServer,
    args: [],
    builtPath: rustServer,
    toolchain: 'cargo',
    source: resolve(__dirname, 'rust-axum'),
    versionArgs: ['--version'],
    buildArgs: ['build', '--release', '--locked', '--target-dir', rustTarget],
  },
]
