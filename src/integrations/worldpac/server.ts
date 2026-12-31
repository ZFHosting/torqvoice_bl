import { randomUUID } from 'node:crypto'
import type { ConnectorServer } from '@/features/integrations/Lib/types'
import { demoGuard } from '@/lib/demo'
import { manifest } from './manifest'
import { launch } from './protocol'

export const connector: ConnectorServer = {
  manifest,
  jobs: {},
  shouldRetry: () => false,
  async test(ctx) {
    demoGuard()
    try {
      // No saved session, so exports from the connectivity test cannot affect a document.
      await launch(
        ctx.credentials,
        ctx.connection.settings.production === true,
        ctx.appUrl,
        ctx.connection.organizationId,
        randomUUID(),
        randomUUID()
      )
      return { ok: true }
    } catch {
      return {
        ok: false,
        message:
          'Worldpac connection failed. Check the environment, credentials and HTTPS app URL.',
      }
    }
  },
}
