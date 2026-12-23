import type { ParameterPickOptions } from '@caffeinejs/application/framework'
import { $i, type Container, type ObjectInjectionSpec } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import { ErrConfiguration } from '../../error/index.js'
import { FunctionGuard, type RouteGuard } from '../../guards/guard.js'
import type { RouteGroupMeta } from '../compile.js'
import { inheritGroupSpec } from '../inherit.js'
import type { RouteOptionsLevel } from '../options.js'
import { normalizeGroupPath, normalizeRoutePath, parseRoutePattern, type RoutePatternPart } from '../paths.js'
import { $p } from '../picker.js'
import type { RouteGroupScope } from '../route.js'
import type { ScopeChains } from '../scope_chain.js'
import type { RouteGroupSpec, RouteSpec } from '../spec.js'
import type { RouterState, RouteState } from './state.js'
import { varsEntry, type VarsEntry, type VarsStep } from './vars.js'

/** One group ready to compile: the spec the compiler reads, and the name it is known by. */
export interface FlatRouteGroup<R> {
  spec: RouteGroupSpec<R>
  name: string
  /** This router and every router it is nested under, outermost first, each with its full path here. */
  scopes: readonly RouteGroupScope[]
}

/**
 * Turns a router and everything nested under it into one flat list of groups.
 *
 * Flat is what registration wants: a nested group is a group whose path and configuration start from its
 * parent's, not a structure the engine has to walk. Nothing here mutates the router, so mounting the same one
 * into two applications — as tests do — builds it twice rather than accumulating.
 *
 * @param childrenOf - A router's children at one place, the chain `scopes` ending with it, as start-up sees them: those
 *   it declared, by default, and on a server also those its plugins mounted there.
 * @param parent - What `root` nests under when it is not mounted on a server: the place the routers nest under, a
 *   controller, or a router and those above it, with its spec, full path, scopes, injection and vars.
 * @param levels - Each place's own route-option levels, kept across walks of one server, so a router's configurer
 *   runs once per place it is mounted at, however often its place is walked.
 * @param parents - Each place's {@link FlatParent}, recorded as it is walked, so a router mounted later at that place
 *   nests under it as a walk from there would.
 */
export function flattenRouter<R>(
  root: RouterState,
  container: Container,
  childrenOf: ChildrenOf = state => state.children,
  parent?: FlatParent<R>,
  levels?: ScopeChains<RouteOptionsLevel[] | undefined>,
  parents?: ScopeChains<FlatParent<R>>,
): FlatRouteGroup<R>[] {
  const out: FlatRouteGroup<R>[] = []
  walk<R>(root, parent?.path ?? '', parent?.spec, parent?.injection, parent?.vars ?? [], parent?.scopes ?? [], {
    container,
    childrenOf,
    levels,
    parents,
    meta: parent?.meta,
    out,
    stack: [],
  })
  return out
}

/** A router's children at one place it is mounted at: `scopes` is its mount chain there, ending with it. */
export type ChildrenOf = (state: RouterState, scopes: readonly RouteGroupScope[]) => readonly RouterState[]

/** The place the routers nest under: a controller, or a router and those above it. */
export interface FlatParent<R> {
  readonly spec: RouteGroupSpec<R>
  /** The place's full path: where the router's path starts. */
  readonly path: string
  readonly scopes: readonly RouteGroupScope[]
  /** What the place's routes run with besides their spec: its instance, hook methods and error handlers. */
  readonly meta?: Pick<RouteGroupMeta<R>, 'onRequest' | 'handleError' | 'hooks'>
  /** The dependencies the place's routes declared, which the routers under it inherit. */
  readonly injection?: ObjectInjectionSpec
  /** What the place's routers add to `ctx.vars`, which the routers under it run first. */
  readonly vars?: readonly VarsEntry[]
}

/**
 * Where a router's routes start at one place: its parent's path, the path it was mounted at, then its group prefix,
 * then its own path. A router's children nest under it.
 */
export function scopePathOf(parentPath: string, prefix: string | undefined, state: RouterState): string {
  const { at, own } = placeOf(state)
  const lead = parentPath + normalizeGroupPath(at)
  return prefix === undefined ? lead + normalizeGroupPath(own) : lead + prefix + normalizeGroupPath(own)
}

/** A router's path split in two: where `mount(path, ...)` put it, and its own. */
function placeOf(state: RouterState): { readonly at: string; readonly own: string } {
  const at = state.at ?? ''
  return { at, own: state.path.slice(at.length) }
}

/** What every level of one walk shares. */
interface Walk<R> {
  readonly container: Container
  readonly childrenOf: ChildrenOf
  readonly levels: ScopeChains<RouteOptionsLevel[] | undefined> | undefined
  readonly parents: ScopeChains<FlatParent<R>> | undefined
  /** What the routers of the walk's parent run with. */
  readonly meta: FlatParent<R>['meta']
  readonly out: FlatRouteGroup<R>[]
  /** The routers from the root down to the one being walked. */
  readonly stack: RouterState[]
}

