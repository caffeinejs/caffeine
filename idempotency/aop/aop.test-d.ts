import { describe, it } from 'vitest'

import type { IdempotentFailure } from '../idempotency.js'
import { Idempotent } from './aop.js'

interface Receipt {
  readonly id: string
}

// Every class here only exists for the compiler: the file is type-checked, never run.
describe('@Idempotent', () => {
  it('takes a key from the leading arguments of the method', () => {
    class Payments {
      @Idempotent({ name: 'payments.charge', key: (orderID: string) => orderID })
      async charge(orderID: string, amount: number): Promise<Receipt> {
        return { id: `${orderID}:${amount}` }
      }
    }
    void Payments
  })

  it('refuses a key whose parameters do not match the leading arguments', () => {
    class Payments {
      // @ts-expect-error -- the key reads a number where the method takes a string first
      @Idempotent({ name: 'payments.charge', key: (n: number) => String(n) })
      async charge(orderID: string, amount: number): Promise<Receipt> {
        return { id: `${orderID}:${amount}` }
      }
    }
    void Payments
  })

  it('takes a storeIf typed by what the method resolves', () => {
    class Payments {
      @Idempotent({
        name: 'payments.charge',
        key: (orderID: string) => orderID,
        storeIf: (error, value) => (error === undefined ? value?.id !== '' : error.code !== 'E_TRANSIENT'),
      })
      async charge(orderID: string, amount: number): Promise<Receipt> {
        return { id: `${orderID}:${amount}` }
      }
    }
    void Payments
  })

  it('refuses an async storeIf', () => {
    class Payments {
      @Idempotent({
        name: 'payments.charge',
        key: (orderID: string) => orderID,
        // @ts-expect-error -- storeIf is synchronous
        storeIf: async (error, value) => error === undefined && value?.id !== '',
      })
      async charge(orderID: string, amount: number): Promise<Receipt> {
        return { id: `${orderID}:${amount}` }
      }
    }
    void Payments
  })

  it('refuses a storeIf typed by something else than what the method resolves', () => {
    class Payments {
      // @ts-expect-error -- storeIf reads a Receipt where the method resolves a string
      @Idempotent({
        name: 'payments.charge',
        key: (orderID: string) => orderID,
        storeIf: (error: IdempotentFailure | undefined, value: Receipt | undefined) => error === undefined && !!value,
      })
      async charge(orderID: string, amount: number): Promise<string> {
        return `${orderID}:${amount}`
      }
    }
    void Payments
  })

  it('refuses options without a name', () => {
    class Payments {
      // @ts-expect-error -- name is required: it scopes the record key across deployments
      @Idempotent({ key: (orderID: string) => orderID })
      async charge(orderID: string, amount: number): Promise<Receipt> {
        return { id: `${orderID}:${amount}` }
      }
    }
    void Payments
  })

  it('refuses a static method', () => {
    class Payments {
      // @ts-expect-error -- @Idempotent applies to public instance methods only
      @Idempotent({ name: 'payments.charge', key: (id: string) => id })
      static async charge(id: string): Promise<string> {
        return id
      }
    }
    void Payments
  })

  it('refuses a #-private method', () => {
    class Payments {
      // @ts-expect-error -- @Idempotent applies to public instance methods only
      @Idempotent({ name: 'payments.charge', key: (id: string) => id })
      async #charge(id: string): Promise<string> {
        return id
      }

      async charge(id: string): Promise<string> {
        return this.#charge(id)
      }
    }
    void Payments
  })
})
