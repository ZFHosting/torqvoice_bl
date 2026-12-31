import type { ConnectorManifest } from '@/features/integrations/Lib/types'

export const manifest: ConnectorManifest = {
  id: 'worldpac',
  name: 'Worldpac speedDIAL 2.0',
  category: 'repair',
  countries: ['US'],
  selfHostedOnly: true,
  logo: '/images/integrations/worldpac.svg',
  docs: '/docs/integrations',
  capabilities: ['parts.worldpac'],
  auth: {
    type: 'api-key',
    fields: [
      { key: 'apiKey', label: 'apiKey', type: 'password', required: true },
      { key: 'accountNo', label: 'accountNo', type: 'text', required: true },
      { key: 'username', label: 'username', type: 'text', required: true },
      { key: 'apiToken', label: 'apiToken', type: 'password', required: true },
    ],
  },
  settings: [
    { key: 'markup', type: 'number', label: 'markup', default: 0 },
    {
      key: 'production',
      type: 'boolean',
      label: 'production',
      help: 'productionHelp',
      default: false,
    },
  ],
}
