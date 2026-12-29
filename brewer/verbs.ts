/** The methods a client offers as a call. Send any other with `$request`. */
export const VERBS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'query'] as const

export type Verb = (typeof VERBS)[number]

const lookup: ReadonlySet<string> = new Set(VERBS)

export function isVerb(name: string): name is Verb {
  return lookup.has(name)
}
