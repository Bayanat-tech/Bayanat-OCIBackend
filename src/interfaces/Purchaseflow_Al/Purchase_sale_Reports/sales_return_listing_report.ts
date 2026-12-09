import { Response } from "express";
import oracledb from "oracledb";
const AdmZip = require("adm-zip");
import TenantManager from "../../../database/TenantManager";
import { getCurrentTenantId } from "../../../middleware/tenantContext.middleware";
import { RequestWithUser } from "../../../interfaces/common.interface";
import { buildReportDocument, reportFooter, reportHeader } from "../../../controllers/common/report_common";

// ─── Types ────────────────────────────────────────────────────────────────

type ReportRow = Record<string, any>;

interface ReqParams {
  loginid:      string;
  company_code: string;
  doc_type:     string; // always SOR
  fromdate:     string; // "All" or "YYYY-MM-DD"
  todate:       string;
  ac_code:      string; // "All" or customer code
  prod_codes:   string; // "All" or comma separated product codes
  report_type:  string; // "SUMMARY" | "DETAILS"
}

// Sales Return always uses this document type
const SR_DOC_TYPE = "SOR";

// Procedure + dispatch parameter used to build the SQL.
// If the data comes from another procedure, change only these two lines.
const SR_PROC = "PROC_BUILD_DYNAMIC_SQL_PURCHASE_ORDER";
const SR_PARAM = "PORPT_SR_19082026";

const REPORT_TITLE = "Sales Return Listing";
const REPORT_NAME = "rpt_sales_return_listing";
const NO_DATA_MESSAGE =
  "No sales returns were found for the selected filters. Please adjust the date range, customer or product and try again.";

// ─── Error helpers ──────────────────────────────────────────────────────────

/** Create an error whose message is safe to show to the user. */
function reportError(message: string, status = 400): Error {
  return Object.assign(new Error(message), { status });
}

/**
 * Sends the JSON error response.
 * Only errors created with reportError (or others carrying a status) show their message.
 * Raw Oracle/DB errors are logged on the server and replaced with a generic message.
 */
function sendReportError(res: Response, error: any, logLabel: string): void {
  console.error(logLabel, error);
  const status = Number(error?.status) || 500;
  const message = error?.status
    ? error.message
    : "Unable to generate the Sales Return Listing report. Please contact support if this continues.";
  res.status(status).json({ success: false, message });
}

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

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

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

const flagY = (v: unknown) => ["Y", "YES", "1", "TRUE"].includes(text(v).trim().toUpperCase());
const isCancelledRow = (r: ReportRow): boolean =>
  flagY(r.cancelled) || flagY(r.canceled) || flagY(r.det_cancel);

const grossValue = (r: ReportRow): number => num(r.quantity) * num(r.unit_price);

const lineDiscOf = (r: ReportRow): number =>
  round2(num(r.disc_price) || (grossValue(r) * num(r.disc_percent)) / 100);

/** Net line amount: use `amount` when present, else gross - discount */
const netOf = (r: ReportRow): number =>
  r.amount != null && r.amount !== "" ? round2(num(r.amount)) : round2(grossValue(r) - lineDiscOf(r));

// ─── Param extraction ───────────────────────────────────────────────────────

function extractParams(req: RequestWithUser): ReqParams {
  const b = req.body || {};
  return {
    loginid:      text(req.user?.loginid) || text(b.loginid) || "ADMIN",
    company_code: text(b.company_code) || text(req.user?.company_code),
    doc_type:     SR_DOC_TYPE, // always SOR, ignore whatever the client sends
    fromdate:     text(b.fromdate) || "All",
    todate:       text(b.todate) || "All",
    ac_code:      text(b.ac_code) || "All",
    prod_codes:   text(b.prod_codes) || "All",
    report_type:  text(b.report_type).toUpperCase() === "DETAILS" ? "DETAILS" : "SUMMARY",
  };
}

const isoOrNull = (iso: string): string | null =>
  !iso || iso.toUpperCase() === "ALL" ? null : iso;

