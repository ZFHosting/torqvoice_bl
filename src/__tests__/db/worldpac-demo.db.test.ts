// Demo mode end to end on PostgreSQL: the generated file, the real webhook handler, review, import and
// clean-up. Only the Next request context stands in. Any outbound request fails the test. SYNTHETIC data.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { SETTING_KEYS as K } from '@/features/settings/Schema/settingsSchema'
import { sealCredentials } from '@/features/integrations/Lib/vault'
import { buildCatalog } from '../../../scripts/worldpac-demo/generate.mjs'
import { guardTestDatabase, newShop, removeCreated, type Shop } from './publicApiHarness'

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
let demo: typeof import('@/features/worldpac-demo/Actions/demoCatalog')
let cleanup: typeof import('@/features/worldpac-demo/Actions/demoCleanup')
let apply: typeof import('@/features/worldpac/Actions/importParts')['importParts']
let a: Shop
let b: Shop
let folder: string
let vehicleId: string
const outbound = vi.fn(async () => {
  throw new Error('Unexpected outbound request')
})
const mini = { year: 2012, make: 'Mini', model: 'Cooper', engineSize: '1.6L L4' }
const ford = { year: 2015, make: 'Ford', model: 'Mustang', engineSize: '5.0L V8' }
const vins = { mini: 'TESTV1N0000000001', ford: 'TESTV1N0000000002' }

beforeAll(async () => {
  if (!url) throw new Error('E2E_DATABASE_URL is required')
  folder = await mkdtemp(path.join(tmpdir(), 'worldpac-demo-'))
  vi.stubEnv('INTEGRATIONS_ENCRYPTION_KEY', 'a'.repeat(64))
  vi.stubEnv('WORLDPAC_DEMO_FILE', path.join(folder, 'worldpac-demo.jsonl'))
  await writeFile(
    path.join(folder, 'worldpac-demo.jsonl'),
    buildCatalog([
      { ...mini, vin: vins.mini },
      { ...ford, vin: vins.ford },
    ]).lines.join('\n')
  )
  ;({ db } = await import('@/lib/db'))
  catalog = await import('@/features/worldpac/Actions/catalog')
  demo = await import('@/features/worldpac-demo/Actions/demoCatalog')
  cleanup = await import('@/features/worldpac-demo/Actions/demoCleanup')
  ;({ importParts: apply } = await import('@/features/worldpac/Actions/importParts'))
  a = await newShop('DemoA')
  b = await newShop('DemoB')
  await db.webhook.deleteMany({ where: { organizationId: { in: [a.org, b.org] } } })
  vehicleId = (
    await db.vehicle.create({
      data: { ...mini, vin: vins.mini.toLowerCase(), organizationId: a.org, userId: a.owner },
    })
  ).id
  vi.stubGlobal('fetch', outbound)
})
beforeEach(() => {
  Object.assign(who, { userId: a.owner, organizationId: a.org, role: 'owner' })
  vi.stubEnv('WORLDPAC_DEMO_MODE', 'true')
  outbound.mockClear()
})
afterAll(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  if (db) await removeCreated()
  if (folder) await rm(folder, { recursive: true, force: true })
})

const newWork = (over: object = {}) =>
  db.serviceRecord.create({
    data: {
      organizationId: a.org,
      vehicleId,
      title: 'Disposable',
      status: 'pending',
      taxRate: 10,
      ...over,
    },
  })
const newQuote = (over: object = {}) =>
  db.quote.create({
    data: {
      organizationId: a.org,
      userId: a.owner,
      vehicleId,
      title: 'Disposable',
      taxRate: 10,
      ...over,
    },
  })
async function start(kind: 'work' | 'quote', id: string) {
  const r = await catalog.startCatalog({ kind, id })
  if (!r.data) throw new Error(r.error)
  const shown = (await demo.demoCatalog(r.data.remoteId)).data
  if (!shown) throw new Error('no catalog')
  const stocked = shown.parts.filter((p) => p.quantityAvail > 0)
  const withCore = stocked.find((p) => p.corePrice > 0) ?? stocked[0]
  const plain = stocked.find((p) => p.corePrice === 0) ?? stocked[0]
  return { ...r.data, shown, withCore, plain }
}
const cents = (n: number) => Math.round(n * 100) / 100

