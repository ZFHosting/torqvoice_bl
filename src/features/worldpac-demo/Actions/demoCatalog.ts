'use server'
import { z } from 'zod'
import { POST as receive } from '@/app/api/webhooks/worldpac/route'
import { active, digest, getSession, requiredPermissions } from '@/features/worldpac/Lib/session'
import { demoSecret, worldpacDemo } from '@/integrations/worldpac/demo'
import { priceParts } from '@/integrations/worldpac/protocol'
import { db } from '@/lib/db'
import { withAuth } from '@/lib/with-auth'
import { partsForVin } from '../Lib/catalog'

const sessionKey = z.string().regex(/^[0-9a-f]{64}$/)
const selection = z
  .array(z.object({ productID: z.string().max(256), quantity: z.number().int().min(1).max(1000) }))
  .min(1)
  .max(100)

async function openSession(organizationId: string, userId: string, key: string) {
  if (!worldpacDemo()) throw new Error('Unavailable')
  const { row, production } = await active(organizationId)
  const session = await getSession(organizationId, row, sessionKey.parse(key))
  if (session.userId !== userId || session.production !== production) throw new Error('Unavailable')
  const where = { id: session.id, organizationId }
  const select = { vehicleId: true }
  const document =
    session.kind === 'quote'
      ? await db.quote.findFirst({ where, select })
      : await db.serviceRecord.findFirst({ where, select })
  const vehicle = document?.vehicleId
    ? await db.vehicle.findFirst({
        where: { id: document.vehicleId, organizationId },
        select: { vin: true, year: true, make: true, model: true },
      })
    : null
  return { session, vehicle, parts: vehicle?.vin ? await partsForVin(vehicle.vin) : [] }
}

export async function demoCatalog(key: string) {
  return withAuth(
    async ({ organizationId, userId }) => {
      const { session, vehicle, parts } = await openSession(organizationId, userId, key)
      return {
        vin: vehicle?.vin || null,
        vehicle: vehicle
          ? [vehicle.year || '', vehicle.make, vehicle.model].join(' ').trim()
          : null,
        generated: parts !== null,
        markup: session.markup,
        parts: (parts ?? []).map(({ vin: _vin, ...part }) => ({
          ...part,
          // The import's own pricing, so the catalog and the review cannot disagree.
          sellPrice: priceParts({ referenceID: session.ref, quotes: [part] }, session.markup)[0]
            .unitPrice,
        })),
      }
    },
    { requiredPermissions }
  )
}

/** Builds the callback Worldpac would send and hands it to the real webhook handler, in process. */
export async function exportDemoParts(key: string, input: z.infer<typeof selection>) {
  return withAuth(
    async ({ organizationId, userId }) => {
      const { session, parts } = await openSession(organizationId, userId, key)
      const wanted = selection.parse(input)
      if (new Set(wanted.map((w) => w.productID)).size !== wanted.length)
        throw new Error('Part unavailable')
      // Only ids and quantities come from the browser. Prices are read from the catalog again.
      const quotes = wanted.map(({ productID, quantity }) => {
        const part = parts?.find((p) => p.productID === productID)
        if (!part || part.quantityAvail < 1) throw new Error('Part unavailable')
        return {
          productID: part.productID,
          brandID: part.brandID,
          productDesc: part.productDesc,
          price: part.price,
          listPrice: part.listPrice,
          corePrice: part.corePrice,
          quantityReq: quantity,
          quantityAvail: part.quantityAvail,
          subtotal: (Math.round(part.price * 100) * quantity) / 100,
        }
      })
      const secret = demoSecret(session.ref)
      if (digest(secret) !== key) throw new Error('Expired')
      const callback = new URL('http://worldpac-demo.invalid/api/webhooks/worldpac')
      callback.search = new URLSearchParams({
        org: organizationId,
        key: secret,
        kind: 'quote',
      }).toString()
      const reply = await receive(
        new Request(callback, {
          method: 'POST',
          body: JSON.stringify({ referenceID: session.ref, quotes }),
        })
      )
      if (reply.status === 409) throw new Error('Already exported')
      if (reply.status !== 200) throw new Error('Export failed')
      return { count: quotes.length }
    },
    { requiredPermissions }
  )
}
