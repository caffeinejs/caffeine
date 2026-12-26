import { Injectable } from '@caffeinejs/di'

import { IIdempotencyService } from './index.js'

/** The key the package exports injects into a parameter of its own type. Only the types check it, so `tsc` is the test. */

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
