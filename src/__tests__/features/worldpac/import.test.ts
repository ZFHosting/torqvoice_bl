// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest'
import { POST } from '@/app/api/webhooks/worldpac/route'
import { importParts } from '@/features/worldpac/Actions/importParts'
import { digest } from '@/features/worldpac/Lib/session'

const m = vi.hoisted(() => ({
  connection: vi.fn(),
  find: vi.fn(),
  save: vi.fn(),
  claim: vi.fn(),
  change: vi.fn(),
  quote: vi.fn(),
  work: vi.fn(),
  totalQuote: vi.fn(),
  totalWork: vi.fn(),
  lock: vi.fn(),
}))
vi.mock('@/lib/db', () => ({
  db: {
    integrationConnection: { findFirst: m.connection },
    sourceRecord: { findFirst: m.find, createMany: m.save },
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({
        sourceRecord: { findFirst: m.find, updateMany: m.claim },
        quote: { updateMany: m.change },
        serviceRecord: { updateMany: m.change },
        quotePart: { createMany: m.quote, aggregate: async () => ({ _max: { sortOrder: 3 } }) },
        quoteLabor: { findMany: async () => [] },
        appSetting: { findFirst: async () => null },
        servicePart: { createMany: m.work },
      }),
  },
}))
vi.mock('@/lib/with-auth', () => ({
  withAuth: (fn: (ctx: unknown) => unknown) => fn({ organizationId: 'org', userId: 'user' }),
}))
vi.mock('@/lib/permissions', () => ({ PermissionSubject: {}, PermissionAction: {} }))
vi.mock('@/lib/features', () => ({
  getFeatures: async () => ({ integrations: true }),
  isCloudMode: () => false,
}))
vi.mock('@/lib/demo', () => ({ demoGuard: vi.fn() }))
vi.mock('@/lib/backup/freeze', () => ({ isRestoring: () => false }))
vi.mock('@/lib/document-lock.server', () => ({
  assertQuoteEditable: m.lock,
  assertInvoiceEditable: m.lock,
}))
vi.mock('@/features/settings/Lib/loadTaxApplies', () => ({
  loadTaxApplies: async () => ({ parts: false }),
}))
vi.mock('@/features/fork-records/Lib/retotalQuote.server', () => ({ retotalQuote: m.totalQuote }))
vi.mock('@/features/vehicles/Lib/retotalServiceRecord', () => ({
  retotalServiceRecord: m.totalWork,
}))

const key = 'a'.repeat(64)
const session = {
  expiresAt: Date.now() + 3600000,
  credentialVersion: digest('test-sealed'),
  ref: '7a288006-17bb-4d81-a234-3624fb6a7ded',
  userId: 'user',
  version: '2026-01-01T00:00:00.000Z',
  kind: 'quote',
  id: 'doc',
  production: false,
  markup: 50,
}
const payload = {
  referenceID: session.ref,
  quotes: [{ productID: 'P', brandID: 'B', productDesc: 'Bearing', price: 14, quantityReq: 2 }],
}
const hash = digest(JSON.stringify(payload))
function callback(body: unknown = payload, kind = 'quote') {
  return POST(
    new Request('https://shop.example/api/webhooks/worldpac?org=org&kind=' + kind + '&key=' + key, {
      method: 'POST',
      body: JSON.stringify(body),
    })
  )
}
beforeEach(() => {
  vi.resetAllMocks()
  m.connection.mockResolvedValue({ id: 'conn', credentials: 'test-sealed', settings: {} })
  m.find.mockResolvedValueOnce({ payload: session }).mockResolvedValue({ payload })
  m.change.mockResolvedValue({ count: 1 })
  m.claim.mockResolvedValue({ count: 1 })
  m.save.mockResolvedValue({ count: 1 })
})
it('scopes the callback by workshop and hashed capability, staging without touching money', async () => {
  expect((await callback()).status).toBe(200)
  expect(m.find.mock.calls[0][0].where).toMatchObject({
    organizationId: 'org',
    connectionId: 'conn',
    remoteId: digest(key),
  })
  expect(m.work).not.toHaveBeenCalled()
  expect(m.quote).not.toHaveBeenCalled()
})
it('rejects a conflicting replay without overwriting the export', async () => {
  m.save.mockResolvedValue({ count: 0 })
  m.find.mockResolvedValue(null)
  expect((await callback()).status).toBe(409)
  expect(m.save.mock.calls[0][0].skipDuplicates).toBe(true)
})
it('records orders separately without adding a second set of parts', async () => {
  expect(
    (
      await callback(
        {
          referenceID: session.ref,
          order: { orderID: '123', orderLines: [{ productID: 'P', quantity: 2 }] },
        },
        'order'
      )
    ).status
  ).toBe(200)
  expect(m.save.mock.calls[0][0].data[0].table).toBe('order')
  expect(m.work).not.toHaveBeenCalled()
})
it('rejects wrong references before staging', async () => {
  expect((await callback({ ...payload, referenceID: 'other' })).status).toBe(403)
  expect(m.save).not.toHaveBeenCalled()
})
it.each(['quote', 'work'])('appends to %s and recalculates totals', async (kind) => {
  m.find
    .mockReset()
    .mockResolvedValueOnce({ payload: { ...session, kind } })
    .mockResolvedValue({ payload })
  if (kind === 'work') m.find.mockResolvedValueOnce(null) // No shop purchasing policy yet.
  await importParts(key, hash)
  expect(kind === 'work' ? m.work : m.quote).toHaveBeenCalledWith({
    data: [expect.objectContaining({ unitPrice: 21, total: 42, taxable: false })],
  })
  expect(kind === 'work' ? m.totalWork : m.totalQuote).toHaveBeenCalledOnce()
  expect(m.change.mock.calls[0][0].where).toMatchObject({
    organizationId: 'org',
    updatedAt: new Date(session.version),
  })
})
it.each(['locked', 'duplicate', 'stale', 'other user'])('blocks a %s import', async (reason) => {
  if (reason === 'locked') m.lock.mockRejectedValue(new Error('Locked'))
  if (reason === 'duplicate') m.claim.mockResolvedValue({ count: 0 })
  if (reason === 'stale') m.change.mockResolvedValue({ count: 0 })
  if (reason === 'other user')
    m.find.mockReset().mockResolvedValue({ payload: { ...session, userId: 'other' } })
  await expect(importParts(key, hash)).rejects.toThrow()
  expect(m.quote).not.toHaveBeenCalled()
  expect(m.work).not.toHaveBeenCalled()
})

it('refuses oversized callbacks before JSON parsing', async () => {
  expect((await callback('x'.repeat(262145))).status).toBe(413)
  expect(m.save).not.toHaveBeenCalled()
})
it('rejects a session whose provider deadline has passed', async () => {
  m.find.mockReset().mockResolvedValue({ payload: { ...session, expiresAt: Date.now() - 1 } })
  expect((await callback()).status).toBe(403)
  expect(m.save).not.toHaveBeenCalled()
})
it('refuses QA callbacks after switching to live', async () => {
  m.connection.mockResolvedValue({
    id: 'conn',
    credentials: 'test-sealed',
    settings: { production: true },
  })
  expect((await callback()).status).toBe(403)
  expect(m.save).not.toHaveBeenCalled()
})
