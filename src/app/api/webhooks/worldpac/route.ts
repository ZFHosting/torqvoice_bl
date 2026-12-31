import { z } from 'zod'
import { db } from '@/lib/db'
import { isRestoring } from '@/lib/backup/freeze'
import { active, digest, getSession, source } from '@/features/worldpac/Lib/session'
import { parseExport } from '@/integrations/worldpac/protocol'

export async function POST(request: Request) {
  try {
    const { org, key, kind } = z
      .object({
        org: z.string().min(1).max(128),
        key: z.string().regex(/^[a-f0-9]{64}$/),
        kind: z.enum(['quote', 'order']),
      })
      .parse(Object.fromEntries(new URL(request.url).searchParams))
    const remoteId = digest(key)
    const { row, production } = await active(org)
    const session = await getSession(org, row, remoteId)
    if (production !== session.production) return new Response(null, { status: 403 })
    if (isRestoring(org)) return new Response(null, { status: 503 })
    const reader = request.body?.getReader()
    if (!reader) return new Response(null, { status: 400 })
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 262144) {
        await reader.cancel()
        return new Response(null, { status: 413 })
      }
      chunks.push(value)
    }
    const data = parseExport(kind, JSON.parse(Buffer.concat(chunks).toString()), session.ref)
    const payload = JSON.stringify(data)
    const payloadHash = digest(payload)
    // One immutable export per kind. The callback never has permission to edit a document.
    const identity = { organizationId: org, source, table: kind, remoteId }
    // ON CONFLICT DO NOTHING also covers two first deliveries racing on PostgreSQL.
    const saved = await db.sourceRecord.createMany({
      data: [
        {
          ...identity,
          connectionId: row.id,
          payload: JSON.parse(payload),
          payloadHash,
          localEntity: session.kind === 'quote' ? 'WorldpacQuote' : 'WorldpacWorkOrder',
          localId: session.id,
        },
      ],
      skipDuplicates: true,
    })
    if (saved.count === 1) return new Response(null, { status: 200 })
    const duplicate = await db.sourceRecord.findFirst({
      where: { ...identity, connectionId: row.id, payloadHash },
      select: { id: true },
    })
    return new Response(null, { status: duplicate ? 200 : 409 })
  } catch (error) {
    // Let Worldpac retry a database outage. Never return the exception or the capability.
    if (error instanceof Error && error.name.startsWith('Prisma'))
      return new Response(null, { status: 503 })
    return new Response(null, {
      status: error instanceof SyntaxError || error instanceof z.ZodError ? 400 : 403,
    })
  }
}
