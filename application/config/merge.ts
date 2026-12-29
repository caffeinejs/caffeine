import { errMessage } from '@caffeinejs/std/err'

import { ErrConfig } from './errors.js'
import { isForbiddenKey, isIndex, isPlainObject, splitKey } from './tree.js'
import type { ConfigLayer, ConfigObject, ConfigValue } from './types.js'

/**
 * Merges layers into one tree, a later one winning: plain objects merge key by key, and anything else replaces what was
 * there.
 */
export function mergeLayers(layers: readonly ConfigLayer[]): ConfigObject {
  const merged: Record<string, unknown> = {}

  for (const layer of layers) {
    mergeInto(merged, layer.data)
  }

  return merged as ConfigObject
}

function mergeInto(target: Record<string, unknown>, layer: ConfigObject): Record<string, unknown> {
  for (const key of Object.keys(layer)) {
    const next = layer[key]

    if (next === undefined || isForbiddenKey(key)) {
      continue
    }

    if (isPlainObject(next)) {
      const previous = target[key]
      // `previous` is plain only when this merge created it, so filling it in never touches a layer.
      target[key] = mergeInto(isPlainObject(previous) ? previous : {}, next as ConfigObject)
    } else {
      target[key] = next
    }
  }

  return target
}

/**
 * Builds a tree from split paths: a node whose keys are the indices 0 to n - 1 becomes an array, and a later entry for
 * a path wins.
 *
 * @param source - Names the input in an error.
 * @param onConflict - Called, instead of throwing, with the path of a value that is dropped because the same path is
 *   also a parent.
 * @throws ErrConfig `ERR_CONFIG_KEY_CONFLICT` when a path is set both as a value and as a parent, unless `onConflict`
 *   is given.
 */
export function buildTree(
  entries: Iterable<readonly [parts: readonly string[], value: ConfigValue]>,
  source?: string,
  onConflict?: (path: readonly string[]) => void,
): ConfigObject {
  const root = branch()

  for (const [parts, value] of entries) {
    insert(root, parts, value, source, onConflict)
  }

  const tree: Record<string, ConfigValue> = {}
  for (const [key, child] of root.children) {
    tree[key] = toValue(child)
  }

  return tree
}

/**
 * Expands dotted keys into a tree, for the parser of a format with no nesting: `{ 'db.host': 'x' }` becomes `{ db: {
 * host: 'x' } }`. `servers[0].host` addresses an array element.
 *
 * @throws ErrConfig `ERR_CONFIG_KEY_CONFLICT` when a path is set both as a value and as a parent.
 */
export function expandKeys(flat: Readonly<Record<string, ConfigValue>>, source?: string): ConfigObject {
  const entries: [string[], ConfigValue][] = []
  collect(flat, [], entries)
  return buildTree(entries, source)
}

function collect(value: Readonly<Record<string, unknown>>, prefix: readonly string[], out: [string[], ConfigValue][]) {
  for (const key of Object.keys(value)) {
    const child = value[key]
    const parts = [...prefix, ...splitKey(key)]

    if (isPlainObject(child)) {
      collect(child, parts, out)
    } else if (child !== undefined) {
      out.push([parts, child as ConfigValue])
    }
  }
}

interface Branch {
  readonly kind: 'branch'
  readonly children: Map<string, Branch | Leaf>
}

interface Leaf {
  readonly kind: 'leaf'
  readonly value: ConfigValue
}

function branch(): Branch {
  return { kind: 'branch', children: new Map() }
}

function insert(
  root: Branch,
  parts: readonly string[],
  value: ConfigValue,
  source: string | undefined,
  onConflict: ((path: readonly string[]) => void) | undefined,
): void {
  if (parts.length === 0 || parts.some(isForbiddenKey)) {
    return
  }

  let node = root

  for (let i = 0; i < parts.length - 1; i++) {
    const child = node.children.get(parts[i])

    if (child?.kind === 'branch') {
      node = child
      continue
    }
    if (child?.kind === 'leaf') {
      // The value already there gives way to the parent.
      conflict(parts.slice(0, i + 1), source, onConflict)
    }

    const created = branch()
    node.children.set(parts[i], created)
    node = created
  }

  const last = parts[parts.length - 1]

  if (node.children.get(last)?.kind === 'branch') {
    conflict(parts, source, onConflict)
    return
  }

  node.children.set(last, { kind: 'leaf', value })
}

function conflict(
  path: readonly string[],
  source: string | undefined,
  onConflict: ((path: readonly string[]) => void) | undefined,
): void {
  if (onConflict === undefined) {
    throw errKeyConflict(path, source)
  }
  onConflict(path)
}

function toValue(node: Branch | Leaf): ConfigValue {
  if (node.kind === 'leaf') {
    return node.value
  }

  const keys = [...node.children.keys()]

  // Indices are distinct and canonical, so n of them all below n are exactly 0 to n - 1.
  if (keys.length > 0 && keys.every(key => isIndex(key) && Number(key) < keys.length)) {
    return Array.from({ length: keys.length }, (_, i) => toValue(node.children.get(String(i))!))
  }

  const tree: Record<string, ConfigValue> = {}
  for (const key of keys) {
    tree[key] = toValue(node.children.get(key)!)
  }
  return tree
}

function from(source: string | undefined): string {
  return source === undefined ? '' : ` from "${source}"`
}

function errKeyConflict(parts: readonly string[], source: string | undefined): ErrConfig {
  return new ErrConfig(
    errMessage(`Cannot build config${from(source)}: "${parts.join('.')}" is set both as a value and as a parent`)
      .solutions('Set the whole value in one place, or only its children')
      .reference('@caffeinejs/application', ErrConfig)
      .build(),
    'ERR_CONFIG_KEY_CONFLICT',
  )
}