function walk<R>(
  state: RouterState,
  parentPath: string,
  parentSpec: RouteGroupSpec<R> | undefined,
  parentInjection: ObjectInjectionSpec | undefined,
  parentVars: readonly VarsEntry[],
  parentScopes: readonly RouteGroupScope[],
  context: Walk<R>,
): void {
  // Before anything compiles: a router nested in itself would otherwise be walked until the stack runs out.
  assertNotNestedInItself(state, context.stack)
  context.stack.push(state)

  const injection = merge(parentInjection, state.injection)
  const vars = [...parentVars, ...compileVars(context.container, state.vars, parentInjection)]
  const own = state.builder.toRouteGroup<R>()

  // A group prefix comes after the parent's path, and the group's own path is relative to it: the server serves the
  // group's root at its whole path.
  const { at, own: ownPath } = placeOf(state)
  const lead = parentPath + normalizeGroupPath(at)
  const prefix = own.prefix === undefined ? undefined : lead + own.prefix
  const path = own.prefix === undefined ? lead + normalizeGroupPath(ownPath) : normalizeGroupPath(ownPath)
  const scopePath = scopePathOf(parentPath, own.prefix, state)
  own.prefix = prefix
  own.path = path
  own.routes = state.routes.map(route => compileRoute<R>(route, path, parentInjection, vars, context.container))
  own.guards = compileGuardFunctions(context.container, own.guards, parentInjection)

  // After the whole path it serves at: under a prefix, `path` alone leaves out the parent's.
  const name = state.name ?? defaultGroupName(scopePath)

  // A nested group is a scope of its own, so what a parent router registered reaches it only through this chain.
  // Carrying the chain is what makes `router.use(...)` inherit the way `router.config(...)` does.
  const scopes = [...parentScopes, { key: state, path: scopePath }]

  // This router's own options: a failure in them names it, not a router nested under it. Kept per place, so a second
  // walk of it hands the compiler the levels it already resolved.
  const owned = () => own.options?.map(level => ({ ...level, owner: name }))
  own.options = context.levels === undefined ? owned() : context.levels.at(scopes, owned)

  const spec = parentSpec === undefined ? own : inheritGroupSpec(parentSpec, own)
  context.parents?.at(scopes, () => ({ spec, path: scopePath, scopes, injection, vars, meta: context.meta }))

  assertUniqueRouteNames(spec.routes, name)

  if (spec.routes.length > 0) {
    context.out.push({ spec, name, scopes })
  }

  for (const child of context.childrenOf(state, scopes)) {
    // A group already holds what this router had injected when it was opened.
    const outer = state.groups.includes(child) ? parentInjection : injection
    walk<R>(child, scopePath, spec, outer, vars, scopes, context)
  }

  context.stack.pop()
}

/**
 * Refuses a router nested in itself, directly or through the routers under it, by a `.mount(...)` call or by a
 * plugin's `context.server.mount(...)`: its routes would nest without end.
 */
export function assertNotNestedInItself(state: RouterState, stack: readonly RouterState[]): void {
  const at = stack.indexOf(state)

  if (at === -1) {
    return
  }

  const loop = [...stack.slice(at), state].map(router => `"${labelOf(router)}"`).join(' → ')

  throw new ErrConfiguration(
    errMessage(`Cannot nest router "${labelOf(state)}" in itself: ${loop}`)
      .solutions('Remove the mount that closes the loop: a ".mount(...)", or a plugin\'s "context.server.mount(...)"')
      .reference('@caffeinejs/http', ErrConfiguration)
      .build(),
  )
}

/** A router as its author wrote it: the name it was given, or else its own path. */
function labelOf(state: RouterState): string {
  return state.name ?? (state.path === '' ? '/' : state.path)
}

/** One route ready to compile, `outer` being what the routers above its own inject. */
function compileRoute<R>(
  state: RouteState,
  groupPath: string,
  outer: ObjectInjectionSpec | undefined,
  groupVars: readonly VarsEntry[],
  container: Container,
): RouteSpec<R> {
  const path = normalizeRoutePath(state.path)

  if (state.handle === undefined) {
    throw new ErrConfiguration(
      errMessage(`Cannot build route "${state.method.join('|')} ${groupPath}${path}": it declares no handler`)
        .solutions('Close the chain with ".handler(fn)"')
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )
  }

  const spec = state.builder.toRoute<R>()
  spec.path = path
  spec.method = state.method
  spec.handle = state.handle

  if (!state.named) {
    spec.name = defaultRouteName(state.method, path)
  }

  // The context first, the dependencies second — the shape the handler is typed against. Both are pickers, so
  // the route compiles to the engine's arity-specialized handler like any other.
  const deps = compileInjection(container, merge(outer, state.injection))
  spec.parameters = deps === undefined ? [$p.context()] : [$p.context(), deps]
  spec.guards = compileGuardFunctions(container, spec.guards, outer)

  const vars = [...groupVars, ...compileVars(container, state.vars, outer)]
  spec.vars = vars.length === 0 ? undefined : vars

  return spec
}

