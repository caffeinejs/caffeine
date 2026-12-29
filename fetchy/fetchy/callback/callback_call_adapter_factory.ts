import type { CallAdapter, CallAdapterFactory } from '../call_adapter.js'
import type { MethodSpec } from '../decorators/registrar/index.js'
import { CallbackCallAdapter } from './callback_call_adapter.js'

/**
 * Applies {@link CallbackCallAdapter} to the operations marked `@Callback()`. Register it with
 * `FetchyBuilder.addCallAdapterFactory()`.
 */
export class CallbackCallAdapterFactory implements CallAdapterFactory {
  provide(spec: MethodSpec): CallAdapter | null {
    return spec.callback ? CallbackCallAdapter.INSTANCE : null
  }
}
