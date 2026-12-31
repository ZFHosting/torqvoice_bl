// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { costMismatch, launch, priceParts, parseExport } from '@/integrations/worldpac/protocol'

const part = {
  productID: 'P1',
  brandID: 'ABC',
  productDesc: 'Rotor',
  quantityReq: 2,
  price: 9.99,
  corePrice: 2.5,
}
const payload = { referenceID: 'r1', quotes: [part] }
it('flags a supplier subtotal mismatch without changing unit pricing', () => {
  const line = { ...part, quantityReq: 1, corePrice: 0, price: 6.06, subtotal: 12.12 }
  expect(costMismatch(line)).toEqual({ supplied: 12.12, calculated: 6.06 })
  expect(priceParts({ ...payload, quotes: [line] }, 0)[0].total).toBe(6.06)
})
it('accepts a missing subtotal and totals with or without separate cores', () => {
  expect(costMismatch(part)).toBeNull()
  expect(costMismatch({ ...part, subtotal: 19.98 })).toBeNull()
  expect(costMismatch({ ...part, subtotal: 24.98 })).toBeNull()
})
const creds = { username: 'test', apiKey: 'vendor-key', apiToken: 'shop-token', accountNo: '123' }
afterEach(() => {
  vi.unstubAllGlobals()
})

it('marks up per unit, rounds half cents and passes the core through separately', () => {
  expect(priceParts(payload, 50)).toMatchObject([
    { unitCost: 9.99, unitPrice: 14.99, total: 29.98 },
    { unitPrice: 2.5, total: 5, markupPercent: 0 },
  ])
})
it.each([
  { price: -2 },
  { price: 1.123 },
  { quantityReq: 0 },
  { quantityReq: 1.5 },
  { price: '1' },
])('rejects invalid pricing or quantities %j', (bad) => {
  expect(() => parseExport('quote', { ...payload, quotes: [{ ...part, ...bad }] }, 'r1')).toThrow()
})
it('rejects wrong references and order payloads on the quote endpoint', () => {
  expect(() => parseExport('quote', payload, 'r2')).toThrow()
  expect(() =>
    parseExport('quote', { referenceID: 'r1', order: { orderID: 'order-1', orderLines: [] } }, 'r1')
  ).toThrow()
})
it('launches a QA catalog only on the Worldpac host without exposing credentials', async () => {
  const send = vi.fn(async (_url: string, _opts: RequestInit) =>
    Response.json({
      status: { code: 200 },
      punchout: { url: 'https://invalid.example', token: 'tmp+token' },
    })
  )
  vi.stubGlobal('fetch', send)
  const url = new URL(
    (await launch(creds, false, 'https://shop.example', 'org', 'r1', 'secret', 'VIN123')).url
  )
  expect(url.origin).toBe('https://speeddial.worldpac.com')
  expect(url.searchParams.get('vin')).toBe('VIN123')
  expect(url.searchParams.get('token')).toBe('tmp+token')
  expect(url.href).not.toMatch(/vendor-key|shop-token|secret/)
  expect(send).toHaveBeenCalledTimes(1)
  expect(JSON.parse(String(send.mock.calls[0][1].body))).toMatchObject({
    country: 'US QA',
    referenceID: 'r1',
    webhooks: {
      quote: expect.stringContaining('kind=quote'),
      order: expect.stringContaining('kind=order'),
    },
  })
})
it('rejects HTTP callback origins before sending credentials', async () => {
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  await expect(launch(creds, true, 'http://shop.example', 'org', 'r1', 'key')).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
})

it.each([
  401, 429, 503,
])('fails closed on HTTP %i without a credential-bearing error or a retry', async (status) => {
  const send = vi.fn(async () => new Response('secret', { status }))
  vi.stubGlobal('fetch', send)
  await expect(launch(creds, false, 'https://shop.example', 'org', 'r1', 'secret')).rejects.toThrow(
    'Worldpac unavailable'
  )
  expect(send).toHaveBeenCalledOnce()
})
it('accepts only a successful, unexpired punchout even when the HTTP status is OK', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ status: { code: 401 }, punchout: { token: 'test' } }))
      .mockResolvedValueOnce(
        Response.json({ status: { code: 200 }, punchout: { token: 'test', expiration: 1 } })
      )
  )
  await expect(
    launch(creds, false, 'https://shop.example', 'org', 'r1', 'secret')
  ).rejects.toThrow()
  await expect(launch(creds, false, 'https://shop.example', 'org', 'r1', 'secret')).rejects.toThrow(
    'Expired session'
  )
})
it('uses US for an explicitly live connection and honors an earlier expiry', async () => {
  const exp = Math.floor(Date.now() / 1000) + 180
  const send = vi.fn(async (_url: string, _opts: RequestInit) =>
    Response.json({ status: { code: 200 }, punchout: { token: 'test', expiration: exp } })
  )
  vi.stubGlobal('fetch', send)
  const result = await launch(creds, true, 'https://shop.example', 'org', 'r1', 'secret')
  expect(result.expiresAt).toBe(exp * 1000)
  expect(JSON.parse(String(send.mock.calls[0][1].body)).country).toBe('US')
  expect(send.mock.calls[0][0]).toBe('https://speeddial.worldpac.com/punchout/v1/create')
})