/** Each `.vars(...)` call ready to run, `outer` being what the routers above it inject. */
function compileVars(
  container: Container,
  steps: readonly VarsStep[],
  outer: ObjectInjectionSpec | undefined,
): VarsEntry[] {
  return steps.map(({ fn, services, injection }) =>
    varsEntry(fn, injectionBag(container, services ?? merge(outer, injection))),
  )
}

/** `guards` with each function given its dependencies, `outer` being what the routers above it inject. */
function compileGuardFunctions(
  container: Container,
  guards: readonly RouteGuard[] | undefined,
  outer: ObjectInjectionSpec | undefined,
): RouteGuard[] | undefined {
  return guards?.map(guard =>
    guard instanceof FunctionGuard
      ? new FunctionGuard(guard.fn, guard.injection, injectionBag(container, merge(outer, guard.injection)))
      : guard,
  )
}

/** Compiles the dependencies a route declared into the picker that hands them to its handler. */
export function compileInjection(
  container: Container,
  spec: ObjectInjectionSpec | undefined,
): ParameterPickOptions<unknown> | undefined {
  const bag = injectionBag(container, spec)
  return bag === undefined ? undefined : $p.just(bag)
}

/**
 * The dependencies `spec` declares, as the one object a function is handed; `undefined` for none.
 *
 * The whole spec becomes one `$i.object` descriptor, so resolution is the container's — the same code an
 * `@Injectable` constructor goes through, with the same support for `$i.optional`, `$i.allOf` and the rest.
 *
 * The bag it produces is built once, here, and reused for every request: its fields are getters that resolve
 * through the binding on each access, so a singleton hands back the one instance, a transient a new one, and a
 * request-scoped binding the instance belonging to the scope the request is running in. Nothing about resolution
 * has to happen per request for that to hold, which is why nothing does.
 */
function injectionBag(container: Container, spec: ObjectInjectionSpec | undefined): unknown {
  return spec === undefined || isEmpty(spec) ? undefined : container.resolver($i.object(spec))()
}

function isEmpty(spec: ObjectInjectionSpec): boolean {
  return Object.keys(spec).length === 0 && Object.getOwnPropertySymbols(spec).length === 0
}

function merge(
  outer: ObjectInjectionSpec | undefined,
  inner: ObjectInjectionSpec | undefined,
): ObjectInjectionSpec | undefined {
  if (outer === undefined) {
    return inner
  }
  if (inner === undefined) {
    return outer
  }

  return { ...outer, ...inner }
}

function assertUniqueRouteNames<R>(routes: RouteSpec<R>[], group: string): void {
  const seen = new Set<string | symbol>()

  for (const route of routes) {
    if (seen.has(route.name)) {
      throw new ErrConfiguration(
        errMessage(`Duplicate route name "${String(route.name)}" in "${group}"`)
          .solutions('Give one of the routes its own name with ".name(...)"')
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }

    seen.add(route.name)
  }
}

/**
 * The name a route goes by when it was not given one: the method and the path it answers, as `get_pets_id`.
 *
 * It ends up in diagnostics and, for a documented application, in the operation identifier — so it is derived
 * from what the route *is*, and stays stable as long as that does.
 */
function defaultRouteName(method: string[], path: string): string {
  const verb = method.length === 1 ? method[0].toLowerCase() : 'any'
  const segments = pathSegments(path)

  return segments.length === 0 ? `${verb}_index` : `${verb}_${segments.join('_')}`
}

function defaultGroupName(path: string): string {
  const segments = pathSegments(path)

  return segments.length === 0 ? 'Root' : segments.map(s => s.charAt(0).toUpperCase() + s.slice(1)).join('')
}

// Parameter markers, matching constraints and the wildcard are not part of a name — two routes differing only
// in what they call a parameter are the same route to a reader. A parameter is left as its name, a wildcard as `all`.
function pathSegments(path: string): string[] {
  return parseRoutePattern(path)
    .map(nameOf)
    .join('')
    .split('/')
    .map(segment => segment.replace(/\?$/, ''))
    .filter(segment => segment.length > 0)
}

function nameOf(part: RoutePatternPart): string {
  switch (part.kind) {
    case 'text':
      return part.text
    case 'param':
      return part.name
    case 'wildcard':
      return 'all'
    case 'optional':
      return ''
  }
}
