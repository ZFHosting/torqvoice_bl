'use server'
import { workshopTimeZone } from '@/lib/workshop-timezone'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { db, type TxClient } from '@/lib/db'
import { type AuthContext, withAuth } from '@/lib/with-auth'
import {
  type Order,
  type Policy,
  type Actor,
  type Status,
  canDecide,
  mayReconcile,
  requestSchema,
  selectionSchema,
  sku,
  customerPrice,
} from '../Lib/model'
import {
  access,
  bill,
  change,
  defaultPercent,
  fingerprint,
  membership,
  orderWhere,
  readOrder,
  requireUSD,
  roles,
  savePolicy,
  source,
  verifyLines,
  workOrder,
} from '../Lib/store'
import {
  supplier,
  findProducts,
  verifyProducts,
  matchingSupplier,
  place,
  liveAllowed,
} from '../Lib/supplier'

const options = { isolationLevel: 'Serializable' as const, timeout: 15000 }
const ticket = z.object({ id: z.uuid(), revision: z.number().int().nonnegative() })
const searchSchema = z.object({ workId: sku.nullable(), term: z.string().trim().max(80) })
const cartSchema = z.object({
  id: z.uuid(),
  workId: sku.nullable(),
  parts: selectionSchema,
  stamp: z.string().length(64),
  purpose: z.string().trim().max(240),
})
const decisionSchema = ticket.extend({
  action: z.enum(['approve', 'reject', 'resolve', 'resubmit', 'confirm', 'cancel']),
  note: z.string().trim().max(500),
  receipt: sku.optional(),
})

function refresh(order: Order) {
  if (order.work) revalidatePath('/vehicles/' + order.work.vehicleId + '/service/' + order.work.id)
  revalidatePath('/parts-orders')
}
function audit(result: Order) {
  return {
    action: 'parts-orders.' + result.state,
    entity: 'PartsOrder',
    entityId: result.id,
    metadata: {
      kind: result.kind,
      revision: result.revision,
      workId: result.work?.id ?? null,
      mode: result.mode,
    },
  }
}
export async function partsDesk() {
  return withAuth(async (ctx) => {
    const { viewer, policy } = await access(ctx)
    const organizationId = ctx.organizationId
    const [choices, percent, rows, current, timeZone] = await Promise.all([
      viewer.owner ? roles(db, organizationId) : [],
      policy?.percent ?? defaultPercent(organizationId),
      db.sourceRecord.findMany({
        where: {
          ...orderWhere(organizationId),
          OR: [
            { payload: { path: ['author', 'id'], equals: ctx.userId } },
            ...(viewer.approve.work || viewer.owner ? [{ localEntity: 'PartsWorkOrder' }] : []),
            ...(viewer.approve.supplies || viewer.owner ? [{ localEntity: 'ShopSupplies' }] : []),
          ],
        },
        orderBy: { createdAt: 'desc' },
        select: { payload: true },
      }),
      supplier(organizationId).catch(() => null),
      workshopTimeZone(organizationId),
    ])
    return {
      viewer,
      policy,
      choices,
      timeZone,
      now: Date.now(),
      percent,
      mode: current?.mode ?? null,
      liveAllowed: liveAllowed(),
      orders: rows.map((r) => requestSchema.parse(r.payload)),
    }
  })
}
export async function configureParts(input: Policy) {
  return withAuth(
    async (ctx) => {
      const result = await db.$transaction((tx) => savePolicy(tx, ctx, input), options)
      revalidatePath('/parts-orders')
      return result
    },
    { audit: { action: 'parts-orders.configure', entity: 'Organization' } }
  )
}

