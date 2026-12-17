import {
  bindResolver,
  defineInjection,
  type InjectionResolverFactory,
  type InjectionResult,
  type NamedToken,
} from '@caffeinejs/di'
import { DataSource, type EntityTarget, type ObjectLiteral, type Repository } from 'typeorm'

import { ErrNoDataSource, ErrNoUniqueDataSource } from './errors.js'
import { dataSourceKey } from './keys.js'

const kRepositoryResolver: unique symbol = Symbol('@caffeinejs/typeorm:resolver.repository')

const repositoryResolver: InjectionResolverFactory = (ctx, _next, args) => {
  const target = args as EntityTarget<ObjectLiteral>
  const key = ctx.descriptor.key

  if (ctx.bindings.length === 0) {
    if (ctx.descriptor.optional) {
      return () => undefined
    }

    throw new ErrNoDataSource(key, target)
  }

  // A primary binding is unshifted to the front when it registers, so this is the rule the default terminal
  // applies too.
  if (ctx.bindings.length > 1 && !ctx.bindings[0].primary) {
    throw new ErrNoUniqueDataSource(key, target)
  }

  // Built once, while the container compiles, so resolution is one provider read.
  const provider = ctx.container.wrapBinding<DataSource>(ctx.bindings[0])

  return () => provider.get().getRepository(target)
}

bindResolver(kRepositoryResolver, repositoryResolver, { terminal: true })

/**
 * Injects the TypeORM repository for an entity.
 *
 * The result carries the same mark `$i`'s own helpers do, so `$i.optional($repository(User))` and
 * `$i.provide($repository(User))` both work.
 *
 * @param target - The entity the repository is for: an `EntitySchema`, a class, or a table name.
 * @param dataSource - The instance name given to `TypeORM(name, ...)`, or a token the DataSource is bound
 *   to. Defaults to TypeORM's `DataSource`, where an unnamed feature binds it. A string is always read as
 *   an instance name, so a DataSource the application provides itself needs a symbol token.
 *
 * `init()` fails with `ErrUnresolvableDependencies` when several DataSources are bound to the key and none is primary,
 * or when none is bound and the injection is not optional. Its `errors` hold an {@link ErrNoUniqueDataSource} or an
 * {@link ErrNoDataSource}.
 */
export function $repository<E extends ObjectLiteral>(
  target: EntityTarget<E>,
  dataSource?: string | NamedToken<DataSource>,
): InjectionResult<Repository<E>> {
  return defineInjection({
    key: typeof dataSource === 'string' ? dataSourceKey(dataSource) : (dataSource ?? DataSource),
    resolvers: [{ name: kRepositoryResolver, args: target }],
  })
}
