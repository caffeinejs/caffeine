import { Kind, KindGuard, type TSchema } from '@sinclair/typebox'
import { IsArray, IsDate, IsObject, Value } from '@sinclair/typebox/value'

// Generated code for the passes a compiled validator runs on every value. Each schema node gets one function, `f0`,
// `f1`, ..., over its value `v`. A property name is the only schema text written into the code, as a string literal;
// every other value reaches it through `e`, so nothing a schema holds can change what the code does.

type Node = TSchema & Record<string, unknown>
type Pass = (value: unknown) => unknown

/**
 * The source of one generated function, built node by node from a schema, and the values it reads.
 *
 * Each schema node gets one function, `f0`, `f1`, ..., whose value is `v`. The only schema text written into the
 * source is a property name, through {@link Program.key}; every other value reaches the code through
 * {@link Program.ext}, so no schema can change what the code does. A `Program` belongs to one compile call and is
 * dropped with it.
 */
export interface Program {
  /**
   * An expression that reads `value` at run time, such as `e[3]`. The value is handed to the code, never written into
   * it: a default, a constant, a check or a fallback function.
   */
  ext(value: unknown): string
  /**
   * The name of the function generated for `node`, built the first time by `body` from statements over `v`, and the
   * same name for that node after. `undefined` when `body` answers `undefined`: a node whose function would do
   * nothing, which its caller then leaves out.
   */
  fn(node: object, body: () => string | undefined): string | undefined
  /** `name` as a string literal, quoted and escaped, to write as a property name or a `case` label. */
  key(name: string): string
  /**
   * Builds the program and returns the function named `root`. The code runs in strict mode and reads no global: what
   * it calls reaches it as a parameter or through {@link Program.ext}.
   */
  build<F>(root: string): F
}

export function newProgram(): Program {
  const externals: unknown[] = []
  const names = new Map<object, string | undefined>()
  const sources: string[] = []

  return {
    ext(value) {
      externals.push(value)
      return `e[${externals.length - 1}]`
    },
    fn(node, body) {
      if (names.has(node)) {
        return names.get(node)
      }

      const name = `f${names.size}`
      names.set(node, name)
      const statements = body()
      if (statements === undefined) {
        names.set(node, undefined)
        return undefined
      }

      sources.push(`function ${name}(v) {\n${statements}\n}`)
      return name
    },
    key: name => JSON.stringify(name),
    build<F>(root: string): F {
      // Handed in by name, so the code reads no global.
      const helpers: (readonly [string, unknown])[] = [
        ['IsObject', IsObject],
        ['IsArray', IsArray],
        ['IsDate', IsDate],
        ['TryConvertString', TryConvertString],
        ['TryConvertNumber', TryConvertNumber],
        ['TryConvertInteger', TryConvertInteger],
        ['TryConvertBoolean', TryConvertBoolean],
        ['TryConvertNull', TryConvertNull],
      ]
      // Strict, as TypeBox's modules are: a write a value refuses throws rather than being dropped.
      const body = `'use strict'\n${sources.join('\n')}\nreturn ${root}`
      // oxlint-disable-next-line typescript/no-implied-eval -- built from fixed text and quoted property names only; values reach it through `e`
      const factory = new Function('e', ...helpers.map(([name]) => name), body)
      return factory(externals, ...helpers.map(([, helper]) => helper)) as F
    },
  }
}

// What `Value.Convert(schema, value)` does, compiled, but for an integer: see `TryConvertInteger`. A value is converted
// in place, an array into a new one. A schema holding a reference is not compiled: `convertValue` converts it.
export function compileConvert(schema: TSchema): Pass {
  if (holdsReference(schema)) {
    return value => convertValue(schema, value)
  }

  const program = newProgram()
  return program.build<Pass>(convertNode(program, schema as Node))
}

// What `Value.Default(schema, value)` does, compiled, but for one thing: a function `default` is called once where
// TypeBox calls it twice, keeping the second result. A schema holding a reference is not compiled: TypeBox fills it, and
// calls a function `default` there twice.
export function compileDefault(schema: TSchema): Pass {
  if (holdsReference(schema)) {
    return value => Value.Default(schema, value)
  }

  const program = newProgram()
  return program.build<Pass>(defaultNode(program, schema as Node))
}

