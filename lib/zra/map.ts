// Pure mapping from an Afridyn document to the VSDC /trnsSales/saveSales body
// (ZRA VSDC API specification, section 5.8). No I/O here so it can be tested.

import { lineTotal } from '../admin/money'
import type { DocumentRow } from '@/db/schema'

export type ZraConfig = {
  tpin: string
  bhfId: string
  taxCategory: 'TOT' | 'A'
  vatRate: number // 0.16
  userName: string
}

export type ItemRef = { itemCd: string; itemClsCd: string; itemNm: string; qtyUnitCd: string; pkgUnitCd: string }

/** ZRA credit-note reason codes (spec 6.15). */
export const ZRA_CREDIT_REASONS = [
  { code: '01', label: 'Wrong product(s)' },
  { code: '02', label: 'Wrong price' },
  { code: '03', label: 'Damaged goods' },
  { code: '04', label: 'Wrong customer invoiced' },
  { code: '05', label: 'Duplicated invoice' },
  { code: '06', label: 'Excess supplies' },
  { code: '07', label: 'Other' },
] as const

/** Best match of a free-text credit reason to a ZRA reason code. */
export function creditReasonCode(text: string | null | undefined): string {
  const t = (text ?? '').toLowerCase()
  if (/duplicat/.test(t)) return '05'
  if (/damag/.test(t)) return '03'
  if (/wrong (customer|client)/.test(t)) return '04'
  if (/price|overcharg|discount/.test(t)) return '02'
  if (/wrong (product|item|part)/.test(t)) return '01'
  if (/excess|over.?suppl|returned/.test(t)) return '06'
  return '07'
}

/** Key used to reuse one ZRA item for the same free-text line. */
export function itemKey(description: string, unit: string | undefined, taxCategory: string): string {
  const d = description.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 180)
  return `${taxCategory}|${(unit ?? '').toLowerCase().trim()}|${d}`
}

/** Spec 6.16: ZM + product type + packaging unit + quantity unit + 7-digit sequence. */
export function itemCode(itemTy: string, pkgUnit: string, qtyUnit: string, seq: number): string {
  return `ZM${itemTy}${pkgUnit}${qtyUnit}${String(seq).padStart(7, '0')}`
}

const k = (ngwee: number) => Math.round(ngwee) / 100 // ngwee → kwacha number
const r4 = (n: number) => Math.round(n * 10000) / 10000

