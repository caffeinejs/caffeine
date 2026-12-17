import type { Product } from '../../src/products/catalog.js'
import { formatPrice } from '../price.js'

export function Home({ products }: { products: readonly Product[] }) {
  return (
    <main>
      <title>Coffee shop</title>
      <h1>Coffee shop</h1>
      <ul className="products">
        {products.map(product => (
          <li key={product.id}>
            <a href={`/products/${product.id}`}>{product.name}</a> <span>{formatPrice(product.price)}</span>
          </li>
        ))}
      </ul>
    </main>
  )
}
