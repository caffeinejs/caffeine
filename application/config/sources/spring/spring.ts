import { setTimeout as delay } from 'node:timers/promises'

import { type Duration, MAX_TIMER_DELAY, Second, formatDuration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { ErrConfig, messageOf } from '../../errors.js'
import { expandKeys } from '../../merge.js'
import { pollDelay } from '../../triggers.js'
import type { ConfigLayer, ConfigLoadContext, ConfigObject, ConfigSource, ConfigValue } from '../../types.js'

/** The pause before the first retry of a URL. It doubles per retry, as the pause of a failing poll does. */
const RETRY_DELAY_MS = 100

export interface SpringCloudConfigSourceOptions {
  /** The application name: the first path segment of the request, `/{app}/{profiles}`. */
  app: string
  /** A git branch or tag, appended as the last path segment when set. */
  label?: string
  /** Tried in order until one answers. */
  baseURLs: string[]
  headers?: Record<string, string>
  /** Sent as `Authorization: Bearer <token>`. Wins over `basicAuth`. */
  authToken?: string
  basicAuth?: { username: string; password: string }
  dispatcher?: RequestInit['dispatcher']
  /** Called before every attempt, retries included: the place for a token refresh or a request signature. */
  beforeRequest?: (url: string, init: RequestInit) => RequestInit | Promise<RequestInit>
  /** Attempts per URL after the first, for a network error or a 5xx. A 4xx is not retried. Defaults to 3. */
  retries?: number
  /** Budget of one HTTP call. Defaults to ten seconds. */
  timeout?: Duration
  /** Start-up proceeds without the server when it cannot be reached; the source is retried like any live one. */
  optional?: boolean
  /** Reload on this period. Without it the source reloads only when asked. */
  pollInterval?: Duration
  /** Adds `config.client.version` and `config.client.state` from the server's answer. Defaults to `true`. */
  includeMetadata?: boolean
  /** Defaults to `spring-cloud-config`. */
  name?: string
}

interface ConfigServerResponse {
  name: string
  profiles: string[]
  label?: string
  version?: string
  state?: string
  propertySources?: { name: string; source: Record<string, unknown> }[]
}

/**
 * Configuration from a Spring Cloud Config server. The server's property sources become layers: the one the
 * server lists first wins. Keys are expanded, so `server.port` and `servers[0].host` address a tree.
 */
export class SpringCloudConfigSource implements ConfigSource {
  readonly name: string
  readonly live = true
  readonly optional: boolean
  readonly pollInterval: Duration | undefined
  readonly #options: SpringCloudConfigSourceOptions & { retries: number; timeout: Duration; includeMetadata: boolean }

  constructor(options: SpringCloudConfigSourceOptions) {
    this.name = options.name ?? 'spring-cloud-config'
    this.optional = options.optional ?? false
    this.pollInterval = options.pollInterval

    const timeout = options.timeout ?? 10 * Second
    if (!(timeout > 0) || timeout > MAX_TIMER_DELAY) {
      throw new ErrConfig(
        errMessage(
          `Cannot create config source "${this.name}": timeout must be positive and at most ${formatDuration(MAX_TIMER_DELAY)}, got "${formatDuration(timeout)}"`,
        )
          .solutions('Pass a timeout such as 10 * Second')
          .reference('@caffeinejs/application', ErrConfig)
          .build(),
        'ERR_CONFIG_SOURCE',
      )
    }

    this.#options = {
      ...options,
      baseURLs: options.baseURLs.map(url => {
        let end = url.length
        while (url[end - 1] === '/') {
          end--
        }
        return url.slice(0, end)
      }),
      retries: options.retries ?? 3,
      timeout,
      includeMetadata: options.includeMetadata ?? true,
    }
  }

  /**
   * @throws ErrConfig `ERR_CONFIG_SOURCE` when no server answered, with the last failure as the cause.
   */
  async load(context: ConfigLoadContext): Promise<readonly ConfigLayer[]> {
    // No active profile sends `default`, as a Spring config client does when it has none.
    const profile = context.profiles.map(p => encodeURIComponent(p)).join(',') || 'default'
    const { app, label } = this.#options
    const path = `/${encodeURIComponent(app)}/${profile}${label === undefined ? '' : `/${encodeURIComponent(label)}`}`

    let lastError: unknown

    for (const baseURL of this.#options.baseURLs) {
      try {
        return this.#layers(await this.#fetch(baseURL + path, context.signal))
      } catch (error) {
        if (context.signal.aborted) {
          throw error
        }
        lastError = error
      }
    }

    throw new ErrConfig(
      errMessage(`Cannot load config source "${this.name}": ${messageOf(lastError)}`)
        .reference('@caffeinejs/application', ErrConfig)
        .build(),
      'ERR_CONFIG_SOURCE',
      lastError,
    )
  }

  async #fetch(url: string, signal: AbortSignal): Promise<ConfigServerResponse> {
    const { retries, timeout, dispatcher, beforeRequest } = this.#options
    let lastError: unknown

    for (let attempt = 0; attempt <= retries; attempt++) {
      // Whatever failed, a dropped connection or a 5xx, the server is given time before it is asked again.
      if (attempt > 0) {
        await delay(pollDelay(RETRY_DELAY_MS, attempt - 1), undefined, { signal, ref: false })
      }

      const base: RequestInit = {
        method: 'GET',
        headers: this.#requestHeaders(),
        ...(dispatcher === undefined ? {} : { dispatcher }),
      }

      // Outside the timeout: a token refresh must not eat the budget of the HTTP call.
      const init = beforeRequest === undefined ? base : await beforeRequest(url, base)

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeout)

      let response: Response
      try {
        response = await fetch(url, { ...init, signal: AbortSignal.any([controller.signal, signal]) })
      } catch (error) {
        // The store gave up on this load, or the call ran out of time: neither is worth another attempt.
        if (signal.aborted || isAbortError(error)) {
          throw error
        }
        lastError = error
        continue
      } finally {
        clearTimeout(timer)
      }

      if (response.ok) {
        return (await response.json()) as ConfigServerResponse
      }

      await discardBody(response)

      const failure = new Error(`the config server answered ${response.status} ${response.statusText} for ${url}`)
      if (response.status < 500) {
        throw failure
      }
      lastError = failure
    }

    throw lastError
  }

  #requestHeaders(): Record<string, string> {
    const { headers: fixed, authToken, basicAuth } = this.#options
    const headers: Record<string, string> = { ...fixed }

    if (authToken) {
      headers['Authorization'] = `Bearer ${authToken}`
    } else if (basicAuth !== undefined) {
      headers['Authorization'] = `Basic ${btoa(`${basicAuth.username}:${basicAuth.password}`)}`
    }

    return headers
  }

  /** The server lists its highest-precedence source first. Merging is later-wins, so the list is reversed. */
  #layers(response: ConfigServerResponse): ConfigLayer[] {
    const layers = (response.propertySources ?? []).toReversed().map(remote => {
      const name = `spring-cloud-config:${remote.name}`
      return { name, data: expandKeys((remote.source ?? {}) as Record<string, ConfigValue>, name) }
    })

    if (this.#options.includeMetadata && (response.version !== undefined || response.state !== undefined)) {
      const client: Record<string, string> = {}
      if (response.version !== undefined) {
        client.version = response.version
      }
      if (response.state !== undefined) {
        client.state = response.state
      }
      layers.push({ name: 'spring-cloud-config:metadata', data: { config: { client } } as ConfigObject })
    }

    return layers
  }
}

// Nobody will read this body: an unread one holds its connection. One a reader holds is left to it.
async function discardBody(response: Response): Promise<void> {
  if (response.body !== null && !response.body.locked) {
    await response.body.cancel().catch(() => undefined)
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}
