import { Injectable } from '@caffeinejs/di'
import { expectTypeOf } from 'vitest'

import type { KafkaListenerContainer } from './consumer/consumer.js'
import { IKafkaListenerContainer, IKafkaTemplate } from './symbols.js'
import type { KafkaTemplate } from './template.js'

/**
 * Each key injects into a parameter of its own type and into no other. Only the types check it, so
 * `npm run test:typecheck` is the test.
 */

@Injectable([IKafkaTemplate(), IKafkaTemplate('orders'), IKafkaListenerContainer(), IKafkaListenerContainer('orders')])
class Orders {
  constructor(
    readonly template: IKafkaTemplate,
    readonly orders: IKafkaTemplate,
    readonly container: IKafkaListenerContainer,
    readonly ordersContainer: IKafkaListenerContainer,
  ) {}
}
void Orders

expectTypeOf<IKafkaTemplate>().toEqualTypeOf<KafkaTemplate>()
expectTypeOf<IKafkaListenerContainer>().toEqualTypeOf<KafkaListenerContainer>()

// @ts-expect-error — a listener container is not a template.
@Injectable([IKafkaListenerContainer()])
class WrongKey {
  constructor(readonly template: IKafkaTemplate) {}
}
void WrongKey