describe('Worldpac demo mode', () => {
  it('opens with no connection and offers only the parts of the vehicle on the document', async () => {
    expect(await db.integrationConnection.count({ where: { organizationId: a.org } })).toBe(0)
    const s = await start('work', (await newWork()).id)
    expect(s.url).toBe('')
    expect(s.shown).toMatchObject({ generated: true, markup: 40, vehicle: '2012 Mini Cooper' })
    const { partsFor } = await import('../../../scripts/worldpac-demo/generate.mjs')
    expect(s.shown.parts.map((p) => p.productID)).toEqual(partsFor(mini).map((p) => p.productID))
    expect(s.shown.parts[0].sellPrice).toBe(cents(s.shown.parts[0].price * 1.4))
  })

  it('imports a reviewed export into a work order once, with cores, markup and tax, then removes it', async () => {
    const work = await newWork()
    await db.servicePart.create({
      data: { serviceRecordId: work.id, name: 'Real part', unitPrice: 20, total: 20 },
    })
    const s = await start('work', work.id)
    const pick = [
      { productID: s.withCore.productID, quantity: 1 },
      { productID: s.plain.productID, quantity: 3 },
    ]
    expect(await demo.exportDemoParts(s.remoteId, pick)).toMatchObject({ success: true })
    // Exporting alone changes nothing on the document.
    expect(await db.servicePart.count({ where: { serviceRecordId: work.id } })).toBe(1)
    expect((await demo.exportDemoParts(s.remoteId, [{ ...pick[1], quantity: 4 }])).error).toBe(
      'Already exported'
    )
    const review = (await catalog.reviewCatalog(s.remoteId)).data
    expect(review?.availability.every((p) => p.mismatch === null)).toBe(true)
    const hash = review?.hash ?? ''
    const results = await Promise.all([apply(s.remoteId, hash), apply(s.remoteId, hash)])
    expect(results.filter((r) => r.success)).toHaveLength(1)

    const lines = await db.servicePart.findMany({
      where: { serviceRecordId: work.id, name: { contains: '[Demo]' } },
    })
    expect(lines).toHaveLength(3)
    expect(lines.every((l) => l.partNumber?.startsWith('DEMO-') && !l.inventoryPartId)).toBe(true)
    const subtotal = cents(20 + s.withCore.sellPrice + s.withCore.corePrice + 3 * s.plain.sellPrice)
    const after = await db.serviceRecord.findUniqueOrThrow({ where: { id: work.id } })
    expect(after.subtotal).toBeCloseTo(subtotal, 2)
    expect(after.totalAmount).toBeCloseTo(subtotal * 1.1, 1)

    expect((await cleanup.demoDocuments()).data).toContainEqual(
      expect.objectContaining({ kind: 'work', id: work.id, count: 3, open: true })
    )
    expect(await cleanup.removeDemoParts({ kind: 'work', id: work.id })).toMatchObject({
      success: true,
      data: { count: 3 },
    })
    expect(await db.servicePart.findMany({ where: { serviceRecordId: work.id } })).toMatchObject([
      { name: 'Real part' },
    ])
    expect(await db.serviceRecord.findUnique({ where: { id: work.id } })).toMatchObject({
      subtotal: 20,
      totalAmount: 22,
    })
    expect(await db.sourceRecord.count({ where: { localId: work.id } })).toBe(0)
  })

  it('imports into a draft quote and follows the workshop markup', async () => {
    const identity = { key: K.PARTS_DEFAULT_MARKUP_PERCENT, organizationId: a.org }
    await db.appSetting.create({ data: { ...identity, userId: a.owner, value: '25' } })
    try {
      const quote = await newQuote()
      const s = await start('quote', quote.id)
      expect(s.shown.markup).toBe(25)
      await demo.exportDemoParts(s.remoteId, [{ productID: s.plain.productID, quantity: 2 }])
      const hash = (await catalog.reviewCatalog(s.remoteId)).data?.hash ?? ''
      expect((await apply(s.remoteId, hash)).success).toBe(true)
      const sell = cents(s.plain.price * 1.25)
      expect(await db.quotePart.findMany({ where: { quoteId: quote.id } })).toMatchObject([
        { unitPrice: sell, quantity: 2, markupPercent: 25 },
      ])
      expect((await db.quote.findUniqueOrThrow({ where: { id: quote.id } })).subtotal).toBeCloseTo(
        sell * 2,
        2
      )
      // Once sent it is no longer ours to change, and says so.
      await db.quote.update({ where: { id: quote.id }, data: { status: 'sent' } })
      expect((await cleanup.demoDocuments()).data).toContainEqual(
        expect.objectContaining({ id: quote.id, open: false })
      )
      expect((await cleanup.removeDemoParts({ kind: 'quote', id: quote.id })).success).toBe(false)
      expect(await db.quotePart.count({ where: { quoteId: quote.id } })).toBe(1)
    } finally {
      await db.appSetting.delete({ where: { organizationId_key: identity } })
    }
  })

  it('refuses parts of another vehicle, out of stock parts, repeated parts and bad quantities', async () => {
    const s = await start('work', (await newWork()).id)
    const { partsFor } = await import('../../../scripts/worldpac-demo/generate.mjs')
    const other = partsFor(ford).find((p) => p.quantityAvail > 0)
    const out = s.shown.parts.find((p) => p.quantityAvail === 0)
    const productID = s.plain.productID
    for (const bad of [
      [{ productID: other?.productID ?? '', quantity: 1 }],
      [{ productID: out?.productID ?? '', quantity: 1 }],
      [
        { productID, quantity: 1 },
        { productID, quantity: 2 },
      ],
      [{ productID, quantity: 0 }],
      [{ productID, quantity: 1.5 }],
      [],
    ])
      expect((await demo.exportDemoParts(s.remoteId, bad)).success).toBe(false)
    expect((await catalog.reviewCatalog(s.remoteId)).data?.lines).toEqual([])
  })

  it('keeps closed work, sent quotes, other workshops, other users and members without access out', async () => {
    const closed = await newWork({ status: 'completed' })
    expect((await catalog.startCatalog({ kind: 'work', id: closed.id })).success).toBe(false)
    const paid = await newWork({ manuallyPaid: true })
    expect((await catalog.startCatalog({ kind: 'work', id: paid.id })).success).toBe(false)
    const mailed = await newWork({ sentAt: new Date() })
    expect((await catalog.startCatalog({ kind: 'work', id: mailed.id })).success).toBe(false)
    // Paid through recorded payments, with the invoice lock off as it is by default.
    const pay = (id: string) =>
      db.payment.create({ data: { serviceRecordId: id, amount: 5, method: 'cash' } })
    const deposit = await newWork()
    await pay(deposit.id)
    expect((await catalog.startCatalog({ kind: 'work', id: deposit.id })).success).toBe(false)
    const listed = (await catalog.documents('')).data?.map((d) => d.id)
    expect(listed).not.toContain(deposit.id)
    expect(listed).not.toContain(mailed.id)
    // Paid between the export and the import.
    const late = await newWork()
    const l = await start('work', late.id)
    await demo.exportDemoParts(l.remoteId, [{ productID: l.plain.productID, quantity: 1 }])
    await pay(late.id)
    const lateHash = (await catalog.reviewCatalog(l.remoteId)).data?.hash ?? ''
    expect((await apply(l.remoteId, lateHash)).success).toBe(false)
    expect(await db.servicePart.count({ where: { serviceRecordId: late.id } })).toBe(0)
    const sent = await newQuote({ status: 'sent' })
    expect((await catalog.startCatalog({ kind: 'quote', id: sent.id })).success).toBe(false)

    const work = await newWork()
    const s = await start('work', work.id)
    const pick = [{ productID: s.plain.productID, quantity: 1 }]
    who.role = 'member'
    expect((await demo.demoCatalog(s.remoteId)).forbidden).toBe(true)
    expect((await demo.exportDemoParts(s.remoteId, pick)).forbidden).toBe(true)
    expect((await cleanup.removeDemoParts({ kind: 'work', id: work.id })).forbidden).toBe(true)
    Object.assign(who, { role: 'owner', userId: b.owner })
    expect((await demo.demoCatalog(s.remoteId)).success).toBe(false)
    who.organizationId = b.org
    expect((await demo.demoCatalog(s.remoteId)).success).toBe(false)
    expect((await demo.exportDemoParts(s.remoteId, pick)).success).toBe(false)
    expect((await cleanup.removeDemoParts({ kind: 'work', id: work.id })).success).toBe(false)
    expect((await cleanup.demoDocuments()).data).toEqual([])
  })

  it('refuses an expired session', async () => {
    const s = await start('work', (await newWork()).id)
    await db.sourceRecord.updateMany({
      where: { remoteId: s.remoteId, table: 'session' },
      data: { createdAt: new Date(Date.now() - 13 * 60 * 60 * 1000) },
    })
    expect((await demo.demoCatalog(s.remoteId)).error).toBe('Expired')
  })

  it('leaves a stored connection alone, and turning it off brings the real one back', async () => {
    const stored = await db.integrationConnection.create({
      data: {
        organizationId: a.org,
        connectorId: 'worldpac',
        createdById: a.owner,
        credentials: sealCredentials({
          apiKey: 'k',
          accountNo: '1',
          apiToken: 't',
          username: 'u',
        }),
        settings: { markup: 10, production: true },
        status: 'active',
      },
    })
    const work = await newWork()
    const s = await start('work', work.id)
    await demo.exportDemoParts(s.remoteId, [{ productID: s.plain.productID, quantity: 1 }])
    const hash = (await catalog.reviewCatalog(s.remoteId)).data?.hash ?? ''
    expect(outbound).not.toHaveBeenCalled()

    vi.stubEnv('WORLDPAC_DEMO_MODE', 'false')
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://workshop.example')
    // Nothing of the demo works any more, its unfinished import included.
    expect((await demo.demoCatalog(s.remoteId)).success).toBe(false)
    expect((await cleanup.demoDocuments()).success).toBe(false)
    expect((await apply(s.remoteId, hash)).success).toBe(false)
    expect(await db.servicePart.count({ where: { serviceRecordId: work.id } })).toBe(0)
    // A launch goes to Worldpac again (and fails here, where nothing may leave).
    expect((await catalog.startCatalog({ kind: 'work', id: work.id })).error).toBe(
      'Worldpac session failed'
    )
    expect(outbound).toHaveBeenCalledTimes(1)
    expect(await db.integrationConnection.findUnique({ where: { id: stored.id } })).toEqual(stored)
    await db.integrationConnection.delete({ where: { id: stored.id } })
    expect((await catalog.startCatalog({ kind: 'work', id: work.id })).error).toBe('Disconnected')
  })
})
