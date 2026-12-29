import type { Feature, FeatureConfigurer } from '@caffeinejs/application'

import { TypeORMBuilder } from './builder.js'
import { DEFAULT_INSTANCE } from './keys.js'

export type TypeORMConfigurer<C = unknown> = FeatureConfigurer<TypeORMBuilder<C>, C>

/**
 * Installs a TypeORM DataSource, opened before `bootstrap()` returns and closed on `close()`.
 *
 * @param instance - Names this DataSource when the application installs several, for `IDataSource(instance)`.
 * @throws {@link ErrMissingDataSourceOptions} at `bootstrap()`, when no driver `type` was named.
 */
export function TypeORM<C = unknown>(configure: TypeORMConfigurer<C>): Feature<C>
export function TypeORM<C = unknown>(instance: string, configure: TypeORMConfigurer<C>): Feature<C>
export function TypeORM<C = unknown>(
  instanceOrConfigure: string | TypeORMConfigurer<C>,
  maybeConfigure?: TypeORMConfigurer<C>,
): Feature<C> {
  const named = typeof instanceOrConfigure === 'string'
  const instance = named ? instanceOrConfigure : DEFAULT_INSTANCE
  const configure = named ? maybeConfigure : instanceOrConfigure

  return new TypeORMBuilder<C>(instance, configure as never)
}
