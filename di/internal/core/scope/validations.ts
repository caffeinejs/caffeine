import { Binding, BindingLookup, selectedBindings } from '../../../binding.js'
import { ScopeCheckMode } from '../../../container_interface.js'
import { ErrScopeMismatch } from '../../../errors.js'
import { InjectionDescriptor, namesResolver, ObjectInjections, resolverArgs } from '../../../injection.js'
import { BuiltInResolvers } from '../../../injection_resolver.js'
import { InjectionToken, keyStr, NamedToken } from '../../../key.js'
import { Scope, Scopes, scopeLabel } from '../../../scope.js'

interface ScopeValidationContext {
  mode: ScopeCheckMode
  scopes: Map<NamedToken<Scope>, Scope>
  registry: Map<InjectionToken, Binding>
  lookup: BindingLookup
}

export function checkScopes(ctx: ScopeValidationContext): void {
  if (ctx.mode === 'off') {
    return
  }

  if (ctx.mode === 'no-mix') {
    checkNoMix(ctx)
  } else if (ctx.mode === 'compatible-scopes-only') {
    checkCompatibleScopes(ctx)
  }
}

function checkNoMix(ctx: ScopeValidationContext): void {
  runCheck(ctx, (ownerScopeID, depScopeID) => ownerScopeID !== depScopeID)
}

function checkCompatibleScopes(ctx: ScopeValidationContext): void {
  runCheck(
    ctx,
    (ownerScopeID, depScopeID) =>
      isDurable(ownerScopeID, ctx) &&
      (!isDurable(depScopeID, ctx) || (depScopeID === Scopes.REFRESH && ownerScopeID !== Scopes.REFRESH)),
  )
}

function isDurable(scopeID: NamedToken<Scope>, ctx: ScopeValidationContext): boolean {
  if (scopeID === Scopes.TRANSIENT) {
    return false
  }

  return ctx.scopes.get(scopeID)?.durable ?? false
}

function runCheck(
  ctx: ScopeValidationContext,
  isViolation: (ownerScopeID: NamedToken<Scope>, depScopeID: NamedToken<Scope>) => boolean,
): void {
  const violations: string[] = []

  for (const [ownerKey, binding] of ctx.registry) {
    for (let i = 0; i < binding.injections.length; i++) {
      checkInjection(
        ownerKey,
        binding.scopeID,
        binding.injections[i],
        `"${keyStr(ownerKey)}" constructor param[${i}]`,
        violations,
        ctx,
        isViolation,
      )
    }

    for (const [prop, desc] of binding.injectableProperties) {
      checkInjection(
        ownerKey,
        binding.scopeID,
        desc,
        `"${keyStr(ownerKey)}".${String(prop)}`,
        violations,
        ctx,
        isViolation,
      )
    }
  }

  if (violations.length > 0) {
    throw new ErrScopeMismatch(violations)
  }
}

function checkInjection(
  ownerKey: InjectionToken,
  ownerScopeID: NamedToken<Scope>,
  inj: InjectionDescriptor,
  location: string,
  violations: string[],
  ctx: ScopeValidationContext,
  isViolation: (ownerScopeID: NamedToken<Scope>, depScopeID: NamedToken<Scope>) => boolean,
): void {
  // A provider re-resolves on every read, so its target's scope is never captured by the consumer's.
  if (namesResolver(inj, BuiltInResolvers.PROVIDER)) {
    return
  }

  if (namesResolver(inj, BuiltInResolvers.OBJECT)) {
    checkObjectInjection(
      ownerKey,
      ownerScopeID,
      resolverArgs(inj, BuiltInResolvers.OBJECT) as ObjectInjections,
      location,
      violations,
      ctx,
      isViolation,
    )
    return
  }

  let selected: Binding[]
  try {
    selected = selectedBindings(ctx.lookup, inj, ownerKey)
  } catch {
    // The callback of a deferred key threw: compiling the injection reports it, with every other failure.
    return
  }

  for (const dep of selected) {
    if (isViolation(ownerScopeID, dep.scopeID)) {
      violations.push(
        `"${keyStr(ownerKey)}" (${scopeLabel(ownerScopeID)}) depends on "${keyStr(inj.key ?? keyOf(ctx, dep))}" (${scopeLabel(dep.scopeID)}) at ${location}`,
      )
    }
  }
}

// What to call a binding that was found by a label or an annotation.
function keyOf(ctx: ScopeValidationContext, binding: Binding): InjectionToken | undefined {
  for (const [key, registered] of ctx.registry) {
    if (registered === binding) {
      return key
    }
  }

  return undefined
}

function checkObjectInjection(
  ownerKey: InjectionToken,
  ownerScopeID: NamedToken<Scope>,
  obj: ObjectInjections,
  location: string,
  violations: string[],
  ctx: ScopeValidationContext,
  isViolation: (ownerScopeID: NamedToken<Scope>, depScopeID: NamedToken<Scope>) => boolean,
): void {
  const props: Array<string | symbol> = [...Object.keys(obj.children), ...Object.getOwnPropertySymbols(obj.children)]

  for (const prop of props) {
    const child = obj.children[prop]
    const childLocation = `${location}.${String(prop)}`

    if ('children' in child) {
      checkObjectInjection(
        ownerKey,
        ownerScopeID,
        child as ObjectInjections,
        childLocation,
        violations,
        ctx,
        isViolation,
      )
    } else {
      checkInjection(ownerKey, ownerScopeID, child as InjectionDescriptor, childLocation, violations, ctx, isViolation)
    }
  }
}
