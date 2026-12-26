import { $i, type Provider } from '@caffeinejs/di'

import { IKafkaProducer, KafkaHandler, KafkaListenerContainer, KafkaProducer } from '../index.js'

class Repository {
  readonly rows: string[] = []
}

@KafkaHandler()
class Bare {}

@KafkaHandler({ instance: 'orders' })
class OptionsOnly {}

@KafkaHandler([Repository])
class ByClass {
  constructor(readonly repository: Repository) {}
}

@KafkaHandler([IKafkaProducer('orders')])
class ByToken {
  constructor(readonly kafkaProducer: KafkaProducer) {}
}

@KafkaHandler([$i.provide(KafkaListenerContainer), Repository], { instance: 'orders' })
class ByProvider {
  constructor(
    readonly container: Provider<KafkaListenerContainer>,
    readonly repository: Repository,
  ) {}
}

// @ts-expect-error — the constructor takes a parameter that no dependency fills.
@KafkaHandler()
class Forgotten {
  constructor(readonly repository: Repository) {}
}

// @ts-expect-error — the dependency is not of the parameter's type.
@KafkaHandler([KafkaProducer])
class Mismatched {
  constructor(readonly repository: Repository) {}
}

// @ts-expect-error — dependencies are an argument, not an option.
@KafkaHandler({ dependencies: [] })
class InOptions {}

// @ts-expect-error — the dependencies come before the options.
@KafkaHandler({ instance: 'orders' }, [Repository])
class Swapped {
  constructor(readonly repository: Repository) {}
}

void [Bare, OptionsOnly, ByClass, ByToken, ByProvider, Forgotten, Mismatched, InOptions, Swapped]