async function context(ctx: AuthContext, workId: string | null, store: TxClient | typeof db = db) {
  const { policy, viewer } = await access(ctx, store)
  if (!policy) throw new Error('Ask the workshop owner to set up Parts Orders first.')
  if (!(workId ? viewer.work : viewer.supplies)) throw new Error('Insufficient permissions')
  await requireUSD(store, ctx.organizationId)
  const doc = workId ? await workOrder(store, ctx.organizationId, workId) : null
  const s = await supplier(ctx.organizationId)
  const stamp = fingerprint([
    ctx.userId,
    policy,
    s.connection,
    doc?.work.id,
    doc?.version,
    doc?.vin,
  ])
  return {
    s,
    stamp,
    doc,
    actor: viewer.actor,
    vin: doc ? (doc.vin ?? '') : null,
    pricing: { basis: policy.basis, percent: policy.percent },
  }
}
export async function searchParts(input: z.input<typeof searchSchema>) {
  return withAuth(async (ctx) => {
    const { workId, term } = searchSchema.parse(input)
    const { s, stamp, doc, pricing, vin } = await context(ctx, workId)
    const rejected = workId
      ? await db.sourceRecord.findMany({
          where: {
            ...orderWhere(ctx.organizationId),
            localId: workId,
            AND: [
              { payload: { path: ['author', 'id'], equals: ctx.userId } },
              { payload: { path: ['state'], equals: 'rejected' } },
            ],
          },
          select: { payload: true },
        })
      : []
    return {
      rejected: rejected.map((row) => {
        const item = requestSchema.parse(row.payload)
        return { id: item.id, note: item.history.at(-1)?.note ?? '' }
      }),
      work: doc?.work ?? null,
      pricing,
      stamp,
      mode: s.mode,
      parts: await findProducts(s, vin, term),
    }
  })
}

export async function requestParts(input: z.input<typeof cartSchema>) {
  return withAuth(
    async (ctx) => {
      const { workId, id, purpose, parts, stamp } = cartSchema.parse(input)
      if (!workId && !purpose) throw new Error('Enter a purpose for these supplies')
      const org = ctx.organizationId
      const { s, vin, stamp: current, pricing } = await context(ctx, workId)
      if (stamp !== current) throw new Error('Work order or settings changed. Search again.')
      const verified = await verifyProducts(s, vin, parts, id)
      if (workId && verified.some((p) => customerPrice(p, pricing) === null))
        throw new Error('MSRP unavailable')
      const result = await db.$transaction(async (tx) => {
        const { doc, actor, stamp: latest } = await context(ctx, workId, tx)
        if (stamp !== latest) throw new Error('Work order or settings changed. Search again.')
        const created = new Date().toISOString()
        const order = requestSchema.parse({
          id,
          kind: doc ? 'work' : 'supplies',
          work: doc?.work ?? null,
          purpose: doc ? '' : purpose,
          parts: verified,
          pricing,
          mode: s.mode,
          connection: s.connection,
          state: 'pending',
          revision: 0,
          author: actor,
          created,
          history: [{ at: created, by: actor, state: 'pending', note: '' }],
        })
        // Unique per workshop and request UUID. A replay rolls back both writes.
        await tx.sourceRecord.create({
          data: {
            ...orderWhere(org),
            remoteId: id,
            connectionId: source,
            payload: order,
            payloadHash: fingerprint(order),
            localEntity: doc ? 'PartsWorkOrder' : 'ShopSupplies',
            localId: workId,
          },
        })
        if (doc) await bill(tx, org, order, doc.version)
        return order
      }, options)
      refresh(result)
      return result
    },
    { audit: ({ result }) => audit(result) }
  )
}

function transition(order: Order, by: Actor, state: Status, note = '') {
  order.state = state
  order.history.push({ state, note, by, at: new Date().toISOString() })
}

