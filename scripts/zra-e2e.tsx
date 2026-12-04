// Dev-only end-to-end test of ZRA Smart Invoice fiscalisation: real app code,
// a throwaway local Postgres and scripts/mock-vsdc.mjs. Refuses non-local DBs.
//   node scripts/mock-vsdc.mjs 8089 &
//   DATABASE_URL=postgres://postgres@127.0.0.1:5499/postgres DATABASE_POOL_MAX=1 \
//     node scripts/migrate.mjs && npx tsx --conditions=react-server scripts/zra-e2e.tsx
import assert from 'node:assert/strict'
import { eq } from 'drizzle-orm'
import { getDb } from '../db/client'
import { clients, documents, settings, zraItems, type LineItem } from '../db/schema'
import { fiscaliseDocument, initialiseDevice } from '../lib/zra/fiscalise'
import { allocateDiscount, buildSalePayload, creditReasonCode } from '../lib/zra/map'
import { computeTotals } from '../lib/admin/documents'

const url = process.env.DATABASE_URL ?? ''
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(url)) throw new Error('Refusing to run: DATABASE_URL must point at a local throwaway database.')
const VSDC = process.env.VSDC_URL ?? 'http://127.0.0.1:8089/zrasandboxvsdc'
const mock = async (path: string, body: unknown = {}) => (await (await fetch(`${VSDC}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()) as { data: { sales: { key: string }[] } }

const db = getDb()
let n = 0
const run = Date.now().toString(36).toUpperCase()
const line = (description: string, qty: number, unitPrice: number, unit = 'each'): LineItem => ({ id: crypto.randomUUID(), description, qty, unitPrice, unit }) as LineItem

async function makeDoc(clientId: string, opts: { type?: 'invoice' | 'credit_note'; items: LineItem[]; discount?: number; taxMode?: 'TOT' | 'VAT16'; source?: string; reason?: string }) {
  const t = computeTotals(opts.items, opts.discount ?? 0, opts.taxMode ?? 'TOT')
  const [row] = await db.insert(documents).values({
    type: opts.type ?? 'invoice', number: `${opts.type === 'credit_note' ? 'CN' : 'INV'}-T${run}-${++n}`, status: 'sent',
    clientId, clientSnapshot: { name: 'TEST — Demo Mining Ltd', phone: '+260977000000', tpin: '1000000000' },
    issueDate: '2026-12-04', items: opts.items, discount: opts.discount ?? 0, taxMode: opts.taxMode ?? 'TOT',
    subtotal: t.subtotal, taxAmount: t.taxAmount, total: t.total, sourceDocumentId: opts.source, creditReason: opts.reason,
  }).returning()
  return row
}
const get = async (id: string) => (await db.select().from(documents).where(eq(documents.id, id)))[0]

async function main() {
  // Pure mapping
  assert.deepEqual(allocateDiscount([300, 100], 101), [75, 26])
  assert.equal(creditReasonCode('2 bearings damaged in transit'), '03')
  assert.equal(creditReasonCode('Duplicate invoice'), '05')

  // Fresh item table (local throwaway DB only — see the guard above).
  await db.delete(zraItems)
  // Settings + device
  await db.update(settings).set({ tpin: '2004257975', zraEnabled: true, zraVsdcUrl: VSDC, zraItemClassCode: '72101500' }).where(eq(settings.id, 1))
  const init = await initialiseDevice('TESTSERIAL01')
  assert.ok(init.ok && init.device.sdcId === 'SDC0010000553' && init.device.mrcNo === 'WIS00001092', JSON.stringify(init))
  const [client] = await db.insert(clients).values({ name: 'TEST — Demo Mining Ltd' }).returning()

  // 1. Turnover-tax invoice
  const inv1 = await makeDoc(client.id, { items: [line('SKF 6205-2RS bearing', 10, 25000), line('Fitting labour', 4, 35000, 'hour')] })
  let r = await fiscaliseDocument(inv1.id, 'Tester')
  assert.equal(r.status, 'submitted', r.message)
  const d = await get(inv1.id)
  assert.ok(d.zraRcptNo && d.zraSdcId === 'SDC0010000553' && d.zraQrUrl && d.zraRcptSign && /^\d{14}$/.test(d.zraRcptDate ?? ''), JSON.stringify(d))
  assert.equal((await db.select().from(zraItems)).length, 2)
  // Idempotent: a second call sends nothing.
  const before = (await mock('/_mock/state')).data.sales.length
  assert.equal((await fiscaliseDocument(inv1.id)).status, 'submitted')
  assert.equal((await mock('/_mock/state')).data.sales.length, before)
  console.log('✓ TOT invoice fiscalised, items registered, idempotent')

  // 2. VSDC offline → failed, then retry succeeds; same item reused.
  await mock('/_mock/offline', { offline: true })
  const inv2 = await makeDoc(client.id, { items: [line('SKF 6205-2RS bearing', 3, 25000)] })
  r = await fiscaliseDocument(inv2.id)
  assert.equal(r.status, 'failed'); assert.match(r.message ?? '', /838/)
  assert.equal((await get(inv2.id)).zraStatus, 'failed')
  await mock('/_mock/offline', { offline: false })
  assert.equal((await fiscaliseDocument(inv2.id)).status, 'submitted')
  assert.equal((await db.select().from(zraItems)).length, 2)
  console.log('✓ offline VSDC → failed → retry submitted')

  // 3. Lost response: ZRA has it but we never heard → retry adopts it, no duplicate.
  await mock('/_mock/dropNext')
  const inv3 = await makeDoc(client.id, { items: [line('Cable gland 20mm', 7, 4550)] })
  r = await fiscaliseDocument(inv3.id)
  assert.equal(r.status, 'failed', 'dropped connection should fail')
  r = await fiscaliseDocument(inv3.id)
  assert.equal(r.status, 'submitted', r.message)
  const st = (await mock('/_mock/state')).data
  assert.equal(st.sales.filter((s) => s.key.endsWith(inv3.number)).length, 1)
  console.log('✓ lost response recovered without double fiscalisation')

  // 4. VAT invoice with a discount spread over lines (the mock checks every sum).
  const inv4 = await makeDoc(client.id, { taxMode: 'VAT16', discount: 1001, items: [line('Motor rewind 15kW', 1, 1250000), line('Bearings', 3, 33333), line('Transport', 1.5, 20000, 'trip')] })
  r = await fiscaliseDocument(inv4.id)
  assert.equal(r.status, 'submitted', r.message)
  const p4 = buildSalePayload({ doc: await get(inv4.id), items: (await get(inv4.id)).items.map(() => ({ itemCd: 'x', itemClsCd: '72101500', itemNm: 'x', qtyUnitCd: 'U', pkgUnitCd: 'NT' })), cfg: { tpin: '2004257975', bhfId: '000', taxCategory: 'A', vatRate: 0.16, userName: 't' } })
  assert.equal(Math.round(p4.totAmt * 100), inv4.total, `ZRA total ${p4.totAmt} vs document ${inv4.total / 100}`)
  console.log(`✓ VAT invoice with discount: ZRA total K${p4.totAmt} = document total`)

  // 5. Credit note against invoice 1; then one that is too big.
  const cn1 = await makeDoc(client.id, { type: 'credit_note', source: inv1.id, reason: '2 bearings damaged', items: [line('SKF 6205-2RS bearing', 2, 25000)] })
  r = await fiscaliseDocument(cn1.id)
  assert.equal(r.status, 'submitted', r.message)
  const cn2 = await makeDoc(client.id, { type: 'credit_note', source: inv1.id, reason: 'Wrong price', items: [line('Fitting labour', 100, 35000, 'hour')] })
  r = await fiscaliseDocument(cn2.id)
  assert.equal(r.status, 'failed'); assert.match(r.message ?? '', /931/)
  console.log('✓ credit note fiscalised against original; over-credit rejected (931)')

  // 6. Credit note whose invoice never reached ZRA is held back locally.
  await db.update(settings).set({ zraEnabled: false }).where(eq(settings.id, 1))
  const inv5 = await makeDoc(client.id, { items: [line('Site visit', 1, 50000)] })
  assert.equal((await fiscaliseDocument(inv5.id)).status, 'skipped')
  await db.update(settings).set({ zraEnabled: true }).where(eq(settings.id, 1))
  const cn3 = await makeDoc(client.id, { type: 'credit_note', source: inv5.id, items: [line('Site visit', 1, 50000)] })
  r = await fiscaliseDocument(cn3.id)
  assert.equal(r.status, 'failed'); assert.match(r.message ?? '', /not been accepted by ZRA/)
  console.log('✓ disabled → skipped; credit note on unfiscalised invoice held back')

  // 7. Two taps at once: only one goes to the VSDC.
  const inv6 = await makeDoc(client.id, { items: [line('Fibre splice', 24, 15000)] })
  const both = await Promise.all([fiscaliseDocument(inv6.id), fiscaliseDocument(inv6.id)])
  assert.deepEqual(both.map((x) => x.status).sort(), ['busy', 'submitted'])
  console.log('✓ concurrent sends: one submitted, one busy')

  console.log('ALL ZRA E2E CHECKS PASSED')
  process.exit(0)
}
main().catch((e) => { console.error(e); process.exit(1) })
