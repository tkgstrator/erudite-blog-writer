import { App } from '@web/app'
import { applyTheme, resolveInitialTheme } from '@web/lib/theme'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@web/index.css'

// Apply the theme before the first paint (CSP forbids an inline script in index.html).
applyTheme(resolveInitialTheme())

const container = document.getElementById('root')
if (container === null) throw new Error('#root element is missing')

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>
)
