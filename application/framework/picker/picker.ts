/** How to extract one handler argument from a request `R`. */

export interface ParameterPickOptions<R> {
  type: string
  name?: string
  picker?: ParameterPicker<R>
  async?: boolean

  /**
   * Applied to the picked value before the argument reaches the handler. It gets the settled value when the pick is
   * `async`.
   */
  transform?: (value: unknown) => unknown
}

export type ParameterPicker<R, O = unknown> = (req: R) => O | Promise<O>
