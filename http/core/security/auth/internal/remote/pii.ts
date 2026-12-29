/** A value for a server-side message, hidden unless `showPii` is on because it may identify a person. */
export function redactPii(type: string, value: unknown, showPii: boolean): string {
  if (showPii) {
    return String(value)
  }

  return `[PII of type '${type}' is hidden — set showPii to reveal]`
}

/** A list of values for a server-side message, reduced to its length unless `showPii` is on. */
export function redactPiiList(type: string, values: readonly string[], showPii: boolean): string {
  if (showPii) {
    return values.join(', ')
  }

  return `[${values.length} ${type} hidden — set showPii to reveal]`
}
