// A fixed locale: the server and the browser must write the same text, or the page does not hydrate.
const PRICE = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })

export function formatPrice(cents: number): string {
  return PRICE.format(cents / 100)
}
