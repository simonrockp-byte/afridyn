// Dev-only stand-in for ZRA's VSDC, for testing the Smart Invoice integration
// without a ZRA sandbox account. It follows the VSDC API spec's request and
// response shapes and checks the things ZRA checks (totals, items, duplicates,
// credit notes against a known original).
//
//   node scripts/mock-vsdc.mjs [port]          (default 8089)
//   VSDC address in Settings: http://localhost:8089/zrasandboxvsdc
//
// Optional env: MOCK_VSDC_TOKEN (require this x-vsdc-token), MOCK_VSDC_OFFLINE=1
// (answer 838 to every sale, like a VSDC that cannot reach ZRA).

import http from 'node:http'

const port = Number(process.argv[2] ?? 8089)
const BASE = '/zrasandboxvsdc'
const token = process.env.MOCK_VSDC_TOKEN
const state = { offline: process.env.MOCK_VSDC_OFFLINE === '1', items: new Map(), sales: new Map(), rcptNo: 0, log: [] }
const SDC_ID = 'SDC0010000553'
const MRC = 'WIS00001092'

const stamp = () => {
  const d = new Date(Date.now() + 2 * 3600_000)
  return d.toISOString().replace(/\D/g, '').slice(0, 14)
}
const reply = (res, resultCd, resultMsg, data = null) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ resultCd, resultMsg, resultDt: stamp(), data }))
}
const near = (a, b) => Math.abs(a - b) < 0.011

function checkSale(b) {
  for (const k of ['tpin', 'bhfId', 'cisInvcNo', 'rcptTyCd', 'salesTyCd', 'pmtTyCd', 'cfmDt', 'salesDt', 'itemList']) if (b[k] === undefined || b[k] === '') return `${k} is required`
  if (!/^\d{10}$/.test(b.tpin)) return 'tpin must be 10 digits'
  if (!/^\d{14}$/.test(b.cfmDt) || !/^\d{8}$/.test(b.salesDt)) return 'bad date format'
  if (b.totItemCnt !== b.itemList.length) return 'totItemCnt does not match itemList'
  let tot = 0, taxbl = 0, tax = 0
  for (const [i, it] of b.itemList.entries()) {
    if (it.itemSeq !== i + 1) return `itemSeq ${it.itemSeq} out of order`
    if (!state.items.has(it.itemCd)) return `item ${it.itemCd} is not registered`
    if (!near(it.splyAmt, Math.round(it.prc * it.qty * 100) / 100)) return `line ${i + 1}: splyAmt != prc × qty`
    if (!near(it.totAmt, it.splyAmt - it.dcAmt)) return `line ${i + 1}: totAmt != splyAmt − dcAmt`
    if (it.vatCatCd === 'A' && !near(it.vatTaxblAmt + it.vatAmt, it.totAmt)) return `line ${i + 1}: VAT split does not add up`
    tot += it.totAmt; taxbl += it.vatCatCd === 'A' ? it.vatTaxblAmt : it.totAmt; tax += it.vatAmt
  }
  if (!near(tot, b.totAmt)) return `totAmt ${b.totAmt} != sum of lines ${tot.toFixed(2)}`
  if (!near(taxbl, b.totTaxblAmt)) return 'totTaxblAmt != sum of lines'
  if (!near(tax, b.totTaxAmt)) return 'totTaxAmt != sum of lines'
  return null
}

