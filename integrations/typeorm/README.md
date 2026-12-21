# @caffeinejs/typeorm

TypeORM for Caffeine applications: a feature that owns a `DataSource`, and an injection helper that hands a
controller or service the repository for an entity.

```sh
npm install -E @caffeinejs/typeorm typeorm
```

## Quick start

Entities are [`EntitySchema`](https://typeorm.io/docs/entity/separating-entity-definition/), not decorated
classes — see [Entities](#entities).

```ts
import { IRepository, TypeORM } from '@caffeinejs/typeorm'

const app = createApplication().install(
  TypeORM(t => t.dataSource({ type: 'postgres', url: process.env.DATABASE_URL, entities: [UserEntity] })),
)

@Injectable([IRepository(UserEntity)])
class Users {
  constructor(private readonly users: IRepository<User>) {}

  byEmail(email: string) {
    return this.users.findOneBy({ email })
  }
}
```

Each key and the type of its parameter share one name: `IRepository(UserEntity)` in the list, `IRepository<User>` in
the constructor. `IRepository<typeof UserEntity>` is the same type. A class generic over its entity uses TypeORM's
`Repository<E>` instead.

The connection is open before `bootstrap()` returns and closed during `close()`, after everything that used it.

## Configuration

`dataSource` takes TypeORM's own `DataSourceOptions`, in full. This package restates none of them, so every
driver option works and a TypeORM 1.x upgrade needs no change here. Entities travel in those options.

Settings from the configuration tree arrive the way every feature receives them: the application's callback
hands a node over with `config(...)`, and `dataSource(...)` wins over what it carries. The node holds connection
settings (`url`, `host`, `port`, `username`, `password`, `database`, `synchronize`, …); the driver `type` and the
entities stay in code:

```ts
app.install(
  TypeORM<AppConfig>((t, { config }) =>
    t.config(config.app.db).dataSource({ type: 'postgres', entities: [UserEntity] }),
  ),
)
```

## Several databases

An unnamed feature binds its DataSource under TypeORM's `DataSource`. A named one binds under
`IDataSource(name)` and nothing else, so the two never contend:

```ts
const app = createApplication()
  .install(TypeORM(t => t.dataSource(mainOptions)))
  .install(TypeORM('reports', t => t.dataSource(reportsOptions)))

@Injectable([IRepository(UserEntity), IRepository(EventEntity, 'reports')])
class Dashboard {
  constructor(
    private readonly users: IRepository<User>,
    private readonly events: IRepository<Event>,
  ) {}
}
```

The second argument is the instance name, written exactly as it was installed. `IDataSource('reports')` is the key
the name stands for, and works there too.

To inject the DataSource itself, use that key. `IDataSource()` is the unnamed one, the same key as `DataSource`:

```ts
@Injectable([IDataSource('reports')])
class ReportExport {
  constructor(private readonly reports: IDataSource) {}
}
```

The name is folded into the feature's identity (`typeorm` vs `typeorm:reports`), so installing the same
instance twice throws `ErrFeatureAlreadyInstalled`.

## Providing the DataSource yourself

The feature is optional. A `@Configuration` class works just as well, and `IRepository` finds it the
same way:

```ts
@Configuration()
class Datasources {
  @OnLifecycle({ destroy: ds => ds.destroy() })
  @ProvidesAsync(DataSource)
  main(): Promise<DataSource> {
    return new DataSource(options).initialize()
  }
}
```

A second DataSource is `@ProvidesAsync(DataSource, kReports)`, which binds it under `kReports` alone — the
name on `@Provides` replaces the key rather than qualifying it. Pass that same token as the second argument
to `IRepository`. Make it a **symbol** token: a string there is read as an instance name, not as a
key.

## Composing with `$i`

`IRepository(...)` produces the same kind of value the `$i` helpers do, so it composes with them:

```ts
$i.optional(IRepository(UserEntity)) // Repository<User> | undefined
$i.provide(IRepository(UserEntity)) // Provider<Repository<User>>
```

`$i.allOf` and `$i.mapped` do not: each decides what an injection resolves to, and so does this one, so the
combination fails `init()` with an `ErrConflictingResolvers` in its `ErrUnresolvableDependencies`.

## Entities

Caffeine runs on TC39 decorators, and TypeORM's `@Entity` / `@Column` are TypeScript's legacy ones. The two
cannot compile in one program, so entities are declared with `EntitySchema`:

```ts
export interface User {
  id: number
  email: string
}

export const UserEntity = new EntitySchema<User>({
  name: 'User',
  tableName: 'users',
  columns: {
    id: { type: Number, primary: true, generated: true },
    email: { type: String, unique: true },
  },
})
```

Relations name their target by string (`target: 'Address'`), so entity modules never import each other's
values. An application that must keep legacy-decorated entities compiles them as a separate TypeScript
project.

## Start-up errors

Everything this package can detect is decided while the container compiles, so a misconfigured application
fails `bootstrap()` instead of one request at a time.

The container reports every injection it cannot resolve at once, so `ErrNoDataSource` and `ErrNoUniqueDataSource`
arrive in the `errors` of its `ErrUnresolvableDependencies`.

| Error                         | Cause                                                        |
| ----------------------------- | ------------------------------------------------------------ |
| `ErrNoDataSource`             | A repository injection names a key no DataSource is bound to |
| `ErrNoUniqueDataSource`       | Several DataSources answer to the key and none is `@Primary` |
| `ErrMissingDataSourceOptions` | No driver `type` from `dataSource(...)` or `config(...)`     |
