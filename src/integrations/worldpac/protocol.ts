import { z } from 'zod'
import { coreName, worldpacDemo } from './demo'

const field = z.string().trim().min(1).max(256)
const price = z.number().min(0).max(1_000_000).multipleOf(0.01)
const count = z.number().int().positive().max(1000)
const item = z.object({
  productID: field,
  brandID: field,
  productDesc: field,
  price,
  corePrice: price.nullish(),
  listPrice: price.nullish(),
})
const quote = z.object({
  referenceID: field,
  quotes: z
    .array(
      item.extend({
        quantityReq: count,
        quantityAvail: z.number().optional(),
        subtotal: z.number().min(0).max(2_000_000_000).nullish(),
      })
    )
    .min(1)
    .max(100),
})
const order = z.object({
  referenceID: field,
  order: z.object({
    orderID: field,
    statusDescription: z.string().max(256).optional(),
    orderLines: z
      .array(
        z.object({
          productID: field,
          quantity: z.number().int().min(0),
          statusDescription: z.string().max(256).optional(),
        })
      )
      .max(100),
  }),
})
export function parseExport(kind: 'quote' | 'order', payload: unknown, reference: string) {
  const data = kind === 'quote' ? quote.parse(payload) : order.parse(payload)
  if (data.referenceID !== reference) throw new Error('Wrong reference')
  return data
}

// Worldpac's example subtotal disagrees with its own quantity and price.
// Compare wholesale amounts before markup. Some exports omit cores from the subtotal.
export function costMismatch(p: z.infer<typeof quote>['quotes'][number]) {
  if (p.subtotal == null) return null
  const amount = Math.round(p.subtotal * 100)
  const parts = Math.round(p.price * 100) * p.quantityReq
  const withCore = parts + Math.round((p.corePrice ?? 0) * 100) * p.quantityReq
  return amount === parts || amount === withCore
    ? null
    : { supplied: amount / 100, calculated: withCore / 100 }
}

export function priceParts(payload: unknown, percent: number) {
  const markupPercent = z.number().min(0).max(1000).multipleOf(0.01).parse(percent)
  return quote.parse(payload).quotes.flatMap((p) => {
    const line = (name: string, unitCost: number, markup: number) => {
      const cents = Math.round(
        (Math.round(unitCost * 100) * (10000 + Math.round(markup * 100))) / 10000
      )
      return {
        name,
        partNumber: p.productID,
        quantity: p.quantityReq,
        unitCost,
        markupPercent: markup,
        unitPrice: cents / 100,
        total: (cents * p.quantityReq) / 100,
      }
    }
    const part = line(p.brandID + ' ' + p.productDesc, p.price, markupPercent)
    return p.corePrice ? [part, line(coreName(p), p.corePrice, 0)] : [part]
  })
}

const credentials = z.object({ apiKey: field, apiToken: field, accountNo: field, username: field })
const session = z.object({
  status: z.object({ code: z.literal(200) }),
  punchout: z.object({
    token: z.string().min(1).max(4096),
    expiration: z.number().int().positive().optional(),
  }),
})
const base = 'https://speeddial.worldpac.com/punchout/v1/'
export async function launch(
  credentialsInput: unknown,
  production: boolean,
  appUrl: string,
  org: string,
  referenceID: string,
  secret: string,
  vin?: string | null
) {
  // The only request this connector makes. The connection test comes through here too.
  if (worldpacDemo()) throw new Error('Demo mode')
  const callback = new URL('/api/webhooks/worldpac', appUrl)
  if (callback.protocol !== 'https:' || callback.username || callback.password)
    throw new Error('HTTPS required')
  callback.search = new URLSearchParams({ org, key: secret }).toString()
  const response = await fetch(base + 'create', {
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(12000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...credentials.parse(credentialsInput),
      country: production ? 'US' : 'US QA',
      smsVendorName: 'TorqVoice',
      referenceID,
      webhooks: {
        quote: callback.href + '&kind=quote',
        order: callback.href + '&kind=order',
      },
    }),
  })
  if (!response.ok) throw new Error('Worldpac unavailable')
  const { punchout } = session.parse(await response.json())
  const url = new URL(base + 'ShowCatalog')
  url.searchParams.set('token', punchout.token)
  url.searchParams.set('referenceID', referenceID)
  if (vin) url.searchParams.set('vin', vin)
  const limit = Date.now() + 12 * 60 * 60 * 1000
  const expiresAt = Math.min(
    limit,
    punchout.expiration === undefined ? limit : punchout.expiration * 1000
  )
  if (expiresAt <= Date.now()) throw new Error('Expired session')
  return { url: url.href, expiresAt }
}
