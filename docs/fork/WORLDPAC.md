# Worldpac speedDIAL 2.0 for the Blue Label fork

The self-hosted US connector lives under Settings → Integrations → Worldpac.
The panel uses the existing connector vault, server actions, permissions, audit events,
document locks, and totals helpers. The only shared files touched are the registry,
the integration settings page, and English integration messages. No database migration,
new package, Docker change, or editor patch is required. Leave Shopmonkey read-only.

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
   then add the reviewed lines once. This changes the selected document even in QA.
   Reopen the document and check taxes and totals. Review percentage quote fees in the editor.
5. Export & Submit in speedDIAL places a real order on a live account. An order callback
   records the receipt only. It never adds lines or submits another order. Use Export first
   if pricing is needed. Review order status in the panel. Never retry a purchase because
   a receipt is missing. Check speedDIAL order history first.
6. Verify callbacks with vendor QA, including referenceID, actual field types, price and
   core semantics, proxy behavior, replay and order confirmation. Verify UI and document
   locking on the deployed build. Switch accounts and enable live US mode only after sign-off.

## Storage and recovery

SourceRecord uses the worldpac source and session, quote and order tables. A random secret
is hashed for the remote ID. Its session binds the workshop, connection, user, document,
version, markup and mode to a random reference. Only validated fields are retained. Exports
are immutable per session and kind. Identical retries succeed, a different export conflicts.
Start another session for another cart. There is no deduplication across separate sessions.
Resume recent exports lists the current user's last 30 sessions with exports within 12 hours.
Receipts remain in the database after the review window. No automatic purging is configured.

The import claims the export and appends unstocked parts in one serializable transaction.
It never replaces earlier lines. Core costs are separate unmarked lines taxed like parts.
No automatic inventory receipt, return, core refund, job assignment or direct SubmitOrder call.
If the document changed, start a new session. Disconnect to stop new activity. Disconnecting
does not cancel existing purchases or undo reviewed lines. Revoke provider access separately.

## Upstream upgrades

Merge upstream into a test branch of fork/integration. Check the three shared files for connector
registration, panel placement and translation keys. Run npm run check, npm test, the full
TypeScript check and the workshop integration tests against a disposable database. Repeat
the QA workflow above after changes to connector auth, SourceRecord, locks, taxes or totals.
