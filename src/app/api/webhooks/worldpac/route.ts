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
    const session = await getSession(org, row.id, remoteId)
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
    const saved = await db.sourceRecord.upsert({
      where: { organizationId_source_table_remoteId: identity },
      create: { ...identity, connectionId: row.id, payload: JSON.parse(payload), payloadHash },
      update: {},
      select: { payloadHash: true },
    })
    return new Response(null, { status: saved.payloadHash === payloadHash ? 200 : 409 })
  } catch (error) {
    return new Response(null, {
      status: error instanceof SyntaxError || error instanceof z.ZodError ? 400 : 403,
    })
  }
}
