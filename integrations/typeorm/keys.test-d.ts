import { Injectable } from '@caffeinejs/di'
import type { DataSource } from 'typeorm'
import { expectTypeOf } from 'vitest'

import type { User } from './_testdata/entities.testkit.js'
import type { IRepository } from './injection.js'
import { IDataSource } from './keys.js'

/**
 * The key injects into a parameter of its own type and into no other. Only the types check it, so
 * `npm run test:typecheck` is the test.
 */

@Injectable([IDataSource(), IDataSource('reports')])
class Dashboard {
  constructor(
    readonly main: IDataSource,
    readonly reports: IDataSource,
  ) {}
}
void Dashboard

expectTypeOf<IDataSource>().toEqualTypeOf<DataSource>()

// @ts-expect-error — the function is not a key: it has to be called.
@Injectable([IDataSource])
class WithoutTheCall {
  constructor(readonly main: IDataSource) {}
}
void WithoutTheCall

// @ts-expect-error — a DataSource is not a repository.
@Injectable([IDataSource()])
class WrongKey {
  constructor(readonly users: IRepository<User>) {}
}
void WrongKey
