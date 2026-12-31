// Synthetic two-workshop round trip. Only the HTTP provider and Next request context
// are stand-ins. The connector vault, permission checks, actions and transactions are real.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { SETTING_KEYS as K } from '@/features/settings/Schema/settingsSchema'
import { guardTestDatabase, newShop, removeCreated, type Shop } from './publicApiHarness'
import { sealCredentials } from '@/features/integrations/Lib/vault'

const who = vi.hoisted(() => ({ userId: '', organizationId: '', role: 'owner' }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}))
vi.mock('@/lib/cached-session', () => ({
  getCachedSession: async () => ({ user: { id: who.userId }, session: {} }),
  getCachedMembership: async () => ({
    organizationId: who.organizationId,
    role: who.role,
    roleId: null,
    customRole: null,
  }),
}))
const url = guardTestDatabase()
let db: typeof import('@/lib/db')['db']
let catalog: typeof import('@/features/worldpac/Actions/catalog')
let receive: typeof import('@/app/api/webhooks/worldpac/route')['POST']
let apply: typeof import('@/features/worldpac/Actions/importParts')['importParts']
let a: Shop
let b: Shop
let vehicleId: string
let conn: string
const credentials = { apiKey: 'synthetic', accountNo: '123', apiToken: 'shop', username: 'buyer' }
const settings = { markup: 50, production: false }
const vin = 'TESTVIN0000000001'
let request: { referenceID: string; webhooks: { quote: string; order: string }; country: string }
beforeAll(async () => {
  if (!url) throw new Error('E2E_DATABASE_URL is required')
  vi.stubEnv('INTEGRATIONS_ENCRYPTION_KEY', 'a'.repeat(64))
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://workshop.example')
  ;({ db } = await import('@/lib/db'))
  catalog = await import('@/features/worldpac/Actions/catalog')
  ;({ POST: receive } = await import('@/app/api/webhooks/worldpac/route'))
  ;({ importParts: apply } = await import('@/features/worldpac/Actions/importParts'))
  a = await newShop('PartsA')
  b = await newShop('PartsB')
  await db.webhook.deleteMany({ where: { organizationId: { in: [a.org, b.org] } } })
  Object.assign(who, { userId: a.owner, organizationId: a.org })
  vehicleId = (
    await db.vehicle.create({
      data: {
        organizationId: a.org,
        userId: a.owner,
        make: 'Test',
        model: 'Test',
        year: 2020,
        vin,
      },
    })
  ).id
  conn = (
    await db.integrationConnection.create({
      data: {
        organizationId: a.org,
        connectorId: 'worldpac',
        createdById: a.owner,
        credentials: sealCredentials(credentials),
        settings,
        status: 'active',
      },
    })
  ).id
  vi.stubGlobal(
    'fetch',
    vi.fn(async (endpoint: string, opts: RequestInit) => {
      if (
        endpoint !== 'https://speeddial.worldpac.com/punchout/v1/create' ||
        opts.method !== 'POST'
      )
        throw new Error('Unexpected outbound request')
      request = JSON.parse(String(opts.body))
      return Response.json({
        status: { code: 200 },
        punchout: { token: 'test-token', expiration: Math.floor(Date.now() / 1000) + 600 },
      })
    })
  )
})
afterAll(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  if (db) await removeCreated()
})

async function start(kind: 'work' | 'quote', id: string) {
  const result = await catalog.startCatalog({ kind, id })
  if (!result.data) throw new Error(result.error)
  expect(request).toMatchObject({ ...credentials, country: 'US QA' })
  const { referenceID, webhooks } = request
  const quote = {
    referenceID,
    quotes: [
      {
        brandID: 'Example',
        productID: 'P1',
        productDesc: 'Rotor',
        price: 10,
        quantityReq: 2,
        corePrice: 2,
        subtotal: 30,
      },
    ],
  }
  const send = (body: unknown = quote, endpoint = webhooks.quote) =>
    receive(new Request(endpoint, { method: 'POST', body: JSON.stringify(body) }))
  return { ...result.data, send, quote, webhooks }
}

