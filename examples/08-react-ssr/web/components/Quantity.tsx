import { useState } from 'react'

import { formatPrice } from '../price.js'

/** The part of the product page that needs the browser: without JavaScript it shows the price of one. */
export function Quantity({ price }: { price: number }) {
  const [quantity, setQuantity] = useState(1)

  return (
    <div className="quantity">
      <button type="button" disabled={quantity === 1} onClick={() => setQuantity(quantity - 1)}>
        −
      </button>
      <output>{quantity}</output>
      <button type="button" onClick={() => setQuantity(quantity + 1)}>
        +
      </button>
      <strong>{formatPrice(price * quantity)}</strong>
    </div>
  )
}
