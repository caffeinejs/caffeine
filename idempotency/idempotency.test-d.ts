import { Injectable } from '@caffeinejs/di'
import { MiB } from '@caffeinejs/std/bytes'
import { Second } from '@caffeinejs/std/duration'

import { IdempotencyService, IIdempotencyService } from './index.js'

/** The key the package exports injects into a parameter of its own type, which only `tsc` checks. */

@Injectable([IIdempotencyService(), IIdempotencyService('payments')])
class Charges {
  constructor(
    readonly main: IIdempotencyService,
    readonly payments: IIdempotencyService,
  ) {}
}
void Charges

// @ts-expect-error — the function is not a key: it has to be called.
@Injectable([IIdempotencyService])
class WithoutTheCall {
  constructor(readonly main: IIdempotencyService) {}
}
void WithoutTheCall

/** A call sets its own timings. The bound on the store and the size of an outcome are the instance's. */
declare const service: IdempotencyService

// @ts-expect-error — only the instance sets it.
void service.begin('k1', { storeTimeout: 1 * Second })

// @ts-expect-error — only the instance sets it.
void service.begin('k1', { maxOutcomeSize: 1 * MiB })
