import type { Product as ProductData, Review } from '../../src/products/catalog.js'
import { Quantity } from '../components/Quantity.js'
import { ReviewForm } from '../components/ReviewForm.js'

export interface ProductProps {
  product: ProductData
  reviews: readonly Review[]
  draft?: Review
  error?: string
}

export function Product({ product, reviews, draft, error }: ProductProps) {
  return (
    <main>
      <title>{`${product.name} · Coffee shop`}</title>
      <nav>
        <a href="/">All products</a>
      </nav>
      <h1>{product.name}</h1>
      <p>{product.description}</p>
      <Quantity price={product.price} />
      <h2>Reviews</h2>
      {reviews.length === 0 && <p>No reviews yet.</p>}
      <ul className="reviews">
        {reviews.map((review, index) => (
          <li key={index}>
            <strong>{review.author}</strong>
            <p>{review.text}</p>
          </li>
        ))}
      </ul>
      <ReviewForm productID={product.id} draft={draft} error={error} />
    </main>
  )
}
