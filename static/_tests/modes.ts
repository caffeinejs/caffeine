/** Whether `run` throws: whether a file mode binds this user, who may read or search a path whatever its mode. */
export function fails(run: () => void): boolean {
  try {
    run()
    return false
  } catch {
    return true
  }
}
