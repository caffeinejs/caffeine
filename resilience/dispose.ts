/** Gives a class `[Symbol.dispose]` as an alias of its `dispose()` where the runtime defines the symbol. */
export function disposable(cls: { readonly prototype: { dispose(): void } }): void {
  // Not written as a `[Symbol.dispose]()` method: without the symbol, that method would be keyed "undefined".
  if (typeof Symbol.dispose === 'symbol') {
    Object.defineProperty(cls.prototype, Symbol.dispose, {
      value: function (this: { dispose(): void }): void {
        this.dispose()
      },
      writable: true,
      configurable: true,
    })
  }
}
