import {
  type AbstractCtor,
  bindResolver,
  defineInjection,
  type InjectionResolverFactory,
  type InjectionResult,
  type InjectionToken,
} from '@caffeinejs/di'
import type { DataSource, EntitySchema, EntityTarget, ObjectLiteral, Repository } from 'typeorm'

import { ErrNoDataSource, ErrNoUniqueDataSource } from './errors.js'
import { DEFAULT_INSTANCE, IDataSource } from './keys.js'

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
 * The type to inject an entity's repository as: `IRepository<User>` or `IRepository<typeof UserEntity>`. A class
 * generic over its entity takes TypeORM's `Repository<E>` instead.
 */
export type IRepository<T extends ObjectLiteral> = (
  T extends EntitySchema<infer E> ? E : T extends AbstractCtor<infer E> ? E : T
) extends infer E extends ObjectLiteral
  ? Repository<E>
  : never

/**
 * Injects the TypeORM repository for an entity.
 *
 * @param target - An `EntitySchema`, a class, or the name of the entity or its table.
 * @param dataSource - The name given to `TypeORM(name, ...)`, or a key the DataSource is bound to; the unnamed instance
 *   when left out. A string is read as a name, not as a key.
 */
export function IRepository<E extends ObjectLiteral>(
  target: EntityTarget<E>,
  dataSource: string | InjectionToken<DataSource> = DEFAULT_INSTANCE,
): InjectionResult<Repository<E>> {
  return defineInjection({
    key: typeof dataSource === 'string' ? IDataSource(dataSource) : dataSource,
    resolvers: [{ name: kRepositoryResolver, args: target }],
  })
}
