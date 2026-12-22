import { Injectable } from '@caffeinejs/di'

import { IDistLock } from './distlock.js'

/** The key injects into a parameter of its own type. Only the types check it, so `tsc` is the test. */

@Injectable([IDistLock(), IDistLock('reports')])
class Jobs {
  constructor(
    readonly main: IDistLock,
    readonly reports: IDistLock,
  ) {}
}
void Jobs

// @ts-expect-error — the function is not a key: it has to be called.
@Injectable([IDistLock])
class WithoutTheCall {
  constructor(readonly main: IDistLock) {}
}
void WithoutTheCall
