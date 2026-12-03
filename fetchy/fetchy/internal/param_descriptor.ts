interface Keyed<K extends string> {
  kind: K
  key: string
  index: number
}

interface Unkeyed<K extends string> {
  kind: K
  index: number
}

export type PathParamDescriptor = Keyed<'path'>

/** A parameter whose argument goes into the URL: a path segment or a query entry. */
export type URLParamDescriptor =
  | PathParamDescriptor
  | Keyed<'query'>
  // A keyless Query(): a whole query, as a Map, a URLSearchParams or a QueryString.
  | Unkeyed<'query-map'>
  | Unkeyed<'query-name'>

export type ParamDescriptor =
  | URLParamDescriptor
  | Keyed<'header'>
  | Unkeyed<'body'>
  | Keyed<'form-field'>
  | Keyed<'part'>
  | Unkeyed<'signal'>
