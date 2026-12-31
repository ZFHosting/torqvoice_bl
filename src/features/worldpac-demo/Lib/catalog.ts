import { createReadStream } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import { DEMO_PART_PREFIX, DEMO_TAG } from '@/integrations/worldpac/demo'
import { dataRoot } from '@/lib/upload-root'

const money = z.number().min(0).max(1_000_000).multipleOf(0.01)
// The marks are required here too, so an edited file cannot offer a part that looks real.
const demoPart = z.object({
  vin: z.string(),
  productID: z.string().max(256).startsWith(DEMO_PART_PREFIX),
  brandID: z.string().min(1).max(256),
  productDesc: z.string().max(256).startsWith(DEMO_TAG),
  price: money,
  listPrice: money,
  corePrice: money,
  quantityAvail: z.number().int().min(0),
  quantityReq: z.number().int().min(1).max(1000),
  category: z.string(),
})
export type DemoPart = z.infer<typeof demoPart>

/** On the staging volume, which every install already keeps between upgrades and never serves. */
export const catalogFile = () =>
  process.env.WORLDPAC_DEMO_FILE ||
  path.join(dataRoot(), 'shopmonkey-staging', 'worldpac-demo', 'worldpac-demo.jsonl')

/** The parts generated for one VIN, or null when no catalog has been generated yet. */
export async function partsForVin(vin: string): Promise<DemoPart[] | null> {
  const wanted = vin.trim().toUpperCase()
  const parts: DemoPart[] = []
  try {
    const lines = createInterface({ input: createReadStream(catalogFile()), crlfDelay: Infinity })
    for await (const line of lines) {
      if (!wanted || !line.includes(wanted)) continue
      const part = demoPart.safeParse(JSON.parse(line))
      if (part.success && part.data.vin === wanted) parts.push(part.data)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error('Demo catalog unreadable')
  }
  return parts
}
