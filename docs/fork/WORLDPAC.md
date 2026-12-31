# Worldpac speedDIAL 2.0 for the Blue Label fork

> For builds with [Parts Orders](PARTS-ORDERS.md), follow that guide for deployment, work-order pricing and checkout. Live browser checkout is disabled. The instructions below describe the original connector.

The self-hosted US connector lives under Settings → Integrations → Worldpac.
The panel uses the existing connector vault, server actions, permissions, audit events,
document locks, and totals helpers. The only shared files touched are the registry,
the integration settings page, and English integration messages. No database migration,
new package, Docker change, or editor patch is required. Leave Shopmonkey read-only.

## Deployment to Pitlane

Use the existing GHCR image from the fork image workflow. Verify the revision label matches
the selected commit and pin the image by digest. The live Compose project in /opt/torqvoice
contains site-specific configuration. Do not replace it with the repository example.
Preserve the app URL, connector vault key, authentication secret, database, uploads, staging
volume, custom networks, tunnel, portal and registration policy.

1. Record the running digest, app health, database migration state and row counts. Verify a
   fresh backup and preserve the current Compose configuration without printing secrets.
   Review any unrelated changes between the deployed revision and the release before updating.
2. Pull the release digest, update only the app's image reference and recreate only that service
   using the existing Compose project and overrides. Do not reset or replace the database.
3. Check local and public /api/v1/health, sign-in, the portal, Shopmonkey and the Worldpac
   settings page. Confirm the new connector is disconnected. No Worldpac credentials are needed
   to deploy. Do not activate it or test purchases in the production shop.
4. If checks regress, revert the app image reference to the recorded digest and recreate only
   that service. Recheck health and routing. This connector adds no migrations. Never restore
   over newly entered shop data as part of an image rollback.

## Commission in QA

1. Obtain a vendor key and test account from the [SMS team](https://developer.worldpac.com/sms/docs-page.html).
   Use a disposable US dollar workshop. Set NEXT_PUBLIC_APP_URL to the external HTTPS origin.
   Allow inbound POST to /api/webhooks/worldpac through the proxy without interactive login.
   Redact query strings from access logs, APM and browser analytics. Callbacks contain a
   random session capability. Catalog links contain a temporary speedDIAL token.
2. Connect using the vendor key, account number, username and shop API token. Leave live mode off
   for US QA. Test connection creates a punchout but never submits a purchase. Enter a markup
   percentage (zero by default, up to two decimals). Verify that the provider accepts US QA
   and the account's catalog behavior before enabling production.
3. The panel requires settings, services and quotes update access and vehicle read access.
   Only grant access to trusted buyers. Use the shop's speedDIAL permissions to restrict buying.
   The provider controls checkout. This connector cannot enforce quote approval in speedDIAL.
4. Save and close the editor. Search by document number or title. Select an open work order
   or draft quote, launch the catalog, verify the VIN, and choose Export for pricing.
   Use Check for exports, verify quantities, unit costs, customer prices and cores,
   then add the reviewed lines once. If the supplier subtotal differs from both the part cost
   and the cost including cores, the review shows a warning. Check speedDIAL before proceeding.
   Imports use unit costs and quantities. This changes the selected document even in QA.
   Reopen the document and check taxes and totals. Verify percentage fees, which follow the same calculation as the editor.
5. Export & Submit in speedDIAL places a real order on a live account. An order callback
   records the receipt only. It never adds lines or submits another order. Use Export first
   if pricing is needed. Review order status in the panel. Never retry a purchase because
   a receipt is missing. Check speedDIAL order history first.
6. Verify callbacks with vendor QA, including referenceID, actual field types, price and
   core semantics, proxy behavior, replay and order confirmation. Verify UI and document
   locking on the deployed build. Switch accounts and enable live US mode only after sign-off.

## Storage and recovery

SourceRecord uses the worldpac source and session, quote and order tables. A random per-session secret
is hashed for the remote ID. Its session binds the workshop, connection, user, document,
version, encrypted credential fingerprint, markup and mode to a random reference. Only validated fields are retained. Exports
are immutable per session and kind. Identical retries succeed, a different export conflicts.
Start another session for another cart. There is no deduplication across separate sessions.
Resume recent exports checks the last 30 sessions for this user. The earlier of the provider deadline or 12 hours ends access.
Receipts remain in the database after the review window. No automatic purging is configured.

The import claims the export and appends unstocked parts in one serializable transaction.
It never replaces earlier lines. Core costs are separate lines at cost, taxed like parts. Existing inventory and Shopmonkey source links stay intact.
No automatic inventory receipt, return, core refund, job assignment or direct SubmitOrder call.
If the document changed, start a new session. Disconnect to stop new activity. Disconnecting
does not cancel existing purchases or undo reviewed lines. Revoke provider access separately.

## Repeatable verification

Use Node 22, the lockfile, a generated Prisma client and a disposable, migrated PostgreSQL 16
database whose name includes test. E2E_DATABASE_URL must point to that scratch database.
The feature tests use synthetic parts and intercept the supplier request. They need no
vendor credentials. They do not place orders.

```sh
npm test -- src/__tests__/features/worldpac src/__tests__/features/integrations/registry.test.ts --testTimeout=120000
npm run test:db -- worldpac
NODE_OPTIONS=--max-old-space-size=6144 npx tsc --noEmit
npm run build
```

The database tests exercise the vault, real server actions, two organizations, concurrent
delivery and imports, quote ordering, shop fees, taxes, discounts, locks, closed documents,
rollback of stale writes, non-USD refusal and Shopmonkey provenance.

## Upstream upgrades

Merge upstream into a test branch of fork/integration. Check the three shared files for connector
registration, panel placement and translation keys. Run npm run check, npm test, the full
TypeScript check and the workshop integration tests against a disposable database. Repeat
the QA workflow above after changes to connector auth, SourceRecord, locks, taxes or totals.
