import { Container } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import type { HTTPSetupContext } from '../../plugin.js'
import { ErrConfiguration } from '../error/common.js'
import { createRouteGroupCompiler, type RouteGroupCompiler, type RouteGroupMeta } from './compile.js'
import type { IRouteGroup, RouteGroupScope } from './route.js'
import type { RouteGroupSpec } from './spec.js'

/**
 * Where routes come from, such as an application's controllers or its mounted routers. It declares groups and how their
 * routes are invoked; it neither compiles nor selects them.
 */
export interface RouteSource<R = unknown> {
  /** Identifies the source in diagnostics. */
  readonly name: string

  /** Every group this source declares, uncompiled. */
  collect(container: Container): DeclaredRouteGroup<R>[]
}

/** A group as its source declared it, before a server selected it. */
export interface DeclaredRouteGroup<R> {
  /** What the group goes by in diagnostics: the controller's class name, or the router's. */
  readonly name: string

  /** What was declared, labels included. */
  readonly spec: RouteGroupSpec<R>

  /** What the source adds to the compiled group. Called once a server selects the group, and never before. */
  meta(): RouteGroupMeta<R>

  /** The routers and the controller the group belongs to, outermost first. */
  readonly scopes: readonly RouteGroupScope[]
}

/** The labels a group carries, keyed by whoever reads them. Empty when nothing labelled the group. */
export type RouteGroupLabels = ReadonlyMap<symbol, unknown>

/** What {@link buildRouting} produces: every declared group, compiled only once a server selects it. */
export interface Routing<R> {
  /**
   * Compiles every declared group whose labels `accept` takes, in the order the sources declared them.
   *
   * @throws ErrConfiguration when `accept` takes a group an earlier call already selected: two servers would serve it.
   */
  select(accept: (labels: RouteGroupLabels) => boolean): IRouteGroup<R>[]

  /** The declared groups no {@link select} call has taken yet. */
  unselected(): readonly DeclaredRouteGroup<R>[]

  /** The compiler every selected group goes through. Compile a group that a plugin mounts later with it too. */
  readonly compileRouteGroup: RouteGroupCompiler
}

const kNoLabels: RouteGroupLabels = new Map()

/** Collects every route group of the application, from every source, for the servers to select from. */
export function buildRouting<R>(
  sources: readonly RouteSource<R>[],
  context: Omit<HTTPSetupContext, 'server'>,
): Routing<R> {
  const compileRouteGroup = createRouteGroupCompiler(context)
  const declared = sources.flatMap(source => source.collect(context.container))
  const taken = new Set<DeclaredRouteGroup<R>>()

  return {
    compileRouteGroup,

    select(accept) {
      const groups: IRouteGroup<R>[] = []

      for (const group of declared) {
        if (!accept(group.spec.labels ?? kNoLabels)) {
          continue
        }

        if (taken.has(group)) {
          throw new ErrConfiguration(
            errMessage(`Cannot select route group "${group.name}": another server already serves it`)
              .solutions('Select each group for one server only: the labels it carries decide which')
              .reference('@caffeinejs/http', ErrConfiguration)
              .build(),
          )
        }

        taken.add(group)

        groups.push(compileRouteGroup(group.spec, group.meta(), group.scopes))
      }

      return groups
    },

    unselected() {
      return declared.filter(group => !taken.has(group))
    },
  }
}
