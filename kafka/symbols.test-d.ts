import { Injectable, type NamedToken } from '@caffeinejs/di'
import type { Admin } from '@platformatic/kafka'
import { expectTypeOf } from 'vitest'

import type { KafkaAdmin } from './admin.js'
import type { KafkaListenerContainer } from './consumer/consumer.js'
import { KafkaProducer } from './producer.js'
import { IKafkaAdmin, IKafkaListenerContainer, IKafkaProducer } from './symbols.js'

/** Each key injects into a parameter of its own type and into no other. */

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

/** The type of the headers a producer sends is named where it is injected. */

interface Tenant {
  id: string
}

@Injectable([KafkaProducer, IKafkaProducer<Tenant>(), IKafkaProducer<Tenant>('orders')])
class TenantOrders {
  constructor(
    readonly byClass: KafkaProducer<Tenant>,
    readonly byKey: KafkaProducer<Tenant>,
    readonly orders: IKafkaProducer<Tenant>,
  ) {}
}
void TenantOrders

@Injectable([KafkaProducer])
class PlainOrders {
  constructor(readonly kafkaProducer: KafkaProducer) {}
}
void PlainOrders

// @ts-expect-error — a key that names no header type is the key of a producer of text and bytes.
@Injectable([IKafkaProducer('orders')])
class UntypedKey {
  constructor(readonly kafkaProducer: KafkaProducer<Tenant>) {}
}
void UntypedKey

expectTypeOf(IKafkaProducer()).toEqualTypeOf<NamedToken<KafkaProducer>>()
