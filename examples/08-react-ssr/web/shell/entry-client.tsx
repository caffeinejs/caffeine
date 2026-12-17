// First: it sets up live editing before any component loads. In a build it is empty.
import '@vitejs/plugin-react/preamble'
import { hydrateRoot } from 'react-dom/client'

import { Document, PAGE_DATA_ID, type PageData } from './Document.js'

const data = JSON.parse(document.getElementById(PAGE_DATA_ID)!.textContent) as PageData

hydrateRoot(document, <Document {...data} />)
