import { z } from 'zod'
import { markupFromCostAndPrice } from '@/features/inventory/Lib/partPricing'

export const kindSchema = z.enum(['work', 'supplies'])
export type Kind = z.infer<typeof kindSchema>
export const basisSchema = z.enum(['msrp', 'cost', 'higher'])
export const policySchema = z.object({
  work: z.string().min(1).max(160),
  supplies: z.string().min(1).max(160),
  basis: basisSchema,
  percent: z.number().min(0).max(1000).multipleOf(0.01),
  allowSelfApproval: z.boolean(),
})
export type Policy = z.infer<typeof policySchema>
export type Pricing = Pick<Policy, 'basis' | 'percent'>
export const amount = z.number().min(0).max(1_000_000).multipleOf(0.01)
export const sku = z.string().trim().min(1).max(256)
export const productSchema = z.object({
  productID: sku,
  brandID: sku,
  productDesc: sku,
  price: amount,
  listPrice: amount.nullish(),
  corePrice: amount.nullish(),
  quantityAvail: z.number().int().min(0).max(100_000_000),
  category: z.string().max(256).optional(),
})
export type Product = z.infer<typeof productSchema>
export const pickSchema = productSchema.extend({ quantity: z.number().int().min(1).max(1000) })
export type Picked = z.infer<typeof pickSchema>
export const selectionSchema = z
  .array(pickSchema)
  .min(1)
  .max(30)
  .refine((parts) => new Set(parts.map(skuKey)).size === parts.length, 'Duplicate product')
export function skuKey(p: Pick<Product, 'productID' | 'brandID'>) {
  return JSON.stringify([p.brandID, p.productID])
}
export const statuses = [
  'pending',
  'approved',
  'rejected',
  'submitting',
  'review',
  'ordered',
  'resolved',
] as const
export const actorSchema = z.object({ id: sku, name: z.string() })
export type Actor = z.infer<typeof actorSchema>
export const catalogSchema = z.object({
  work: z.object({ id: sku, vehicleId: sku, label: z.string(), vehicle: z.string() }).nullable(),
  pricing: policySchema.pick({ basis: true, percent: true }),
  stamp: z.string().length(64),
  mode: z.enum(['demo', 'qa', 'live']),
  parts: z.array(productSchema),
  rejected: z.array(z.object({ id: z.uuid(), note: z.string() })),
})
export const requestSchema = z
  .object({
    id: z.uuid(),
    kind: kindSchema,
    work: catalogSchema.shape.work,
    purpose: z.string().max(240),
    parts: selectionSchema,
    pricing: catalogSchema.shape.pricing,
    mode: catalogSchema.shape.mode,
    connection: z.string(),
    state: z.enum(statuses),
    revision: z.number().int().nonnegative(),
    author: actorSchema,
    created: z.string(),
    approvedBy: actorSchema.optional(),
    approvedRole: z.string().optional(),
    receipt: z.string().optional(),
    history: z.array(
      z.object({ at: z.string(), by: actorSchema, state: z.enum(statuses), note: z.string() })
    ),
  })
  .refine((p) => (p.kind === 'work' ? !!p.work : p.work === null))
export type Order = z.infer<typeof requestSchema>
export type Status = Order['state']
export const cents = (value: number) => Math.round(value * 100)
export const usd = (value: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value)
export const ref = (id: string) => 'PO-' + id.slice(0, 8).toUpperCase()
export function customerPrice(p: Product, rule: Pricing) {
  const list = cents(p.listPrice ?? 0)
  if (!list && rule.basis !== 'cost') return null
  const base = rule.basis === 'msrp' ? list : cents(p.price)
  const marked = Math.round((base * (10000 + Math.round(rule.percent * 100))) / 10000)
  return (rule.basis === 'higher' ? Math.max(list, marked) : marked) / 100
}
export function totals(parts: Picked[], pricing: Pricing) {
  let cost = 0,
    sell = 0,
    cores = 0
  for (const p of parts) {
    cores += cents(p.corePrice ?? 0) * p.quantity
    cost += cents(p.price) * p.quantity
    sell += cents(customerPrice(p, pricing) ?? 0) * p.quantity
  }
  return { cost: (cost + cores) / 100, sell: (sell + cores) / 100, cores: cores / 100 }
}

// The editor replaces every row on save. A short, stable reference in the
// printable description survives that rewrite, unlike a ServicePart id.
export function invoiceLines(order: Order) {
  if (!order.work) return []
  const rule = order.pricing
  return order.parts.flatMap((p, i) => {
    const sell = customerPrice(p, rule)
    if (sell == null) throw new Error('MSRP unavailable')
    const id = ref(order.id) + '-' + (i + 1)
    const msrp = p.listPrice ? ' · MSRP ' + usd(p.listPrice) : ''
    const floor = rule.basis === 'higher' && sell === p.listPrice
    const extra =
      rule.percent && !floor
        ? ' · +' + rule.percent + '% ' + (rule.basis === 'msrp' ? 'on MSRP' : 'markup')
        : ''
    const line = (name: string, unitCost: number, unitPrice: number) => ({
      name: name + ' · ' + id,
      partNumber: p.productID,
      quantity: p.quantity,
      unitCost,
      unitPrice,
      markupPercent: markupFromCostAndPrice(unitCost, unitPrice),
      total: (cents(unitPrice) * p.quantity) / 100,
    })
    const part = line(p.brandID + ' ' + p.productDesc + msrp + extra, p.price, sell)
    return p.corePrice
      ? [
          part,
          line(
            (order.mode === 'demo' ? '[Demo] ' : '') + 'Core – ' + p.productID,
            p.corePrice,
            p.corePrice
          ),
        ]
      : [part]
  })
}
export type Viewer = {
  actor: Actor
  owner: boolean
  work: boolean
  supplies: boolean
  approve: Record<Kind, boolean>
}
export function canDecide(viewer: Viewer, order: Order, policy: Policy) {
  return (
    viewer.approve[order.kind] && (policy.allowSelfApproval || order.author.id !== viewer.actor.id)
  )
}

// A stopped server may have submitted an order and never received the result.
// Let the buyer attest to the supplier's status after the request timeout.
export function mayReconcile(order: Order, now: number) {
  if (order.state === 'review') return true
  const at = order.history.at(-1)?.at
  return order.state === 'submitting' && !!at && now - Date.parse(at) > 15 * 60 * 1000
}