// A reference needs the schemas TypeBox collects on its way down, which a node compiled on its own does not have. Every
// value is looked at once, so an annotation that refers to itself ends the walk.
function holdsReference(schema: TSchema): boolean {
  const seen = new Set<object>()
  const holds = (node: unknown): boolean => {
    if (typeof node !== 'object' || node === null || seen.has(node)) {
      return false
    }
    seen.add(node)

    const kind = (node as Record<symbol, unknown>)[Kind]
    return kind === 'Ref' || kind === 'This' || kind === 'Import' || Object.values(node).some(holds)
  }

  return holds(schema)
}

// TypeBox 0.34.52 `value/convert/convert.mjs`, case for case, but for an integer: see `TryConvertInteger`.

function convertNode(program: Program, node: Node): string {
  return program.fn(node, () => convertBody(program, node))!
}

function convertBody(program: Program, node: Node): string {
  switch (node[Kind]) {
    case 'Array':
      return `return (IsArray(v) ? v : [v]).map(${convertNode(program, node.items as Node)})`
    case 'Boolean':
      return 'return TryConvertBoolean(v)'
    case 'Integer':
      return 'return TryConvertInteger(v)'
    case 'Literal':
      return convertLiteral(program, node.const)
    case 'Null':
      return 'return TryConvertNull(v)'
    case 'Number':
      return 'return TryConvertNumber(v)'
    case 'Object':
      return convertObject(program, node)
    case 'String':
      return 'return TryConvertString(v)'
    case 'Union':
      return convertUnion(program, node.anyOf as Node[])
    case 'BigInt':
    case 'Date':
    case 'Intersect':
    case 'Record':
    case 'Symbol':
    case 'Tuple':
    case 'Undefined':
      return `return ${program.ext((value: unknown) => convertValue(node, value))}(v)`
    default:
      return 'return v'
  }
}

function convertLiteral(program: Program, target: unknown): string {
  const convert = literalConversion(target)

  if (convert === undefined) {
    return 'return v'
  }

  return `const x = ${convert}(v)\nreturn x === ${program.ext(target)} ? x : v`
}

// The conversion TypeBox gives a literal by the type of its constant; `undefined` for a constant of any other type.
function literalConversion(target: unknown): string | undefined {
  switch (typeof target) {
    case 'string':
      return 'TryConvertString'
    case 'number':
      return 'TryConvertNumber'
    case 'boolean':
      return 'TryConvertBoolean'
    default:
      return undefined
  }
}

function convertObject(program: Program, node: Node): string {
  const properties = node.properties as Record<string, Node>
  const lines = ['if (!IsObject(v) || IsArray(v)) return v']

  for (const name of Object.getOwnPropertyNames(properties)) {
    const key = program.key(name)
    lines.push(`if (${key} in v) v[${key}] = ${convertNode(program, properties[name])}(v[${key}])`)
  }

  lines.push('return v')
  return lines.join('\n')
}

// A value one variant already accepts is kept; otherwise the first variant whose conversion of a copy it accepts wins.
// Each variant is checked as TypeBox checks it here, interpreted: its compiled check disagrees on some kinds, such as a
// pattern tested against a number.
function convertUnion(program: Program, variants: readonly Node[]): string {
  if (variants.length === 0) {
    return 'return v'
  }

  const checks = variants.map(variant => program.ext((value: unknown) => Value.Check(variant, value)))
  const clone = program.ext(Value.Clone)
  const accepted = checks.map(check => `${check}(v)`).join(' || ')
  const lines = [`if (${accepted}) return v`, 'let x']

  variants.forEach((variant, i) => {
    // As TypeBox's `Clone`, which hands back any other value as it is, and refuses a function.
    lines.push(
      `x = ${convertNode(program, variant)}(IsObject(v) || typeof v === 'function' ? ${clone}(v) : v)`,
      `if (${checks[i]}(x)) return x`,
    )
  })

  lines.push('return v')
  return lines.join('\n')
}

