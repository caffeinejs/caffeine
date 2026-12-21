import { describe, expect, it } from 'vitest'

import { $k, type Picks } from '../consumer/pickers.js'
import { KafkaHandler } from './kafka_handler.js'
import { KafkaListener } from './kafka_listener.js'
import { KafkaParams } from './kafka_params.js'
import { getHandlerListeners } from './registrar.js'

describe('@KafkaParams', () => {
  it.each([
    ['given the list', (picks: Picks) => () => KafkaParams(picks)],
    ['given a function that returns the list', (picks: Picks) => () => KafkaParams(() => picks)],
    [
      'stored and applied twice',
      (picks: Picks) => {
        const params = KafkaParams(picks)
        return () => params
      },
    ],
  ])('keeps the picks each class had when it was decorated, %s', (_form, decoratorOf) => {
    const picks: Picks = [$k.value()]
    const params = decoratorOf(picks)

    @KafkaHandler()
    class First {
      @KafkaListener({ topics: 'first' })
      @params()
      onFirst(_value: unknown) {}
    }
    picks[0] = $k.key()

    @KafkaHandler()
    class Second {
      @KafkaListener({ topics: 'second' })
      @params()
      onSecond(_key: unknown) {}
    }

    expect(getHandlerListeners(First, {})[0]?.parameters).toEqual([$k.value()])
    expect(getHandlerListeners(Second, {})[0]?.parameters).toEqual([$k.key()])
  })
})