function validateParams(p: ReqParams): void {
  const from = isoOrNull(p.fromdate);
  const to = isoOrNull(p.todate);
  if (from && to && from > to) {
    throw reportError('The "To" date must be on or after the "From" date.', 400);
  }
}

function resolveCompanyCode(req: RequestWithUser, p: ReqParams): string {
  return p.company_code || text(req.user?.company_code) || text(req.query.company_code) || "BSG";
}

// ─── Data loader ────────────────────────────────────────────────────────────

async function loadSalesReturnListingData(req: RequestWithUser, p: ReqParams): Promise<ReportRow[]> {
  const conn = await getConn(req);
  try {
    const toDate = (iso: string): Date | null => {
      const v = isoOrNull(iso);
      if (!v) return null;
      const d = new Date(v + "T00:00:00");
      return Number.isNaN(d.getTime()) ? null : d;
    };

    const binds: any = {
      parameter: SR_PARAM,
      loginid: p.loginid,
      code1: p.company_code || null,
      code2: SR_DOC_TYPE,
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
         ${SR_PROC}(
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

// ─── Grouping model (one group per sales return) ───────────────────────────

interface SrGroup {
  doc_no: string;
  doc_date: any;
  customer: string;
  payment_terms: string;
  prepared_by: string;
  cancelled: boolean;
  rows: ReportRow[];
  qtyTotal: number;
  amtTotal: number;
}

interface GrandTotals { qty: number; amount: number }

function groupByReturn(rows: ReportRow[]): { groups: SrGroup[]; grand: GrandTotals } {
  const byDoc = new Map<string, SrGroup>();
  const order: string[] = [];

  for (const r of rows) {
    const key = `${text(r.doc_type)}|${text(r.doc_no)}`;
    if (!byDoc.has(key)) {
      byDoc.set(key, {
        doc_no: text(r.doc_no),
        doc_date: r.doc_date,
        customer: text(r.party_name) || text(r.ac_name) || text(r.ac_code),
        payment_terms: text(r.payment_terms),
        prepared_by: text(r.buyer || r.user_id),
        cancelled: false,
        rows: [],
        qtyTotal: 0,
        amtTotal: 0,
      });
      order.push(key);
    }
    const g = byDoc.get(key)!;
    g.rows.push(r);
    g.qtyTotal += num(r.quantity);
    g.amtTotal += netOf(r);
  }

  const groups = order.map((k) => {
    const g = byDoc.get(k)!;
    g.cancelled = g.rows.length > 0 && g.rows.every(isCancelledRow);
    g.qtyTotal = round2(g.qtyTotal);
    g.amtTotal = round2(g.amtTotal);
    return g;
  });

  const grand = groups.reduce(
    (t, g) => ({ qty: t.qty + g.qtyTotal, amount: t.amount + g.amtTotal }),
    { qty: 0, amount: 0 }
  );

  return { groups, grand: { qty: round2(grand.qty), amount: round2(grand.amount) } };
}

function groupHeadParts(g: SrGroup): string[] {
  const parts = [
    `Return No = ${g.doc_no}`,
    `Date = ${dateText(g.doc_date)}`,
    `Customer = ${g.customer}`,
  ];
  if (g.payment_terms) parts.push(`Payment Term = ${g.payment_terms}`);
  if (g.prepared_by) parts.push(`Prepared By = ${g.prepared_by}`);
  if (g.cancelled) parts.push("Status = Cancelled");
  return parts;
}

function productText(r: ReportRow): string {
  return `${text(r.prod_code)} ${text(r.prod_name)}${r.det_remarks ? ` — ${text(r.det_remarks)}` : ""}`.trim();
}

// ─── HTML renderer ──────────────────────────────────────────────────────────

const SRL_EXTRA_CSS = `
  .srl-listing { font-size: 9.5px; line-height: 1.25; color: #1e293b; }

  /* Blue separator line below company logo / address */
  .report-header-line {
    border-top: 2px solid #0b4ca1;
    margin: 4px 0 10px 0;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
`;

const S = {
  head:  "background:#dce6f4 !important;color:#0b3d91 !important;font-weight:700;padding:6px 8px;border-left:3px solid #0b4ca1;-webkit-print-color-adjust:exact;print-color-adjust:exact;",
  total: "background:#f4f7fb !important;color:#0b3d91 !important;font-weight:700;padding:5px 6px;border-top:1px solid #c5d5ea;-webkit-print-color-adjust:exact;print-color-adjust:exact;",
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
  return `<h1 class="center srl-title" style="margin:0 0 6px 0;padding:0;text-align:center;font-size:16px;font-weight:800;color:#0b4ca1;line-height:1.2;"><u>${escapeHtml(REPORT_TITLE.toUpperCase())} - ${escapeHtml(typeLabel.toUpperCase())}</u></h1>`;
}

// Details columns: Product, Unit, Qty, Unit Rate, Disc, Amount
const COLS = 6;
const LABEL_COLS = 2; // label spans Product + Unit

/** Summary: one row per sales return */
function renderSummaryBody(rows: ReportRow[]): string {
  const { groups, grand } = groupByReturn(rows);

  const lines = groups.map((g) => `
    <tr>
      <td style="${S.td}">${escapeHtml(g.doc_no)}${g.cancelled ? " (Cancelled)" : ""}</td>
      <td style="${S.td}">${escapeHtml(dateText(g.doc_date))}</td>
      <td style="${S.td}">${escapeHtml(g.customer)}</td>
      <td style="${S.td}">${escapeHtml(g.payment_terms)}</td>
      <td class="right num" style="${S.tdR}">${qtyFmt(g.qtyTotal)}</td>
      <td class="right num" style="${S.tdR}">${amtFmt(g.amtTotal)}</td>
    </tr>`).join("");

  const grandRow = `
    <tr class="grand-total-row">
      <td colspan="4" style="${BOX_L}">Grand Total</td>
      <td class="right num" style="${BOX_BASE} text-align:right;">${qtyFmt(grand.qty)}</td>
      <td class="right num" style="${BOX_R} text-align:right;">${amtFmt(grand.amount)}</td>
    </tr>`;

  return `
  <div class="srl-listing" style="font-size:9.5px;line-height:1.25;color:#1e293b;">
    ${reportTitleHtml("Summary")}
    <table class="data-table srl-summary" style="margin-top:8px;border-collapse:collapse;width:100%;table-layout:fixed;">
      <colgroup><col style="width:17%"/><col style="width:12%"/><col style="width:29%"/><col style="width:16%"/><col style="width:11%"/><col style="width:15%"/></colgroup>
      <thead><tr>
        <th style="${S.th}">Return No</th>
        <th style="${S.th}">Date</th>
        <th style="${S.th}">Customer</th>
        <th style="${S.th}">Payment Term</th>
        <th class="right" style="${S.thR}">Total Qty</th>
        <th class="right" style="${S.thR}">Amount</th>
      </tr></thead>
      <tbody>${lines}</tbody>
      <tbody>${grandRow}</tbody>
    </table>
  </div>`;
}

/** Details: product lines grouped by sales return */
function renderDetailsBody(rows: ReportRow[]): string {
  const { groups, grand } = groupByReturn(rows);

  const groupsHtml = groups
    .map((g) => {
      const lines = g.rows
        .map(
          (r) => `
        <tr>
          <td style="${S.td}">${escapeHtml(productText(r))}</td>
          <td style="${S.td}">${escapeHtml(r.p_uom)}</td>
          <td class="right num" style="${S.tdR}">${qtyFmt(r.quantity)}</td>
          <td class="right num" style="${S.tdR}">${amtFmt(r.unit_price)}</td>
          <td class="right num" style="${S.tdR}">${amtFmt(lineDiscOf(r))}</td>
          <td class="right num" style="${S.tdR}">${amtFmt(netOf(r))}</td>
        </tr>`
        )
        .join("");

      return `
      <tbody style="break-inside:avoid;page-break-inside:avoid;">
        <tr class="group-head-row">
          <td colspan="${COLS}" style="${S.head}">${groupHeadParts(g).map(escapeHtml).join(" &nbsp;|&nbsp; ")}</td>
        </tr>
        ${lines}
        <tr class="subtotal-row">
          <td colspan="${LABEL_COLS}" style="${S.total}">Total for : ${escapeHtml(g.doc_no)}</td>
          <td class="right num" style="${S.total} text-align:right;">${qtyFmt(g.qtyTotal)}</td>
          <td colspan="2" style="${S.total}"></td>
          <td class="right num" style="${S.total} text-align:right;">${amtFmt(g.amtTotal)}</td>
        </tr>
      </tbody>`;
    })
    .join("");

  const grandHtml = `
    <tr class="grand-total-row">
      <td colspan="${LABEL_COLS}" style="${BOX_L}">Grand Total</td>
      <td class="right num" style="${BOX_BASE} text-align:right;">${qtyFmt(grand.qty)}</td>
      <td colspan="2" style="${BOX_BASE}"></td>
      <td class="right num" style="${BOX_R} text-align:right;">${amtFmt(grand.amount)}</td>
    </tr>`;

  return `
  <div class="srl-listing" style="font-size:9.5px;line-height:1.25;color:#1e293b;">
    ${reportTitleHtml("Details")}
    <table class="data-table srl-items" style="margin-top:8px;border-collapse:collapse;width:100%;table-layout:fixed;">
      <colgroup><col style="width:40%"/><col style="width:9%"/><col style="width:12%"/><col style="width:13%"/><col style="width:12%"/><col style="width:14%"/></colgroup>
      <thead>
        <tr>
          <th style="${S.th}">Product / Description</th>
          <th style="${S.th}">Unit</th>
          <th class="right" style="${S.thR}">Qty</th>
          <th class="right" style="${S.thR}">Unit Rate</th>
          <th class="right" style="${S.thR}">Disc</th>
          <th class="right" style="${S.thR}">Amount</th>
        </tr>
      </thead>
      ${groupsHtml}
      <tbody>${grandHtml}</tbody>
    </table>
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
  groupHead: {
    font: { bold: true, sz: 10, color: { rgb: "FF0B3D91" } },
    fill: { fgColor: { rgb: "FFDCE6F4" } },
    alignment: { horizontal: "left", vertical: "center" },
  },
  groupTotal: {
    font: { bold: true, sz: 10, color: { rgb: "FF0B3D91" } },
    fill: { fgColor: { rgb: "FFF4F7FB" } },
    alignment: { horizontal: "left", vertical: "center" },
  },
  groupTotalNum: {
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

  interface FontDef { bold?: boolean; italic?: boolean; sz?: number; color?: string }
  interface FillDef { color?: string }
  interface BorderDef { top?: string; bottom?: string; left?: string; right?: string }
  interface XfDef { fontId: number; fillId: number; borderId: number; numFmtId: number; align?: string; wrap?: boolean }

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

function buildSalesReturnListingExcel(rows: ReportRow[], loginId: string, reportType: string): Buffer {
  const printDateTime = new Date().toLocaleString("en-GB", {
    day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });

  const { groups, grand } = groupByReturn(rows);
  const isSummary = reportType !== "DETAILS";
  const typeLabel = isSummary ? "SUMMARY" : "DETAILS";
  const COL_COUNT = 6;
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
    xlCell(`Print User: ${loginId}`, "meta"), null, null,
  ]);
  mergeRow(1, 0, 2);
  mergeRow(1, 3, 5);

  rows_.push(blanks(COL_COUNT));

  if (isSummary) {
    rows_.push([
      xlCell("Return No", "header"), xlCell("Date", "header"), xlCell("Customer", "header"),
      xlCell("Payment Term", "header"), xlCell("Total Qty", "header"), xlCell("Amount", "header"),
    ]);

    groups.forEach((g) => {
      rows_.push([
        xlCell(`${g.doc_no}${g.cancelled ? " (Cancelled)" : ""}`, "data"),
        xlCell(dateText(g.doc_date), "data"),
        xlCell(g.customer, "data"),
        xlCell(g.payment_terms, "data"),
        xlCell(g.qtyTotal, "dataNum"),
        xlCell(g.amtTotal, "dataNum"),
      ]);
    });

    rows_.push(blanks(COL_COUNT));

    const gr = rows_.length;
    rows_.push([
      xlCell("Grand Total", "grandTotal"), null, null, null,
      xlCell(grand.qty, "grandTotalNum"), xlCell(grand.amount, "grandTotalNum"),
    ]);
    mergeRow(gr, 0, 3);
  } else {
    rows_.push([
      xlCell("Product / Description", "header"), xlCell("Unit", "header"), xlCell("Qty", "header"),
      xlCell("Unit Rate", "header"), xlCell("Disc", "header"), xlCell("Amount", "header"),
    ]);

    groups.forEach((g) => {
      const hr = rows_.length;
      rows_.push([xlCell(groupHeadParts(g).join("   |   "), "groupHead"), ...blanks(COL_COUNT - 1)]);
      mergeRow(hr);

      g.rows.forEach((r) => {
        rows_.push([
          xlCell(productText(r), "data"),
          xlCell(text(r.p_uom), "data"),
          xlCell(num(r.quantity), "dataNum"),
          xlCell(num(r.unit_price), "dataNum"),
          xlCell(lineDiscOf(r), "dataNum"),
          xlCell(netOf(r), "dataNum"),
        ]);
      });

      const tr = rows_.length;
      rows_.push([
        xlCell(`Total for : ${g.doc_no}`, "groupTotal"), null,
        xlCell(g.qtyTotal, "groupTotalNum"), xlCell("", "groupTotal"), xlCell("", "groupTotal"),
        xlCell(g.amtTotal, "groupTotalNum"),
      ]);
      mergeRow(tr, 0, 1);
    });

    rows_.push(blanks(COL_COUNT));

    const gr = rows_.length;
    rows_.push([
      xlCell("Grand Total", "grandTotal"), null,
      xlCell(grand.qty, "grandTotalNum"), xlCell("", "grandTotal"), xlCell("", "grandTotal"),
      xlCell(grand.amount, "grandTotalNum"),
    ]);
    mergeRow(gr, 0, 1);
  }

  // Footer
  rows_.push([...blanks(COL_COUNT - 1), xlCell("Powered by Bayanat Technology", "footer")]);

  return buildXlsx(
    "Sales Return Listing",
    isSummary ? [18, 12, 34, 20, 14, 16] : [48, 10, 14, 14, 14, 16],
    rows_,
    merges
  );
}

// ─── Route handlers ─────────────────────────────────────────────────────────

export const getSalesReturnListingReportHtml = async (req: RequestWithUser, res: Response): Promise<void> => {
  try {
    const params = extractParams(req);
    validateParams(params);

    const rows = await loadSalesReturnListingData(req, params);
    if (!rows.length) throw reportError(NO_DATA_MESSAGE, 404);

    const companyCode = resolveCompanyCode(req, params);

    const headerHtml =
      (await reportHeader({ company_code: companyCode, req })) +
      `<div class="report-header-line"></div>`;
    const footerHtml = reportFooter({
      reportName: REPORT_NAME,
      userName: params.loginid,
      endLabel: "Powered by Bayanat Technology",
    });
    const bodyHtml = (params.report_type === "DETAILS"
      ? renderDetailsBody(rows)
      : renderSummaryBody(rows)
    ).replace(/>\s+</g, "><");

    const html = buildReportDocument({
      title: REPORT_TITLE,
      headerHtml,
      bodyHtml,
      footerHtml,
      extraCss: SRL_EXTRA_CSS,
      autoPrint: false,
      showPrintButton: true,
      orientation: "portrait",
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  } catch (error: any) {
    sendReportError(res, error, "Sales Return Listing HTML error:");
  }
};

export const getSalesReturnListingReportExcel = async (req: RequestWithUser, res: Response): Promise<void> => {
  try {
    const params = extractParams(req);
    validateParams(params);

    const rows = await loadSalesReturnListingData(req, params);
    if (!rows.length) throw reportError(NO_DATA_MESSAGE, 404);

    const buffer = buildSalesReturnListingExcel(rows, params.loginid, params.report_type);

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="Sales_Return_Listing.xlsx"');
    res.end(buffer);
  } catch (error: any) {
    sendReportError(res, error, "Sales Return Listing Excel error:");
  }
};