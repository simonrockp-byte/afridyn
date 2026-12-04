import 'server-only'
import { and, eq, isNull, lt, or, sql } from 'drizzle-orm'
import { getDb } from '@/db/client'
import { documents, settings, zraItems, type DocumentRow, type SettingsRow, type ZraDevice } from '@/db/schema'
import { buildSalePayload, itemCode, itemKey, itemPayload, type ItemRef, type ZraConfig } from './map'
import { expectOk, saveItem, saveSales, selectInitInfo, selectInvoice, VsdcError, type SaleReceipt } from './vsdc'

// Sends invoices and credit notes to ZRA Smart Invoice through the VSDC.
// Rules:
//  - only issued invoices and credit notes are fiscalised;
//  - a document is sent at most once: we claim it (zra_status = pending) in a
//    single UPDATE, and before any retry we ask the VSDC whether ZRA already
//    has that invoice number, so a lost response never produces a duplicate;
//  - a fiscalised document is final: corrections go through a credit note.

export const FISCAL_TYPES = new Set(['invoice', 'credit_note'])
const STALE_MS = 2 * 60_000

export type ZraReady = { ok: true; cfg: ZraConfig; url: string; device: ZraDevice; s: SettingsRow } | { ok: false; reason: string }

export function zraReadiness(s: SettingsRow | null | undefined, userName = 'Afridyn Admin'): ZraReady {
  if (!s?.zraEnabled) return { ok: false, reason: 'ZRA Smart Invoice is switched off in Settings.' }
  if (!s.zraVsdcUrl) return { ok: false, reason: 'No VSDC address is set in Settings.' }
  const device = s.zraDevice
  if (!device?.sdcId) return { ok: false, reason: 'The VSDC device has not been initialised (Settings → ZRA Smart Invoice).' }
  if (!s.zraItemClassCode) return { ok: false, reason: 'Set the default ZRA item classification code in Settings.' }
  const tpin = (s.tpin ?? '').replace(/\D/g, '')
  if (tpin.length !== 10) return { ok: false, reason: 'The company TPIN in Settings must be 10 digits.' }
  return {
    ok: true,
    url: s.zraVsdcUrl,
    device,
    s,
    cfg: { tpin, bhfId: s.zraBranchId || '000', taxCategory: s.taxMode === 'VAT16' ? 'A' : 'TOT', vatRate: s.vatRate ?? 0.16, userName },
  }
}

async function loadSettings(): Promise<SettingsRow | null> {
  const [s] = await getDb().select().from(settings).where(eq(settings.id, 1)).limit(1)
  return s ?? null
}

/** Ensures every line has a ZRA item, registering new ones with /items/saveItem. */
async function ensureItems(doc: DocumentRow, ready: Extract<ZraReady, { ok: true }>, cfg: ZraConfig): Promise<ItemRef[]> {
  const db = getDb()
  const { s, url } = ready
  const refs: ItemRef[] = []
  for (const line of doc.items) {
    const key = itemKey(line.description, line.unit, cfg.taxCategory)
    let [row] = await db.select().from(zraItems).where(eq(zraItems.key, key)).limit(1)
    if (!row) {
      // Next sequence number; the unique constraints make a race fail loudly instead of reusing a code.
      const [{ next }] = await db.select({ next: sql<number>`coalesce(max(${zraItems.seq}), 0) + 1` }).from(zraItems)
      const ty = s.zraItemType || '3'
      const pkg = s.zraPkgUnitCode || 'NT'
      const qty = s.zraQtyUnitCode || 'U'
      ;[row] = await db
        .insert(zraItems)
        .values({
          key, seq: next, itemCd: itemCode(ty, pkg, qty, next), itemNm: line.description.slice(0, 200),
          itemClsCd: s.zraItemClassCode!, itemTyCd: ty, qtyUnitCd: qty, pkgUnitCd: pkg, taxCategory: cfg.taxCategory,
        })
        .onConflictDoNothing({ target: zraItems.key })
        .returning()
      if (!row) [row] = await db.select().from(zraItems).where(eq(zraItems.key, key)).limit(1)
    }
    if (!row.registeredAt) {
      const r = await saveItem(url, itemPayload(cfg, { ...row, taxCategory: row.taxCategory, dftPrc: line.unitPrice }))
      // "Already exists" from a previous half-finished attempt is fine.
      if (r.resultCd !== '000' && !/exist/i.test(r.resultMsg ?? '')) expectOk(r, `Registering item "${row.itemNm}"`)
      await db.update(zraItems).set({ registeredAt: new Date() }).where(eq(zraItems.id, row.id))
    }
    refs.push({ itemCd: row.itemCd, itemClsCd: row.itemClsCd, itemNm: row.itemNm, qtyUnitCd: row.qtyUnitCd, pkgUnitCd: row.pkgUnitCd })
  }
  return refs
}

function receiptFields(r: SaleReceipt) {
  return {
    zraStatus: 'submitted',
    zraRcptNo: Number(r.rcptNo),
    zraSdcId: r.sdcId?.trim() ?? null,
    zraMrcNo: r.mrcNo?.trim() ?? null,
    zraIntrlData: r.intrlData ?? null,
    zraRcptSign: r.rcptSign ?? null,
    zraQrUrl: r.qrCodeUrl ?? null,
    zraRcptDate: String(r.vsdcRcptPbctDate ?? '').replace(/\D/g, '').slice(0, 14) || null,
    zraError: null,
  }
}

export type FiscaliseResult = { status: 'submitted' | 'failed' | 'skipped' | 'busy'; message?: string }

