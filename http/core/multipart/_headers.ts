import { fileName } from '../attachment/file_name.js'
import { ErrMultipartMalformed } from './errors.js'

/** What one part's headers say of it. */
export interface PartHead {
  readonly name: string
  /** `undefined` for a field; a file otherwise, its name possibly empty. */
  readonly filename: string | undefined
  /** `Content-Type` as sent, trimmed; `text/plain` when absent (RFC 7578 §4.4). */
  readonly type: string
}

/** A header value read as RFC 9110 parameters: the text before the first `;`, then each parameter by name. */
interface ParameterList {
  /** Trimmed and lower-cased. */
  readonly value: string
  /** By lower-cased name, with no prototype: a name `Object.prototype` holds is no parameter. */
  readonly params: Record<string, string>
}

const TAB = 0x09
const SPACE = 0x20
const QUOTE = 0x22
const SEMICOLON = 0x3b
const EQUALS = 0x3d
const BACKSLASH = 0x5c

// RFC 9110 §5.6.2 `tchar`.
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
// RFC 2046 §5.1.1 `boundary`: 1 to 70 `bchars`, the last not a space.
const BOUNDARY = /^[0-9A-Za-z'()+_,\-./:=? ]{0,69}[0-9A-Za-z'()+_,\-./:=?]$/
// RFC 8187 §3.2.1 `ext-value` in UTF-8: the charset in any case, a language or none, then `value-chars`.
const EXT_VALUE = /^utf-8'[a-z0-9-]*'((?:%[0-9a-f]{2}|[a-z0-9!#$&+\-.^_`|~])*)$/i
// The three characters a browser percent-encodes in a name (WHATWG `multipart/form-data` encoding).
const WHATWG_ESCAPE = /%(?:22|0d|0a)/gi

// One part's header block: UTF-8, a broken sequence read as U+FFFD, a leading BOM kept.
const HEAD_DECODER = new TextDecoder('utf-8', { ignoreBOM: true })
// A `filename*` in UTF-8: bytes that are not UTF-8 leave it unread.
const EXTENDED_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
// RFC 9110 §5.6.4 `quoted-pair`: a backslash and the character it escapes.
const QUOTED_PAIR = /\\([\s\S])/g

/**
 * The boundary a `multipart/form-data` `Content-Type` names.
 *
 * @throws ErrMultipartMalformed for a header whose parameters do not parse, that names no boundary, or names one
 *   RFC 2046 does not allow.
 */
export function boundaryOf(contentType: string): string {
  const list = parameterList(contentType, true)
  if (list === undefined) {
    throw new ErrMultipartMalformed('its Content-Type is malformed')
  }

  const boundary = list.params.boundary
  if (boundary === undefined) {
    throw new ErrMultipartMalformed('its Content-Type names no boundary')
  }
  if (!BOUNDARY.test(boundary)) {
    throw new ErrMultipartMalformed('its boundary is not one RFC 2046 allows')
  }

  return boundary
}

/**
 * What one part's headers say of it. Only `Content-Disposition` and `Content-Type` are read.
 *
 * @param block - One part's header lines joined by CRLF, with no CRLF after the last.
 * @throws ErrMultipartMalformed for a line that is not a header, a repeated header, and a `Content-Disposition` or
 *   `Content-Type` that does not say what a form part must.
 */
export function parsePartHead(block: Uint8Array): PartHead {
  let disposition: string | undefined
  let contentType: string | undefined

  const text = HEAD_DECODER.decode(block)
  if (text !== '') {
    for (const line of text.split('\r\n')) {
      const colon = line.indexOf(':')
      const name = colon === -1 ? '' : line.slice(0, colon)
      // A folded line starts with a space or a tab, which no token holds; a bare CR or LF ends no line here.
      if (!TOKEN.test(name) || line.includes('\r') || line.includes('\n')) {
        throw new ErrMultipartMalformed('a part header is not a header line')
      }

      const value = trim(line, colon + 1, line.length)
      switch (name.toLowerCase()) {
        case 'content-disposition':
          if (disposition !== undefined) {
            throw new ErrMultipartMalformed('a part repeats a header')
          }
          disposition = value
          break
        case 'content-type':
          if (contentType !== undefined) {
            throw new ErrMultipartMalformed('a part repeats a header')
          }
          contentType = value
          break
      }
    }
  }

  if (disposition === undefined) {
    throw new ErrMultipartMalformed('a part has no Content-Disposition')
  }

  const parsed = parameterList(disposition, false)
  if (parsed === undefined) {
    throw new ErrMultipartMalformed('a part header is malformed')
  }
  if (parsed.value !== 'form-data') {
    throw new ErrMultipartMalformed('a part is not form-data')
  }

  const params = parsed.params
  if (params.name === undefined) {
    throw new ErrMultipartMalformed('a part has no name')
  }

  let filename: string | undefined
  const extended = params['filename*']
  const plain = params.filename
  if (extended !== undefined || plain !== undefined) {
    filename = fileName(
      (extended === undefined ? undefined : extendedValue(extended)) ?? (plain === undefined ? '' : unescape(plain)),
    )
  }

  if (contentType !== undefined && parameterList(contentType, true) === undefined) {
    throw new ErrMultipartMalformed('a part header is malformed')
  }

  return { name: unescape(params.name), filename, type: contentType ?? 'text/plain' }
}

/**
 * Reads `header` as a value and its parameters, `undefined` when they do not parse: an unterminated quoted string, a
 * missing `=` or a space beside it, an empty name, a name seen twice, or text after a closing quote. With `quotedPairs`,
 * a quoted string reads RFC 9110 quoted-pairs, as a `Content-Type` writes them; without, it runs to the next `"`, as a
 * browser writes a `Content-Disposition`, and a backslash is an ordinary character.
 */
function parameterList(header: string, quotedPairs: boolean): ParameterList | undefined {
  const length = header.length
  let at = header.indexOf(';')
  if (at === -1) {
    at = length
  }

  const value = trim(header, 0, at).toLowerCase()
  const params = Object.create(null) as Record<string, string>

  while (at < length) {
    // `at` is on a `;`.
    at = skipSpace(header, at + 1)
    if (at === length) {
      break
    }

    const nameStart = at
    while (at < length && isTokenCode(header.charCodeAt(at))) {
      at++
    }
    if (at === nameStart || header.charCodeAt(at) !== EQUALS) {
      return undefined
    }

    const name = header.slice(nameStart, at).toLowerCase()
    if (params[name] !== undefined) {
      return undefined
    }

    at++
    let parameter: string
    const first = header.charCodeAt(at)
    if (first === QUOTE) {
      const close = quotedPairs ? closingQuote(header, at + 1) : header.indexOf('"', at + 1)
      if (close === -1) {
        return undefined
      }
      parameter = quotedPairs ? header.slice(at + 1, close).replace(QUOTED_PAIR, '$1') : header.slice(at + 1, close)
      at = skipSpace(header, close + 1)
      if (at < length && header.charCodeAt(at) !== SEMICOLON) {
        return undefined
      }
    } else {
      if (isSpace(first)) {
        return undefined
      }
      let end = header.indexOf(';', at)
      if (end === -1) {
        end = length
      }
      parameter = trim(header, at, end)
      at = end
    }

    params[name] = parameter
  }

  return { value, params }
}

// A `filename*` written as RFC 8187 UTF-8, decoded; `undefined` for any other charset or bytes that are not UTF-8.
function extendedValue(value: string): string | undefined {
  const match = EXT_VALUE.exec(value)
  if (match === null) {
    return undefined
  }

  const encoded = match[1]
  const bytes = new Uint8Array(encoded.length)
  let length = 0
  for (let i = 0; i < encoded.length; i++) {
    if (encoded.charCodeAt(i) === 0x25) {
      bytes[length++] = Number.parseInt(encoded.slice(i + 1, i + 3), 16)
      i += 2
    } else {
      bytes[length++] = encoded.charCodeAt(i)
    }
  }

  try {
    return EXTENDED_DECODER.decode(bytes.subarray(0, length))
  } catch {
    return undefined
  }
}

// `%22`, `%0D` and `%0A` as the characters a browser escaped; every other `%` stays as written.
function unescape(value: string): string {
  return value.includes('%') ? value.replace(WHATWG_ESCAPE, escape => ESCAPED[escape.slice(1).toLowerCase()]) : value
}

const ESCAPED: Readonly<Record<string, string>> = { '22': '"', '0d': '\r', '0a': '\n' }

function isTokenCode(code: number): boolean {
  return (
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x30 && code <= 0x39) ||
    (code < 0x80 && "!#$%&'*+-.^_`|~".includes(String.fromCharCode(code)))
  )
}

// The index of the `"` that closes a quoted string read from `from`, a backslash escaping the character after it; -1
// when none does.
function closingQuote(text: string, from: number): number {
  for (let at = from; at < text.length; at++) {
    const code = text.charCodeAt(at)
    if (code === BACKSLASH) {
      at++
    } else if (code === QUOTE) {
      return at
    }
  }
  return -1
}

// The index of the first character at or after `from` that is neither a space nor a tab.
function skipSpace(text: string, from: number): number {
  let at = from
  while (at < text.length && isSpace(text.charCodeAt(at))) {
    at++
  }
  return at
}

// `text` from `start` to `end`, without the spaces and tabs at either end.
function trim(text: string, start: number, end: number): string {
  let from = start
  while (from < end && isSpace(text.charCodeAt(from))) {
    from++
  }
  let to = end
  while (to > from && isSpace(text.charCodeAt(to - 1))) {
    to--
  }
  return text.slice(from, to)
}

function isSpace(code: number): boolean {
  return code === SPACE || code === TAB
}
