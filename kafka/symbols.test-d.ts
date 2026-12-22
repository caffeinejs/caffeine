import { Injectable } from '@caffeinejs/di'
import type { Admin } from '@platformatic/kafka'
import { expectTypeOf } from 'vitest'

import type { KafkaAdmin } from './admin.js'
import type { KafkaListenerContainer } from './consumer/consumer.js'
import { IKafkaAdmin, IKafkaListenerContainer, IKafkaTemplate } from './symbols.js'
import type { KafkaTemplate } from './template.js'

/**
 * Each key injects into a parameter of its own type and into no other. Only the types check it, so
 * `npm run test:typecheck` is the test.
 */

@Injectable([
  IKafkaTemplate(),
  IKafkaTemplate('orders'),
  IKafkaListenerContainer(),
  IKafkaListenerContainer('orders'),
  IKafkaAdmin(),
  IKafkaAdmin('orders'),
])
class Orders {
  constructor(
    readonly template: IKafkaTemplate,
    readonly orders: IKafkaTemplate,
    readonly container: IKafkaListenerContainer,
    readonly ordersContainer: IKafkaListenerContainer,
    readonly admin: IKafkaAdmin,
    readonly ordersAdmin: IKafkaAdmin,
  ) {}
}
void Orders

expectTypeOf<IKafkaTemplate>().toEqualTypeOf<KafkaTemplate>()
expectTypeOf<IKafkaListenerContainer>().toEqualTypeOf<KafkaListenerContainer>()
expectTypeOf<IKafkaAdmin>().toEqualTypeOf<KafkaAdmin>()
expectTypeOf<KafkaAdmin>().toExtend<Admin>()

// @ts-expect-error — a listener container is not a template.
@Injectable([IKafkaListenerContainer()])
class WrongKey {
  constructor(readonly template: IKafkaTemplate) {}
}
void WrongKey

// @ts-expect-error — an admin is not a template.
@Injectable([IKafkaAdmin()])
class AdminForTemplate {
  constructor(readonly template: IKafkaTemplate) {}
}
void AdminForTemplate