/** yyyyMMddHHmmss in Lusaka time (UTC+2, no DST). */
export function lusakaStamp(d = new Date()): string {
  const l = new Date(d.getTime() + 2 * 3600_000)
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${l.getUTCFullYear()}${p(l.getUTCMonth() + 1)}${p(l.getUTCDate())}${p(l.getUTCHours())}${p(l.getUTCMinutes())}${p(l.getUTCSeconds())}`
}

/** Splits a document-level discount across lines in proportion to their value (ngwee, exact). */
export function allocateDiscount(lineNets: number[], discount: number): number[] {
  const total = lineNets.reduce((a, b) => a + b, 0)
  if (!discount || !total) return lineNets.map(() => 0)
  const out = lineNets.map((n) => Math.floor((discount * n) / total))
  let rest = discount - out.reduce((a, b) => a + b, 0)
  for (let i = out.length - 1; rest > 0 && i >= 0; i--) if (lineNets[i] > 0) { out[i]++; rest-- }
  return out
}

export type SalePayload = Record<string, unknown> & { itemList: Record<string, unknown>[]; totAmt: number }

export function buildSalePayload(args: {
  doc: DocumentRow
  items: ItemRef[] // one per doc.items line, same order
  cfg: ZraConfig
  original?: { rcptNo: number; sdcId: string } | null // credit notes
  now?: Date
}): SalePayload {
  const { doc, items, cfg, original } = args
  const isCredit = doc.type === 'credit_note'
  if (isCredit && !original) throw new Error('A credit note needs the original invoice to be fiscalised first.')
  const vat = cfg.taxCategory === 'A'
  const rate = vat ? cfg.vatRate : 0

  const nets = doc.items.map((i) => lineTotal(i.qty, i.unitPrice))
  const discounts = allocateDiscount(nets, doc.discount)
  const lineNets = nets.map((n, i) => n - discounts[i])
  // Spread the document's own VAT over the lines so ZRA's totals equal the
  // document to the ngwee (rounding VAT per line would drift).
  const lineTaxes = vat ? allocateDiscount(lineNets, doc.taxAmount) : lineNets.map(() => 0)

  let taxable = 0
  let tax = 0
  let total = 0
  const itemList = doc.items.map((line, idx) => {
    const ref = items[idx]
    // ZRA prices are tax-inclusive; Afridyn prices exclude VAT.
    const lineTaxable = lineNets[idx]
    const lineTax = lineTaxes[idx]
    const lineTotalIncl = lineTaxable + lineTax
    const discIncl = vat ? Math.round(discounts[idx] * (1 + rate)) : discounts[idx]
    const supplyIncl = lineTotalIncl + discIncl
    taxable += lineTaxable
    tax += lineTax
    total += lineTotalIncl
    return {
      itemSeq: idx + 1,
      itemCd: ref.itemCd,
      itemClsCd: ref.itemClsCd,
      itemNm: ref.itemNm,
      bcd: null,
      pkgUnitCd: ref.pkgUnitCd,
      pkg: line.qty,
      qtyUnitCd: ref.qtyUnitCd,
      qty: r4(line.qty),
      prc: r4(k(supplyIncl) / (line.qty || 1)),
      splyAmt: k(supplyIncl),
      dcRt: supplyIncl ? r4((discIncl / supplyIncl) * 100) : 0,
      dcAmt: k(discIncl),
      isrccCd: '', isrccNm: '', isrcRt: 0, isrcAmt: 0,
      vatCatCd: cfg.taxCategory,
      exciseTxCatCd: null, tlCatCd: null, iplCatCd: null,
      vatTaxblAmt: vat ? k(lineTaxable) : 0,
      vatAmt: vat ? k(lineTax) : 0,
      exciseTaxblAmt: 0, tlTaxblAmt: 0, iplTaxblAmt: 0, iplAmt: 0, tlAmt: 0, exciseTxAmt: 0,
      totAmt: k(lineTotalIncl),
    }
  })

  const zero = (keys: string[]) => Object.fromEntries(keys.map((x) => [x, 0]))
  const cats = ['A', 'B', 'C1', 'C2', 'C3', 'D', 'Rvat', 'E', 'F', 'Ipl1', 'Ipl2', 'Tl', 'Ecm', 'Exeeg', 'Tot']
  const taxbl = zero(cats.map((c) => `taxblAmt${c}`))
  const taxAmt = zero(cats.map((c) => `taxAmt${c}`))
  if (vat) { taxbl.taxblAmtA = k(taxable); taxAmt.taxAmtA = k(tax) } else { taxbl.taxblAmtTot = k(total) }

  const client = doc.clientSnapshot
  const tpin = client.tpin?.replace(/\D/g, '')
  return {
    tpin: cfg.tpin,
    bhfId: cfg.bhfId,
    cisInvcNo: doc.number,
    orgInvcNo: isCredit ? original!.rcptNo : 0,
    ...(isCredit ? { orgSdcId: original!.sdcId } : {}),
    custTpin: tpin && tpin.length === 10 ? tpin : null,
    custMblNo: client.phone?.replace(/[^\d]/g, '').slice(-10) || null,
    custNm: client.name.slice(0, 60),
    salesTyCd: 'N',
    rcptTyCd: isCredit ? 'R' : 'S',
    pmtTyCd: '02', // on account (credit); payments are recorded separately as receipts
    salesSttsCd: '02',
    cfmDt: lusakaStamp(args.now),
    salesDt: doc.issueDate.replace(/-/g, ''),
    stockRlsDt: null, cnclReqDt: null, cnclDt: null, rfdDt: null,
    rfdRsnCd: isCredit ? creditReasonCode(doc.creditReason) : null,
    totItemCnt: itemList.length,
    ...taxbl,
    taxRtA: 16, taxRtB: 16, taxRtC1: 0, taxRtC2: 0, taxRtC3: 0, taxRtD: 0, taxRtRvat: 16, taxRtE: 0, taxRtF: 10,
    taxRtIpl1: 5, taxRtIpl2: 0, taxRtTl: 1.5, taxRtEcm: 5, taxRtExeeg: 3, taxRtTot: 0,
    ...taxAmt,
    totTaxblAmt: vat ? k(taxable) : k(total),
    totTaxAmt: k(tax),
    cashDcRt: 0, cashDcAmt: 0,
    totAmt: k(total),
    prchrAcptcYn: 'N',
    remark: (doc.notes ?? '').slice(0, 400),
    regrId: cfg.userName.slice(0, 20), regrNm: cfg.userName.slice(0, 60),
    modrId: cfg.userName.slice(0, 20), modrNm: cfg.userName.slice(0, 60),
    saleCtyCd: '1',
    lpoNumber: doc.clientPoNumber?.slice(0, 50) || null,
    currencyTyCd: 'ZMW',
    exchangeRt: '1',
    destnCountryCd: '',
    dbtRsnCd: '',
    invcAdjustReason: isCredit ? (doc.creditReason ?? '').slice(0, 200) : '',
    itemList,
  }
}

export function itemPayload(cfg: ZraConfig, item: { itemCd: string; itemClsCd: string; itemTyCd: string; itemNm: string; qtyUnitCd: string; pkgUnitCd: string; taxCategory: string; dftPrc: number }) {
  return {
    tpin: cfg.tpin,
    bhfId: cfg.bhfId,
    itemCd: item.itemCd,
    itemClsCd: item.itemClsCd,
    itemTyCd: item.itemTyCd,
    itemNm: item.itemNm.slice(0, 200),
    itemStdNm: item.itemNm.slice(0, 200),
    orgnNatCd: 'ZM',
    pkgUnitCd: item.pkgUnitCd,
    qtyUnitCd: item.qtyUnitCd,
    vatCatCd: item.taxCategory,
    iplCatCd: null, tlCatCd: null, exciseTxCatCd: null,
    btchNo: null, bcd: null,
    dftPrc: k(item.dftPrc),
    addInfo: null, sftyQty: 0,
    isrcAplcbYn: 'N', useYn: 'Y',
    regrNm: cfg.userName.slice(0, 60), regrId: cfg.userName.slice(0, 20),
    modrNm: cfg.userName.slice(0, 60), modrId: cfg.userName.slice(0, 20),
  }
}
