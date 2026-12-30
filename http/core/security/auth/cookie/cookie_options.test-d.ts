import { token } from '@caffeinejs/di'
import { expectTypeOf } from 'vitest'

import type { IContext } from '../../../../context.js'
import type { Principal } from '../../identity.js'
import { CookieAuthenticationOptionsBuilder } from './cookie_options.js'
import type { PrincipalValidator } from './principal_validator.js'

const options = new CookieAuthenticationOptionsBuilder()

options.validatePrincipal((ctx, principal) => {
  expectTypeOf(ctx).toEqualTypeOf<IContext>()
  expectTypeOf(principal).toEqualTypeOf<Principal>()
  return principal
})

class Validator implements PrincipalValidator {
  validate(_ctx: IContext, principal: Principal): Principal {
    return principal
  }
}

abstract class AbstractValidator implements PrincipalValidator {
  abstract validate(ctx: IContext, principal: Principal): Principal | null
}

options.validatePrincipal(Validator)
options.validatePrincipal(AbstractValidator)
options.validatePrincipal(token<PrincipalValidator>('validator'))

class NoValidate {
  check(): boolean {
    return true
  }
}

// @ts-expect-error A class without `validate` is not a validator.
options.validatePrincipal(NoValidate)

// @ts-expect-error An instance is neither a function nor a container key.
options.validatePrincipal(new Validator())

// @ts-expect-error A token of another type does not name a validator.
options.validatePrincipal(token<number>('number'))

// @ts-expect-error A bare string does not say what it names.
options.validatePrincipal('validator')
