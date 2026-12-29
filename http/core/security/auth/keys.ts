import { token } from '@caffeinejs/di'

import type { AuthSchemeDescriptor } from './descriptor.js'

/**
 * The injection key of each scheme's {@link AuthSchemeDescriptor}, by scheme name. It is bound only with authentication
 * installed, and a scheme added through `addStrategy` may have no entry.
 */
export const kAuthSchemeDescriptors = token<Map<string, AuthSchemeDescriptor>>(
  Symbol('caffeinejs.authentication.scheme_descriptors'),
)
