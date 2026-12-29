import { DeferredCtor, type InjectionToken } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'
import type { EntityTarget, ObjectLiteral } from 'typeorm'

/** Base error for the TypeORM integration. */
export class ErrTypeORM extends Error {
  readonly code: string

  constructor(message: string, code: string) {
    super(message)
    this.name = 'ErrTypeORM'
    this.code = code
  }
}

/**
 * Reported in the `errors` of `ErrUnresolvableDependencies` when a repository injection names a key no DataSource is
 * bound to.
 */
export class ErrNoDataSource extends ErrTypeORM {
  constructor(key: InjectionToken | undefined, target: EntityTarget<ObjectLiteral>) {
    super(
      errMessage(
        `Cannot inject a repository for "${entityName(target)}": no DataSource is bound to the key "${keyName(key)}"`,
      )
        .solutions(
          'Install the feature with .install(TypeORM(t => t.dataSource(options)))',
          'Or provide one from a @Configuration class with @ProvidesAsync(DataSource)',
          'If the repository is optional, wrap it with $i.optional(IRepository(Entity))',
        )
        .reference('@caffeinejs/typeorm', ErrNoDataSource)
        .build(),
      'ERR_NO_DATA_SOURCE',
    )
    this.name = 'ErrNoDataSource'
  }
}

/**
 * Reported in the `errors` of `ErrUnresolvableDependencies` when a repository injection names a key several DataSources
 * are bound to and none is primary.
 */
export class ErrNoUniqueDataSource extends ErrTypeORM {
  constructor(key: InjectionToken | undefined, target: EntityTarget<ObjectLiteral>) {
    super(
      errMessage(
        `Cannot inject a repository for "${entityName(target)}": more than one DataSource is bound to the key ` +
          `"${keyName(key)}" and none is primary`,
      )
        .solutions(
          'Mark the one to prefer with @Primary',
          'Or name each instance and select it, as IRepository(Entity, IDataSource("orders"))',
        )
        .reference('@caffeinejs/typeorm', ErrNoUniqueDataSource)
        .build(),
      'ERR_NO_UNIQUE_DATA_SOURCE',
    )
    this.name = 'ErrNoUniqueDataSource'
  }
}

/** Thrown at `bootstrap()` when no driver `type` was given. */
export class ErrMissingDataSourceOptions extends ErrTypeORM {
  constructor(feature: string) {
    super(
      errMessage(`Cannot configure feature "${feature}": no data source type was provided`)
        .solutions(
          "Call .dataSource(options) in the configure callback, as TypeORM(t => t.dataSource({ type: 'postgres', ... }))",
        )
        .reference('@caffeinejs/typeorm', ErrMissingDataSourceOptions)
        .build(),
      'ERR_MISSING_DATA_SOURCE_OPTIONS',
    )
    this.name = 'ErrMissingDataSourceOptions'
  }
}

// Structural rather than an `instanceof EntitySchema` test, so reporting an error never pulls TypeORM in as
// a value.
function entityName(target: EntityTarget<ObjectLiteral>): string {
  if (typeof target === 'string') {
    return target
  }

  if (typeof target === 'function') {
    return target.name
  }

  return 'options' in target ? target.options.name : target.name
}

function keyName(key: InjectionToken | undefined): string {
  if (key === undefined) {
    return '(undefined)'
  }

  if (key instanceof DeferredCtor) {
    return keyName(key.unwrap())
  }

  return typeof key === 'function' ? key.name : String(key)
}
