// Temporary trial mode while Worldpac approves the vendor account. See docs/fork/WORLDPAC-DEMO.md.
import { createHmac } from 'node:crypto'

export const DEMO_TAG = '[Demo]'
export const DEMO_PART_PREFIX = 'DEMO-'

/** Read on every call, so the same build serves both modes. Anything but "true" is off. */
export const worldpacDemo = () => process.env.WORLDPAC_DEMO_MODE === 'true'

// Stands in for the IntegrationConnection. No row is read or written, so stored supplier credentials are
// never touched. Its id keeps demo sessions and real ones from being opened in the other mode.
export const demoConnection = { id: 'worldpac-demo', credentials: 'worldpac-demo' }

/** The session's callback key, derived so the export action can present it without storing it. */
export function demoSecret(reference: string) {
  const key = process.env.INTEGRATIONS_ENCRYPTION_KEY || process.env.BETTER_AUTH_SECRET
  if (!key) throw new Error('Unavailable')
  return createHmac('sha256', key)
    .update('worldpac-demo:' + reference)
    .digest('hex')
}

export const coreName = (part: { productID: string; productDesc: string }) =>
  (part.productDesc.startsWith(DEMO_TAG) ? DEMO_TAG + ' ' : '') + 'Core – ' + part.productID