const routes = {
  '/initializer/selectInitInfo': (b, res) => {
    if (!b.dvcSrlNo) return reply(res, '910', 'Request parameter error: dvcSrlNo')
    if (b.dvcSrlNo === 'ALREADY') return reply(res, '902', 'This device is installed')
    reply(res, '000', 'It is succeeded', { info: { tin: b.tpin, taxprNm: 'TEST TAXPAYER', bhfId: b.bhfId, bhfNm: 'Headquarter', bhfOpenDt: '20240101', prvncNm: 'LUSAKA', dstrtNm: 'LUSAKA', sctrNm: '', locDesc: '', hqYn: 'Y', mgrNm: 'Test', mgrTelNo: '', mgrEmail: '', sdcId: SDC_ID, mrcNo: `${MRC} `, dvcId: '1', lastSaleRcptNo: state.rcptNo, lastSaleInvcNo: state.rcptNo } })
  },
  '/items/saveItem': (b, res) => {
    for (const k of ['itemCd', 'itemClsCd', 'itemTyCd', 'itemNm', 'pkgUnitCd', 'qtyUnitCd', 'vatCatCd']) if (!b[k]) return reply(res, '910', `Request parameter error: ${k}`)
    if (!/^ZM[123][A-Z0-9]+\d{7}$/.test(b.itemCd)) return reply(res, '913', `Invalid item code ${b.itemCd}`)
    if (!/^\d{8}$/.test(b.itemClsCd)) return reply(res, '913', 'Invalid item classification code')
    state.items.set(b.itemCd, b)
    reply(res, '000', 'It is succeeded')
  },
  '/trnsSales/saveSales': (b, res) => {
    if (state.offline) return reply(res, '838', 'Cannot connect to ZRA server')
    const key = `${b.bhfId}|${b.cisInvcNo}`
    if (state.sales.has(key)) return reply(res, '924', 'Invoice number already exists')
    const bad = checkSale(b)
    if (bad) return reply(res, '910', `Request parameter error: ${bad}`)
    if (b.rcptTyCd === 'R') {
      const orig = [...state.sales.values()].find((s) => s.receipt.rcptNo === b.orgInvcNo && s.receipt.sdcId === b.orgSdcId)
      if (!orig) return reply(res, '930', 'Original invoice not found')
      const credited = [...state.sales.values()].filter((s) => s.body.rcptTyCd === 'R' && s.body.orgInvcNo === b.orgInvcNo).reduce((a, s) => a + s.body.totAmt, 0)
      if (credited + b.totAmt > orig.body.totAmt + 0.001) return reply(res, '931', 'Credit note amount exceeds original invoice')
      if (!/^0[1-7]$/.test(b.rfdRsnCd ?? '')) return reply(res, '910', 'Request parameter error: rfdRsnCd')
    }
    const rcptNo = ++state.rcptNo
    const receipt = {
      rcptNo, intrlData: `MOCK${String(rcptNo).padStart(6, '0')}INTRLDATA`, rcptSign: `MOCKSIGN${String(rcptNo).padStart(8, '0')}`,
      vsdcRcptPbctDate: stamp(), sdcId: SDC_ID, mrcNo: MRC,
      qrCodeUrl: `https://sandboxportal.zra.org.zm/common/link/ebm/receipt/indexEbmReceiptData?Data=${b.tpin}${b.bhfId}${rcptNo}`,
    }
    state.sales.set(key, { body: b, receipt })
    reply(res, '000', 'It is succeeded', receipt)
  },
  '/trnsSales/selectInvoice': (b, res) => {
    const s = state.sales.get(`${b.bhfId}|${b.cisInvcNo}`)
    if (!s || b.invcSdcId !== s.receipt.sdcId) return reply(res, '001', 'There is no search result')
    reply(res, '000', 'It is succeeded', { ...s.receipt, cisInvcNo: b.cisInvcNo })
  },
  // Test hooks (not part of the real VSDC).
  '/_mock/state': (_b, res) => reply(res, '000', 'ok', { items: [...state.items.keys()], sales: [...state.sales.entries()].map(([k, v]) => ({ key: k, rcptNo: v.receipt.rcptNo, totAmt: v.body.totAmt, rcptTyCd: v.body.rcptTyCd })), log: state.log.slice(-50) }),
  '/_mock/offline': (b, res) => { state.offline = !!b.offline; reply(res, '000', 'ok') },
  // Records the sale but "loses" the answer, like a dropped connection.
  '/_mock/dropNext': (_b, res) => { state.dropNext = true; reply(res, '000', 'ok') },
}

http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    const path = (req.url ?? '').replace(BASE, '')
    if (token && req.headers['x-vsdc-token'] !== token) { res.writeHead(401); return res.end('unauthorised') }
    if (req.method !== 'POST' || !routes[path]) { res.writeHead(404); return res.end('not found') }
    let body
    try { body = raw ? JSON.parse(raw) : {} } catch { return reply(res, '910', 'Invalid JSON') }
    state.log.push({ path, cisInvcNo: body.cisInvcNo, at: Date.now() })
    if (path === '/trnsSales/saveSales' && state.dropNext) {
      state.dropNext = false
      const fake = { writeHead() {}, end() {} }
      routes[path](body, fake)
      return req.socket.destroy()
    }
    routes[path](body, res)
  })
}).listen(port, () => console.log(`mock VSDC on http://localhost:${port}${BASE}`))
