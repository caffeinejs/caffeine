import { useId } from 'react'

import type { Review } from '../../src/products/catalog.js'

export interface ReviewFormProps {
  productID: string
  /** What the visitor typed, when the server refused it. */
  draft?: Review
  error?: string
}

/** A plain form: it posts with or without JavaScript, and the server answers with a page. */
export function ReviewForm({ productID, draft, error }: ReviewFormProps) {
  const id = useId()

  return (
    <form method="post" action={`/products/${productID}/reviews`}>
      {error !== undefined && <p role="alert">{error}</p>}
      <label htmlFor={`${id}-author`}>Your name</label>
      <input id={`${id}-author`} name="author" required maxLength={80} defaultValue={draft?.author} />
      <label htmlFor={`${id}-text`}>Your review</label>
      <input id={`${id}-text`} name="text" required maxLength={500} defaultValue={draft?.text} />
      <button type="submit">Add review</button>
    </form>
  )
}
