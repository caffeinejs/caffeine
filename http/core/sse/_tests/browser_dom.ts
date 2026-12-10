// The few DOM members the browser tests use. The package's check project has no DOM library, so they are declared
// here and read off `globalThis` rather than brought in for every test of the package.

export interface BrowserElement {
  src: string
  setAttribute(name: string, value: string): void
  remove(): void
  addEventListener(type: 'load' | 'error', listener: () => void, options: { once: true }): void
}

export interface BrowserFrame extends BrowserElement {
  readonly contentWindow: { postMessage(message: unknown, targetOrigin: string): void } | null
}

export interface BrowserMessage {
  readonly source: unknown
  readonly data: unknown
}

export interface BrowserGlobals {
  readonly document: {
    createElement(tag: 'iframe'): BrowserFrame
    createElement(tag: 'img'): BrowserElement
    readonly body: { append(element: BrowserElement): void }
  }
  readonly location: { readonly hostname: string; readonly port: string }
  addEventListener(type: 'message', listener: (event: BrowserMessage) => void): void
  removeEventListener(type: 'message', listener: (event: BrowserMessage) => void): void
}

export const browser = globalThis as unknown as BrowserGlobals
