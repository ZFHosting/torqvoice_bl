import { randomUUID } from 'node:crypto'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest'
import { created, guardTestDatabase, newShop, removeCreated, type Shop } from './publicApiHarness'
import type { Policy, Order } from '@/features/parts-orders/Lib/model'
import { sealCredentials } from '@/features/integrations/Lib/vault'

const who = vi.hoisted(() => ({ userId: '', organizationId: '' }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}))
vi.mock('@/lib/cached-session', () => ({
  getCachedSession: async () => ({ user: { id: who.userId }, session: {} }),
  getCachedMembership: async () => ({
    organizationId: who.organizationId,
    role: 'owner',
    roleId: null,
    customRole: null,
  }),
}))
const url = guardTestDatabase()
let db: typeof import('@/lib/db')['db']
let actions: typeof import('@/features/parts-orders/Actions/orders')
let catalog: typeof import('@/features/worldpac/Actions/catalog')
let a: Shop, b: Shop, dir: string, vehicleId: string, tech: string, buyer: string, supply: string
let policy: Policy
const vin = 'TESTVIN0000000001'
const part = {
  brandID: 'Brand',
  productID: 'DEMO-P1',
  productDesc: '[Demo] Rotor',
  price: 100,
  listPrice: 150,
  corePrice: 5,
  quantityAvail: 4,
  quantityReq: 1,
  category: 'Brake',
  vin,
}
const network = vi.fn(async () => {
  throw new Error('No external traffic expected')
})
function act(userId: string, shop = a) {
  Object.assign(who, { userId, organizationId: shop.org })
}
async function member(name: string, permissions: { subject: string; action: string }[] = []) {
  const role = await db.role.create({
    data: { organizationId: a.org, name, permissions: { create: permissions } },
  })
  const { id } = await db.user.create({ data: { name, email: randomUUID() + '@example.test' } })
  created.users.push(id)
  await db.organizationMember.create({
    data: { organizationId: a.org, userId: id, roleId: role.id },
  })
  return { id, role: 'role:' + role.id }
}
beforeAll(async () => {
  if (!url) throw new Error('E2E_DATABASE_URL is required')
  dir = await mkdtemp(join(tmpdir(), 'parts-test-'))
  const path = join(dir, 'catalog.jsonl')
  await writeFile(path, JSON.stringify(part) + '\n')
  vi.stubEnv('WORLDPAC_DEMO_FILE', path)
  vi.stubEnv('INTEGRATIONS_ENCRYPTION_KEY', 'a'.repeat(64))
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://shop.example')
  ;({ db } = await import('@/lib/db'))
  actions = await import('@/features/parts-orders/Actions/orders')
  catalog = await import('@/features/worldpac/Actions/catalog')
  a = await newShop('Buying')
  b = await newShop('Other')
  await db.webhook.deleteMany({ where: { organizationId: { in: [a.org, b.org] } } })
  const workRole = await member('Parts buyer')
  const suppliesRole = await member('Supplies buyer')
  buyer = workRole.id
  supply = suppliesRole.id
  tech = (
    await member('Tech', [
      { subject: 'services', action: 'read' },
      { subject: 'services', action: 'update' },
      { subject: 'vehicles', action: 'read' },
    ])
  ).id
  policy = {
    work: workRole.role,
    supplies: suppliesRole.role,
    basis: 'msrp',
    percent: 20,
    allowSelfApproval: false,
  }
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
})
beforeEach(async () => {
  vi.stubEnv('WORLDPAC_DEMO_MODE', 'true')
  vi.stubEnv('WORLDPAC_LIVE_ORDERS', 'false')
  vi.stubGlobal('fetch', network)
  act(a.owner)
  const saved = await actions.configureParts(policy)
  expect(saved.error).toBeUndefined()
  act(tech)
})
afterAll(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  if (dir) await rm(dir, { recursive: true, force: true })
  if (db) await removeCreated()
})
async function work() {
  return (
    await db.serviceRecord.create({
      data: {
        organizationId: a.org,
        vehicleId,
        title: 'Brake repair',
        status: 'pending',
        taxRate: 10,
        discountType: 'fixed',
        discountValue: 4,
      },
    })
  ).id
}
async function cart(workId: string | null) {
  const r = await actions.searchParts({ workId, term: '' })
  if (!r.data) throw new Error(r.error)
  expect(JSON.stringify(r.data)).not.toContain(vin)
  return {
    id: randomUUID(),
    workId,
    purpose: workId ? '' : 'Service bays',
    stamp: r.data.stamp,
    parts: [{ ...r.data.parts[0], quantity: 2 }],
  }
}
async function request(workId: string | null) {
  const r = await actions.requestParts(await cart(workId))
  if (!r.data) throw new Error(r.error)
  return r.data
}
const ticket = ({ id, revision }: Order) => ({ id, revision })
const approve = (o: Order) => actions.decideParts({ ...ticket(o), action: 'approve', note: '' })
describe('workshop purchasing', () => {
  it('bills once, records an independent approval and claims only one concurrent placement', async () => {
    const workId = await work()
    const c = await cart(workId)
    const r = await actions.requestParts(c)
    if (!r.data) throw new Error(r.error)
    const order = r.data
    expect((await actions.requestParts(c)).success).toBe(false)
    const saved = await db.serviceRecord.findUniqueOrThrow({
      where: { id: workId },
      include: { partItems: true },
    })
    expect(saved).toMatchObject({
      subtotal: 370,
      discountAmount: 4,
      taxAmount: 36.6,
      totalAmount: 402.6,
    })
    expect(saved.partItems).toHaveLength(2)
    expect(saved.partItems).toContainEqual(
      expect.objectContaining({
        name: expect.stringContaining('MSRP $150.00 · +20% on MSRP'),
        unitCost: 100,
        unitPrice: 180,
        quantity: 2,
      })
    )
    expect((await approve(order)).success).toBe(false)
    expect((await actions.configureParts(policy)).success).toBe(false)
    act(a.owner)
    expect((await approve(order)).success).toBe(false)
    expect((await catalog.startCatalog({ kind: 'work', id: workId })).success).toBe(false)
    act(supply)
    expect((await actions.partsDesk()).data?.orders).toHaveLength(0)
    expect((await approve(order)).success).toBe(false)
    act(buyer)
    expect((await actions.placeParts(ticket(order))).success).toBe(false)
    const approved = (await approve(order)).data
    if (!approved) throw new Error('Approval failed')
    expect((await approve(order)).success).toBe(false)
    act(tech)
    expect((await actions.placeParts(ticket(approved))).success).toBe(false)
    act(buyer)
    const attempts = await Promise.all([
      actions.placeParts(ticket(approved)),
      actions.placeParts(ticket(approved)),
    ])
    expect(attempts.filter((r) => r.success)).toHaveLength(1)
    expect(attempts.find((r) => r.success)?.data).toMatchObject({
      state: 'ordered',
      receipt: 'DEMO-' + order.id,
    })
    expect(network).not.toHaveBeenCalled()
  })
  it('retains rejected lines, requires a reason, and permits a technician to resubmit or resolve', async () => {
    const workId = await work()
    const order = await request(workId)
    act(buyer)
    const reject = { ...ticket(order), action: 'reject' as const, note: 'Check fitment' }
    expect((await actions.decideParts({ ...reject, note: '' })).success).toBe(false)
    expect((await actions.decideParts(reject)).data?.state).toBe('rejected')
    expect((await actions.decideParts({ ...reject, revision: 1, action: 'resolve' })).success).toBe(
      false
    )
    act(tech)
    expect(
      (await actions.decideParts({ ...reject, action: 'resubmit', revision: 1, note: 'Verified' }))
        .data?.state
    ).toBe('pending')
    act(buyer)
    await actions.decideParts({ ...reject, revision: 2 })
    act(tech)
    const resolved = await actions.decideParts({
      ...reject,
      action: 'resolve',
      revision: 3,
      note: 'Sourced locally',
    })
    expect(resolved.data?.state).toBe('resolved')
    expect(await db.servicePart.count({ where: { serviceRecordId: workId } })).toBe(2)
  })
  it('keeps supplies off invoices, uses a separate role and rechecks changed approval assignments', async () => {
    const before = await db.servicePart.count({
      where: { serviceRecord: { organizationId: a.org } },
    })
    const c = await cart(null)
    expect((await actions.requestParts({ ...c, purpose: ' ' })).success).toBe(false)
    const order = await request(null)
    expect(order.work).toBeNull()
    act(buyer)
    expect((await approve(order)).success).toBe(false)
    act(supply)
    expect((await approve(order)).success).toBe(true)
    act(a.owner)
    await actions.configureParts({ ...policy, supplies: 'owner' })
    expect((await actions.placeParts({ id: order.id, revision: 1 })).success).toBe(false)
    const self = await request(null)
    expect((await approve(self)).success).toBe(false)
    await actions.configureParts({ ...policy, supplies: 'owner', allowSelfApproval: true })
    expect((await approve(self)).success).toBe(true)
    expect((await actions.placeParts({ id: self.id, revision: 1 })).data?.state).toBe('ordered')
    expect(
      await db.servicePart.count({ where: { serviceRecord: { organizationId: a.org } } })
    ).toBe(before)
  })
  it('blocks cross-shop access, tampered costs, stock, stale carts, changed lines and issued work', async () => {
    const workId = await work()
    const c = await cart(workId)
    for (const bad of [{ price: 1 }, { listPrice: 2 }, { quantity: 9 }, { productID: 'OTHER' }]) {
      expect(
        (await actions.requestParts({ ...c, parts: [{ ...c.parts[0], ...bad }] })).success
      ).toBe(false)
    }
    await db.serviceRecord.update({ where: { id: workId }, data: { title: 'Changed' } })
    expect((await actions.requestParts(c)).success).toBe(false)
    expect(await db.servicePart.count({ where: { serviceRecordId: workId } })).toBe(0)
    const order = await request(workId)
    act(b.owner, b)
    expect((await actions.configureParts(policy)).success).toBe(false)
    await actions.configureParts({ ...policy, work: 'owner', supplies: 'admin' })
    expect((await actions.searchParts({ workId, term: '' })).success).toBe(false)
    expect((await approve(order)).success).toBe(false)
    expect((await actions.partsDesk()).data?.orders).toHaveLength(0)
    act(buyer)
    await db.servicePart.updateMany({ where: { serviceRecordId: workId }, data: { quantity: 5 } })
    expect((await approve(order)).success).toBe(false)
    await db.serviceRecord.update({ where: { id: workId }, data: { sentAt: new Date() } })
    act(tech)
    expect((await actions.searchParts({ workId, term: '' })).success).toBe(false)
  })

  it.each([
    'success',
    'cart drift',
    'timeout',
    'revoked',
    'live blocked',
  ])('uses the supplier API only after approval (%s)', async (scenario) => {
    vi.stubEnv('WORLDPAC_DEMO_MODE', 'false')
    const live = scenario === 'live blocked'
    const connection = await db.integrationConnection.create({
      data: {
        organizationId: a.org,
        connectorId: 'worldpac',
        status: 'active',
        createdById: a.owner,
        credentials: sealCredentials({
          apiKey: 'synthetic',
          accountNo: '123',
          apiToken: 'shop',
          username: 'buyer',
        }),
        settings: { production: live },
      },
    })
    const sent: string[] = []
    const item = { ...part, productID: 'TEST-ROTOR', productDesc: 'Rotor' }
    const status = { code: 200 }
    const roleId = policy.work.slice(5)
    const current = { userId_organizationId: { userId: buyer, organizationId: a.org } }
    const respond = async (endpoint: string, opts: RequestInit) => {
      const url = new URL(endpoint)
      const cmd = url.pathname.split('/').at(-1) ?? ''
      expect(url.origin).toBe('https://speeddial.worldpac.com')
      sent.push(cmd)
      const data = JSON.parse(String(opts.body))
      const { referenceID } = data
      if (cmd === 'create') {
        expect(data.country).toBe(live ? 'US' : 'US QA')
        return Response.json({
          status,
          punchout: { token: 'secret-test-token', expiration: Math.floor(Date.now() / 1000) + 600 },
        })
      }
      expect(url.searchParams.get('token')).toBe('secret-test-token')
      if (cmd === 'GetProductQuotes') return Response.json({ status, referenceID, quotes: [item] })
      const draft = cmd === 'CreateOrder'
      if (draft) {
        expect(data.quotes).toEqual([
          { productID: item.productID, brandID: item.brandID, quantity: 2 },
        ])
        if (scenario === 'revoked')
          await db.organizationMember.update({ where: current, data: { roleId: null } })
      } else {
        expect(cmd).toBe('SubmitOrder')
        expect(data.orderID).toBe('987654')
        if (scenario === 'timeout') throw new Error('Uncertain status')
      }
      const code = draft ? '0' : '3'
      return Response.json({
        status,
        referenceID,
        order: {
          orderID: '987654',
          status: code,
          orderLines: [
            { ...item, quantity: 2, status: code, price: scenario === 'cart drift' ? 101 : 100 },
          ],
        },
      })
    }
    vi.stubGlobal('fetch', respond)
    try {
      const workId = await work()
      const result = await actions.searchParts({ workId, term: 'rotor' })
      if (!result.data) throw new Error(result.error)
      const created = await actions.requestParts({
        workId,
        id: randomUUID(),
        purpose: '',
        stamp: result.data.stamp,
        parts: [{ ...result.data.parts[0], quantity: 2 }],
      })
      if (!created.data) throw new Error(created.error)
      expect(JSON.stringify(created)).not.toContain('secret-test-token')
      act(buyer)
      expect((await approve(created.data)).success).toBe(true)
      expect(sent).toEqual(['create', 'GetProductQuotes', 'create', 'GetProductQuotes'])
      const target = { id: created.data.id, revision: 1 }
      const receipt = await actions.placeParts(target)
      if (live) {
        expect(receipt.success).toBe(false)
        expect(sent).not.toContain('CreateOrder')
        return
      }
      if (scenario === 'success') {
        expect(receipt.data).toMatchObject({ state: 'ordered', receipt: '987654' })
      } else {
        expect(receipt.data?.state).toBe('review')
      }
      expect((await actions.placeParts(target)).success).toBe(false)
      expect(sent.filter((c) => c === 'CreateOrder')).toHaveLength(1)
      expect(sent.filter((c) => c === 'SubmitOrder')).toHaveLength(
        ['success', 'timeout'].includes(scenario) ? 1 : 0
      )
      if (scenario === 'timeout' && receipt.data) {
        expect(receipt.data.receipt).toBe('987654')
        const reconciled = await actions.decideParts({
          ...ticket(receipt.data),
          action: 'confirm',
          note: 'Verified with vendor',
          receipt: '987654',
        })
        expect(reconciled.data?.state).toBe('ordered')
        expect(sent.filter((c) => c === 'SubmitOrder')).toHaveLength(1)
      }
    } finally {
      await db.organizationMember.update({ where: current, data: { roleId } })
      await db.integrationConnection.delete({ where: { id: connection.id } })
    }
  })
  it('closes live browser checkout and cannot turn a demo approval into a real order', async () => {
    const order = await request(null)
    act(supply)
    await approve(order)
    act(a.owner)
    await db.integrationConnection.create({
      data: {
        organizationId: a.org,
        connectorId: 'worldpac',
        status: 'active',
        createdById: a.owner,
        credentials: sealCredentials({
          apiKey: 'test',
          accountNo: '123',
          apiToken: 'test',
          username: 'test',
        }),
        settings: { production: true },
      },
    })
    vi.stubEnv('WORLDPAC_DEMO_MODE', 'false')
    expect((await catalog.startCatalog({ kind: 'quote', id: 'test' })).success).toBe(false)
    act(supply)
    expect((await actions.placeParts({ id: order.id, revision: 1 })).success).toBe(false)
    expect(network).not.toHaveBeenCalled()
  })
})