export async function decideParts(input: z.input<typeof decisionSchema>) {
  return withAuth(
    async (ctx) => {
      const { id, revision, action, note, receipt } = decisionSchema.parse(input)
      const org = ctx.organizationId
      const result = await db.$transaction(async (tx) => {
        const { viewer, policy } = await access(ctx, tx)
        const { order, hash } = await readOrder(tx, org, id)
        if (!policy || order.revision !== revision) throw new Error('Refresh the queue')
        if (action === 'resubmit' || action === 'resolve') {
          if (
            order.state !== 'rejected' ||
            ctx.userId !== order.author.id ||
            !viewer[order.kind] ||
            !note
          )
            throw new Error('Unavailable')
          if (action === 'resubmit') await verifyLines(tx, org, order)
          transition(order, viewer.actor, action === 'resubmit' ? 'pending' : 'resolved', note)
        } else {
          if (!canDecide(viewer, order, policy)) throw new Error('Insufficient permissions')
          if (action === 'confirm' || action === 'cancel') {
            if (!mayReconcile(order, Date.now()) || !note || (action === 'confirm' && !receipt))
              throw new Error('Verify the supplier status first')
            if (action === 'confirm') order.receipt = receipt
            else {
              delete order.approvedBy
              delete order.approvedRole
            }
            transition(order, viewer.actor, action === 'confirm' ? 'ordered' : 'rejected', note)
          } else if (action === 'approve') {
            if (order.state !== 'pending') throw new Error('Request is no longer pending')
            await verifyLines(tx, org, order)
            order.approvedBy = viewer.actor
            order.approvedRole = policy[order.kind]
            transition(order, viewer.actor, 'approved')
          } else {
            if (!['pending', 'approved'].includes(order.state) || !note)
              throw new Error('A reason is required')
            delete order.approvedBy
            delete order.approvedRole
            transition(order, viewer.actor, 'rejected', note)
          }
        }
        return change(tx, org, hash, order)
      }, options)
      refresh(result)
      return result
    },
    { audit: ({ result }) => audit(result) }
  )
}

// A second, independent check runs after Worldpac builds the draft and just
// before submission. Never hold a database transaction open across network I/O.
async function authorize(
  tx: TxClient,
  ctx: AuthContext,
  id: string,
  revision: number,
  state: 'approved' | 'submitting',
  receipt?: string
) {
  const org = ctx.organizationId
  const { viewer, policy } = await access(ctx, tx)
  const { order, hash } = await readOrder(tx, org, id)
  if (
    order.state !== state ||
    order.revision !== revision ||
    !order.approvedBy ||
    !policy ||
    order.approvedRole !== policy[order.kind] ||
    !canDecide(viewer, order, policy) ||
    !canDecide((await membership(tx, org, order.approvedBy.id)).viewer, order, policy)
  )
    throw new Error('Current purchasing approval required')
  const s = await supplier(org)
  matchingSupplier(s, order)
  await verifyLines(tx, org, order)
  if (receipt) order.receipt = receipt
  else transition(order, viewer.actor, 'submitting')
  return { s, order: await change(tx, org, hash, order), actor: viewer.actor }
}

export async function placeParts(input: z.input<typeof ticket>) {
  return withAuth(
    async (ctx) => {
      const { id, revision } = ticket.parse(input)
      const org = ctx.organizationId
      const claim = await db.$transaction(
        (tx) => authorize(tx, ctx, id, revision, 'approved'),
        options
      )
      let version = claim.order.revision
      let receipt: string | undefined
      try {
        receipt = await place(claim.s, claim.order, async (draft) => {
          const checked = await db.$transaction(
            (tx) => authorize(tx, ctx, id, version, 'submitting', draft),
            options
          )
          version = checked.order.revision
        })
      } catch {
        // No automatic retry, even after a timeout. A purchaser must reconcile
        // the draft with the supplier before this request can change state again.
      }
      const result = await db.$transaction(async (tx) => {
        const { order, hash } = await readOrder(tx, org, id)
        if (order.state !== 'submitting' || order.revision !== version)
          throw new Error('Verify supplier status')
        if (receipt) order.receipt = receipt
        transition(order, claim.actor, receipt ? 'ordered' : 'review')
        return change(tx, org, hash, order)
      }, options)
      refresh(result)
      return result
    },
    { audit: ({ result }) => audit(result) }
  )
}
