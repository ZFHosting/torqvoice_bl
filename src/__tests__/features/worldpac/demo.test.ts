// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { partsForVin } from '@/features/worldpac-demo/Lib/catalog'
import { demoSecret, worldpacDemo } from '@/integrations/worldpac/demo'
import { launch, parseExport, priceParts } from '@/integrations/worldpac/protocol'
import { buildCatalog, partsFor } from '../../../../scripts/worldpac-demo/generate.mjs'

const mini = {
  vin: 'TESTV1N0000000001',
  year: 2012,
  make: 'Mini',
  model: 'Cooper S',
  engineSize: '1.6L L4 (N18B16A) Turbocharged GAS FI',
  fuelType: null,
}
const v8 = {
  ...mini,
  vin: 'TESTV1N0000000002',
  make: 'Ford',
  model: 'Mustang',
  engineSize: '5.0L V8',
}
const electric = { ...mini, vin: 'TESTV1N0000000003', make: 'Tesla', model: '3', engineSize: null }
const old = { ...mini, vin: 'TESTV1N0000000004', year: 1988, make: 'BMW', model: '325i' }

type Part = ReturnType<typeof partsFor>[number]
const described = (parts: Part[], text: string) => parts.filter((p) => p.productDesc.includes(text))

let folder: string
beforeEach(async () => {
  folder = await mkdtemp(path.join(tmpdir(), 'worldpac-demo-'))
  vi.stubEnv('WORLDPAC_DEMO_FILE', path.join(folder, 'worldpac-demo.jsonl'))
})
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await rm(folder, { recursive: true, force: true })
})

describe('the generated catalog', () => {
  it.each([mini, v8, electric, old])('gives $make $model 20 to 30 marked parts', (vehicle) => {
    const parts = partsFor(vehicle)
    expect(parts.length).toBeGreaterThanOrEqual(20)
    expect(parts.length).toBeLessThanOrEqual(30)
    expect(new Set(parts.map((p) => p.productID)).size).toBe(parts.length)
    // Several brands compete for one part.
    expect(new Set(parts.map((p) => p.productDesc)).size).toBeLessThan(parts.length)
    expect(parts.filter((p) => p.quantityAvail === 0)).toHaveLength(2)
    expect(parts.filter((p) => p.quantityAvail > 0 && p.quantityAvail < 3)).toHaveLength(3)
    expect(parts.some((p) => p.corePrice > 0)).toBe(true)
    for (const p of parts) {
      expect(p.productID).toMatch(/^DEMO-/)
      expect(p.productDesc).toMatch(/^\[Demo\] /)
      expect(p.listPrice).toBeGreaterThan(p.price)
      expect(() => priceParts({ referenceID: 'r', quotes: [p] }, 40)).not.toThrow()
    }
    expect(partsFor({ ...vehicle })).toEqual(parts)
  })

  it('follows the engine', () => {
    expect(described(partsFor(mini), 'Spark Plug')[0].quantityReq).toBe(4)
    expect(described(partsFor(v8), 'Spark Plug')[0].quantityReq).toBe(8)
    for (const part of ['Spark Plug', 'Oil Filter', 'Alternator', 'Fuel Pump'])
      expect(described(partsFor(electric), part)).toEqual([])
    expect(described(partsFor(old), 'Cabin')).toEqual([])
  })

  it('keeps one entry per valid VIN and takes the newest record', () => {
    const { lines, vins } = buildCatalog([
      { ...v8, vin: ' testv1n0000000001 ' },
      mini,
      { ...mini, vin: 'SHORT' },
      { ...mini, vin: 'TESTVIN0000000001' }, // I is not a VIN character
      { ...mini, vin: null },
      electric,
    ])
    expect(vins).toBe(2)
    const parts = lines.map((l: string) => JSON.parse(l))
    expect(new Set(parts.map((p) => p.vin))).toEqual(new Set([mini.vin, electric.vin]))
    expect(described(parts, 'Spark Plug')[0].quantityReq).toBe(8)
  })
})

describe('reading the file', () => {
  it('returns one VIN only, in any case, and tells a missing file from a missing VIN', async () => {
    expect(await partsForVin(mini.vin)).toBeNull()
    await writeFile(process.env.WORLDPAC_DEMO_FILE ?? '', buildCatalog([mini, v8]).lines.join('\n'))
    const parts = await partsForVin(mini.vin.toLowerCase())
    expect(parts).toHaveLength(partsFor(mini).length)
    expect(parts?.every((p) => p.vin === mini.vin)).toBe(true)
    expect(await partsForVin(electric.vin)).toEqual([])
    expect(await partsForVin('')).toEqual([])
  })

  it('leaves out a part that is not marked as a demo part', async () => {
    const [part] = buildCatalog([mini]).lines.map((l: string) => JSON.parse(l))
    const rows = [part, { ...part, productDesc: 'Rotor' }, { ...part, productID: 'REAL-1' }]
    await writeFile(
      process.env.WORLDPAC_DEMO_FILE ?? '',
      rows.map((r) => JSON.stringify(r)).join('\n')
    )
    expect(await partsForVin(mini.vin)).toEqual([part])
  })
})

describe('the switch', () => {
  const real = { apiKey: 'k', apiToken: 't', accountNo: '1', username: 'u' }
  const open = () => launch(real, false, 'https://shop.example', 'org', 'ref', 'secret')

  it('makes no request to Worldpac while it is on', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    vi.stubEnv('WORLDPAC_DEMO_MODE', 'true')
    await expect(open()).rejects.toThrow('Demo mode')
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    undefined,
    '',
    'false',
    'TRUE',
    '1',
  ])('is off for %s, and Worldpac is called as before', async (value) => {
    vi.stubEnv('WORLDPAC_DEMO_MODE', value)
    expect(worldpacDemo()).toBe(false)
    const fetch = vi.fn(async () =>
      Response.json({ status: { code: 200 }, punchout: { token: 'abc' } })
    )
    vi.stubGlobal('fetch', fetch)
    expect((await open()).url).toContain('https://speeddial.worldpac.com/')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('marks a demo core and leaves a real one alone', () => {
    const line = { productID: 'P1', brandID: 'Bosch', price: 10, corePrice: 5, quantityReq: 1 }
    const names = (productDesc: string) =>
      priceParts({ referenceID: 'r', quotes: [{ ...line, productDesc }] }, 0).map((p) => p.name)
    expect(names('[Demo] Alternator')).toEqual(['Bosch [Demo] Alternator', '[Demo] Core – P1'])
    expect(names('Alternator')).toEqual(['Bosch Alternator', 'Core – P1'])
    expect(() => parseExport('quote', { referenceID: 'x', quotes: [] }, 'x')).toThrow()
  })

  it('derives a different key for every session and needs a server secret', () => {
    vi.stubEnv('INTEGRATIONS_ENCRYPTION_KEY', 'a'.repeat(64))
    expect(demoSecret('one')).toMatch(/^[0-9a-f]{64}$/)
    expect(demoSecret('one')).not.toBe(demoSecret('two'))
    vi.stubEnv('INTEGRATIONS_ENCRYPTION_KEY', '')
    vi.stubEnv('BETTER_AUTH_SECRET', '')
    expect(() => demoSecret('one')).toThrow()
  })
})
