import { Response } from "express";
import oracledb from "oracledb";
const AdmZip = require("adm-zip");
import TenantManager from "../../../../database/TenantManager";
import { getCurrentTenantId } from "../../../../middleware/tenantContext.middleware";
import { RequestWithUser } from "../../../../interfaces/common.interface";
import {
  reportHeader,
  reportFooter,
  buildReportDocument,
} from "../../../common/report_common";
import { resolvedPlBlCodeSql, getCompanyDecimals } from "./plBlCodeFallback";

// ─── Types ────────────────────────────────────────────────────────────────────

type ReportRow = Record<string, any>;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function text(v: unknown): string {
  if (v == null) return "";
  return String(v);
}

function amount(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function fmtNumber(n: number, decimals = 3): string {
  const abs = Math.abs(n);
  const fmt = abs.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return n < 0 ? `(${fmt})` : fmt;
}

function dateText(v: unknown): string {
  if (!v) return "";
  const d = new Date(String(v));
  return isNaN(d.getTime())
    ? String(v).substring(0, 10)
    : d.toLocaleDateString("en-GB", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
      });
}

function escapeHtml(v: unknown): string {
  return text(v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function escapeXml(v: unknown): string {
  return text(v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function normalize(rows: any[] = []): ReportRow[] {
  return rows.map((row) =>
    Object.keys(row).reduce((acc: ReportRow, key) => {
      acc[key.toLowerCase()] = row[key];
      return acc;
    }, {})
  );
}

// ─── DB helpers ───────────────────────────────────────────────────────────────

async function getConn(req: RequestWithUser): Promise<oracledb.Connection> {
  let tenantId = getCurrentTenantId();
  if (!tenantId && req.user?.loginid)
    tenantId = await TenantManager.getTenantForUser(req.user.loginid);
  if (!tenantId)
    throw Object.assign(
      new Error("Unable to determine tenant database"),
      { status: 400 }
    );
  return TenantManager.getConnection(tenantId);
}

async function closeConn(conn?: oracledb.Connection) {
  if (conn) try { await conn.close(); } catch (e) { console.warn("closeConn:", e); }
}

// ─── Param parser ─────────────────────────────────────────────────────────────

function parseCommon(req: RequestWithUser) {
  const companyCode = text(req.body.company_code || req.user?.company_code);
  const fromDate = text(req.body.from_date);
  const toDate = text(req.body.to_date);
  const divisionCode = text(req.body.division_code || "All");

  if (!companyCode || !fromDate || !toDate)
    throw Object.assign(
      new Error("company_code, from_date, and to_date are required"),
      { status: 400 }
    );

  return { companyCode, fromDate, toDate, divisionCode };
}

// ─── Drilldown-only CSS ───────────────────────────────────────────────────────

/**
 * Drilldown-only CSS (L2 account summary + L3 ledger).
 *
 * FIXES in this version
 * ─────────────────────
 * 1. HEADER ALIGNMENT — report_common ships `table.data-table th { text-align:center }`
 *    which has HIGHER specificity than the shared `.num` / `.right` utilities, so
 *    <th class="num"> headers (Debit / Credit / Closing / Balance) stayed centered
 *    while the numbers below them were right-aligned. The rules below use
 *    `table.data-table.ledger-table th.num` (higher specificity) so headers now
 *    line up with their numbers.
 * 2. FIXED COLUMN GRID — `table-layout: fixed` + <colgroup> percentages, so the
 *    colspan'd rows (Opening / Total / Closing / Grand Total) always sit under the
 *    correct columns regardless of cell content.
 * 3. PRINT COLORS — `print-color-adjust: exact` so the blue Grand-Total row and the
 *    grey header/section fills are actually printed. Without it, the white text of
 *    the Grand-Total row printed on a white background (looked light grey / invisible).
 * 4. `.strong` was 800 weight which falls back to an ultra-heavy face when Inter is
 *    not installed — scoped to 700 inside the ledger table.
 */
const DRILLDOWN_EXTRA_CSS = `
  /* These drilldown tables (A/C summary, ledger) are wide — print landscape */
  @page { size: A4 landscape; margin: 10mm; }

  .doc-title-row {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    flex-wrap: wrap;
    gap: 12px;
    margin: 4px 0 10px 0;
  }
  .doc-title-row h1 {
    margin: 0;
    font-size: 15px;
    font-weight: 800;
    color: #0b4ca1;
    flex: 1 1 auto;
    min-width: 0;
    word-wrap: break-word;
  }
  .doc-title-row .doc-meta {
    flex: 0 0 auto;
    white-space: nowrap;
    text-align: right;
    font-size: 10.5px;
    color: #475569;
    line-height: 1.55;
  }
  .doc-title-row .doc-meta b { color: #0f172a; }

  .drill-hint {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 10px;
    color: #475569;
    background: #f8fafc;
    border: 1px solid #e2e8f0;
    border-radius: 8px;
    padding: 4px 10px;
    margin-bottom: 8px;
  }

  /* ── Fixed column grid ─────────────────────────────────────────── */
  table.data-table.ledger-table {
    table-layout: fixed;
    width: 100%;
  }
  table.data-table.ledger-table th,
  table.data-table.ledger-table td {
    overflow-wrap: anywhere;
    word-break: break-word;
  }

  /* ── Alignment (beats report_common's th { text-align:center }) ── */
  table.data-table.ledger-table th.left,
  table.data-table.ledger-table td.left   { text-align: left; }
  table.data-table.ledger-table th.center,
  table.data-table.ledger-table td.center { text-align: center; }
  table.data-table.ledger-table th.num,
  table.data-table.ledger-table td.num,
  table.data-table.ledger-table th.right,
  table.data-table.ledger-table td.right  { text-align: right; }

  table.data-table td.code { font-family: "Courier New", monospace; font-size: 10px; }

  /* Bold weight inside ledger tables */
  table.data-table.ledger-table .strong { font-weight: 700; }

  /* Only unique colors/backgrounds/borders here */
  table.data-table tr.ac-header td {
    background: #f1f5f9;
    color: #0f172a;
    border-top: 2px solid #475569;
    border-bottom: 1px solid #475569;
  }
  table.data-table tr.subtotal-row td { border-top: 1px solid #475569; }
  table.data-table tr.closing-row td {
    border-top: 1px solid #475569;
    background: #f8fafc;
  }
  table.data-table tr.grand-total-row td {
    font-size: 11px;
    color: #fff;
    background: #0b4ca1;
    border-top: 2px solid #0b4ca1;
    border-bottom: 2px solid #0b4ca1;
  }
  table.data-table tr.total-row td {
    background: #f1f5f9;
    border-top: 2px solid #475569;
  }
  table.data-table tr.data-row:hover td { background: #f0f9f5; cursor: pointer; }
  .balance-neg { color: #b91c1c; }

  .doc-link-wrap { display: inline-flex; align-items: center; gap: 4px; }
  .doc-open-link { color: #00378c; font-weight: 700; text-decoration: underline; cursor: pointer; }
  .doc-open-link:hover { color: #0b4ca1; }
  .doc-screen-btn { display: inline-flex; align-items: center; justify-content: center; width: 15px; height: 15px; border-radius: 3px; background: #e2e8f0; border: 1px solid #cbd5e1; color: #1e293b; font-size: 10px; line-height: 1; font-weight: 700; cursor: pointer; padding: 0; transition: all 0.15s ease; }
  .doc-screen-btn:hover { background: #00378c; color: #ffffff; border-color: #00378c; }

  /* ── Print ─────────────────────────────────────────────────────── */
  @media print {
    /* print the background fills + white-on-blue text exactly as on screen */
    * {
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }

    table.data-table thead { display: table-header-group; }
    table.data-table tfoot { display: table-footer-group; }

    /* a row is never split across two pages */
    table.data-table tr {
      break-inside: avoid;
      page-break-inside: avoid;
    }

    /* heading row must not be stranded alone at the bottom of a page */
    table.data-table tr.ac-header {
      break-after: avoid;
      page-break-after: avoid;
    }
  }
`;

function renderDrilldownBody(opts: {
  title: string;
  tableHtml: string;
  showDrillHint?: boolean;
  hintText?: string;
  fromDate: string;
  toDate: string;
  divisionCode: string;
  drillScript?: string;
}): string {
  const {
    title, tableHtml, showDrillHint = false, hintText = "",
    fromDate, toDate, divisionCode, drillScript = "",
  } = opts;

  return `
    <div class="doc-title-row">
      <h1>${escapeHtml(title)}</h1>
      <div class="doc-meta">
        <div><b>Period:</b> ${escapeHtml(dateText(fromDate))} &ndash; ${escapeHtml(dateText(toDate))}</div>
        <div><b>Division:</b> ${escapeHtml(divisionCode)}</div>
      </div>
    </div>

    ${showDrillHint ? `
    <div class="drill-hint">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
        <circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/>
      </svg>
      ${escapeHtml(hintText)}
    </div>` : ""}

    ${tableHtml}
    ${drillScript}
  `;
}

// ─── XLSX styles ──────────────────────────────────────────────────────────────

function buildSummaryStylesXml(decimals = 3): string {
  const numFmtCode = decimals === 0 ? "#,##0" : `#,##0.${"0".repeat(decimals)}`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1"><numFmt numFmtId="164" formatCode="${numFmtCode}"/></numFmts>
  <fonts count="5">
    <font><sz val="10"/><name val="Arial"/></font>
    <font><b/><sz val="13"/><color rgb="FF000000"/><name val="Arial"/></font>
    <font><b/><sz val="10"/><color rgb="FF000000"/><name val="Arial"/></font>
    <font><b/><sz val="10"/><color rgb="FF000000"/><name val="Arial"/></font>
    <font><b/><sz val="10"/><color rgb="FF000000"/><name val="Arial"/></font>
  </fonts>
  <fills count="2">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
  </fills>
  <borders count="4">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FF000000"/></left>
      <right style="thin"><color rgb="FF000000"/></right>
      <top style="thin"><color rgb="FF000000"/></top>
      <bottom style="thin"><color rgb="FF000000"/></bottom>
      <diagonal/>
    </border>
    <border><left/><right/><top/><bottom style="thin"><color rgb="FF000000"/></bottom><diagonal/></border>
    <border>
      <left style="medium"><color rgb="FF000000"/></left>
      <right style="medium"><color rgb="FF000000"/></right>
      <top style="medium"><color rgb="FF000000"/></top>
      <bottom style="medium"><color rgb="FF000000"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="8">
    <xf numFmtId="0"   fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0"   fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0"   fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="center"/></xf>
    <xf numFmtId="0"   fontId="3" fillId="0" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0"   fontId="0" fillId="0" borderId="2" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top"/></xf>
    <xf numFmtId="0"   fontId="4" fillId="0" borderId="3" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="164" fontId="4" fillId="0" borderId="3" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right"/></xf>
  </cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;
}

// ─── XLSX zip builder ─────────────────────────────────────────────────────────

function buildXlsxZip(sheetXml: string, stylesXml: string, sheetName: string): Buffer {
  const safe = sheetName.replace(/[\\/?*[\]]/g, "_").substring(0, 31);

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="${escapeXml(safe)}" sheetId="1" r:id="rId1"/></sheets>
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
  zip.addFile("[Content_Types].xml",        Buffer.from(contentTypes));
  zip.addFile("_rels/.rels",                Buffer.from(rels));
  zip.addFile("xl/workbook.xml",            Buffer.from(workbookXml));
  zip.addFile("xl/_rels/workbook.xml.rels", Buffer.from(workbookRels));
  zip.addFile("xl/worksheets/sheet1.xml",   Buffer.from(sheetXml));
  zip.addFile("xl/styles.xml",              Buffer.from(stylesXml));
  return zip.toBuffer();
}

// ─── Response helpers ─────────────────────────────────────────────────────────

function sendExcel(res: Response, buffer: Buffer, filename: string) {
  res.setHeader(
    "Content-Type",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  );
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.end(buffer);
}

// ═══════════════════════════════════════════════════════════════════════════════
// LEVEL 2 — Account Summary
// Columns: A/C Code | A/C Name | Debit | Credit | Closing
//
// FIX: MS_ACCODES is now joined on company_code as well as ac_code (same as the
//      Level-1 query). Without it, an ac_code that exists in more than one
//      company multiplies the VW_AC_FINANCE_POSTING_DETAIL rows and inflates every SUM.
// ═══════════════════════════════════════════════════════════════════════════════

const L2_SQL = `
  SELECT
    VW_AC_FINANCE_POSTING_DETAIL.company_code,
    VW_AC_FINANCE_POSTING_DETAIL.ac_code,
    MAX(MS_ACCODES.ac_name)                                          ac_name,
    SUM(CASE WHEN sign_ind > 0 THEN lcur_amount ELSE 0 END)          debit_amount,
    SUM(CASE WHEN sign_ind < 0 THEN lcur_amount ELSE 0 END)          credit_amount,
    SUM(ROUND(lcur_amount * sign_ind, 3))                            closing_amount,
    VW_AC_FINANCE_POSTING_DETAIL.div_code
  FROM
    VW_AC_FINANCE_POSTING_DETAIL,
    MS_ACCODES
  WHERE
        VW_AC_FINANCE_POSTING_DETAIL.ac_code      = MS_ACCODES.ac_code
    AND VW_AC_FINANCE_POSTING_DETAIL.company_code = MS_ACCODES.company_code
    AND VW_AC_FINANCE_POSTING_DETAIL.company_code = :companyCode
    AND VW_AC_FINANCE_POSTING_DETAIL.doc_date    >= TO_DATE(:fromDate, 'YYYY-MM-DD')
    AND VW_AC_FINANCE_POSTING_DETAIL.doc_date    <  TO_DATE(:toDate,   'YYYY-MM-DD') + 1
    AND ${resolvedPlBlCodeSql("MS_ACCODES")}     = :plCode
    AND VW_AC_FINANCE_POSTING_DETAIL.doc_type    <> 'EJV'
    AND VW_AC_FINANCE_POSTING_DETAIL.doc_type    <> 'UJV'
    AND NVL(VW_AC_FINANCE_POSTING_DETAIL.cancelled, 'N') <> 'Y'
    AND ('All' = :divisionCode OR VW_AC_FINANCE_POSTING_DETAIL.div_code = :divisionCode)
  GROUP BY
    VW_AC_FINANCE_POSTING_DETAIL.div_code,
    VW_AC_FINANCE_POSTING_DETAIL.company_code,
    VW_AC_FINANCE_POSTING_DETAIL.ac_code
  ORDER BY
    VW_AC_FINANCE_POSTING_DETAIL.ac_code
`;

export const getPnlDrilldownL2 = async (
  req: RequestWithUser,
  res: Response
): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    const { companyCode, fromDate, toDate, divisionCode } = parseCommon(req);
    const plCode = text(req.body.pl_code);
    if (!plCode) throw Object.assign(new Error("pl_code is required"), { status: 400 });

    conn = await getConn(req);
    const [decimals, result] = await Promise.all([
      getCompanyDecimals(conn, companyCode, 3),
      conn.execute(
        L2_SQL,
        { companyCode, fromDate, toDate, plCode, divisionCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      ),
    ]);
    const rows = normalize(result.rows as any[]);

    const totals = rows.reduce(
      (acc, r) => ({
        debit:   acc.debit   + amount(r.debit_amount),
        credit:  acc.credit  + amount(r.credit_amount),
        closing: acc.closing + amount(r.closing_amount),
      }),
      { debit: 0, credit: 0, closing: 0 }
    );

    const dataRows = rows.map((r) =>
      `<tr class="data-row" data-accode="${escapeHtml(r.ac_code)}">
        <td class="center code">${escapeHtml(r.ac_code)}</td>
        <td class="left">${escapeHtml(r.ac_name)}</td>
        <td class="num">${escapeHtml(fmtNumber(amount(r.debit_amount), decimals))}</td>
        <td class="num">${escapeHtml(fmtNumber(amount(r.credit_amount), decimals))}</td>
        <td class="num strong">${escapeHtml(fmtNumber(amount(r.closing_amount), decimals))}</td>
      </tr>`
    ).join("") || `<tr><td colspan="5" class="center muted">No data found</td></tr>`;

    const tableHtml = `
      <table class="data-table ledger-table">
        <colgroup>
          <col style="width:12%" />
          <col style="width:40%" />
          <col style="width:16%" />
          <col style="width:16%" />
          <col style="width:16%" />
        </colgroup>
        <thead>
          <tr>
            <th class="center">A/C Code</th>
            <th class="left">A/C Name</th>
            <th class="num">Debit</th>
            <th class="num">Credit</th>
            <th class="num">Closing</th>
          </tr>
        </thead>
        <tbody>${dataRows}</tbody>
        <tfoot>
          <tr class="total-row">
            <td colspan="2" class="right strong" style="padding-right:12px">Total :</td>
            <td class="num strong">${escapeHtml(fmtNumber(totals.debit, decimals))}</td>
            <td class="num strong">${escapeHtml(fmtNumber(totals.credit, decimals))}</td>
            <td class="num strong">${escapeHtml(fmtNumber(totals.closing, decimals))}</td>
          </tr>
        </tfoot>
      </table>`;

    // Drill L2 -> L3
    const drillScript = `
    <script>
      (function () {
        var COMPANY_CODE  = ${JSON.stringify(companyCode)};
        var FROM_DATE     = ${JSON.stringify(fromDate)};
        var TO_DATE       = ${JSON.stringify(toDate)};
        var DIVISION_CODE = ${JSON.stringify(divisionCode)};

        document.querySelectorAll("tr.data-row[data-accode]").forEach(function (tr) {
          tr.addEventListener("click", function () {
            var acCode = tr.getAttribute("data-accode");
            window.parent.postMessage({
              type:          "PNL_DRILL_DOWN",
              drillLevel:    "l3",
              company_code:  COMPANY_CODE,
              from_date:     FROM_DATE,
              to_date:       TO_DATE,
              division_code: DIVISION_CODE,
              ac_code:       acCode,
            }, "*");
          });
        });
      })();
    </script>`;

    const title = `Profit & Loss for the Period ${dateText(fromDate)} - ${dateText(toDate)} ( Division : ${divisionCode}) (${plCode})`;
    const userName = req.user?.loginid ?? "";

    const headerHtml = await reportHeader({ company_code: companyCode, req });
    const bodyHtml = renderDrilldownBody({
      title,
      tableHtml,
      showDrillHint: true,
      hintText: "Click any row to drill down to transaction detail",
      fromDate,
      toDate,
      divisionCode,
      drillScript,
    });
    const footerHtml = reportFooter({
      reportName: "rpt_profit_loss",
      userName,
      endLabel: "Powered by Bayanat Technology",
    });

    const html = buildReportDocument({
      title: `P&L Account Summary - ${plCode}`,
      headerHtml,
      bodyHtml,
      footerHtml,
      extraCss: DRILLDOWN_EXTRA_CSS,
      autoPrint: req.query.print !== "false",
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  } catch (error: any) {
    console.error("P&L Drilldown L2 error:", error);
    res.status(error.status || 500).json({ success: false, message: error.message });
  } finally {
    await closeConn(conn);
  }
};

export const getPnlDrilldownL2Excel = async (
  req: RequestWithUser,
  res: Response
): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    const { companyCode, fromDate, toDate, divisionCode } = parseCommon(req);
    const plCode = text(req.body.pl_code);
    if (!plCode) throw Object.assign(new Error("pl_code is required"), { status: 400 });

    conn = await getConn(req);
    const [decimals, result] = await Promise.all([
      getCompanyDecimals(conn, companyCode, 3),
      conn.execute(
        L2_SQL,
        { companyCode, fromDate, toDate, plCode, divisionCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      ),
    ]);
    const rows = normalize(result.rows as any[]);

    const totals = rows.reduce(
      (acc, r) => ({
        debit:   acc.debit   + amount(r.debit_amount),
        credit:  acc.credit  + amount(r.credit_amount),
        closing: acc.closing + amount(r.closing_amount),
      }),
      { debit: 0, credit: 0, closing: 0 }
    );

    const printDateTime = new Date().toLocaleString("en-GB", {
      day: "2-digit", month: "2-digit", year: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: false,
    });

    const SHD = 1, SMT = 2, STH = 3, STX = 4, SNM = 5, STL = 6, STN = 7;

    const colWidths = [14, 40, 16, 16, 16];
    const colXml = colWidths
      .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
      .join("");

    const sheetData_rows: any[][] = [
      [`AL MADINA LOGISTICS — P&L Account Summary (PL: ${plCode})`, "", "", "", ""],
      [],
      [`Period: ${dateText(fromDate)} – ${dateText(toDate)}  |  Division: ${divisionCode}  |  User: ${req.user?.loginid ?? ""}  |  Date: ${printDateTime}`, "", "", "", ""],
      [],
      ["A/C Code", "A/C Name", "Debit", "Credit", "Closing"],
    ];

    const DATA_START = sheetData_rows.length + 1;
    rows.forEach((r) => {
      sheetData_rows.push([
        text(r.ac_code),
        text(r.ac_name),
        amount(r.debit_amount),
        amount(r.credit_amount),
        amount(r.closing_amount),
      ]);
    });
    if (!rows.length) sheetData_rows.push(["", "No data found", "", "", ""]);

    const TOTAL_ROW = sheetData_rows.length + 1;
    sheetData_rows.push(["Total :", "", totals.debit, totals.credit, totals.closing]);

    function xc(v: unknown, s: number, ref: string): string {
      if (typeof v === "number") return `<c r="${ref}" s="${s}"><v>${v}</v></c>`;
      return `<c r="${ref}" s="${s}" t="inlineStr"><is><t>${escapeXml(v ?? "")}</t></is></c>`;
    }

    const merges = ["A1:E1", "A3:E3", `A${TOTAL_ROW}:B${TOTAL_ROW}`];
    let sheetData = "";

    sheetData_rows.forEach((row, ri) => {
      const rn = ri + 1;
      if (!row || !row.length) return;
      let rowXml = `<row r="${rn}"${rn === 1 ? ` ht="22" customHeight="1"` : ""}>`;
      row.forEach((v, ci) => {
        if (v === "" || v === null || v === undefined) return;
        const ref = String.fromCharCode(65 + ci) + rn;
        let s = 0;
        if (rn === 1) s = SHD;
        else if (rn === 3) s = SMT;
        else if (rn === 5) s = STH;
        else if (rn === TOTAL_ROW) s = ci < 2 ? STL : STN;
        else if (rn >= DATA_START && ci >= 2) s = SNM;
        else if (rn >= DATA_START) s = STX;
        rowXml += xc(v, s, ref);
      });
      rowXml += "</row>";
      sheetData += rowXml;
    });

    const mergeXml = `<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m}"/>`).join("")}</mergeCells>`;

    const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetFormatPr defaultRowHeight="15"/>
  <cols>${colXml}</cols>
  <sheetData>${sheetData}</sheetData>
  ${mergeXml}
</worksheet>`;

    const buffer = buildXlsxZip(sheetXml, buildSummaryStylesXml(decimals), "Account Summary");
    sendExcel(res, buffer, `pnl_l2_${plCode}_${fromDate}_${toDate}.xlsx`.replace(/\//g, "-"));
  } catch (error: any) {
    console.error("P&L Drilldown L2 Excel error:", error);
    res.status(error.status || 500).json({ success: false, message: error.message });
  } finally {
    await closeConn(conn);
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// LEVEL 3 — Transaction Detail (Ledger)
// Columns: A/C Code | Type | Doc No. | Doc Date | Chq No. | Chq Date | Bank | Debit | Credit | Balance
//
// FIXES:
//  • MS_ACCODES (a and b) now joined on company_code too — prevents duplicated
//    transaction rows when the same ac_code exists in more than one company.
//  • doc_type filter is now <> 'EJV' (was 'UJV'), the same filter used by
//    Level 1 and Level 2, so the ledger total reconciles with the Level-2 closing.
// ═══════════════════════════════════════════════════════════════════════════════

const L3_SQL = `
  SELECT
    d.COMPANY_CODE,
    d.DOC_TYPE,
    d.DOC_NO,
    d.DOC_DATE,
    d.AC_CODE,
    d.REMARKS,
    d.SIGN_IND,
    d.LCUR_AMOUNT,
    d.CHEQUE_NO,
    d.CHEQUE_DATE,
    a.AC_NAME,
    b.AC_NAME  bank_ac_name,
    000000000.000 op_balance,
    d.DIV_CODE
  FROM
    VW_AC_FINANCE_POSTING_DETAIL d,
    MS_ACCODES   a,
    MS_ACCODES   b
  WHERE
        d.ac_code       = a.ac_code(+)
    AND d.company_code  = a.company_code(+)
    AND d.bank_ac_code  = b.ac_code(+)
    AND d.company_code  = b.company_code(+)
    AND d.company_code  = :companyCode
    AND d.ac_code       = :acCode
    AND d.doc_date     >= TO_DATE(:fromDate, 'YYYY-MM-DD')
    AND d.doc_date     <  TO_DATE(:toDate,   'YYYY-MM-DD') + 1
    AND NVL(d.cancelled, 'N') <> 'Y'
    AND d.doc_type     <> 'EJV'
    AND d.doc_type     <> 'UJV'
    AND ('All' = :divisionCode OR d.div_code = :divisionCode)
  ORDER BY
    d.doc_date,
    d.doc_no
`;

export const getPnlDrilldownL3 = async (
  req: RequestWithUser,
  res: Response
): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    const { companyCode, fromDate, toDate, divisionCode } = parseCommon(req);
    const acCode = text(req.body.ac_code);
    if (!acCode) throw Object.assign(new Error("ac_code is required"), { status: 400 });

    conn = await getConn(req);
    const [decimals, result] = await Promise.all([
      getCompanyDecimals(conn, companyCode, 3),
      conn.execute(
        L3_SQL,
        { companyCode, acCode, fromDate, toDate, divisionCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      ),
    ]);
    const rows = normalize(result.rows as any[]);

    const acName = text(rows[0]?.ac_name ?? "");
    const opening = 0;
    let runBalance = opening;
    let totalDebit = 0;
    let totalCredit = 0;

    const txRows = rows.map((r) => {
      const signInd = amount(r.sign_ind);
      const lcur    = Math.abs(amount(r.lcur_amount));
      const debit   = signInd >= 0 ? lcur : 0;
      const credit  = signInd <  0 ? lcur : 0;
      runBalance   += debit - credit;
      totalDebit   += debit;
      totalCredit  += credit;

      const balClass = runBalance < 0 ? " balance-neg strong" : "";
      const docTypeStr = escapeHtml(text(r.doc_type));
      const docNoStr = escapeHtml(text(r.doc_no ?? ""));
      const docCellHtml = docNoStr
        ? `<span class="doc-link-wrap">
            <a href="javascript:void(0)" class="doc-open-link" title="Preview ${docTypeStr} ${docNoStr} (Audit View)" onclick="event.stopPropagation(); window.parent.postMessage({ type: 'OPEN_DOCUMENT', docType: '${docTypeStr}', docNo: '${docNoStr}' }, '*');">${docNoStr}</a>
            <button type="button" class="doc-screen-btn" title="Open directly in ${docTypeStr} operational screen" onclick="event.stopPropagation(); window.parent.postMessage({ type: 'OPEN_DOCUMENT_SCREEN', docType: '${docTypeStr}', docNo: '${docNoStr}' }, '*');">↗</button>
          </span>`
        : "-";

      return `<tr>
        <td class="center code">${escapeHtml(text(r.ac_code ?? acCode))}</td>
        <td class="center">${docTypeStr}</td>
        <td class="center">${docCellHtml}</td>
        <td class="center">${escapeHtml(dateText(r.doc_date))}</td>
        <td class="center">${escapeHtml(text(r.cheque_no ?? ""))}</td>
        <td class="center">${escapeHtml(dateText(r.cheque_date))}</td>
        <td class="left">${escapeHtml(text(r.bank_ac_name ?? ""))}</td>
        <td class="num">${debit  > 0 ? escapeHtml(fmtNumber(debit, decimals))  : ""}</td>
        <td class="num">${credit > 0 ? escapeHtml(fmtNumber(credit, decimals)) : ""}</td>
        <td class="num${balClass}">${escapeHtml(fmtNumber(runBalance, decimals))}</td>
      </tr>`;
    }).join("") || `<tr><td colspan="10" class="center muted">No transactions found</td></tr>`;

    const closing = runBalance;

    const tableHtml = `
      <table class="data-table ledger-table">
        <colgroup>
          <col style="width:10%" />
          <col style="width:5%"  />
          <col style="width:11%" />
          <col style="width:9%"  />
          <col style="width:9%"  />
          <col style="width:9%"  />
          <col style="width:13%" />
          <col style="width:11%" />
          <col style="width:11%" />
          <col style="width:12%" />
        </colgroup>
        <thead>
          <tr>
            <th class="center">A/C Code</th>
            <th class="center">Type</th>
            <th class="center">Doc No.</th>
            <th class="center">Doc Date</th>
            <th class="center">Chq No.</th>
            <th class="center">Chq Date</th>
            <th class="left">Bank</th>
            <th class="num">Debit</th>
            <th class="num">Credit</th>
            <th class="num">Balance</th>
          </tr>
        </thead>
        <tbody>
          <!-- Opening row: A/C code | A/C name (cols 2-6) | "Opening" label (Bank col) | Debit, Credit blank | opening balance under Balance -->
          <tr class="ac-header">
            <td class="code strong center">${escapeHtml(acCode)}</td>
            <td colspan="5" class="left strong">${escapeHtml(acName)}</td>
            <td class="right strong">Opening</td>
            <td></td>
            <td></td>
            <td class="num strong">${escapeHtml(fmtNumber(opening, decimals))}</td>
          </tr>
          ${txRows}
          <tr class="subtotal-row">
            <td colspan="7" class="right strong" style="padding-right:12px">Total :</td>
            <td class="num strong">${escapeHtml(fmtNumber(totalDebit, decimals))}</td>
            <td class="num strong">${escapeHtml(fmtNumber(totalCredit, decimals))}</td>
            <td></td>
          </tr>
          <!-- Closing balance sits under the Balance column -->
          <tr class="closing-row">
            <td colspan="9" class="right strong" style="padding-right:12px">Closing :</td>
            <td class="num strong">${escapeHtml(fmtNumber(closing, decimals))}</td>
          </tr>
        </tbody>
        <tfoot>
          <tr class="grand-total-row">
            <td colspan="7" class="strong" style="padding-left:12px">Grand Total :</td>
            <td class="num strong">${escapeHtml(fmtNumber(totalDebit, decimals))}</td>
            <td class="num strong">${escapeHtml(fmtNumber(totalCredit, decimals))}</td>
            <td></td>
          </tr>
        </tfoot>
      </table>`;

    const title = `Profit & Loss for the Period ${dateText(fromDate)} - ${dateText(toDate)} ( Division : ${divisionCode}) (Ledger of ${acCode})`;
    const userName = req.user?.loginid ?? "";

    const headerHtml = await reportHeader({ company_code: companyCode, req });
    const bodyHtml = renderDrilldownBody({
      title,
      tableHtml,
      showDrillHint: false,
      fromDate,
      toDate,
      divisionCode,
    });
    const footerHtml = reportFooter({
      reportName: "rpt_profit_loss",
      userName,
      endLabel: "Powered by Bayanat Technology",
    });

    const html = buildReportDocument({
      title: `P&L Ledger - ${acCode}`,
      headerHtml,
      bodyHtml,
      footerHtml,
      extraCss: DRILLDOWN_EXTRA_CSS,
      autoPrint: req.query.print !== "false",
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  } catch (error: any) {
    console.error("P&L Drilldown L3 error:", error);
    res.status(error.status || 500).json({ success: false, message: error.message });
  } finally {
    await closeConn(conn);
  }
};

export const getPnlDrilldownL3Excel = async (
  req: RequestWithUser,
  res: Response
): Promise<void> => {
  let conn: oracledb.Connection | undefined;
  try {
    const { companyCode, fromDate, toDate, divisionCode } = parseCommon(req);
    const acCode = text(req.body.ac_code);
    if (!acCode) throw Object.assign(new Error("ac_code is required"), { status: 400 });

    conn = await getConn(req);
    const [decimals, result] = await Promise.all([
      getCompanyDecimals(conn, companyCode, 3),
      conn.execute(
        L3_SQL,
        { companyCode, acCode, fromDate, toDate, divisionCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      ),
    ]);
    const rows = normalize(result.rows as any[]);

    const acName = text(rows[0]?.ac_name ?? "");
    const printDateTime = new Date().toLocaleString("en-GB", {
      day: "2-digit", month: "2-digit", year: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: false,
    });

    const SHD = 1, SMT = 2, STH = 3, STX = 4, SNM = 5, STL = 6, STN = 7;
    const colWidths = [10, 8, 10, 12, 12, 12, 22, 14, 14, 14];
    const colXml = colWidths
      .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
      .join("");

    const sheetData_rows: any[][] = [
      [`AL MADINA LOGISTICS — P&L Transaction Detail (${acCode} — ${acName})`, ...Array(9).fill("")],
      [],
      [`Period: ${dateText(fromDate)} – ${dateText(toDate)}  |  Division: ${divisionCode}  |  User: ${req.user?.loginid ?? ""}  |  Date: ${printDateTime}`, ...Array(9).fill("")],
      [],
      ["A/C Code", "Type", "Doc No.", "Doc Date", "Chq No.", "Chq Date", "Bank", "Debit", "Credit", "Balance"],
    ];

    const DATA_START = sheetData_rows.length + 1;
    let runBalance = 0;
    let totalDebit = 0;
    let totalCredit = 0;

    for (const r of rows) {
      const signInd = amount(r.sign_ind);
      const lcur    = Math.abs(amount(r.lcur_amount));
      const debit   = signInd >= 0 ? lcur : 0;
      const credit  = signInd <  0 ? lcur : 0;
      runBalance   += debit - credit;
      totalDebit   += debit;
      totalCredit  += credit;

      sheetData_rows.push([
        acCode,
        text(r.doc_type),
        text(r.doc_no ?? ""),
        dateText(r.doc_date),
        text(r.cheque_no ?? ""),
        dateText(r.cheque_date),
        text(r.bank_ac_name ?? ""),
        debit  > 0 ? debit  : "",
        credit > 0 ? credit : "",
        runBalance,
      ]);
    }
    if (!rows.length) sheetData_rows.push(["No transactions found", ...Array(9).fill("")]);

    const TOTAL_ROW = sheetData_rows.length + 1;
    sheetData_rows.push([`Total — ${acName}`, "", "", "", "", "", "", totalDebit, totalCredit, runBalance]);

    function xc(v: unknown, s: number, ref: string): string {
      if (typeof v === "number") return `<c r="${ref}" s="${s}"><v>${v}</v></c>`;
      return `<c r="${ref}" s="${s}" t="inlineStr"><is><t>${escapeXml(v ?? "")}</t></is></c>`;
    }

    const merges = ["A1:J1", "A3:J3", `A${TOTAL_ROW}:G${TOTAL_ROW}`];
    let sheetData = "";

    sheetData_rows.forEach((row, ri) => {
      const rn = ri + 1;
      if (!row || !row.length) return;
      let rowXml = `<row r="${rn}"${rn === 1 ? ` ht="20" customHeight="1"` : ""}>`;
      row.forEach((v, ci) => {
        if (v === "" || v === null || v === undefined) return;
        const ref = String.fromCharCode(65 + ci) + rn;
        let s = 0;
        if (rn === 1) s = SHD;
        else if (rn === 3) s = SMT;
        else if (rn === 5) s = STH;
        else if (rn === TOTAL_ROW) s = ci < 7 ? STL : STN;
        else if (rn >= DATA_START && ci >= 7) s = SNM;
        else if (rn >= DATA_START) s = STX;
        rowXml += xc(v, s, ref);
      });
      rowXml += "</row>";
      sheetData += rowXml;
    });

    const mergeXml = `<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m}"/>`).join("")}</mergeCells>`;

    const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetFormatPr defaultRowHeight="15"/>
  <cols>${colXml}</cols>
  <sheetData>${sheetData}</sheetData>
  ${mergeXml}
</worksheet>`;

    const buffer = buildXlsxZip(sheetXml, buildSummaryStylesXml(decimals), "Transaction Detail");
    sendExcel(res, buffer, `pnl_l3_${acCode}_${fromDate}_${toDate}.xlsx`.replace(/\//g, "-"));
  } catch (error: any) {
    console.error("P&L Drilldown L3 Excel error:", error);
    res.status(error.status || 500).json({ success: false, message: error.message });
  } finally {
    await closeConn(conn);
  }
};