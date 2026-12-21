import type { Ctor, InjectionsFor, ResolveInjection } from '@caffeinejs/di'
import { $i, token } from '@caffeinejs/di'
import type { Repository } from 'typeorm'
import { expectTypeOf } from 'vitest'

import { type Order, OrderEntity, type User, UserEntity } from './_testdata/entities.testkit.js'
import { IRepository } from './injection.js'
import { IDataSource } from './keys.js'

// Stands in for what `@Injectable` and `.toClass` do with their injection list, so a mismatch reports on one
// call rather than on a decorator.
declare function injections<A extends unknown[]>(ctor: Ctor<unknown, A>, deps: [...InjectionsFor<A>]): void

declare function exact<T>(): <U extends T>(value: [T] extends [U] ? U : never) => void

class Users {
  constructor(readonly users: IRepository<User>) {}
}

class Orders {
  constructor(readonly orders: IRepository<Order>) {}
}

class Both {
  constructor(
    readonly users: IRepository<User>,
    readonly orders: IRepository<Order>,
  ) {}
}

class MaybeUsers {
  constructor(readonly users: IRepository<User> | undefined) {}
}

// The entity's row type reaches the repository: an `EntitySchema<User>` resolves to `Repository<User>`, not
// to `Repository<ObjectLiteral>`.
declare const resolved: ResolveInjection<ReturnType<typeof IRepository<User>>>
exact<Repository<User>>()(resolved)

// The brand survives the package boundary, which is what makes a third-party helper usable at all.
injections(Users, [IRepository(UserEntity)])
injections(Orders, [IRepository(OrderEntity, IDataSource('orders'))])
injections(Both, [IRepository(UserEntity), IRepository(OrderEntity)])

// It composes with the built-in helpers rather than being a special case.
injections(MaybeUsers, [$i.optional(IRepository(UserEntity))])

// @ts-expect-error - a Repository<User> injection does not satisfy a Repository<Order> parameter
injections(Orders, [IRepository(UserEntity)])

// A required repository still fills an optional slot: the brand is covariant in what it resolves to, so
// widening is allowed and only narrowing is not.
injections(MaybeUsers, [IRepository(UserEntity)])

// A bare string is the instance name, folded through `IDataSource` — the shorthand for the token above.
injections(Orders, [IRepository(OrderEntity, 'reports')])

// @ts-expect-error - an unbranded symbol does not name a DataSource
injections(Users, [IRepository(UserEntity, Symbol('orders'))])

// @ts-expect-error - a token branded for another type does not name a DataSource
injections(Users, [IRepository(UserEntity, token<User>(Symbol('user')))])

// A key of the DataSource works wherever its name does.
injections(Users, [IRepository(UserEntity, IDataSource())])

// @ts-expect-error - the function is not a key: it needs its entity
injections(Users, [IRepository])

// The parameter's type comes from the row type, or from the entity the key names.
class Pet {
  id!: number
}

expectTypeOf<IRepository<User>>().toEqualTypeOf<Repository<User>>()
expectTypeOf<IRepository<typeof UserEntity>>().toEqualTypeOf<Repository<User>>()
expectTypeOf<IRepository<Pet>>().toEqualTypeOf<Repository<Pet>>()
expectTypeOf<IRepository<typeof Pet>>().toEqualTypeOf<Repository<Pet>>()

class UsersByEntity {
  constructor(readonly users: IRepository<typeof UserEntity>) {}
}

class OrdersByEntity {
  constructor(readonly orders: IRepository<typeof OrderEntity>) {}
}

injections(UsersByEntity, [IRepository(UserEntity)])

// @ts-expect-error - another entity's repository
injections(OrdersByEntity, [IRepository(UserEntity)])
