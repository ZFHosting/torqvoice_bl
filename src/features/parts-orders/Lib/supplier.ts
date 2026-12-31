import 'server-only'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { openCredentials } from '@/features/integrations/Lib/vault'
import { active, digest } from '@/features/worldpac/Lib/session'
import { partsForVin } from '@/features/worldpac-demo/Lib/catalog'
import { worldpacDemo } from '@/integrations/worldpac/demo'
import { launch } from '@/integrations/worldpac/protocol'
import { amount, type Order, type Picked, type Product, productSchema, sku, skuKey } from './model'

const samples: Product[] = [
  ['GLV', 'Nitrile gloves, 100 count', 14.85, 18],
  ['TW', 'Shop towels, 6 rolls', 24.5, 10],
  ['BC', 'Brake cleaner, 12 pack', 36, 4],
  ['ABS', 'Oil absorbent, 25 lb', 19.5, 8],
  ['ZIP', 'Cable ties, 100 count', 8.75, 25],
  ['TR', 'Disposable seat covers, 100 count', 22, 0],
].map(([code, name, cost, stock]) => ({
  brandID: 'Shop',
  productID: 'DEMO-' + code,
  productDesc: '[Demo] ' + name,
  price: Number(cost),
  quantityAvail: Number(stock),
}))

