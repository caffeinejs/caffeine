import type { DataSource, Repository } from 'typeorm'
import { expectTypeOf } from 'vitest'

import type { User } from './_testdata/entities.testkit.js'
import { IDataSource, IRepository } from './index.js'

/** What the package entry publishes, checked by `npm run test:typecheck`. */

// Each name is both the key and the type of its parameter.
expectTypeOf(IRepository).toBeFunction()
expectTypeOf<IRepository<User>>().toEqualTypeOf<Repository<User>>()
expectTypeOf(IDataSource).toBeFunction()
expectTypeOf<IDataSource>().toEqualTypeOf<DataSource>()
