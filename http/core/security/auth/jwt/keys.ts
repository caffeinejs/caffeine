import { token } from '@caffeinejs/di'

import type { JWTService } from './jwt_service.js'

/**
 * The injection key of a named JWT scheme's {@link JWTService}. With a single JWT scheme, inject `JWTService` itself.
 */
export const jwtServiceKey = (name: string) => token<JWTService>(Symbol.for(`caffeinejs.jwt.service.${name}`))
