/** The separator a delimited list uses when none is named. */
export const DEFAULT_LIST_SEPARATOR = ','

/**
 * Splits delimited text into trimmed elements, an empty text into none, and returns any other value as it is. A
 * backslash escapes the character after it.
 *
 * @example
 * ```ts
 * z.object({ tags: z.preprocess(textList, z.array(z.string())) })
 * ```
 */
export function textList(value: unknown, separator?: unknown): unknown {
  if (typeof value !== 'string') {
    return value
  }

  // `separator` is typed loosely on purpose. The documented zod usage passes this function itself to
  // `z.preprocess`, which calls it with `(value, ctx)` — a second argument that is not a separator at all, and
  // which would otherwise be stringified into one and split on nothing.
  const delimiter = typeof separator === 'string' && separator !== '' ? separator : DEFAULT_LIST_SEPARATOR
  const text = value.trim()
  if (text === '') {
    return []
  }

  const elements: string[] = []
  let current = ''

  // Index-based rather than character-based so a multi-character separator works as well as a single one.
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && i + 1 < text.length) {
      current += text[i + 1]
      i++
      continue
    }
    if (text.startsWith(delimiter, i)) {
      elements.push(current.trim())
      current = ''
      i += delimiter.length - 1
      continue
    }
    current += text[i]
  }

  elements.push(current.trim())

  return elements
}
