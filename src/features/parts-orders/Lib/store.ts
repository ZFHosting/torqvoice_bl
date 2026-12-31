import 'server-only'
import { z } from 'zod'
import { db, type TxClient } from '@/lib/db'
import { demoGuard } from '@/lib/demo'
import type { AuthContext } from '@/lib/with-auth'
import { getFeatures, isCloudMode } from '@/lib/features'
import { assertInvoiceEditable } from '@/lib/document-lock.server'
import { loadTaxApplies } from '@/features/settings/Lib/loadTaxApplies'
import { retotalServiceRecord } from '@/features/vehicles/Lib/retotalServiceRecord'
import { SETTING_KEYS } from '@/features/settings/Schema/settingsSchema'
import { digest, openWork } from '@/features/worldpac/Lib/session'
import { type Order, type Viewer, policySchema, requestSchema, invoiceLines } from './model'

type Store = TxClient | typeof db
export const source = 'parts-orders'
const policyWhere = (organizationId: string) => ({
  organizationId,
  source,
  table: 'policy',
  remoteId: 'policy',
})
export const orderWhere = (organizationId: string) => ({ organizationId, source, table: 'request' })
export function fingerprint(value: unknown) {
  return digest(JSON.stringify(value))
}
export async function policyFor(organizationId: string, store: Store = db) {
  const row = await store.sourceRecord.findFirst({
    where: policyWhere(organizationId),
    select: { payload: true },
  })
  return row ? policySchema.parse(row.payload) : null
}
export const custom = (id: string) => 'role:' + id
export async function roles(store: Store, organizationId: string) {
  const list = await store.role.findMany({
    where: { organizationId },
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
  })
  return list.map((r) => ({ key: custom(r.id), name: r.name }))
}
export async function access(ctx: AuthContext, store: Store = db) {
  demoGuard()
  if (isCloudMode() || !(await getFeatures(ctx.organizationId)).integrations)
    throw new Error('Unavailable')
  return membership(store, ctx.organizationId, ctx.userId)
}

