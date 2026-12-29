import { Configuration } from '../decorators/configuration.js'
import { Provides } from '../decorators/provides.js'
import { ProvidesAsync } from '../decorators/provides_async.js'

/** `@Provides` refuses an async factory, and `@ProvidesAsync` takes one. */

declare class DataSource {
  query(): void
}

declare function connect(): Promise<DataSource>
declare function connectSync(): DataSource

@Configuration()
class AppConfig {
  // The reported defect: an `async` factory on the synchronous decorator. Dependants used to receive the
  // pending promise, and only found out on first use.
  // @ts-expect-error an asynchronous factory is declared with @ProvidesAsync
  @Provides(DataSource)
  async reported(): Promise<DataSource> {
    return connect()
  }

  // The same mistake without the `async` keyword. This one is why the check is in the type system rather than
  // a run-time look at the method: it is not an AsyncFunction, so nothing could have spotted it by inspection.
  // @ts-expect-error a promise-returning factory is declared with @ProvidesAsync
  @Provides(DataSource)
  sneaky(): Promise<DataSource> {
    return connect()
  }

  @ProvidesAsync(DataSource)
  async correct(): Promise<DataSource> {
    return connect()
  }

  @Provides(DataSource)
  ordinary(): DataSource {
    return connectSync()
  }
}

void AppConfig
