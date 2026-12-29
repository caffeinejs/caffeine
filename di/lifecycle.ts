/** A component whose `onBootstrap()` is called during `init()`, which awaits it. It has to be a singleton. */
export interface OnBootstrap {
  onBootstrap(): void | Promise<void>
}

/**
 * A component whose `onDestroy()` is called before the container destroys it. The container never destroys a transient
 * one.
 */
export interface OnDestroy {
  onDestroy(): void | Promise<void>
}
