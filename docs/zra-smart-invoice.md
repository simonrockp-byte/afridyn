# ZRA Smart Invoice (VSDC) integration

The admin app sends every **invoice** and **credit note** to ZRA Smart Invoice
the moment it is issued. ZRA's fiscal data (SDC ID, receipt number, date, MRC,
internal data, receipt signature, verification QR) is stored on the document
and printed on the PDF and the on-screen copy.

It is **off** until switched on in *Admin → Settings → ZRA Smart Invoice*.
While off, nothing changes.

## How it works

```
Admin app (Vercel) ──HTTPS + x-vsdc-token──▶ proxy ──▶ VSDC (Java, your server) ──▶ ZRA
```

* The **VSDC** (Virtual Sales Data Controller) is ZRA's own Java service. You
  download it from the ZRA portal after ZRA approves the application and run it
  on a server you control. It holds the ZRA keys and talks to ZRA itself.
* The VSDC has **no login of its own**, so it must never be reachable from the
  internet directly. Put a proxy in front that only lets requests carrying the
  `VSDC_TOKEN` header through (example below).
* Code: `lib/zra/vsdc.ts` (VSDC client), `lib/zra/map.ts` (document → ZRA sale,
  pure), `lib/zra/fiscalise.ts` (send / retry / item registration),
  `lib/admin/zra-actions.ts` + `app/admin/(app)/settings/ZraPanel.tsx` (settings).

### Rules the app enforces

| Situation | What happens |
|---|---|
| Invoice / credit note issued, ZRA on | Sent to ZRA immediately (`/trnsSales/saveSales`). |
| VSDC unreachable or ZRA rejects it | The document stays issued with status *failed* and the reason. Sharing and download stay locked; **Retry sending to ZRA** appears. |
| Retry after a lost answer | The app first asks the VSDC (`/trnsSales/selectInvoice`) whether ZRA already has that invoice number. If so, it adopts that receipt, so nothing is reported twice. Code 924 is handled the same way. |
| Two people tap at once | Only one request reaches the VSDC. The other is told it is already being sent. |
| Line items | Every new line description is registered once as a ZRA item (`/items/saveItem`), using the classification code, item type and units from Settings. Item codes follow `ZM` + type + packaging + qty unit + 7-digit sequence. |
| Tax | Each document's own tax mode decides it. Turnover tax documents go as `TOT`; VAT documents go as `A` (16%) with tax-inclusive prices. ZRA totals match the document to the ngwee. |
| Credit note | Needs its invoice to be accepted by ZRA first. Goes as receipt type `R` with the original receipt number and SDC ID. The reason text is mapped to ZRA reason codes 01–07. |
| Void | An accepted document can't be voided. Correct it with a credit note. |
| Payments | Invoices go *on account* (`pmtTyCd 02`). Receipts for payments are internal and not sent. |

## Getting live: steps for Afridyn

1. **Register for Smart Invoice** on the ZRA taxpayer portal and apply for the
   **VSDC** option, naming CODX Systems Tech as the system integrator if ZRA
   asks. Contact: smartinvoice@zra.org.zm.
2. Once approved, **download the sandbox VSDC** and get the **device serial
   number** ZRA issues.
3. **Host the VSDC** on a small always-on Linux server (Java 8+, Tomcat 9 or
   the bundled runner) with a proxy in front, for example:

   ```caddy
   vsdc.afridyn.world {
     @ok header x-vsdc-token {env.VSDC_TOKEN}
     handle @ok { reverse_proxy 127.0.0.1:8080 }
     respond 401
   }
   ```

   Keep port 8080 closed to the outside. The server's clock must be correct,
   because ZRA rejects receipts with a wrong time.
4. In **Vercel → afridyn → Settings → Environment Variables**, add
   `VSDC_TOKEN` (the same long random value the proxy checks), then redeploy.
5. In **Admin → Settings → ZRA Smart Invoice**:
   * VSDC address, e.g. `https://vsdc.afridyn.world/zrasandboxvsdc`
   * Branch ID `000` (head office) unless ZRA gave another
   * Item classification code, the 8-digit UNSPSC code ZRA expects for
     Afridyn's work (confirm with ZRA; services commonly sit under 72…/81…)
   * Item type: 3 Service, or 2 for goods
   * Save, then **Initialise device** with the serial number
   * Tick *Send invoices and credit notes to ZRA* and save
6. **Sandbox UAT.** Issue test invoices, a VAT invoice with a discount, a
   credit note and a failed-then-retried send, and give ZRA what they ask for
   in UAT.
7. ZRA issues the **production VSDC**. Swap it in on the server, update the
   VSDC address and re-initialise the device.

The company TPIN comes from *Company details* and must be the 10-digit TPIN
registered with ZRA.

## Testing without ZRA

`scripts/mock-vsdc.mjs` imitates the VSDC: it uses the same shapes, checks
every total, rejects unregistered items, duplicates and over-credits, and can
simulate being offline or dropping a response.
`scripts/zra-e2e.tsx` drives the real fiscalisation code against it and a
throwaway local Postgres:

```sh
node scripts/mock-vsdc.mjs 8089 &
# any throwaway local Postgres; the test refuses non-local URLs
DATABASE_URL=postgres://postgres@127.0.0.1:5499/postgres node scripts/migrate.mjs
DATABASE_URL=postgres://postgres@127.0.0.1:5499/postgres DATABASE_POOL_MAX=1 \
  npx tsx --conditions=react-server scripts/zra-e2e.tsx
```

Never point a production deployment at the mock.