export async function fiscaliseDocument(id: string, userName?: string): Promise<FiscaliseResult> {
  const db = getDb()
  const s = await loadSettings()
  const ready = zraReadiness(s, userName)
  if (!ready.ok) return { status: 'skipped', message: ready.reason }

  const [doc] = await db.select().from(documents).where(eq(documents.id, id)).limit(1)
  if (!doc || !FISCAL_TYPES.has(doc.type)) return { status: 'skipped', message: 'Only invoices and credit notes go to ZRA.' }
  if (doc.status === 'draft' || doc.status === 'void') return { status: 'skipped', message: 'Issue the document first.' }
  if (doc.zraRcptNo) return { status: 'submitted' }

  // Claim it: only one request may talk to the VSDC for a document at a time.
  const staleBefore = new Date(Date.now() - STALE_MS)
  const claimed = await db
    .update(documents)
    .set({ zraStatus: 'pending', zraSubmittedAt: new Date(), zraAttempts: sql`${documents.zraAttempts} + 1` })
    .where(and(eq(documents.id, id), isNull(documents.zraRcptNo), or(isNull(documents.zraStatus), eq(documents.zraStatus, 'failed'), and(eq(documents.zraStatus, 'pending'), lt(documents.zraSubmittedAt, staleBefore)))))
    .returning({ attempts: documents.zraAttempts })
  if (!claimed.length) return { status: 'busy', message: 'Already being sent to ZRA.' }

  const fail = async (message: string) => {
    await db.update(documents).set({ zraStatus: 'failed', zraError: message.slice(0, 500) }).where(eq(documents.id, id))
    return { status: 'failed' as const, message }
  }

  try {
    const { url, device } = ready
    // The tax category follows the document (VAT16 → A standard rate, TOT → turnover tax).
    const cfg: ZraConfig = { ...ready.cfg, taxCategory: doc.taxMode === 'VAT16' ? 'A' : 'TOT' }
    // A previous attempt may have reached ZRA even though we never saw the answer.
    if (claimed[0].attempts > 1 && device.sdcId) {
      const prior = await selectInvoice(url, cfg.tpin, cfg.bhfId, device.sdcId, doc.number).catch(() => null)
      if (prior?.resultCd === '000' && prior.data?.rcptNo) {
        await db.update(documents).set(receiptFields(prior.data)).where(eq(documents.id, id))
        return { status: 'submitted' }
      }
    }

    let original: { rcptNo: number; sdcId: string } | null = null
    if (doc.type === 'credit_note') {
      if (!doc.sourceDocumentId) return await fail('This credit note is not linked to an invoice.')
      const [src] = await db.select().from(documents).where(eq(documents.id, doc.sourceDocumentId)).limit(1)
      if (!src?.zraRcptNo || !src.zraSdcId) return await fail(`Invoice ${src?.number ?? ''} has not been accepted by ZRA yet. Send it first, then this credit note.`)
      original = { rcptNo: src.zraRcptNo, sdcId: src.zraSdcId }
    }

    const items = await ensureItems(doc, ready, cfg)
    const payload = buildSalePayload({ doc, items, cfg, original })
    const r = await saveSales(url, payload)
    if (r.resultCd === '924' && device.sdcId) {
      // ZRA already has this invoice number: adopt its receipt instead of failing.
      const prior = expectOk(await selectInvoice(url, cfg.tpin, cfg.bhfId, device.sdcId, doc.number), 'Looking up the invoice at ZRA')
      if (prior.data?.rcptNo) {
        await db.update(documents).set(receiptFields(prior.data)).where(eq(documents.id, id))
        return { status: 'submitted' }
      }
    }
    const ok = expectOk(r, 'ZRA rejected the invoice')
    if (!ok.data?.rcptNo) return await fail('The VSDC accepted the invoice but returned no receipt number.')
    await db.update(documents).set(receiptFields(ok.data)).where(eq(documents.id, id))
    return { status: 'submitted' }
  } catch (e) {
    const msg = e instanceof VsdcError ? e.message : `Unexpected error: ${(e as Error).message}`
    return await fail(msg)
  }
}

/** One-time VSDC device initialisation from Settings. */
export async function initialiseDevice(dvcSrlNo: string): Promise<{ ok: true; device: ZraDevice } | { ok: false; error: string }> {
  const s = await loadSettings()
  if (!s?.zraVsdcUrl) return { ok: false, error: 'Save the VSDC address first.' }
  const tpin = (s.tpin ?? '').replace(/\D/g, '')
  if (tpin.length !== 10) return { ok: false, error: 'The company TPIN in Settings must be 10 digits.' }
  const bhfId = s.zraBranchId || '000'
  try {
    const r = await selectInitInfo(s.zraVsdcUrl, tpin, bhfId, dvcSrlNo)
    if (r.resultCd !== '000' && r.resultCd !== '902') expectOk(r, 'Device initialisation')
    const info = r.data?.info ?? r.data ?? {}
    const device: ZraDevice = {
      tpin, bhfId, dvcSrlNo,
      sdcId: (info.sdcId ?? info.sdicId)?.trim() || s.zraDevice?.sdcId,
      mrcNo: info.mrcNo?.trim() || s.zraDevice?.mrcNo,
      taxprNm: info.taxprNm ?? s.zraDevice?.taxprNm,
      bhfNm: info.bhfNm ?? s.zraDevice?.bhfNm,
      initialisedAt: new Date().toISOString(),
    }
    if (!device.sdcId) {
      return { ok: false, error: r.resultCd === '902' ? 'ZRA says this device is already initialised, but its SDC ID is not stored here. Enter it manually below.' : 'The VSDC did not return an SDC ID.' }
    }
    await getDb().update(settings).set({ zraDevice: device, updatedAt: new Date() }).where(eq(settings.id, 1))
    return { ok: true, device }
  } catch (e) {
    return { ok: false, error: e instanceof VsdcError ? e.message : (e as Error).message }
  }
}
