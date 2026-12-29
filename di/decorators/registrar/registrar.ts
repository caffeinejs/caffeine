import { ErrInvalidDecorator } from '../../errors.js'
import { Injection } from '../../injection.js'
import { notNil } from '../../internal/util/assert/index.js'
import { errMessage } from '../../internal/util/errutil/index.js'
import { InjectionToken } from '../../key.js'
import { DecoratedBindingConfig, MemberMetadata } from './spec.js'
import { idfy, MemberKind, TypeID } from './types.js'

const Bindings = new Map<InjectionToken, DecoratedBindingConfig>()
const ByProfile = new Map<string, Set<InjectionToken>>()
const ProvidedBindings: Array<[InjectionToken, DecoratedBindingConfig]> = []
const MetadataWeakMap = new WeakMap<TypeID, MemberMetadata>()
const Injectables = new Set<InjectionToken>()

/** Registers `key` as injectable and configures its binding. */
export function defineInjectable<T>(
  id: TypeID,
  key: InjectionToken<T>,
  configure: (config: DecoratedBindingConfig) => void,
): DecoratedBindingConfig {
  Injectables.add(key)

  const binding = getOrCreateBindingConfiguration(key)

  if (binding.hasMetadataBeenMerged()) {
    configure(binding)
    return binding
  }

  binding.mergeMetadata(getInjectionMetadata(id))

  configure(binding)

  return binding
}

/** Configures the binding of a decorated class, which {@link defineInjectable} has to register too. */
export function extendInjectableAttributes<T>(
  id: TypeID,
  key: InjectionToken<T>,
  configure: (config: DecoratedBindingConfig) => void,
): void {
  notNil(key)

  const binding = getOrCreateBindingConfiguration(key)

  if (binding.hasMetadataBeenMerged()) {
    configure(binding)
    return
  }

  binding.mergeMetadata(getInjectionMetadata(id))

  configure(binding)
}

export function defineMemberInjection<T = unknown>(
  id: TypeID,
  name: string | symbol,
  kind: MemberKind,
  injection: Injection<T>,
): void {
  const metadata = getInjectionMetadata(idfy(id))

  switch (kind) {
    case 'field':
    case 'accessor':
    case 'getter':
    case 'setter':
      metadata.injectableProperty(name, injection)
      break
  }
}

/** Configures the binding of a class member, such as a `@Provides` method. */
export function extendMemberInjectableAttributes(
  metaID: TypeID,
  name: string | symbol,
  configure: (config: DecoratedBindingConfig) => void,
): void {
  const metadata = getInjectionMetadata(idfy(metaID))

  try {
    configure(metadata.memberFor(name))
  } catch (error: unknown) {
    // A member decorator identifies its class by the decorator metadata object, which has no name.
    const owner = typeof metaID === 'function' ? ` on class "${metaID.name}"` : ''
    throw new ErrInvalidDecorator(
      errMessage(`Invalid decorator configuration for member "${String(name)}"${owner}:\n${(error as Error).message}`)
        .reference('@caffeinejs/di', ErrInvalidDecorator)
        .build(),
    )
  }
}

/** Whether {@link defineInjectable} registered `key`. */
export function hasInjectable(key: InjectionToken): boolean {
  return Injectables.has(key)
}

/** What the member decorators of a class have recorded. */
export function getInjectionMetadata(id: TypeID): MemberMetadata {
  let meta = MetadataWeakMap.get(id)
  if (meta) {
    return meta
  }

  meta = new MemberMetadata()

  MetadataWeakMap.set(id, meta)

  return meta
}

export function getBindingConfiguration(key: InjectionToken): DecoratedBindingConfig | undefined {
  return Bindings.get(notNil(key))
}

function getOrCreateBindingConfiguration(key: InjectionToken): DecoratedBindingConfig {
  let binding = Bindings.get(key)
  if (!binding) {
    binding = new DecoratedBindingConfig(key)
    Bindings.set(key, binding)
  }

  return binding
}

/** The binding configuration of every decorated class. */
export function getBindingConfigurations(): IterableIterator<[InjectionToken, DecoratedBindingConfig]> {
  return Bindings.entries()
}

/** The binding configurations of what `@Configuration` classes provide. */
export function providedBindingConfigurations(): Array<[InjectionToken, DecoratedBindingConfig]> {
  return ProvidedBindings
}

/** Registers the binding of a component a `@Configuration` class provides. */
export function addProvidedBindings<T>(key: InjectionToken<T>, config: DecoratedBindingConfig): void {
  notNil(key)
  notNil(config)

  ProvidedBindings.push([key, config])
}

// Testing Utilities

export interface DecoratorRegistrySnapshot {
  readonly bindings: Map<InjectionToken, DecoratedBindingConfig>
  readonly byProfile: Map<string, Set<InjectionToken>>
  readonly providedBindings: Array<[InjectionToken, DecoratedBindingConfig]>
  readonly injectables: Set<InjectionToken>
}

/** Captures the registry, for {@link restoreDecoratorRegistry} to put back after a test. */
export function snapshotDecoratorRegistry(): DecoratorRegistrySnapshot {
  return {
    bindings: new Map(Bindings),
    byProfile: new Map([...ByProfile.entries()].map(([k, v]) => [k, new Set(v)])),
    providedBindings: [...ProvidedBindings],
    injectables: new Set(Injectables),
  }
}

export function restoreDecoratorRegistry(snapshot: DecoratorRegistrySnapshot): void {
  Bindings.clear()
  for (const [k, v] of snapshot.bindings) {
    Bindings.set(k, v)
  }

  ByProfile.clear()
  for (const [k, v] of snapshot.byProfile) {
    ByProfile.set(k, new Set(v))
  }

  ProvidedBindings.length = 0
  for (const entry of snapshot.providedBindings) {
    ProvidedBindings.push(entry)
  }

  Injectables.clear()
  for (const k of snapshot.injectables) {
    Injectables.add(k)
  }
}