// What a pass of `compileConvert` does, with no code generated: for configuration, which must load on a runtime that
// forbids generating code, such as Cloudflare Workers, and for what `compileConvert` does not compile. TypeBox 0.34.52
// `value/convert/convert.mjs`, case for case, but for an integer: see `TryConvertInteger`.
export function convertValue(schema: TSchema, value: unknown, references: TSchema[] = []): unknown {
  const node = schema as Node
  // Added to the one list every node shares, as TypeBox does: a reference reaches a schema met anywhere before it.
  if (typeof node.$id === 'string' && !references.some(known => known.$id === node.$id)) {
    references.push(node)
  }

  switch (node[Kind]) {
    case 'Array':
      return (IsArray(value) ? value : [value]).map(item => convertValue(node.items as Node, item, references))
    case 'Import': {
      const definitions = node.$defs as Record<string, Node>
      return convertValue(definitions[node.$ref as string], value, [...references, ...Object.values(definitions)])
    }
    case 'Integer':
      return TryConvertInteger(value)
    case 'Intersect':
      return (node.allOf as Node[]).reduce((converted, member) => convertValue(member, converted, references), value)
    case 'Object':
      return convertProperties(node.properties as Record<string, Node>, value, references)
    case 'Record':
      return convertEntries(node.patternProperties as Record<string, Node>, value, references)
    case 'Ref':
    case 'This': {
      const target = references.find(known => known.$id === node.$ref)
      // Left to TypeBox when none is found: its error names the reference.
      return target === undefined ? Value.Convert(node, references, value) : convertValue(target, value, references)
    }
    case 'Tuple':
      return convertItems(node.items as Node[] | undefined, value, references)
    case 'Union':
      return convertVariant(node.anyOf as Node[], value, references)
    default:
      return Value.Convert(node, value)
  }
}

function convertProperties(properties: Record<string, Node>, value: unknown, references: TSchema[]): unknown {
  if (!IsObject(value) || IsArray(value)) {
    return value
  }

  for (const name of Object.getOwnPropertyNames(properties)) {
    if (name in value) {
      value[name] = convertValue(properties[name], value[name], references)
    }
  }
  return value
}

// Every key by the schema of the record's one pattern, whether or not the pattern matches it, as TypeBox does.
function convertEntries(patterns: Record<string, Node>, value: unknown, references: TSchema[]): unknown {
  if (!IsObject(value) || IsArray(value)) {
    return value
  }

  const [schema] = Object.values(patterns)
  for (const [name, item] of Object.entries(value)) {
    value[name] = convertValue(schema, item, references)
  }
  return value
}

function convertItems(schemas: readonly Node[] | undefined, value: unknown, references: TSchema[]): unknown {
  if (!IsArray(value) || schemas === undefined) {
    return value
  }

  return value.map((item, i) => (i < schemas.length ? convertValue(schemas[i], item, references) : item))
}

function convertVariant(variants: readonly Node[], value: unknown, references: TSchema[]): unknown {
  if (variants.some(variant => Value.Check(variant, references, value))) {
    return value
  }

  for (const variant of variants) {
    const converted = convertValue(variant, Value.Clone(value), references)
    if (Value.Check(variant, references, converted)) {
      return converted
    }
  }
  return value
}

// TypeBox 0.34.52 `value/default/default.mjs`, case for case.

function defaultNode(program: Program, node: Node): string {
  return program.fn(node, () => defaultBody(program, node))!
}

