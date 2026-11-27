// A token bucket that stops retries while too many attempts fail: every retryable failure takes a token, every
// other response received gives back `tokenRatio`, and retries go out only while more than half the tokens remain.
// Shared by every call through one RetryInterceptor, so an outage costs a bounded number of extra requests.
export class RetryBudget {
  private tokens: number

  constructor(
    private readonly maxTokens: number,
    private readonly tokenRatio: number,
  ) {
    this.tokens = maxTokens
  }

  allows(): boolean {
    return this.tokens > this.maxTokens / 2
  }

  failure(): void {
    this.tokens = Math.max(0, this.tokens - 1)
  }

  success(): void {
    this.tokens = Math.min(this.maxTokens, this.tokens + this.tokenRatio)
  }
}
