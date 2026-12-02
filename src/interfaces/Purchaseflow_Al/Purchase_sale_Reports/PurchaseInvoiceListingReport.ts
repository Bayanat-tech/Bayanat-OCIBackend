import { Response } from "express";
import oracledb from "oracledb";
const AdmZip = require("adm-zip");
import TenantManager from "../../../database/TenantManager";
import { getCurrentTenantId } from "../../../middleware/tenantContext.middleware";
import { RequestWithUser } from "../../common.interface";
import { buildReportDocument, reportFooter, reportHeader } from "../../../controllers/common/report_common";

// ─── Types ────────────────────────────────────────────────────────────────

type ReportRow = Record<string, any>;

interface ReqParams {
  loginid:      string;
  company_code: string;
  doc_type:     string; // "All" or invoice doc type
  fromdate:     string; // "All" or "YYYY-MM-DD"
  todate:       string;
  ac_code:      string; // "All" or supplier code
  prod_codes:   string; // "All" or comma separated product codes
  report_type:  string; // "html" or "excel"
}

const PROC_PARAM = "PI_REGISTER_LISTING";
const REPORT_TITLE = "Purchase Invoice Listing";
const REPORT_NAME = "rpt_pinvoice_listing";
const NO_DATA_MESSAGE =
  "No invoices were found for the selected filters. Please adjust the date range, supplier or product and try again.";

// ─── DB helpers ─────────────────────────────────────────────────────────────

async function getConn(req: RequestWithUser): Promise<oracledb.Connection> {
  let tenantId = getCurrentTenantId();
  if (!tenantId && req.user?.loginid) tenantId = await TenantManager.getTenantForUser(req.user.loginid);
  if (!tenantId) throw Object.assign(new Error("Unable to determine tenant database"), { status: 400 });
  return TenantManager.getConnection(tenantId);
}

async function closeConn(conn?: oracledb.Connection) {
  if (conn) try { await conn.close(); } catch (e) { console.warn("Close conn error:", e); }
}

function normalize(rows: any[] = []): ReportRow[] {
  return rows.map((row) =>
    Object.keys(row).reduce((acc: ReportRow, key) => {
      acc[key.toLowerCase()] = row[key];
      return acc;
    }, {})
  );
}

// ─── Formatting helpers ─────────────────────────────────────────────────────

function text(value: unknown): string {
  if (value == null) return "";
  return String(value);
}

function num(v: unknown): number {
  const n = parseFloat(String(v));
  return Number.isFinite(n) ? n : 0;
}

function dateText(value: unknown): string {
  if (!value) return "\u2014";
  const d = new Date(String(value));
  if (Number.isNaN(d.getTime())) return String(value).substring(0, 10);
  return d.toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" });
}

