# Parts Orders for Pitlane

Branch `fork/parts-order-approvals` builds on `fork/integration` at `08dbae1d`. This is a self-hosted, USD workshop feature. The pilot uses the existing Worldpac demo catalog. It does not require Worldpac credentials or make purchases.

## Deployment handoff for Claude

1. Check out the reviewed feature commit from ZFHosting/torqvoice_bl. Keep the shared branches unchanged. Check for unrelated differences from the deployed revision. The fork image workflow only builds automatically on pushes to `fork/integration`. Build this branch explicitly with the existing production Dockerfile and release settings or select this branch in the manual fork image workflow. Verify its revision, pin the digest and retain the previous image digest.
2. Follow the backup and app-only rollout steps in [WORLDPAC.md](WORLDPAC.md). Preserve the existing Compose configuration, server action key, session secret, vault key, database, uploads, staging mount, routing and background job settings. This change introduces no packages or migrations. Keep `WORLDPAC_DEMO_MODE=true`, leave `WORLDPAC_LIVE_ORDERS` unset or false and keep the existing demo file path. Never turn on the public TorqVoice demo flag for this.
3. Check health, authentication, the work order header, Parts Orders, and the existing Worldpac demo and Shopmonkey pages. Keep the customer's production documents untouched during deployment. Active browser sessions opened against a previous live supplier connection cannot be revoked by this code. Close or expire those sessions before enabling purchasing.
4. Have the workshop owner choose the two roles and pricing under **Parts Orders → Approval roles and pricing**. The role selection is deliberately blank until saved. Leave self-approval off for two-person review. A purchaser must be assigned the exact current role for that request type. Existing built-in owner and admin roles are selectable along with workshop custom roles. A workshop has one custom role per member. Assign the role to a member who can also read the linked work order if they need to open it.
5. For rollback, stop new requests, reconcile any orders in progress with the supplier and switch the app back to the recorded digest. The old image lacks this purchase gate. Keep it disconnected from live Worldpac. Invoice lines and history survive an image change. Do not reset the database or restore over new shop activity.

## Technician and buyer workflow

- Open a saved, editable vehicle work order and choose **Add parts** in the header. Wait for edits to finish saving first. Demo search filters the VIN's local catalog by name, SKU, brand or category. Use [WORLDPAC-DEMO.md](WORLDPAC-DEMO.md) to provision it. Verify the vehicle and proposed prices, add items, set quantities and select **Add to invoice & request approval**. One cart creates one request.
- The server rechecks stock, prices, shop, permissions and document version. It saves the request and native invoice lines together. Taxes, fees, discounts and totals use TorqVoice's existing calculations. No invoice is sent automatically. Never send or collect payment against demo lines. Clean up using the existing demo cleanup on open documents. The queue retains the demo history.
- **Parts Orders** is below **Work Orders** on desktop and under **More** on mobile. The technician can also open their filtered requests from the parts dialog. Users can see their own requests. Buyers see the types they approve. Owners have oversight of both. Creating customer requests needs Services read and update plus Vehicles read. Supply requests require those permissions or Inventory update. Standard administrators have request access. They need the configured role to approve or place an order.
- Use **Request shop supplies** for gloves, towels and other shared supplies. Enter a purpose. The demo includes six sample SKUs. No work order, invoice line, inventory movement or customer charge is created.
- Search the queue or filter by type and status. **Approve visible** confirms the count and supplier total for eligible pending requests in that view. Each request commits separately. Review any errors and refresh for concurrent activity. Approving never sends an order. An eligible buyer must separately confirm **Simulate order** or **Place order** on an approved request. Each order keeps a timestamped history.
- A buyer can reject a pending or approved request with a reason. **Rejection leaves the charge on the invoice.** The requester sees the reason in the queue and in the work-order parts dialog. Correct or remove unwanted lines through the standard editor before billing. **Mark resolved** closes the request and records a note without changing charges. **Resubmit unchanged** reuses matching invoice lines for another decision. If the order needs different parts, resolve it and make a new request after correcting the original charges.