async function newWork() {
  return db.serviceRecord.create({
    data: {
      organizationId: a.org,
      vehicleId,
      title: 'Fitted parts',
      status: 'pending',
      taxRate: 10,
      discountType: 'fixed',
      discountValue: 4,
    },
  })
}
async function setting(key: string, value: string) {
  const identity = { key, organizationId: a.org }
  await db.appSetting.upsert({
    where: { organizationId_key: identity },
    create: { ...identity, userId: a.owner, value },
    update: { value },
  })
}

describe('Worldpac in TorqVoice', () => {
  it('imports a single copy under concurrent requests, preserves markup and tax, keeps receipts separate', async () => {
    const work = await newWork()
    const s = await start('work', work.id)
    expect(new URL(s.url).searchParams.get('vin')).toBe(vin)
    const replies = await Promise.all([s.send(), s.send()])
    expect(replies.map((r) => r.status)).toEqual([200, 200])
    expect(
      (await s.send({ ...s.quote, quotes: [{ ...s.quote.quotes[0], price: 1 }] })).status
    ).toBe(409)
    expect(
      (
        await s.send(
          {
            referenceID: s.quote.referenceID,
            order: { orderID: 'AB1', orderLines: [{ productID: 'P1', quantity: 2 }] },
          },
          s.webhooks.order
        )
      ).status
    ).toBe(200)
    expect((await catalog.recentSessions()).data).toContainEqual(
      expect.objectContaining({ remoteId: s.remoteId })
    )
    const review = (await catalog.reviewCatalog(s.remoteId)).data
    expect(review?.order?.orderID).toBe('AB1')
    expect(review?.availability[0].mismatch).toEqual({ supplied: 30, calculated: 24 })
    const hash = review?.hash ?? ''
    expect(hash).toHaveLength(64)
    const results = await Promise.all([apply(s.remoteId, hash), apply(s.remoteId, hash)])
    expect(results.filter((x) => x.success)).toHaveLength(1)
    expect((await catalog.reviewCatalog(s.remoteId)).data?.imported).toBe(true)
    const result = await db.serviceRecord.findUniqueOrThrow({ where: { id: work.id } })
    expect(result).toMatchObject({ subtotal: 34, discountAmount: 4, taxAmount: 3, totalAmount: 33 })
    const lines = await db.servicePart.findMany({
      where: { serviceRecordId: work.id },
      orderBy: { total: 'desc' },
    })
    expect(lines).toMatchObject([
      { markupPercent: 50, unitPrice: 15, total: 30, inventoryPartId: null },
      { markupPercent: 0, unitPrice: 2, total: 4 },
    ])
  })
  it('preserves existing quote order, excluded lines and the workshop fee base, including non-taxable parts', async () => {
    for (const [key, value] of [
      [K.SHOP_FEE_ENABLED, 'true'],
      [K.SHOP_FEE_MODE, 'percent'],
      [K.SHOP_FEE_PERCENT, '10'],
      [K.SHOP_FEE_BASE, 'laborParts'],
      [K.TAX_SELECTIVE, 'true'],
      [K.TAX_APPLIES_TO_PARTS, 'false'],
    ])
      await setting(key, value)
    const doc = await db.quote.create({
      data: { organizationId: a.org, userId: a.owner, title: 'Original quote', taxRate: 10 },
    })
    await db.quotePart.createMany({
      data: [
        { quoteId: doc.id, name: 'existing', sortOrder: 3, total: 16, unitPrice: 16 },
        {
          quoteId: doc.id,
          name: 'declined',
          excluded: true,
          sortOrder: 4,
          total: 100,
          unitPrice: 100,
        },
      ],
    })
    await db.quoteLabor.create({
      data: {
        quoteId: doc.id,
        description: 'Supplies',
        pricingType: 'shopFee',
        hours: 1,
        rate: 1.6,
        total: 1.6,
      },
    })
    const s = await start('quote', doc.id)
    await s.send()
    const hash = (await catalog.reviewCatalog(s.remoteId)).data?.hash ?? ''
    expect(await apply(s.remoteId, hash)).toMatchObject({ success: true, data: { count: 2 } })
    const parts = await db.quotePart.findMany({
      where: { quoteId: doc.id },
      orderBy: { sortOrder: 'asc' },
    })
    expect(parts).toMatchObject([
      { name: 'existing' },
      { excluded: true },
      { sortOrder: 5, taxable: false },
      { sortOrder: 6, taxable: false },
    ])
    expect(await db.quote.findUnique({ where: { id: doc.id } })).toMatchObject({
      subtotal: 55,
      taxAmount: 2.1,
      totalAmount: 57.1,
    })
  })
  it('rolls back the claim after an edit, rejects an altered hash, and cannot modify a closed job', async () => {
    const work = await newWork()
    const s = await start('work', work.id)
    await s.send()
    const hash = (await catalog.reviewCatalog(s.remoteId)).data?.hash ?? ''
    expect((await apply(s.remoteId, '0'.repeat(64))).success).toBe(false)
    await db.serviceRecord.update({
      where: { id: work.id },
      data: { title: 'revised', updatedAt: new Date(Date.now() + 1000) },
    })
    expect((await apply(s.remoteId, hash)).success).toBe(false)
    expect((await catalog.reviewCatalog(s.remoteId)).data?.imported).toBe(false)
    await db.serviceRecord.update({ where: { id: work.id }, data: { status: 'completed' } })
    expect((await catalog.startCatalog({ kind: 'work', id: work.id })).success).toBe(false)
    expect(await db.servicePart.count({ where: { serviceRecordId: work.id } })).toBe(0)
  })
  it('enforces the workshop invoice lock and rejects sent estimates', async () => {
    await setting(K.INVOICE_LOCK_ENABLED, 'true')
    await setting(K.INVOICE_LOCK_TRIGGER, 'sent')
    const work = await newWork()
    await db.serviceRecord.update({ where: { id: work.id }, data: { sentAt: new Date() } })
    expect((await catalog.startCatalog({ kind: 'work', id: work.id })).success).toBe(false)
    const doc = await db.quote.create({
      data: { organizationId: a.org, userId: a.owner, title: 'Approved', status: 'accepted' },
    })
    expect((await catalog.startCatalog({ kind: 'quote', id: doc.id })).success).toBe(false)
  })
  it('keeps the original Shopmonkey provenance and refuses USD costs on a foreign currency job', async () => {
    const job = await newWork()
    const original = await db.sourceRecord.create({
      data: {
        organizationId: a.org,
        connectionId: 'historic',
        source: 'shopmonkey',
        table: 'order',
        remoteId: 'SM123',
        payload: { number: 123 },
        payloadHash: 'test',
        localEntity: 'ServiceRecord',
        localId: job.id,
      },
    })
    const s = await start('work', job.id)
    await s.send()
    const hash = (await catalog.reviewCatalog(s.remoteId)).data?.hash ?? ''
    await setting(K.CURRENCY_CODE, 'EUR')
    expect((await apply(s.remoteId, hash)).success).toBe(false)
    expect((await catalog.reviewCatalog(s.remoteId)).data?.imported).toBe(false)
    await setting(K.CURRENCY_CODE, 'USD')
    expect((await apply(s.remoteId, hash)).success).toBe(true)
    expect(
      await db.sourceRecord.findMany({
        where: { organizationId: a.org, localEntity: 'ServiceRecord', localId: job.id },
      })
    ).toEqual([original])
  })
  it('refuses a foreign workshop, insufficient permissions, forged callbacks and old credentials', async () => {
    const foreign = await db.serviceRecord.create({
      data: { organizationId: b.org, title: 'Foreign', status: 'pending' },
    })
    expect((await catalog.startCatalog({ kind: 'work', id: foreign.id })).success).toBe(false)
    who.role = 'member'
    try {
      expect((await catalog.documents('')).forbidden).toBe(true)
    } finally {
      who.role = 'owner'
    }
    const s = await start('work', (await newWork()).id)
    const wrong = new URL(s.webhooks.quote)
    wrong.searchParams.set('key', 'f'.repeat(64))
    expect((await s.send(s.quote, wrong.href)).status).toBe(403)
    await db.integrationConnection.update({
      where: { id: conn },
      data: { credentials: sealCredentials({ ...credentials, apiToken: 'changed' }) },
    })
    expect((await s.send()).status).toBe(403)
    await db.integrationConnection.delete({ where: { id: conn } })
    expect((await catalog.reviewCatalog(s.remoteId)).success).toBe(false)
  })
})
