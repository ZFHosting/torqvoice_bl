# Worldpac Demo Mode (temporary)

> For builds with [Parts Orders](PARTS-ORDERS.md), follow that guide for deployment, work-order pricing and checkout. Live browser checkout is disabled. The instructions below describe the original connector.

A stand-in for the speedDIAL catalog while Worldpac approves the vendor account. Parts come from a local file of
made-up examples, one set per VIN. Pricing, review, locks, import and audit are the real connector's
([WORLDPAC.md](WORLDPAC.md)). Fitment, prices and stock are fictional: never quote or order from them.

While it is on:

- `launch()` in `src/integrations/worldpac/protocol.ts`, the connector's only outbound request, refuses to run.
  Nothing can be ordered.
- No connection or credentials are needed. A stored Worldpac connection is neither read nor changed, and its settings
  page shows the demo instead. Real sessions cannot be opened until demo mode is off again, and callbacks for them are
  refused, so don't switch it on while a live account is in use. Test connection, pressed in a settings tab opened
  before the switch, still marks a stored connection as failed: test it again once demo mode is off.
- Work orders that were sent or have any payment are left out, whatever the invoice lock says.
- Selling prices use the workshop's default parts markup (Settings, Workshop), or 40% when none is saved.
- Every imported line, cores included, has `[Demo]` in its name and a `DEMO-` part number.

## Turn it on

1. Add `WORLDPAC_DEMO_MODE=true` to the deployment's environment file and recreate the app. This keeps the Compose file
   and the image as they are, so the image has to hold this code already ([WORLDPAC.md](WORLDPAC.md), Deployment):

   ```sh
   sudo sh -c "sed -i '/^WORLDPAC_DEMO_MODE=/d' /opt/torqvoice/.env && echo WORLDPAC_DEMO_MODE=true >> /opt/torqvoice/.env"
   sudo sh -c "cd /opt/torqvoice && docker compose up -d app"
   ```

2. Generate the catalog.

## Generate the catalog

Run it again whenever vehicles are added. The database session is read-only and reads VIN, year, make, model, engine and
fuel type only. The app picks up the new file at once.

The script is not in the image. Copy it to the server, then pipe it in:

```sh
scp scripts/worldpac-demo/generate.mjs bluelabel:worldpac-demo-generate.mjs
ssh bluelabel 'docker exec -i -w /app/tools torqvoice node --input-type=module - < ~/worldpac-demo-generate.mjs'
```

It writes `/app/data/shopmonkey-staging/worldpac-demo/worldpac-demo.jsonl`, on the staging volume: it survives upgrades
and is never served. `WORLDPAC_DEMO_FILE` moves it, for both the script and the app. It holds real VINs, so it is
readable by the app's user only and ignored by Git and Docker.

## Use it

Settings, Integrations, Worldpac speedDIAL 2.0. Save and close the document first.

1. Find an open work order or draft quote by title or number and select it. Use a disposable one.
2. Search, tick parts, set quantities, Export Selected Parts.
3. Review the prices, then Add reviewed parts without ordering, and confirm.
4. Reopen the document to see the lines and totals.

One export per session, as with Worldpac. Leave the session and start another for more parts.

## Remove demo parts

"Remove demo parts" on the same page lists every document that holds them and takes them off one document at a time,
then recalculates its total. It matches the `DEMO-` part number, `[Demo]` in the name and no inventory link together,
so a renamed line has to be deleted by hand. Closed, sent or paid documents are listed but not changed. Do this before
turning demo mode off.

## Turn it off

Set `WORLDPAC_DEMO_MODE=false` (or delete the line) and recreate the app as above. Unfinished demo sessions stop
working. Delete the catalog with:

```sh
docker exec torqvoice rm -r /app/data/shopmonkey-staging/worldpac-demo
```

## Remove it from the code

Delete `src/features/worldpac-demo/`, `src/integrations/worldpac/demo.ts`, `scripts/worldpac-demo/`, this file and the
`demo*` Worldpac tests, then let the type checker find the seams: `launch` and `priceParts` in `protocol.ts`, `active`
in `Lib/session.ts`, `startCatalog`, `WorldpacPanel`, and the connector settings page. Also remove `worldpacDemo` from
`messages/en/integrations.json` and the lines in `.env.example`, `.gitignore` and `.dockerignore`. There is no table,
migration or package to undo.
