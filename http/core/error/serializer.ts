import Negotiator from 'negotiator'

import type { IContext } from '../../context.js'
import { PROBLEM_CONTENT_TYPE, type Problem } from './problem.js'
import { problemMarkdown } from './problem_markdown.js'

/**
 * Renders a {@link Problem} as the body of the media type it is registered under with
 * `.errorHandling(e => e.serializer(mediaType, serialize))`.
 */
export type ProblemSerializer = (ctx: IContext, problem: Problem) => string

/** A serializer and the media type it is sent as, which is the response's `Content-Type`. */
export interface ProblemFormat {
  mediaType: string
  serialize: ProblemSerializer
}

const serializeJSON: ProblemSerializer = (_ctx, problem) => JSON.stringify(problem)

/**
 * The formats every application offers, keyed by {@link mediaTypeEssence}: `application/json`,
 * `application/problem+json` and `text/markdown`. `application/json` comes first, so it is the one a request
 * that names no format gets.
 */
export function defaultProblemFormats(): Map<string, ProblemFormat> {
  return new Map([
    ['application/json', { mediaType: 'application/json', serialize: serializeJSON }],
    [PROBLEM_CONTENT_TYPE, { mediaType: PROBLEM_CONTENT_TYPE, serialize: serializeJSON }],
    ['text/markdown', { mediaType: 'text/markdown', serialize: problemMarkdown }],
  ])
}

/** The `type/subtype` of a media type, lower-cased and without its parameters. */
export function mediaTypeEssence(mediaType: string): string {
  const end = mediaType.indexOf(';')
  return (end === -1 ? mediaType : mediaType.slice(0, end)).trim().toLowerCase()
}

/**
 * The type of `offered` that `accept` prefers: the highest `q`, then an exact type over a wildcard, then the range
 * listed first in `accept`, a type listed twice at the same `q` counting at its last place; a wildcard alone gives the first
 * offered. Parameters other than `q` are ignored, so `text/markdown; charset=utf-8` asks for `text/markdown`, and
 * types compare without regard to case.
 *
 * The first offered when `accept` is absent or blank; `undefined` when it accepts none of them.
 */
export function selectMediaType(accept: string | undefined, offered: readonly string[]): string | undefined {
  if (accept === undefined || accept.trim() === '') {
    return offered[0]
  }

  return new Negotiator({ headers: { accept: withoutParameters(accept) } }).mediaType([...offered])
}

/**
 * Picks the format `accept` prefers among `formats`, whose keys are `essences` in order: the highest `q`, then an
 * exact type over a wildcard, then the first listed. Parameters other than `q` are ignored, so
 * `text/markdown; charset=utf-8` asks for Markdown.
 *
 * The first format when the header is absent, is a lone wildcard, or names nothing offered: an error is answered
 * whatever the client accepts.
 */
export function negotiateProblemFormat(
  accept: string | undefined,
  formats: ReadonlyMap<string, ProblemFormat>,
  essences: readonly string[],
): ProblemFormat {
  const essence =
    accept === undefined || accept === '*/*' ? essences[0] : (selectMediaType(accept, essences) ?? essences[0])

  return formats.get(essence!) as ProblemFormat
}

/**
 * The charset a media type declares, lower-cased and unquoted, or `undefined` when it declares none.
 */
export function mediaTypeCharset(mediaType: string): string | undefined {
  const charset = parametersOf(mediaType).find(parameter => /^charset\s*=/i.test(parameter))
  return charset
    ?.replace(/^charset\s*=\s*/i, '')
    .replace(/^"(.*)"$/s, '$1')
    .toLowerCase()
}

// Negotiator matches the parameters of a range too, and `text/markdown; charset=utf-8` would match nothing offered.
function withoutParameters(accept: string): string {
  return splitOutsideQuotes(accept, ',')
    .map(range => {
      const type = range.split(';', 1)[0].trim()
      const q = parametersOf(range).find(parameter => /^q=/i.test(parameter))
      return q === undefined ? type : `${type};${q}`
    })
    .join(',')
}

function parametersOf(mediaType: string): string[] {
  return splitOutsideQuotes(mediaType, ';')
    .slice(1)
    .map(parameter => parameter.trim())
}

// RFC 9110 §5.6.4: a quoted value is one value, its separators included, and a backslash escapes the next character.
function splitOutsideQuotes(text: string, separator: string): string[] {
  const parts: string[] = []
  let part = ''
  let quoted = false

  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quoted && char === '\\') {
      part += char + (text[i + 1] ?? '')
      i++
    } else if (char === separator && !quoted) {
      parts.push(part)
      part = ''
    } else {
      quoted = char === '"' ? !quoted : quoted
      part += char
    }
  }

  parts.push(part)
  return parts
}
