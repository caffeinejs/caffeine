import { type InjectionToken, token } from '@caffeinejs/di'
import { DataSource } from 'typeorm'

/** The instance name a feature carries when the application does not name one. */
export const DEFAULT_INSTANCE = 'default'

export type IDataSource = DataSource

/**
 * The key of an instance's DataSource, the unnamed instance's when left out: `@Injectable([IDataSource('reports')])`.
 *
 * The unnamed instance is bound under TypeORM's `DataSource` class, so `IDataSource()` and `DataSource` are one key.
 */
export function IDataSource(instance: string = DEFAULT_INSTANCE): InjectionToken<DataSource> {
  return instance === DEFAULT_INSTANCE
    ? DataSource
    : token<DataSource>(Symbol.for(`@caffeinejs/typeorm:datasource:${instance}`))
}
