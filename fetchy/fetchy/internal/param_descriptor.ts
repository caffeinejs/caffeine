export interface PathParamDescriptor {
  kind: 'path'
  key: string
  index: number
}

export interface QueryParamDescriptor {
  kind: 'query'
  key: string
  index: number
}

// A keyless Query(): a whole query, as a Map, a URLSearchParams or a QueryString.
export interface QueryMapParamDescriptor {
  kind: 'query-map'
  index: number
}

export interface QueryNameParamDescriptor {
  kind: 'query-name'
  index: number
}

export interface HeaderParamDescriptor {
  kind: 'header'
  key: string
  index: number
}

export interface BodyParamDescriptor {
  kind: 'body'
  index: number
}

export interface FormFieldParamDescriptor {
  kind: 'form-field'
  key: string
  index: number
}

export interface PartParamDescriptor {
  kind: 'part'
  key: string
  index: number
}

export interface SignalParamDescriptor {
  kind: 'signal'
  index: number
}

/** A parameter whose argument goes into the URL: a path segment or a query entry. */
export type URLParamDescriptor =
  | PathParamDescriptor
  | QueryParamDescriptor
  | QueryMapParamDescriptor
  | QueryNameParamDescriptor

export type ParamDescriptor =
  | PathParamDescriptor
  | QueryParamDescriptor
  | QueryMapParamDescriptor
  | QueryNameParamDescriptor
  | HeaderParamDescriptor
  | BodyParamDescriptor
  | FormFieldParamDescriptor
  | PartParamDescriptor
  | SignalParamDescriptor