## Pricing

The first setup proposes the connector's positive markup, otherwise the workshop default or zero. The saved rate and basis are independent per workshop. Prices are snapshotted when requested. With a $100 supplier cost, $150 MSRP and a 20% rate, unit prices are as follows.

| Basis | Customer price |
| --- | ---: |
| MSRP, the default | $180.00 |
| Cost | $120.00 |
| Higher of MSRP or marked-up cost | $150.00 |

Prices round to cents per unit. A missing MSRP blocks both MSRP-based rules. Core charges appear separately at cost. Customer descriptions include available MSRP, the markup applied and a short order reference. The native internal markup field remains the effective percentage over cost. Keep the reference intact. TorqVoice can recreate part rows on save, so verification compares the original description, SKU, quantity, cost, selling price and total. Changed or missing rows block approval and placement.

## Worldpac commissioning

Until the vendor grants access, the direct API path remains unverified against Worldpac. The browser punchout can submit before sending a receipt, so live browser launches are disabled. Once roles are configured, old work-order imports and new work-order launches route through purchasing or are refused. The draft quote trial remains available in demo and QA. Purchases made separately outside TorqVoice require vendor-side controls.

Use a disposable workshop for QA. Disable Worldpac demo mode, connect the QA credentials and keep production off. The server searches by product number or term using GetProductQuotes. Verify fitment separately since direct search does not provide a VIN fitment guarantee. Check the response fields, reference echo, exact quantities, brand, price, core, cart and line status values, and final supplier order ID against real QA responses before any live rollout. Validate rejection, competing buyers, role removal, changes to the invoice, and interrupted responses. See the [Worldpac SMS documentation](https://developer.worldpac.com/sms/docs-page.html).

- Placement claims the approved request in the database before any supplier order call. CreateOrder builds a draft. A second role and invoice check records the matching draft ID before SubmitOrder. A matching receipt is required. A changed connection or environment blocks placement. Only an explicitly authorized future rollout should enable both the production connection and `WORLDPAC_LIVE_ORDERS=true`.
- **Needs review** means the outcome is uncertain. Do not retry. Check the reference and supplier account directly. A buyer can record a verified order number and note, or attest that nothing was ordered and return the request to the technician. Refresh after 15 minutes if a stopped server left the state at **Submitting**. The same reconciliation controls then become available. Never confirm a duplicate by guessing.
- Demo mode cannot call supplier endpoints. A demo approval cannot be reused in QA or live mode. Neither the new queue nor its history exposes supplier credentials.

## Maintenance and verification

The feature lives in `src/features/parts-orders` with a route at `/parts-orders`. The existing fork's SourceRecord stores organization-scoped policy and requests under `parts-orders`. Revisions, a unique request ID, serializable transactions and conditional writes protect against stale approvals and concurrent placement. Preserve this source during housekeeping and restores. Reconcile any supplier activity since a restored backup before opening the queue.

The integration has small hooks for the work order header, sidebar, mobile drawer, breadcrumb, English labels and Worldpac's existing launch/import surfaces. It leaves the Prisma schema, invoice editor logic, PDF templates, totals, built-in role definitions, Shopmonkey, release workflow and Dockerfile unchanged. Purchasing labels fall back to English. Recheck the hooks after upstream pulls.

Use Node 22 with the generated Prisma client. Run the database suite only against an isolated migrated test database. It creates temporary workshops. All supplier HTTP calls in the tests are mocked.

```sh
npm test -- src/__tests__/features/parts-orders src/__tests__/features/worldpac src/__tests__/features/vehicles/live-parts.test.tsx
npm run test:db -- parts-orders worldpac
git diff --check origin/fork/integration
```

For each upstream update compare a dry merge of the feature and a dry merge of its integration base with the same upstream commit using `git merge-tree --write-tree`. Check both the conflict list and the resulting navigation, permissions and billing behavior. Do not commit the dry merge.
