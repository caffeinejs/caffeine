import { Injectable } from '@caffeinejs/di'
import type { Admin } from '@platformatic/kafka'
import { expectTypeOf } from 'vitest'

import type { KafkaAdmin } from './admin.js'
import type { KafkaListenerContainer } from './consumer/consumer.js'
import type { KafkaProducer } from './producer.js'
import { IKafkaAdmin, IKafkaListenerContainer, IKafkaProducer } from './symbols.js'

/**
 * Each key injects into a parameter of its own type and into no other. Only the types check it, so
 * `npm run test:typecheck` is the test.
 */

@Injectable([
  IKafkaProducer(),
  IKafkaProducer('orders'),
  IKafkaListenerContainer(),
  IKafkaListenerContainer('orders'),
  IKafkaAdmin(),
  IKafkaAdmin('orders'),
])
class Orders {
  constructor(
    readonly kafkaProducer: IKafkaProducer,
    readonly orders: IKafkaProducer,
    readonly container: IKafkaListenerContainer,
    readonly ordersContainer: IKafkaListenerContainer,
    readonly admin: IKafkaAdmin,
    readonly ordersAdmin: IKafkaAdmin,
  ) {}
}
void Orders

expectTypeOf<IKafkaProducer>().toEqualTypeOf<KafkaProducer>()
expectTypeOf<IKafkaListenerContainer>().toEqualTypeOf<KafkaListenerContainer>()
expectTypeOf<IKafkaAdmin>().toEqualTypeOf<KafkaAdmin>()
expectTypeOf<KafkaAdmin>().toExtend<Admin>()

// @ts-expect-error — a listener container is not a KafkaProducer.
@Injectable([IKafkaListenerContainer()])
class WrongKey {
  constructor(readonly kafkaProducer: IKafkaProducer) {}
}
void WrongKey

// @ts-expect-error — an admin is not a KafkaProducer.
@Injectable([IKafkaAdmin()])
class AdminForProducer {
  constructor(readonly kafkaProducer: IKafkaProducer) {}
}
void AdminForProducer