function defaultBody(program: Program, node: Node): string {
  switch (node[Kind]) {
    case 'Array': {
      const items = defaultNode(program, node.items as Node)
      return [
        'if (IsArray(v)) {',
        `for (let i = 0; i < v.length; i++) v[i] = ${items}(v[i])`,
        'return v',
        '}',
        valueOrDefault(program, node),
        'if (!IsArray(d)) return d',
        `for (let i = 0; i < d.length; i++) d[i] = ${items}(d[i])`,
        'return d',
      ].join('\n')
    }
    case 'Date':
      return `if (IsDate(v)) return v\n${valueOrDefault(program, node)}\nreturn d`
    case 'Intersect':
      return defaultIntersect(program, node)
    case 'Object':
      return defaultObject(program, node)
    case 'Record':
      return defaultRecord(program, node)
    case 'Tuple':
      return defaultTuple(program, node)
    case 'Union':
      return defaultUnion(program, node)
    default:
      return `${valueOrDefault(program, node)}\nreturn d`
  }
}

// Each member's defaults over the same value, merged, a member that answers other than an object replacing the rest.
function defaultIntersect(program: Program, node: Node): string {
  const lines = [valueOrDefault(program, node), 'let r = {}', 'let n']
  for (const member of node.allOf as Node[]) {
    lines.push(`n = ${defaultNode(program, member)}(d)`, 'r = IsObject(n) ? { ...r, ...n } : n')
  }

  lines.push('return r')
  return lines.join('\n')
}

// The first variant whose defaults over a copy it accepts, checked as TypeBox checks it; else the value.
function defaultUnion(program: Program, node: Node): string {
  const clone = program.ext(Value.Clone)
  const lines = [valueOrDefault(program, node), 'let x']
  for (const variant of node.anyOf as Node[]) {
    const check = program.ext((value: unknown) => Value.Check(variant, value))
    lines.push(`x = ${defaultNode(program, variant)}(${clone}(d))`, `if (${check}(x)) return x`)
  }

  lines.push('return d')
  return lines.join('\n')
}

// The keys its pattern matches, when its value schema declares a default; any other, when `additionalProperties` does.
function defaultRecord(program: Program, node: Node): string {
  const [pattern, value] = Object.entries(node.patternProperties as Record<string, Node>)[0]
  // TypeBox builds it without flags for every value; with no `g`, one regular expression tests the same.
  const regex = program.ext(new RegExp(pattern))
  const lines = [valueOrDefault(program, node), 'if (!IsObject(d)) return d']

  if (hasDefaultProperty(value)) {
    lines.push(
      'for (const k of Object.getOwnPropertyNames(d)) {',
      `if (!${regex}.test(k)) continue`,
      `d[k] = ${defaultNode(program, value)}(d[k])`,
      '}',
    )
  }

  const additional = node.additionalProperties
  if (hasDefaultProperty(additional)) {
    lines.push(
      'for (const k of Object.getOwnPropertyNames(d)) {',
      `if (${regex}.test(k)) continue`,
      `d[k] = ${defaultNode(program, additional as Node)}(d[k])`,
      '}',
    )
  }

  lines.push('return d')
  return lines.join('\n')
}

// Each of its items, at its index, whether or not the value reaches it.
function defaultTuple(program: Program, node: Node): string {
  const items = node.items as Node[] | undefined
  const lines = [valueOrDefault(program, node)]
  if (items === undefined) {
    lines.push('return d')
    return lines.join('\n')
  }

  lines.push('if (!IsArray(d)) return d')
  for (const [i, item] of items.entries()) {
    lines.push(`d[${i}] = ${defaultNode(program, item)}(d[${i}])`)
  }

  lines.push('return d')
  return lines.join('\n')
}

function hasDefaultProperty(schema: unknown): boolean {
  return KindGuard.IsKind(schema) && 'default' in schema
}

function defaultObject(program: Program, node: Node): string {
  const properties = node.properties as Record<string, Node>
  const names = Object.getOwnPropertyNames(properties)
  const lines = [valueOrDefault(program, node), 'if (!IsObject(d)) return d']

  for (const name of names) {
    const key = program.key(name)
    // Visited once, where TypeBox visits twice and keeps the second: the same value but for a function `default`.
    lines.push(
      `{\nconst x = ${defaultNode(program, properties[name])}(d[${key}])\nif (x !== undefined) d[${key}] = x\n}`,
    )
  }

  const additional = node.additionalProperties
  if (hasDefaultProperty(additional)) {
    const cases = names.map(name => `case ${program.key(name)}:`).join(' ')
    const known = names.length === 0 ? '' : `switch (k) { ${cases} continue }\n`
    lines.push(
      'for (const k of Object.getOwnPropertyNames(d)) {',
      `${known}d[k] = ${defaultNode(program, additional as Node)}(d[k])`,
      '}',
    )
  }

  lines.push('return d')
  return lines.join('\n')
}

