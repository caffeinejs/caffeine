/** Cancels the body of a provider answer that will not be read, so that its connection is freed. */
export async function discardBody(response: Response): Promise<void> {
  if (response.body !== null && !response.body.locked) {
    await response.body.cancel().catch(() => undefined)
  }
}