function escapeHtml(value: unknown): string {
  return text(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
}

function escapeXml(value: unknown): string {
  return text(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function qtyFmt(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0";
  return n.toLocaleString("en-US", { maximumFractionDigits: 3 });
}

function amtFmt(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0.00";
  return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ─── Param extraction ───────────────────────────────────────────────────────

function extractParams(req: RequestWithUser): ReqParams {
  const b = req.body || {};
  return {
    loginid:      text(req.user?.loginid) || text(b.loginid) || "ADMIN",
    company_code: text(b.company_code),
    doc_type:     text(b.doc_type) || "All",
    fromdate:     text(b.fromdate) || "All",
    todate:       text(b.todate) || "All",
    ac_code:      text(b.ac_code) || "All",
    prod_codes:   text(b.prod_codes) || "All",
    report_type: text(b.report_type).toUpperCase() === "DETAILS" ? "DETAILS" : "SUMMARY",
  };
}

// ─── Data loader ────────────────────────────────────────────────────────────

async function loadInvoiceListingData(req: RequestWithUser, p: ReqParams): Promise<ReportRow[]> {
  const conn = await getConn(req);
  try {
    const toDate = (iso: string): Date | null => {
      if (!iso || iso.toUpperCase() === "ALL") return null;
      const d = new Date(iso + "T00:00:00");
      return Number.isNaN(d.getTime()) ? null : d;
    };

    const binds: any = {
      parameter: PROC_PARAM,
      loginid: p.loginid,
      code1: p.company_code || null,
      code2: p.doc_type || null,
      code3: p.ac_code || null,
      code4: p.prod_codes || null,
      number1: null,
      number2: null,
      number3: null,
      number4: null,
      date1: toDate(p.fromdate),
      date2: toDate(p.todate),
      date3: null,
      date4: null,
      out_sql: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 32767 },
    };

    const result = await conn.execute(
      `DECLARE
         v_sql CLOB;
       BEGIN
         PROC_BUILD_DYNAMIC_SQL_PR_INVOICE(
           :parameter, :loginid,
           :code1,  :code2,  :code3,  :code4,
           :number1, :number2, :number3, :number4,
           :date1,   :date2,   :date3,   :date4,
           v_sql
         );
         :out_sql := v_sql;
       END;`,
      binds
    );

    const rawSql = (result.outBinds as any).out_sql;
    if (!rawSql) throw new Error("Procedure did not return a valid SQL query.");

    const dataResult = await conn.execute(rawSql, [], { outFormat: oracledb.OUT_FORMAT_OBJECT });
    return normalize(dataResult.rows as any[]);
  } finally {
    await closeConn(conn);
  }
}

// ─── Grouping model (one group per invoice) ────────────────────────────────

interface InvoiceGroup {
  doc_no: string;
  doc_date: any;
  supplier: string;
  curr_code: string;
  payment_terms: string;
  due_date: any;
  cancelled: boolean;
  rows: ReportRow[];
  amtTotal: number;
  taxTotal: number;
  netTotal: number;
}

interface CurrencyTotal { curr: string; amount: number; tax: number; total: number }

function lineDiscOf(r: ReportRow): number {
  const gross = num(r.quantity) * num(r.unit_price);
  return num(r.disc_price) || (gross * num(r.disc_percent)) / 100;
}

function groupByInvoice(rows: ReportRow[]): { groups: InvoiceGroup[]; currencyTotals: CurrencyTotal[] } {
  const byDoc = new Map<string, InvoiceGroup>();
  const order: string[] = [];

  for (const r of rows) {
    const key = `${text(r.doc_type)}|${text(r.doc_no)}`;
    if (!byDoc.has(key)) {
      byDoc.set(key, {
        doc_no: text(r.doc_no),
        doc_date: r.doc_date,
        supplier: text(r.party_name) || text(r.ac_code),
        curr_code: text(r.curr_code),
        payment_terms: text(r.payment_terms),
        due_date: r.due_date,
        cancelled: text(r.cancelled).toUpperCase() === "Y",
        rows: [],
        amtTotal: 0,
        taxTotal: 0,
        netTotal: 0,
      });
      order.push(key);
    }
    const g = byDoc.get(key)!;
    g.rows.push(r);
    g.amtTotal += num(r.amount);
    g.taxTotal += num(r.tx_compnt_amt_1);
    g.netTotal += num(r.amount) + num(r.tx_compnt_amt_1);
  }

  const groups = order.map((k) => byDoc.get(k)!);

  // Invoices can be in different currencies, so the grand total is kept per currency.
  const totals = new Map<string, CurrencyTotal>();
  for (const g of groups) {
    const t = totals.get(g.curr_code) ?? { curr: g.curr_code, amount: 0, tax: 0, total: 0 };
    t.amount += g.amtTotal;
    t.tax += g.taxTotal;
    t.total += g.netTotal;
    totals.set(g.curr_code, t);
  }

  return { groups, currencyTotals: Array.from(totals.values()) };
}

function groupHeadParts(g: InvoiceGroup): string[] {
  const parts = [
    `Invoice No = ${g.doc_no}`,
    `Date = ${dateText(g.doc_date)}`,
    `Supplier = ${g.supplier}`,
  ];
  if (g.curr_code) parts.push(`Currency = ${g.curr_code}`);
  if (g.payment_terms) parts.push(`Payment Term = ${g.payment_terms}`);
  if (g.due_date) parts.push(`Due Date = ${dateText(g.due_date)}`);
  if (g.cancelled) parts.push("Status = Cancelled");
  return parts;
}

function productText(r: ReportRow): string {
  return `${text(r.prod_code)} ${text(r.prod_name)}${r.det_remarks ? ` — ${text(r.det_remarks)}` : ""}`.trim();
}

function grandLabel(curr: string): string {
  return curr ? `Grand Total (${curr})` : "Grand Total";
}

// ─── HTML renderer ──────────────────────────────────────────────────────────
// Note: only the shared report_common classes (data-table, right, num, subtotal-row,
// grand-total-row) are reliable in the exported PDF. Inline styles are for the screen preview.

const PI_LISTING_EXTRA_CSS = `
  .pi-listing { font-size: 9.5px; line-height: 1.25; color: #1e293b; }
`;

const S = {
  head:  "background:#dce6f4 !important;color:#0b3d91 !important;font-weight:700;padding:6px 8px;border-left:3px solid #0b4ca1;-webkit-print-color-adjust:exact;print-color-adjust:exact;",
  total: "background:#f4f7fb !important;color:#0b3d91 !important;font-weight:700;padding:5px 6px;border-top:1px solid #c5d5ea;-webkit-print-color-adjust:exact;print-color-adjust:exact;",
  grand: "background:#cfe0f5 !important;color:#0b3d91 !important;font-weight:700;padding:8px 6px;border-top:2px solid #0b4ca1;font-size:11px;-webkit-print-color-adjust:exact;print-color-adjust:exact;",
  th:    "background:#e8f0fa !important;color:#0b4ca1 !important;font-weight:700;padding:5px 6px;text-align:left;border-bottom:2px solid #0b4ca1;-webkit-print-color-adjust:exact;print-color-adjust:exact;",
  thR:   "background:#e8f0fa !important;color:#0b4ca1 !important;font-weight:700;padding:5px 6px;text-align:right;border-bottom:2px solid #0b4ca1;-webkit-print-color-adjust:exact;print-color-adjust:exact;",
  td:    "padding:4px 6px;border-bottom:1px solid #e2e8f0;vertical-align:top;",
  tdR:   "padding:4px 6px;border-bottom:1px solid #e2e8f0;vertical-align:top;text-align:right;white-space:nowrap;",
};

const BOX_BASE =
  "background:#dbeafe !important;color:#0b3d91 !important;font-weight:700;padding:8px 6px;font-size:11px;" +
  "border-top:1.5px solid #0b4ca1;border-bottom:1.5px solid #0b4ca1;" +
  "-webkit-print-color-adjust:exact;print-color-adjust:exact;";
const BOX_L = BOX_BASE + "border-left:1.5px solid #0b4ca1;";
const BOX_R = BOX_BASE + "border-right:1.5px solid #0b4ca1;";

function reportTitleHtml(typeLabel: "Summary" | "Details"): string {
  return `<h1 class="center pil-title" style="margin:0 0 6px 0;padding:0;text-align:center;font-size:16px;font-weight:800;color:#0b4ca1;line-height:1.2;">
    <u>${escapeHtml(REPORT_TITLE.toUpperCase())} - ${escapeHtml(typeLabel.toUpperCase())}</u>
  </h1>`;
}

// Columns: Product, UOM, Qty, Unit Rate, Disc, Amount, VAT %, Tax Amt, Total
const COLS = 9;
const LABEL_COLS = 5; // label spans Product..Disc; then Amount, VAT %, Tax, Total


function renderInvoiceSummaryBody(rows: ReportRow[]): string {
  const { groups, currencyTotals } = groupByInvoice(rows);

  const lines = groups.map((g) => `
    <tr>
      <td style="${S.td}">${escapeHtml(g.doc_no)}${g.cancelled ? " (Cancelled)" : ""}</td>
      <td style="${S.td}">${escapeHtml(dateText(g.doc_date))}</td>
      <td style="${S.td}">${escapeHtml(g.supplier)}</td>
      <td style="${S.td}">${escapeHtml(g.curr_code)}</td>
      <td class="right num" style="${S.tdR}">${amtFmt(g.amtTotal)}</td>
      <td class="right num" style="${S.tdR}">${amtFmt(g.taxTotal)}</td>
      <td class="right num" style="${S.tdR}">${amtFmt(g.netTotal)}</td>
    </tr>`).join("");

  const grand = currencyTotals.map((c) => `
    <tr class="grand-total-row">
      <td colspan="4" style="${BOX_L}">${escapeHtml(grandLabel(c.curr))}</td>
      <td class="right num" style="${BOX_BASE} text-align:right;">${amtFmt(c.amount)}</td>
      <td class="right num" style="${BOX_BASE} text-align:right;">${amtFmt(c.tax)}</td>
      <td class="right num" style="${BOX_R} text-align:right;">${amtFmt(c.total)}</td>
    </tr>`).join("");

  return `
  <div class="pi-listing" style="font-size:9.5px;line-height:1.25;color:#1e293b;">
    ${reportTitleHtml("Summary")}
    <table class="data-table pil-summary" style="margin-top:8px;border-collapse:collapse;width:100%;table-layout:fixed;">
      <colgroup><col style="width:16%"/><col style="width:11%"/><col style="width:27%"/><col style="width:7%"/><col style="width:13%"/><col style="width:13%"/><col style="width:13%"/></colgroup>
      <thead><tr>
        <th style="${S.th}">Invoice No</th>
        <th style="${S.th}">Date</th>
        <th style="${S.th}">Supplier</th>
        <th style="${S.th}">Curr</th>
        <th class="right" style="${S.thR}">Amount</th>
        <th class="right" style="${S.thR}">Tax Amt</th>
        <th class="right" style="${S.thR}">Total</th>
      </tr></thead>
      <tbody>${lines}</tbody>
      <tbody>${grand}</tbody>
    </table>
  </div>`;
}

function renderInvoiceListingBody(rows: ReportRow[]): string {
  const { groups, currencyTotals } = groupByInvoice(rows);

  const groupsHtml = groups
    .map((g) => {
      const lines = g.rows
        .map((r) => {
          const tax = num(r.tx_compnt_amt_1);
          return `
        <tr>
          <td style="${S.td}">${escapeHtml(productText(r))}</td>
          <td style="${S.td}">${escapeHtml(r.p_uom)}</td>
          <td class="right num" style="${S.tdR}">${qtyFmt(r.quantity)}</td>
          <td class="right num" style="${S.tdR}">${amtFmt(r.unit_price)}</td>
          <td class="right num" style="${S.tdR}">${amtFmt(lineDiscOf(r))}</td>
          <td class="right num" style="${S.tdR}">${amtFmt(r.amount)}</td>
          <td class="right num" style="${S.tdR}">${amtFmt(r.tx_compnt_perc_1)}%</td>
          <td class="right num" style="${S.tdR}">${amtFmt(tax)}</td>
          <td class="right num" style="${S.tdR}">${amtFmt(num(r.amount) + tax)}</td>
        </tr>`;
        })
        .join("");

      return `
      <tbody style="break-inside:avoid;page-break-inside:avoid;">
       <tr class="group-head-row">
          <td colspan="${COLS}" style="${S.head}">${groupHeadParts(g).map(escapeHtml).join(" &nbsp;|&nbsp; ")}</td>
        </tr>
        ${lines}
        <tr class="subtotal-row">
          <td colspan="${LABEL_COLS}" style="${S.total}">Total for : ${escapeHtml(g.doc_no)}</td>
          <td class="right num" style="${S.total} text-align:right;">${amtFmt(g.amtTotal)}</td>
          <td style="${S.total}"></td>
          <td class="right num" style="${S.total} text-align:right;">${amtFmt(g.taxTotal)}</td>
          <td class="right num" style="${S.total} text-align:right;">${amtFmt(g.netTotal)}</td>
        </tr>
      </tbody>`;
    })
    .join("");

 const grandHtml = currencyTotals
  .map(
    (c) => `
      <tr class="grand-total-row">
        <td colspan="${LABEL_COLS}" style="${BOX_L}">${escapeHtml(grandLabel(c.curr))}</td>
        <td class="right num" style="${BOX_BASE} text-align:right;">${amtFmt(c.amount)}</td>
        <td style="${BOX_BASE}"></td>
        <td class="right num" style="${BOX_BASE} text-align:right;">${amtFmt(c.tax)}</td>
        <td class="right num" style="${BOX_R} text-align:right;">${amtFmt(c.total)}</td>
      </tr>`
  )
  .join("");

    return `
  <div class="pi-listing" style="font-size:9.5px;line-height:1.25;color:#1e293b;">
    ${reportTitleHtml("Details")}

    ${
      rows.length === 0
        ? `<div style="padding:28px;margin-top:8px;font-size:11px;text-align:center;color:#64748b;">No records found for the selected filters.</div>`
        : `
            <table class="data-table pil-items" style="margin-top:8px;border-collapse:collapse;width:100%;table-layout:fixed;">
        <colgroup><col style="width:26%"/><col style="width:6%"/><col style="width:8%"/><col style="width:11%"/><col style="width:10%"/><col style="width:12%"/><col style="width:7%"/><col style="width:10%"/><col style="width:10%"/></colgroup>
        <thead>
          <tr>
            <th style="${S.th}">Product / Description</th>
            <th style="${S.th}">UOM</th>
            <th class="right" style="${S.thR}">Qty</th>
            <th class="right" style="${S.thR}">Unit Rate</th>
            <th class="right" style="${S.thR}">Disc</th>
            <th class="right" style="${S.thR}">Amount</th>
            <th class="right" style="${S.thR}">VAT %</th>
            <th class="right" style="${S.thR}">Tax Amt</th>
            <th class="right" style="${S.thR}">Total</th>
          </tr>
        </thead>
        ${groupsHtml}
        <tbody>${grandHtml}
        </tbody>
      </table>`
    }
  </div>`;
}

// ─── Excel (raw OOXML) ──────────────────────────────────────────────────────

interface XlCell { v: unknown; styleKey: string }
type XlRow = (XlCell | null)[];
interface XlMerge { s: { r: number; c: number }; e: { r: number; c: number } }

const XL_BLUE = "FF1D4ED8";
const XL_WHITE = "FFFFFFFF";

const xlCell = (v: unknown, styleKey: string): XlCell => ({ v, styleKey });
const xlBorderThin = (color: string) => ({ style: "thin", color: { rgb: color } });

const XL_STYLE_DEFS: Record<string, any> = {
  title: {
    font: { bold: true, sz: 16, color: { rgb: XL_WHITE } },
    fill: { fgColor: { rgb: XL_BLUE } },
    alignment: { horizontal: "center", vertical: "center" },
  },
  meta: { font: { sz: 9, color: { rgb: "FF333333" } } },
  header: {
    font: { bold: true, sz: 10, color: { rgb: XL_WHITE } },
    fill: { fgColor: { rgb: XL_BLUE } },
    alignment: { horizontal: "center", vertical: "center", wrapText: true },
    border: { top: xlBorderThin(XL_BLUE), bottom: xlBorderThin(XL_BLUE), left: xlBorderThin(XL_BLUE), right: xlBorderThin(XL_BLUE) },
  },
  data: { font: { sz: 10 }, alignment: { vertical: "center" }, border: { bottom: xlBorderThin("FFF3F4F6") } },
  dataNum: {
    font: { sz: 10 }, alignment: { horizontal: "right", vertical: "center" },
    numFmt: "#,##0.00", border: { bottom: xlBorderThin("FFF3F4F6") },
  },
  poHead: {
    font: { bold: true, sz: 10, color: { rgb: "FF0B3D91" } },
    fill: { fgColor: { rgb: "FFDCE6F4" } },
    alignment: { horizontal: "left", vertical: "center" },
  },
  poTotal: {
    font: { bold: true, sz: 10, color: { rgb: "FF0B3D91" } },
    fill: { fgColor: { rgb: "FFF4F7FB" } },
    alignment: { horizontal: "left", vertical: "center" },
  },
  poTotalNum: {
    font: { bold: true, sz: 10, color: { rgb: "FF0B3D91" } },
    fill: { fgColor: { rgb: "FFF4F7FB" } },
    alignment: { horizontal: "right", vertical: "center" },
    numFmt: "#,##0.00",
  },
  grandTotal: {
    font: { bold: true, sz: 11, color: { rgb: "FF0B3D91" } },
    fill: { fgColor: { rgb: "FFCFE0F5" } },
    alignment: { horizontal: "left", vertical: "center" },
  },
  grandTotalNum: {
    font: { bold: true, sz: 11, color: { rgb: "FF0B3D91" } },
    fill: { fgColor: { rgb: "FFCFE0F5" } },
    alignment: { horizontal: "right", vertical: "center" },
    numFmt: "#,##0.00",
  },
  footer: { font: { italic: true, sz: 8, color: { rgb: "FF64748B" } }, alignment: { horizontal: "right" } },
};

function buildXlsx(sheetName: string, colWidths: number[], rows_: XlRow[], merges: XlMerge[]): Buffer {
  const styleDefs = XL_STYLE_DEFS;

  interface FontDef { bold?: boolean; italic?: boolean; sz?: number; color?: string; }
  interface FillDef { color?: string; }
  interface BorderDef { top?: string; bottom?: string; left?: string; right?: string; }
  interface XfDef { fontId: number; fillId: number; borderId: number; numFmtId: number; align?: string; wrap?: boolean; }

  const fonts: FontDef[] = [{}];
  const fills: FillDef[] = [{}, {}];
  const borders: BorderDef[] = [{}];
  const numFmts: Array<{ id: number; code: string }> = [];
  const cellXfs: XfDef[] = [{ fontId: 0, fillId: 0, borderId: 0, numFmtId: 0 }];
  const sigCache = new Map<string, number>();
  let nextCustomNumFmtId = 164;

  const registerFont = (f: any): number => {
    const def: FontDef = { bold: !!f?.bold, italic: !!f?.italic, sz: f?.sz ?? 10, color: f?.color?.rgb };
    const key = `font:${JSON.stringify(def)}`;
    if (sigCache.has(key)) return sigCache.get(key)!;
    fonts.push(def);
    const idx = fonts.length - 1;
    sigCache.set(key, idx);
    return idx;
  };

  const registerFill = (f: any): number => {
    if (!f?.fgColor?.rgb) return 0;
    const def: FillDef = { color: f.fgColor.rgb };
    const key = `fill:${JSON.stringify(def)}`;
    if (sigCache.has(key)) return sigCache.get(key)!;
    fills.push(def);
    const idx = fills.length - 1;
    sigCache.set(key, idx);
    return idx;
  };

  const registerBorder = (b: any): number => {
    if (!b) return 0;
    const def: BorderDef = {
      top: b.top?.color?.rgb, bottom: b.bottom?.color?.rgb, left: b.left?.color?.rgb, right: b.right?.color?.rgb,
    };
    if (!def.top && !def.bottom && !def.left && !def.right) return 0;
    const key = `border:${JSON.stringify(def)}`;
    if (sigCache.has(key)) return sigCache.get(key)!;
    borders.push(def);
    const idx = borders.length - 1;
    sigCache.set(key, idx);
    return idx;
  };

  const registerNumFmt = (code?: string): number => {
    if (!code) return 0;
    const existing = numFmts.find((n) => n.code === code);
    if (existing) return existing.id;
    const id = nextCustomNumFmtId++;
    numFmts.push({ id, code });
    return id;
  };

  const registerXf = (styleObj: any): number => {
    if (!styleObj) return 0;
    const fontId = registerFont(styleObj.font);
    const fillId = registerFill(styleObj.fill);
    const borderId = registerBorder(styleObj.border);
    const numFmtId = registerNumFmt(styleObj.numFmt);
    const align = styleObj.alignment?.horizontal;
    const wrap = !!styleObj.alignment?.wrapText;
    const key = `xf:${JSON.stringify({ fontId, fillId, borderId, numFmtId, align, wrap })}`;
    if (sigCache.has(key)) return sigCache.get(key)!;
    cellXfs.push({ fontId, fillId, borderId, numFmtId, align, wrap });
    const idx = cellXfs.length - 1;
    sigCache.set(key, idx);
    return idx;
  };

  const styleIndexFor = (styleKey: string): number => registerXf(styleDefs[styleKey]);

  const colXml = colWidths
    .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
    .join("");

  let sheetDataXml = "";
  rows_.forEach((row, ri) => {
    const rn = ri + 1;
    let rowXml = `<row r="${rn}">`;
    row.forEach((c, ci) => {
      if (c === null) return;
      const ref = String.fromCharCode(65 + ci) + rn;
      const s = styleIndexFor(c.styleKey);
      if (typeof c.v === "number") {
        rowXml += `<c r="${ref}" s="${s}"><v>${c.v}</v></c>`;
      } else {
        rowXml += `<c r="${ref}" s="${s}" t="inlineStr"><is><t>${escapeXml(c.v ?? "")}</t></is></c>`;
      }
    });
    rowXml += "</row>";
    sheetDataXml += rowXml;
  });

  const mergesXml = merges
    .map((m) => `<mergeCell ref="${String.fromCharCode(65 + m.s.c)}${m.s.r + 1}:${String.fromCharCode(65 + m.e.c)}${m.e.r + 1}"/>`)
    .join("");
  const mergeFinal = merges.length ? `<mergeCells count="${merges.length}">${mergesXml}</mergeCells>` : "";

  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetFormatPr defaultRowHeight="15"/>
  <cols>${colXml}</cols>
  <sheetData>${sheetDataXml}</sheetData>
  ${mergeFinal}
</worksheet>`;

  const numFmtsXml = numFmts.length
    ? `<numFmts count="${numFmts.length}">${numFmts.map((n) => `<numFmt numFmtId="${n.id}" formatCode="${escapeXml(n.code)}"/>`).join("")}</numFmts>`
    : "";

  const fontsXml = `<fonts count="${fonts.length}">${fonts.map((f) => `
    <font>
        ${f.sz ? `<sz val="${f.sz}"/>` : '<sz val="10"/>'}
        ${f.color ? `<color rgb="${f.color}"/>` : '<color rgb="FF000000"/>'}
        <name val="Arial"/>
        ${f.bold ? "<b/>" : ""}
        ${f.italic ? "<i/>" : ""}
    </font>`).join("")}
</fonts>`;

  const fillsXml = `<fills count="${fills.length}">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    ${fills.slice(2).map((f) => `
    <fill>
        <patternFill patternType="solid">
            <fgColor rgb="${f.color}"/>
            <bgColor rgb="${f.color}"/>
        </patternFill>
    </fill>`).join("")}
</fills>`;

  const borderEdge = (rgb?: string) => (rgb ? `<color rgb="${rgb}"/>` : "");
  const bordersXml = `<borders count="${borders.length}">${borders.map((b) => `
    <border>
        <left style="${b.left ? "thin" : "none"}">${borderEdge(b.left)}</left>
        <right style="${b.right ? "thin" : "none"}">${borderEdge(b.right)}</right>
        <top style="${b.top ? "thin" : "none"}">${borderEdge(b.top)}</top>
        <bottom style="${b.bottom ? "thin" : "none"}">${borderEdge(b.bottom)}</bottom>
        <diagonal/>
    </border>`).join("")}
</borders>`;

  const cellXfsXml = `<cellXfs count="${cellXfs.length}">${cellXfs.map((xf) => {
    const applyAlign = xf.align || xf.wrap;
    return `
    <xf numFmtId="${xf.numFmtId}" fontId="${xf.fontId}" fillId="${xf.fillId}" borderId="${xf.borderId}"
        applyFont="1" applyFill="${xf.fillId ? 1 : 0}" applyBorder="${xf.borderId ? 1 : 0}"
        applyNumberFormat="${xf.numFmtId ? 1 : 0}" applyAlignment="${applyAlign ? 1 : 0}">
        ${applyAlign ? `<alignment${xf.align ? ` horizontal="${xf.align}"` : ""}${xf.wrap ? ` wrapText="1"` : ""} vertical="center"/>` : ""}
    </xf>`;
  }).join("")}
</cellXfs>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
    ${numFmtsXml}
    ${fontsXml}
    ${fillsXml}
    ${bordersXml}
    <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
    ${cellXfsXml}
    <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;

  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml"  ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml"          ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml"            ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  const zip = new AdmZip();
  zip.addFile("[Content_Types].xml", Buffer.from(contentTypes));
  zip.addFile("_rels/.rels", Buffer.from(rels));
  zip.addFile("xl/workbook.xml", Buffer.from(workbookXml));
  zip.addFile("xl/_rels/workbook.xml.rels", Buffer.from(workbookRels));
  zip.addFile("xl/worksheets/sheet1.xml", Buffer.from(sheetXml));
  zip.addFile("xl/styles.xml", Buffer.from(stylesXml));
  return zip.toBuffer();
}

function buildInvoiceListingExcel(rows: ReportRow[], loginId: string, reportType: string): Buffer {
  const printDateTime = new Date().toLocaleString("en-GB", {
    day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });

  const { groups, currencyTotals } = groupByInvoice(rows);
  const isSummary = reportType !== "DETAILS";
  const typeLabel = isSummary ? "SUMMARY" : "DETAILS";
  const COL_COUNT = isSummary ? 7 : 9;
  const blanks = (n: number): null[] => new Array(n).fill(null);
  const rows_: XlRow[] = [];
  const merges: XlMerge[] = [];
  const mergeRow = (r: number, c1 = 0, c2 = COL_COUNT - 1) => merges.push({ s: { r, c: c1 }, e: { r, c: c2 } });

  // Title
  rows_.push([xlCell(`${REPORT_TITLE} - ${typeLabel}`, "title"), ...blanks(COL_COUNT - 1)]);
  mergeRow(0);

  // Meta
  rows_.push([
    xlCell(`Print Date: ${printDateTime}`, "meta"), null, null,
    xlCell(`Print User: ${loginId}`, "meta"), ...blanks(COL_COUNT - 4),
  ]);
  mergeRow(1, 0, 2);
  mergeRow(1, 3, COL_COUNT - 1);

  rows_.push(blanks(COL_COUNT));

  if (isSummary) {
    rows_.push([
      xlCell("Invoice No", "header"), xlCell("Date", "header"), xlCell("Supplier", "header"),
      xlCell("Curr", "header"), xlCell("Amount", "header"), xlCell("Tax Amt", "header"), xlCell("Total", "header"),
    ]);

    groups.forEach((g) => {
      rows_.push([
        xlCell(`${g.doc_no}${g.cancelled ? " (Cancelled)" : ""}`, "data"),
        xlCell(dateText(g.doc_date), "data"),
        xlCell(g.supplier, "data"),
        xlCell(g.curr_code, "data"),
        xlCell(g.amtTotal, "dataNum"),
        xlCell(g.taxTotal, "dataNum"),
        xlCell(g.netTotal, "dataNum"),
      ]);
    });

    rows_.push(blanks(COL_COUNT));

    currencyTotals.forEach((c) => {
      const gr = rows_.length;
      rows_.push([
        xlCell(grandLabel(c.curr), "grandTotal"), null, null, null,
        xlCell(c.amount, "grandTotalNum"), xlCell(c.tax, "grandTotalNum"), xlCell(c.total, "grandTotalNum"),
      ]);
      mergeRow(gr, 0, 3);
    });
  } else {
    // Header
    rows_.push([
      xlCell("Product / Description", "header"), xlCell("UOM", "header"), xlCell("Qty", "header"),
      xlCell("Unit Rate", "header"), xlCell("Disc", "header"), xlCell("Amount", "header"),
      xlCell("VAT %", "header"), xlCell("Tax Amt", "header"), xlCell("Total", "header"),
    ]);

    // Groups
    groups.forEach((g) => {
      const hr = rows_.length;
      rows_.push([xlCell(groupHeadParts(g).join("   |   "), "poHead"), ...blanks(COL_COUNT - 1)]);
      mergeRow(hr);

      g.rows.forEach((r) => {
        const tax = num(r.tx_compnt_amt_1);
        rows_.push([
          xlCell(productText(r), "data"),
          xlCell(text(r.p_uom), "data"),
          xlCell(num(r.quantity), "dataNum"),
          xlCell(num(r.unit_price), "dataNum"),
          xlCell(lineDiscOf(r), "dataNum"),
          xlCell(num(r.amount), "dataNum"),
          xlCell(num(r.tx_compnt_perc_1), "dataNum"),
          xlCell(tax, "dataNum"),
          xlCell(num(r.amount) + tax, "dataNum"),
        ]);
      });

      const tr = rows_.length;
      rows_.push([
        xlCell(`Total for : ${g.doc_no}`, "poTotal"), null, null, null, null,
        xlCell(g.amtTotal, "poTotalNum"), xlCell("", "poTotal"),
        xlCell(g.taxTotal, "poTotalNum"), xlCell(g.netTotal, "poTotalNum"),
      ]);
      mergeRow(tr, 0, 4);
    });

    rows_.push(blanks(COL_COUNT));

    // Grand total (one row per currency)
    currencyTotals.forEach((c) => {
      const gr = rows_.length;
      rows_.push([
        xlCell(grandLabel(c.curr), "grandTotal"), null, null, null, null,
        xlCell(c.amount, "grandTotalNum"), xlCell("", "grandTotal"),
        xlCell(c.tax, "grandTotalNum"), xlCell(c.total, "grandTotalNum"),
      ]);
      mergeRow(gr, 0, 4);
    });
  }

  // Footer
  rows_.push([...blanks(COL_COUNT - 1), xlCell("Powered by Bayanat Technology", "footer")]);

  return buildXlsx(
    "Invoice Listing",
    isSummary ? [18, 12, 34, 8, 14, 14, 14] : [44, 8, 12, 12, 12, 14, 9, 12, 14],
    rows_,
    merges
  );
}

// ─── Route handlers ─────────────────────────────────────────────────────────

export const getPurchaseInvoiceListingReportHtml = async (req: RequestWithUser, res: Response): Promise<void> => {
  try {
    const params = extractParams(req);
    const rows = await loadInvoiceListingData(req, params);
    if (!rows.length) {
      res.status(200).json({ success: false, message: NO_DATA_MESSAGE });
      return;
    }

    const companyCode =
      params.company_code ||
      text(req.user?.company_code) ||
      text(req.query.company_code) ||
      "BSG";

    const headerHtml = await reportHeader({ company_code: companyCode, req });
    const footerHtml = reportFooter({
      reportName: REPORT_NAME,
      userName: params.loginid,
      endLabel: "Powered by Bayanat Technology",
    });
    const bodyHtml = (params.report_type === "DETAILS"
  ? renderInvoiceListingBody(rows)
  : renderInvoiceSummaryBody(rows)
).replace(/>\s+</g, "><");

    const html = buildReportDocument({
      title: REPORT_TITLE,
      headerHtml,
      bodyHtml,
      footerHtml,
      extraCss: PI_LISTING_EXTRA_CSS,
      autoPrint: false,
      showPrintButton: true,
      orientation: "landscape",
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  } catch (error: any) {
    console.error("PI Listing HTML error:", error);
    res.status(error.status || 500).json({ success: false, message: error.message || "Unable to generate report" });
  }
};

export const getPurchaseInvoiceListingReportExcel = async (req: RequestWithUser, res: Response): Promise<void> => {
  try {
    const params = extractParams(req);
    const rows = await loadInvoiceListingData(req, params);
    if (!rows.length) {
      res.status(200).json({ success: false, message: NO_DATA_MESSAGE });
      return;
    }
    const buffer = buildInvoiceListingExcel(rows, params.loginid,params.report_type);

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="Purchase_Invoice_Listing.xlsx"');
    res.end(buffer);
  } catch (error: any) {
    console.error("PI Listing Excel error:", error);
    res.status(error.status || 500).json({ success: false, message: error.message || "Unable to generate Excel" });
  }
};