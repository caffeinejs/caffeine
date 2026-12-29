import { type InjectionToken, token } from '@caffeinejs/di'
import { DataSource } from 'typeorm'

/** The instance name a feature carries when the application does not name one. */
export const DEFAULT_INSTANCE = 'default'

export type IDataSource = DataSource

/**
 * The key of the DataSource installed under a name: `@Injectable([IDataSource('reports')])`. Without a name, it is
 * TypeORM's `DataSource` class.
 */
export function IDataSource(instance: string = DEFAULT_INSTANCE): InjectionToken<DataSource> {
  return instance === DEFAULT_INSTANCE
    ? DataSource
    : token<DataSource>(Symbol.for(`@caffeinejs/typeorm:datasource:${instance}`))
}
