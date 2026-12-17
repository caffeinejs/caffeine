import type { ComponentProps } from 'react'

import { Home } from './Home.js'
import { NotFound } from './NotFound.js'
import { Product } from './Product.js'

/** Every page a controller can render, by name. The browser finds the page to hydrate here too. */
export const pages = { Home, Product, NotFound }

export type PageName = keyof typeof pages

export type PageProps<P extends PageName> = ComponentProps<(typeof pages)[P]>
