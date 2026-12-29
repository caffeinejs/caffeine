import { RouteOptions } from '../routing/options.js'
import type { CompressionConfig, ContentCoding } from './compress.js'

/**
 * Sets the `compression` option of a route, or of every route of a controller. It needs `compression()` over the route.
 */
export function Compress(options: CompressionConfig | boolean) {
  return RouteOptions({ compression: options })
}

/**
 * Compresses with gzip alone; `options` sets its level, 1 to 9. For several codings, list them in one `@Compress(...)`.
 */
export function Gzip(options?: { level?: number }) {
  return RouteOptions({
    compression: options === undefined ? { encodings: ['gzip'] } : { encodings: ['gzip'], gzip: options },
  })
}

/** Compresses with deflate alone; `options` sets its level, 1 to 9. See {@link Gzip}. */
export function Deflate(options?: { level?: number }) {
  return RouteOptions({
    compression: options === undefined ? { encodings: ['deflate'] } : { encodings: ['deflate'], deflate: options },
  })
}

/** Compresses with Brotli alone; `options` sets its quality, 0 to 11. See {@link Gzip}. */
export function Brotli(options?: { quality?: number }) {
  return RouteOptions({
    compression: options === undefined ? { encodings: ['br'] } : { encodings: ['br'], br: options },
  })
}

/** Compresses with zstd alone; `options` sets its level, 1 to 19. See {@link Gzip}. */
export function Zstd(options?: { level?: number }) {
  return RouteOptions({
    compression: options === undefined ? { encodings: ['zstd'] } : { encodings: ['zstd'], zstd: options },
  })
}

/**
 * The request codings a route, or every route of a controller, decodes in place of `decompression()`'s; `false` decodes
 * none. It needs `decompression()` over the route.
 */
export function Decompress(encodings: ContentCoding | readonly ContentCoding[] | false) {
  return RouteOptions({
    decompression: encodings === false ? false : { encodings: typeof encodings === 'string' ? [encodings] : encodings },
  })
}
