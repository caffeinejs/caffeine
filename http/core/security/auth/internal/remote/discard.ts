/**
 * Cancels the body of a provider answer that will not be read, so its connection is freed. A body some reader holds is
 * left to that reader, and a cancel that fails has nothing left to free.
 */
export async function discardBody(response: Response): Promise<void> {
  if (response.body !== null && !response.body.locked) {
    await response.body.cancel().catch(() => undefined)
  }
}