// Declares `d`: `v`, or the node's `default` in its place. A function `default` is called whatever `v` is, as in TypeBox.
function valueOrDefault(program: Program, node: Node): string {
  if (!('default' in node)) {
    return 'const d = v'
  }

  return `const c = ${defaultCopy(program, node.default)}\nconst d = v === undefined ? c : IsObject(v) && IsObject(c) ? ${program.ext(assignOwn)}(c, v) : v`
}

// `Object.assign(target, source)`, except that an own `__proto__` key of `source` stays a key of `target`: assigned, it
// would set `target`'s prototype.
function assignOwn(target: Record<PropertyKey, unknown>, source: Record<PropertyKey, unknown>): object {
  for (const key of Reflect.ownKeys(source)) {
    if (!Object.prototype.propertyIsEnumerable.call(source, key)) {
      continue
    }
    if (key === '__proto__') {
      Object.defineProperty(target, key, { value: source[key], writable: true, enumerable: true, configurable: true })
    } else {
      target[key] = source[key]
    }
  }
  return target
}

// The expression for a fresh copy of a `default`: a function's result, a clone of an object, or the value itself.
function defaultCopy(program: Program, value: unknown): string {
  if (typeof value === 'function') {
    // Called unbound, as TypeBox calls it: `e` is no receiver of the schema's.
    return `(0, ${program.ext(value)})()`
  }

  return IsObject(value) ? `${program.ext(Value.Clone)}(${program.ext(value)})` : program.ext(value)
}

// The conversions of TypeBox 0.34.52 `value/convert/convert.mjs`, which it does not export, so the generated code calls
// them directly, but for an integer: see `TryConvertInteger`.

function IsStringNumeric(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Number(value)) && !Number.isNaN(Number.parseFloat(value))
}

function IsValueToString(value: unknown): value is bigint | boolean | number {
  return typeof value === 'bigint' || typeof value === 'boolean' || typeof value === 'number'
}

function IsValueTrue(value: unknown): boolean {
  return (
    value === true ||
    value === 1 ||
    value === 1n ||
    (typeof value === 'string' && (value.toLowerCase() === 'true' || value === '1'))
  )
}

function IsValueFalse(value: unknown): boolean {
  return (
    value === false ||
    value === 0 ||
    value === 0n ||
    (typeof value === 'string' && (value.toLowerCase() === 'false' || value === '0' || value === '-0'))
  )
}

function TryConvertString(value: unknown): unknown {
  if (typeof value === 'symbol' && value.description !== undefined) {
    return value.description.toString()
  }

  return IsValueToString(value) ? value.toString() : value
}

function TryConvertNumber(value: unknown): unknown {
  if (IsStringNumeric(value)) {
    return Number.parseFloat(value)
  }
  if (IsValueTrue(value)) {
    return 1
  }

  return IsValueFalse(value) ? 0 : value
}

// Not as TypeBox, which cuts a fraction off and reads `'1e3'` as 1: text is converted only when it spells a safe
// integer, and a number is never changed, so the check refuses the rest.
function TryConvertInteger(value: unknown): unknown {
  if (IsStringNumeric(value)) {
    const number = Number(value)
    return Number.isSafeInteger(number) ? number : value
  }

  if (typeof value === 'number') {
    return value
  }
  if (IsValueTrue(value)) {
    return 1
  }

  return IsValueFalse(value) ? 0 : value
}

function TryConvertBoolean(value: unknown): unknown {
  if (IsValueTrue(value)) {
    return true
  }

  return IsValueFalse(value) ? false : value
}

function TryConvertNull(value: unknown): unknown {
  return typeof value === 'string' && value.toLowerCase() === 'null' ? null : value
}