export const liveAllowed = () => process.env.WORLDPAC_LIVE_ORDERS === 'true'
export async function supplier(org: string) {
  const { row, production } = await active(org)
  if (!row.credentials) throw new Error('Disconnected')
  const mode: Order['mode'] = worldpacDemo() ? 'demo' : production ? 'live' : 'qa'
  const connection = digest(JSON.stringify([org, mode, row.id, row.credentials]))
  return { mode, connection, credentials: row.credentials, org }
}
export type Supplier = Awaited<ReturnType<typeof supplier>>
export function matchingSupplier(s: Supplier, order: Order) {
  if (s.mode !== order.mode || s.connection !== order.connection)
    throw new Error('Supplier account or environment changed')
  if (s.mode === 'live' && !liveAllowed()) throw new Error('Live purchasing is disabled')
}
const ok = z.object({ code: z.literal(200) })
const endpoint = 'https://speeddial.worldpac.com/punchout/v1/'
type Command = 'GetProductQuotes' | 'CreateOrder' | 'SubmitOrder'
// Browser code never gets the token for a purchasing session. Supplier
// failures must not put the token-bearing URL into an exception or log.
async function client(s: Supplier, id: string) {
  if (worldpacDemo() || s.mode === 'demo') throw new Error('Demo mode')
  let token: string | null
  try {
    const result = await launch(
      openCredentials(s.credentials),
      s.mode === 'live',
      process.env.NEXT_PUBLIC_APP_URL ?? '',
      s.org,
      id,
      randomUUID()
    )
    token = new URL(result.url).searchParams.get('token')
  } catch {
    throw new Error('Worldpac connection failed')
  }
  if (!token) throw new Error('Worldpac connection failed')
  const query = new URLSearchParams({ token }).toString()
  return async (command: Command, input: object): Promise<unknown> => {
    if (worldpacDemo() || (command !== 'GetProductQuotes' && s.mode === 'live' && !liveAllowed()))
      throw new Error('Ordering disabled')
    try {
      const r = await fetch(endpoint + command + '?' + query, {
        method: 'POST',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(12000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...input, referenceID: id }),
      })
      if (!r.ok) throw new Error()
      return await r.json()
    } catch {
      throw new Error('Worldpac request could not be confirmed')
    }
  }
}
const quotes = z.object({ status: ok, referenceID: sku, quotes: z.array(productSchema).max(500) })
async function demoProducts(vin: string | null) {
  if (vin === null) return samples
  if (!vin) throw new Error('No VIN is associated with this work order')
  const list = await partsForVin(vin)
  if (!list) throw new Error('Demo catalog is unavailable')
  return list.map((p) => productSchema.parse(p))
}
export async function findProducts(s: Supplier, vin: string | null, term: string) {
  if (s.mode === 'demo') {
    const list = await demoProducts(vin)
    return list.filter((p) =>
      [p.productID, p.productDesc, p.brandID, p.category]
        .join(' ')
        .toLowerCase()
        .includes(term.toLowerCase())
    )
  }
  if (!term) return []
  const id = randomUUID()
  const send = await client(s, id)
  const reply = quotes.safeParse(await send('GetProductQuotes', { productID: term, quantity: '1' }))
  if (!reply.success || reply.data.referenceID !== id)
    throw new Error('Cannot verify the supplier quote')
  return reply.data.quotes.slice(0, 80)
}
// Re-read prices and availability on the server. A posted cart is never a
// source of supplier prices, wholesale costs or arbitrary invoice text.
export async function verifyProducts(s: Supplier, vin: string | null, parts: Picked[], id: string) {
  const products = s.mode === 'demo' ? await demoProducts(vin) : []
  const send = s.mode === 'demo' ? null : await client(s, id)
  const verified: Picked[] = []
  for (const p of parts) {
    let results = products
    if (send) {
      const result = quotes.safeParse(
        await send('GetProductQuotes', {
          productID: p.productID,
          brandID: p.brandID,
          quantity: String(p.quantity),
        })
      )
      if (!result.success || result.data.referenceID !== id)
        throw new Error('Cannot verify the supplier quote')
      results = result.data.quotes
    }
    const matches = results.filter((x) => skuKey(x) === skuKey(p))
    const fresh = matches[0]
    if (
      matches.length !== 1 ||
      fresh.quantityAvail < p.quantity ||
      fresh.price !== p.price ||
      fresh.productDesc !== p.productDesc ||
      (fresh.listPrice ?? 0) !== (p.listPrice ?? 0) ||
      (fresh.corePrice ?? 0) !== (p.corePrice ?? 0)
    )
      throw new Error('Parts changed or unavailable. Search again.')
    verified.push({ ...fresh, quantity: p.quantity })
  }
  return verified
}
const confirmation = z.object({
  status: ok,
  referenceID: sku,
  order: z.object({
    orderID: sku,
    status: z.union([z.string(), z.number()]),
    orderLines: z.array(
      z.object({
        productID: sku,
        brandID: sku,
        quantity: z.number().int().positive(),
        price: amount,
        corePrice: amount.nullish(),
        listPrice: amount.nullish(),
        status: z.union([z.string(), z.number()]),
      })
    ),
  }),
})
function validateCart(body: unknown, order: Order, submitted: boolean) {
  const parsed = confirmation.safeParse(body)
  if (!parsed.success || parsed.data.referenceID !== order.id) throw new Error('Unconfirmed order')
  const { orderID, orderLines, status } = parsed.data.order
  const expected = submitted ? '3' : '0'
  if (String(status) !== expected || orderLines.length !== order.parts.length)
    throw new Error('Check Worldpac order status')
  for (const p of order.parts) {
    const matching = orderLines.filter((l) => skuKey(l) === skuKey(p))
    const line = matching[0]
    if (
      matching.length !== 1 ||
      String(line.status) !== expected ||
      line.quantity !== p.quantity ||
      line.price !== p.price ||
      (line.corePrice ?? 0) !== (p.corePrice ?? 0) ||
      (p.listPrice ?? 0) !== (line.listPrice ?? 0)
    )
      throw new Error('Supplier cart differs from approval')
  }
  return orderID
}

// A durable submitting claim is required before this runs. Check the cart
// and re-authorize against current membership immediately before SubmitOrder.
export async function place(
  s: Supplier,
  order: Order,
  authorize: (number: string) => Promise<void>
) {
  matchingSupplier(s, order)
  if (order.state !== 'submitting' || !order.approvedBy) throw new Error('Not approved')
  if (s.mode === 'demo') {
    const receipt = 'DEMO-' + order.id
    await authorize(receipt)
    return receipt
  }
  const send = await client(s, order.id)
  const cart = await send('CreateOrder', {
    quotes: order.parts.map(({ productID, brandID, quantity }) => ({
      productID,
      brandID,
      quantity,
    })),
  })
  const orderID = validateCart(cart, order, false)
  await authorize(orderID)
  const confirmed = validateCart(await send('SubmitOrder', { orderID }), order, true)
  if (confirmed !== orderID) throw new Error('Unconfirmed order')
  return orderID
}