// Approval is always an explicit match, even for administrators. Use current
// membership, not a claim carried in a browser or an old approval decision.
export async function membership(store: Store, organizationId: string, userId: string) {
  const m = await store.organizationMember.findFirst({
    where: { organizationId, userId },
    select: {
      role: true,
      user: { select: { name: true } },
      customRole: {
        select: {
          id: true,
          organizationId: true,
          isAdmin: true,
          permissions: { select: { action: true, subject: true } },
        },
      },
    },
  })
  if (!m || (m.customRole && m.customRole.organizationId !== organizationId))
    throw new Error('Unavailable')
  const policy = await policyFor(organizationId, store)
  const owner = m.role === 'owner'
  const admin = owner || m.role === 'admin' || m.customRole?.isAdmin
  const can = (subject: string, action: string) =>
    !!admin || !!m.customRole?.permissions.some((p) => p.action === action && p.subject === subject)
  const work = can('services', 'update') && can('services', 'read') && can('vehicles', 'read')
  const match = (s?: string) =>
    s === 'owner'
      ? owner
      : s === 'admin'
        ? m.role === 'admin'
        : !!m.customRole && s === custom(m.customRole.id)
  const viewer: Viewer = {
    owner,
    actor: { id: userId, name: m.user.name || '—' },
    work,
    supplies: work || can('inventory', 'update'),
    approve: { work: match(policy?.work), supplies: match(policy?.supplies) },
  }
  if (
    !viewer.work &&
    !viewer.supplies &&
    !viewer.approve.work &&
    !viewer.approve.supplies &&
    !viewer.owner
  )
    throw new Error('Insufficient permissions')
  return { viewer, policy }
}
export async function savePolicy(tx: TxClient, ctx: AuthContext, input: unknown) {
  const { viewer } = await access(ctx, tx)
  if (!viewer.owner) throw new Error('Insufficient permissions')
  const policy = policySchema.parse(input)
  const keys = ['owner', 'admin', ...(await roles(tx, ctx.organizationId)).map((r) => r.key)]
  if (!keys.includes(policy.work) || !keys.includes(policy.supplies))
    throw new Error('Choose a role in this workshop')
  const where = policyWhere(ctx.organizationId)
  const data = { payload: policy, payloadHash: fingerprint(policy) }
  await tx.sourceRecord.upsert({
    where: { organizationId_source_table_remoteId: where },
    create: { ...where, connectionId: source, ...data },
    update: data,
  })
  return policy
}
export async function defaultPercent(organizationId: string) {
  const [setting, connection] = await Promise.all([
    db.appSetting.findFirst({
      where: { organizationId, key: SETTING_KEYS.PARTS_DEFAULT_MARKUP_PERCENT },
      select: { value: true },
    }),
    db.integrationConnection.findFirst({
      where: { organizationId, connectorId: 'worldpac', status: 'active' },
      select: { settings: true },
    }),
  ])
  const supplier = z
    .object({ markup: z.coerce.number().min(0).max(1000) })
    .safeParse(connection?.settings)
  const n = Number(setting?.value)
  return supplier.success && supplier.data.markup > 0
    ? supplier.data.markup
    : Number.isFinite(n) && n >= 0 && n <= 1000
      ? Math.round(n * 100) / 100
      : 0
}
export async function requireUSD(store: Store, organizationId: string) {
  const currency = await store.appSetting.findFirst({
    where: { organizationId, key: SETTING_KEYS.CURRENCY_CODE },
    select: { value: true },
  })
  if (currency?.value && currency.value !== 'USD') throw new Error('Worldpac requires USD')
}
const editable = { ...openWork, sentAt: null, payments: { none: {} }, vehicleId: { not: null } }
export async function workOrder(store: Store, organizationId: string, id: string) {
  const work = await store.serviceRecord.findFirst({
    where: { id, organizationId, ...editable },
    select: { id: true, vehicleId: true, updatedAt: true, invoiceNumber: true, title: true },
  })
  if (!work?.vehicleId) throw new Error('Work order is no longer editable')
  const vehicle = await store.vehicle.findFirst({
    where: { id: work.vehicleId, organizationId },
    select: { year: true, make: true, model: true, vin: true },
  })
  if (!vehicle) throw new Error('Vehicle unavailable')
  await assertInvoiceEditable(id, organizationId)
  return {
    work: {
      id,
      vehicleId: work.vehicleId,
      label: [work.invoiceNumber, work.title].filter(Boolean).join(' · ') || id,
      vehicle: [vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(' '),
    },
    vin: vehicle.vin,
    version: work.updatedAt.toISOString(),
  }
}
export async function bill(tx: TxClient, organizationId: string, order: Order, version: string) {
  if (!order.work) throw new Error('Work order required')
  const { id, vehicleId } = order.work
  const touched = await tx.serviceRecord.updateMany({
    where: { ...editable, id, organizationId, vehicleId, updatedAt: new Date(version) },
    data: { updatedAt: new Date() },
  })
  if (touched.count !== 1) throw new Error('Work order changed. Refresh before requesting parts.')
  const taxable = (await loadTaxApplies(organizationId, tx)).parts
  await tx.servicePart.createMany({
    data: invoiceLines(order).map((line) => ({ ...line, taxable, serviceRecordId: id })),
  })
  await retotalServiceRecord(id, tx)
}
export async function verifyLines(store: Store, organizationId: string, order: Order) {
  await requireUSD(store, organizationId)
  if (!order.work) return
  const { work } = await workOrder(store, organizationId, order.work.id)
  if (work.vehicleId !== order.work.vehicleId) throw new Error('Work order changed')
  const saved = await store.servicePart.findMany({
    where: { serviceRecordId: work.id, serviceRecord: { organizationId }, inventoryPartId: null },
    select: {
      name: true,
      partNumber: true,
      quantity: true,
      unitPrice: true,
      unitCost: true,
      total: true,
    },
  })
  for (const line of invoiceLines(order)) {
    const matches = saved.filter((l) => l.name === line.name)
    const row = matches[0]
    if (
      matches.length !== 1 ||
      row.partNumber !== line.partNumber ||
      row.quantity !== line.quantity ||
      row.unitPrice !== line.unitPrice ||
      row.total !== line.total ||
      row.unitCost !== line.unitCost
    )
      throw new Error('Invoice lines changed. Reject the request and review the work order.')
  }
}
export async function readOrder(store: Store, organizationId: string, id: string) {
  const row = await store.sourceRecord.findFirst({
    where: { ...orderWhere(organizationId), remoteId: id },
    select: { payloadHash: true, payload: true },
  })
  if (!row) throw new Error('Request unavailable')
  const order = requestSchema.parse(row.payload)
  if (order.id !== id) throw new Error('Request unavailable')
  return { order, hash: row.payloadHash }
}
export async function change(tx: TxClient, organizationId: string, hash: string, order: Order) {
  const payload = requestSchema.parse({ ...order, revision: order.revision + 1 })
  const result = await tx.sourceRecord.updateMany({
    where: { ...orderWhere(organizationId), remoteId: order.id, payloadHash: hash },
    data: { payload, payloadHash: fingerprint(payload) },
  })
  if (result.count !== 1) throw new Error('Request changed. Refresh the queue.')
  return payload
}
