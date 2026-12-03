import oracledb from "oracledb";
import { RequestWithUser } from "../../interfaces/common.interface";
import { getCurrentTenantId } from "../../middleware/tenantContext.middleware";
import TenantManager from "../../database/TenantManager";

type CompanyHeaderRow = {
  company_name: string | null;
  address1: string | null;
  address2: string | null;
  address3: string | null;
  city: string | null;
  country: string | null;
  logo: string | null;
};

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}


/* ------------------------------------------------------------------ */
/*  Amount in Words helper                                             */
/* ------------------------------------------------------------------ */
export function numberToWords(n: number): string {
  if (!Number.isFinite(n) || n === 0) return "Zero";
  n = Math.abs(Math.floor(n));
  const ones = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
  const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
  
  const chunk = (x: number): string => {
    if (x === 0) return "";
    if (x < 20) return ones[x];
    if (x < 100) return tens[Math.floor(x / 10)] + (x % 10 ? " " + ones[x % 10] : "");
    return ones[Math.floor(x / 100)] + " Hundred" + (x % 100 ? " " + chunk(x % 100) : "");
  };

  let r = "";
  const m = Math.floor(n / 1_000_000);
  const t = Math.floor((n % 1_000_000) / 1000);
  const rem = n % 1000;
  
  if (m) r += chunk(m) + " Million";
  if (t) r += (r ? " " : "") + chunk(t) + " Thousand";
  if (rem) r += (r ? " " : "") + chunk(rem);
  
  return r || "Zero";
}

function normalizeRow(row: Record<string, any> | undefined): CompanyHeaderRow | null {
  if (!row) return null;
  const out: Record<string, any> = {};
  for (const key of Object.keys(row)) out[key.toLowerCase()] = row[key];
  return out as CompanyHeaderRow;
}

async function getConn(req: RequestWithUser): Promise<oracledb.Connection> {
  let tenantId = getCurrentTenantId();
  if (!tenantId && req.user?.loginid) {
    tenantId = await TenantManager.getTenantForUser(req.user.loginid);
  }
  if (!tenantId) {
    throw Object.assign(new Error("Unable to determine tenant database"), { status: 400 });
  }
  return TenantManager.getConnection(tenantId);
}

async function closeConn(conn?: oracledb.Connection) {
  if (conn) {
    try {
      await conn.close();
    } catch (e) {
      console.warn("Close conn error:", e);
    }
  }
}

function printDateTimeNow(): string {
  return new Date().toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/* ------------------------------------------------------------------ */
/*  Base report font size                                              */
/* ------------------------------------------------------------------ */
export const REPORT_FONT_PX = 6;

/* ------------------------------------------------------------------ */
/*  Freight palette                                                    */
/* ------------------------------------------------------------------ */
export const FREIGHT_COLORS = {
  navy:         "#00378c",
  navyDeep:     "#002a6b",
  strip:        "#eaf0f8",
  stripBorder:  "#cbd5e1",
  rule:         "#cbd5e1",
  ruleSoft:     "#e2e8f0",
  rowAlt:       "#fcfdfe",
  subtotalBg:   "#f1f5f9",
  grandTotalBg: "#e2e8f0",
  text:         "#1e293b",
  muted:        "#64748b",
  label:        "#475569",
};

/* ------------------------------------------------------------------ */
/*  HEADER CSS                                                         */
/* ------------------------------------------------------------------ */
export const REPORT_HEADER_CSS = `
  .company-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 20px;
    width: 100%;
    box-sizing: border-box;
    padding: 0 0 14px 0;
    margin: 0 0 8px 0;
    border-bottom: 1.5px solid #cbd5e1;
  }
  .company-logo-wrap {
    flex: 0 0 auto;
    max-width: 220px;
    display: flex;
    align-items: center;
  }
  .company-logo {
    max-height: 64px;
    max-width: 220px;
    object-fit: contain;
    display: block;
  }
  .company-name-block {
    flex: 1 1 auto;
    text-align: right;
    min-width: 0;
  }
  .company-name {
    font-size: 20px;
    font-weight: 700;
    color: #0f172a;
    margin: 0 0 8px 0;
    line-height: 1.2;
  }
  .company-address {
    font-size: 11px;
    color: #64748b;
    line-height: 1.5;
    margin: 0;
  }
  .company-address-line {
    display: block;
  }
  .company-header--empty .company-name {
    color: #94a3b8;
  }

  /* ===== Screen-only compact header (print unaffected) ===== */
  @media screen {
    .company-header {
      gap: 12px;
      padding: 0 0 5px 0;
      margin: 0 0 4px 0;
      border-bottom-width: 1px;
    }
    .company-logo-wrap { max-width: 110px; }
    .company-logo { max-height: 30px; max-width: 110px; }
    .company-name { font-size: 12px; margin: 0 0 2px 0; line-height: 1.15; }
    .company-address { font-size: 8px; line-height: 1.25; }
  }
`;

/* ------------------------------------------------------------------ */
/*  FOOTER CSS                                                         */
/* ------------------------------------------------------------------ */
export const REPORT_FOOTER_CSS = `
  .report-footer {
    width: 100%;
    box-sizing: border-box;
    border-top: 1px solid #e2e8f0;
    padding-top: 6px;
    margin-top: 0;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    font-size: 11px;
    color: #64748b;
  }
  .report-footer .footer-left,
  .report-footer .footer-right {
    white-space: nowrap;
  }

  /* ===== Screen-only compact footer (print unaffected) ===== */
  @media screen {
    .report-footer {
      padding-top: 3px;
      gap: 8px;
      font-size: 8px;
    }
  }
`;

/* ------------------------------------------------------------------ */
/*  Applied Filters strip                                              */
/* ------------------------------------------------------------------ */
export const REPORT_APPLIED_FILTERS_CSS = `
  .applied-filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0;
    margin: 0 0 12px 0;
    padding: 7px 12px;
    background: ${FREIGHT_COLORS.strip};
    border-left: 4px solid ${FREIGHT_COLORS.navy};
    border-top: 1px solid ${FREIGHT_COLORS.ruleSoft};
    border-right: 1px solid ${FREIGHT_COLORS.ruleSoft};
    border-bottom: 1px solid ${FREIGHT_COLORS.ruleSoft};
    font-size: 10px;
    color: ${FREIGHT_COLORS.label};
  }
  .applied-filters .af-label {
    font-weight: 800;
    color: ${FREIGHT_COLORS.navy};
    margin-right: 6px;
    white-space: nowrap;
  }
  .applied-filters .af-item {
    white-space: nowrap;
  }
  .applied-filters .af-item .af-key {
    font-weight: 700;
    color: ${FREIGHT_COLORS.label};
  }
  .applied-filters .af-item .af-val {
    font-weight: 400;
    color: ${FREIGHT_COLORS.label};
  }
  .applied-filters .af-sep {
    color: ${FREIGHT_COLORS.rule};
    margin: 0 6px;
    font-weight: 700;
  }

  /* ===== Screen-only compact filters strip (print unaffected) ===== */
  @media screen {
    .applied-filters {
      margin: 0 0 6px 0;
      padding: 3px 8px;
      font-size: 8px;
      border-left-width: 3px;
    }
    .applied-filters .af-sep { margin: 0 4px; }
  }
`;

export type AppliedFilter =
  | { label: string; value: string | string[] | null | undefined }
  | { label: string; value: string | string[] | null | undefined; hidden?: boolean };

export function reportAppliedFilters(
  filters: AppliedFilter[],
  options: { includeAll?: boolean; label?: string } = {}
): string {
  const { includeAll = true, label = "Applied Filters:" } = options;
  const parts: string[] = [];

  for (const f of filters) {
    if (!f || !f.label) continue;
    const raw = f.value;
    let display = "";
    if (Array.isArray(raw)) {
      const cleaned = raw
        .map((v) => String(v ?? "").trim())
        .filter((v) => v !== "");
      display = cleaned.join(", ");
    } else if (raw != null) {
      display = String(raw).trim();
    }
    if (!display) continue;
    if (!includeAll && display.toLowerCase() === "all") continue;

    parts.push(
      `<span class="af-item"><span class="af-key">${escapeHtml(
        f.label
      )}:</span> <span class="af-val">${escapeHtml(display)}</span></span>`
    );
  }

  if (!parts.length) return "";

  const joined = parts.join(`<span class="af-sep">|</span>`);
  return `
    <div class="applied-filters">
      <span class="af-label">${escapeHtml(label)}</span>
      ${joined}
    </div>`;
}

/* ------------------------------------------------------------------ */
/*  Common report CSS — parameterized by orientation                   */
/* ------------------------------------------------------------------ */
export type ReportOrientation = "portrait" | "landscape";

/**
 * Returns the full COMMON_REPORT_CSS. Orientation is OPTIONAL:
 * - provided  → `@page` gets `size: A4 portrait|landscape`
 * - omitted   → no `size` is emitted (the report's own CSS decides)
 */
export function commonReportCss(orientation?: ReportOrientation): string {
  const pageSizeRule = orientation
    ? `size: ${orientation === "landscape" ? "A4 landscape" : "A4 portrait"};`
    : "";
  return `
  /* ===== Page setup ===== */
  @page {
    ${pageSizeRule}
    margin: 5mm;
  }

  * {
    box-sizing: border-box;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }

  body {
    margin: 0;
    color: ${FREIGHT_COLORS.text};
    font-family: Inter, "Segoe UI", "Helvetica Neue", Arial, sans-serif;
    font-size: 10.5px;
    line-height: 1.25;
    background: #fff;
  }

  /* ===== Screen: no border, hidden page-border element ===== */
  .page-border { display: none; }

  .sheet {
    padding: 0;
    border: 0;
    box-shadow: none;
    max-width: none;
  }

  .paper {
    padding: 3px;
    border: 0;
    box-shadow: none;
    max-width: none;
  }

  /* Outer shell table */
  table.report-shell {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
  }
  table.report-shell > thead > tr > td,
  table.report-shell > tfoot > tr > td,
  table.report-shell > tbody > tr > td {
    border: 0;
    padding: 0;
    vertical-align: top;
  }

  /* Report title */
  .doc-title-row { margin: 0 0 8px 0; }
  .doc-title-row h1,
  .report-title {
    margin: 0;
    font-size: 15px;
    font-weight: 800;
    color: ${FREIGHT_COLORS.navy};
    letter-spacing: 0.2px;
  }

  /* Data tables – Freight style */
  table.data-table {
    border-collapse: collapse;
    width: 100%;
    font-size: 10.5px;
    margin-top: 2px;
  }
  table.data-table th {
    background: ${FREIGHT_COLORS.navy};
    color: #ffffff;
    font-size: 10px;
    padding: 7px 6px;
    text-align: left;
    font-weight: 700;
    border: 0;
    border-bottom: 1.5px solid ${FREIGHT_COLORS.navyDeep};
  }
  table.data-table td {
    padding: 5px 6px;
    vertical-align: middle;
    border-bottom: 1px solid ${FREIGHT_COLORS.ruleSoft};
    color: ${FREIGHT_COLORS.text};
  }
  table.data-table tbody tr:nth-child(even) td { background: ${FREIGHT_COLORS.rowAlt}; }
  table.data-table tbody tr:last-child td { border-bottom: 0; }

  .right { text-align: right; }
  .center { text-align: center; }
  .num {
    text-align: right;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .strong { font-weight: 800; }
  .primary-text { color: ${FREIGHT_COLORS.navy}; font-weight: 800; }
  .muted { color: ${FREIGHT_COLORS.muted}; }

  .group { margin-top: 10px; }
  .group-title,
  .section-strip {
    background: ${FREIGHT_COLORS.strip};
    padding: 4px 6px;
    font-size: 12px;
    font-weight: 800;
    color: ${FREIGHT_COLORS.navy};
  }

  tr.subtotal-row td {
    background: ${FREIGHT_COLORS.subtotalBg};
    color: ${FREIGHT_COLORS.navy};
    font-weight: 700;
  }
  tr.grand-total-row td {
    background: ${FREIGHT_COLORS.grandTotalBg};
    color: ${FREIGHT_COLORS.navy};
    font-weight: 800;
  }

  .empty {
    border: 1px dashed ${FREIGHT_COLORS.rule};
    background: #f8fafc;
    text-align: center;
    padding: 56px;
    margin-top: 14px;
    color: ${FREIGHT_COLORS.muted};
    font-weight: 700;
  }

  .actions {
    position: fixed;
    top: 12px;
    right: 12px;
    display: flex;
    gap: 8px;
    z-index: 20;
  }
  .actions button {
    height: 34px;
    border: 1px solid ${FREIGHT_COLORS.rule};
    border-radius: 8px;
    background: white;
    font-weight: 700;
    padding: 0 13px;
    cursor: pointer;
  }
  .actions button.primary {
    background: ${FREIGHT_COLORS.navy};
    border-color: ${FREIGHT_COLORS.navy};
    color: white;
  }

  /* ================================================================ */
  /*  Screen-only compact sizing (print unaffected)                   */
  /* ================================================================ */
  @media screen {
    body { font-size: 9px; line-height: 1.2; }
    .paper { padding: 2px; }

    .doc-title-row { margin: 0 0 4px 0; }
    .doc-title-row h1,
    .report-title { font-size: 11px; }

    table.data-table { font-size: 9px; margin-top: 1px; }
    table.data-table th {
      font-size: 9px;
      padding: 3px 5px;
      border-bottom-width: 1px;
    }
    table.data-table td { padding: 2px 5px; }

    .group { margin-top: 6px; }
    .group-title,
    .section-strip { font-size: 10px; padding: 2px 5px; }

    .empty { padding: 28px; margin-top: 8px; }
  }

  /* ================================================================ */
  /*  PRINT CSS                                                       */
  /* ================================================================ */
  @media print {
    /* Re-assert page size inside @media print — Chrome gives the
       print-media @page rule precedence over screen-media @page. */
    @page {
      ${pageSizeRule}
      margin: 5mm;
    }

    html, body {
      margin: 0;
      background: white;
      color: #1e293b;
      font-family: Inter, "Segoe UI", "Helvetica Neue", Arial, sans-serif;
      font-size: 11px;
      line-height: 1.35;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }

    .actions, .viewerbar, .no-print { display: none !important; }

    table.data-table thead { display: table-header-group; }
    table.data-table thead th {
      background: #e8f0fa !important;
      color: #0b4ca1 !important;
      font-size: 11px;
      border-bottom: 2px solid #0b4ca1 !important;
    }
    table.data-table tbody td {
      font-size: 11px;
      color: #334155;
      border-bottom: 1px solid #e2e8f0 !important;
    }
    table.data-table tbody tr:nth-child(even) td { background: #f8fafc !important; }
    table.data-table tr { page-break-inside: avoid; }

    .section-strip,
    .group-title {
      background: #e8f0fa !important;
      color: #0b4ca1 !important;
      break-after: avoid;
    }
    .report-title,
    .doc-title-row h1 { color: #0b4ca1 !important; }
    .company-name { font-size: 20px; color: #0f172a; }
    .company-address { font-size: 11px; color: #64748b; }

    .sheet {
      padding: 0;
      border: 0;
      box-shadow: none;
      max-width: none;
    }

    /* Full border on EVERY printed page (print only) */
    .page-border {
      display: block;
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      border: 1px solid #64748b;
      pointer-events: none;
      z-index: 1;
    }

    /* No border on the wrapper; padding keeps content off the page border */
    .paper {
      padding: 8px !important;
      border: 0 !important;
      box-shadow: none;
      max-width: none;
    }

    table.report-shell { page-break-inside: auto; }
    table.report-shell thead { display: table-header-group; }
    table.report-shell tfoot { display: table-footer-group; }

    /* Reserve space so rows never run under the fixed footer */
    table.report-shell > tfoot > tr > td {
      height: 36px;
    }

    /* Footer pinned inside the border at the bottom of EVERY page */
    .report-footer {
      position: fixed;
      left: 8px;
      right: 8px;
      bottom: 6px;
      margin: 0;
      padding-top: 6px;
      background: #fff;
      font-size: 11px;
      color: #64748b;
      border-top: 1px solid #e2e8f0;
      z-index: 2;
    }
  }
`;
}

export const COMMON_REPORT_CSS = commonReportCss();


export const REPORT_FONT_CSS = `
  body,
  body *:not(h1):not(h2):not(h3):not(h4):not(h5):not(h6):not(script):not(style):not(.company-name):not(.group-title) {
    font-size: ${REPORT_FONT_PX}px !important;
  }
`;

/* ------------------------------------------------------------------ */
/*  reportHeader                                                       */
/* ------------------------------------------------------------------ */
export const reportHeader = async ({
  company_code,
  req,
}: {
  company_code: string;
  req: RequestWithUser;
}): Promise<string> => {
  const empty = `
    <div class="company-header company-header--empty">
      <div class="company-logo-wrap"></div>
      <div class="company-name-block">
        <div class="company-name">Company</div>
      </div>
    </div>`;

  if (!company_code) return empty;

  let conn: oracledb.Connection | undefined;
  try {
    conn = await getConn(req);
    const result = await conn.execute(
      `SELECT
         company_name,
         address1,
         address2,
         address3,
         city,
         country,
         company_logo AS logo
       FROM ms_company
       WHERE company_code = :company_code`,
      { company_code },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const row = normalizeRow((result.rows as Record<string, any>[] | undefined)?.[0]);
    if (!row) return empty;

    const addressParts = [
      row.address1,
      row.address2,
      row.address3,
      [row.city, row.country].filter(Boolean).join(", "),
    ].filter((v) => v != null && String(v).trim() !== "");

    const addressHtml = addressParts
      .map((line) => `<span class="company-address-line">${escapeHtml(line)}</span>`)
      .join("");

    const logoHtml = row.logo
      ? `<img class="company-logo" src="${escapeHtml(row.logo)}" alt="Logo" />`
      : "";

    return `
    <div class="company-header">
      <div class="company-logo-wrap">${logoHtml}</div>
      <div class="company-name-block">
        <div class="company-name">${escapeHtml(row.company_name || "Company")}</div>
        <div class="company-address">${addressHtml}</div>
      </div>
    </div>`;
  } catch (error) {
    console.error("reportHeader error:", error);
    return empty;
  } finally {
    await closeConn(conn);
  }
};

/* ------------------------------------------------------------------ */
/*  reportFooter                                                       */
/* ------------------------------------------------------------------ */
export type ReportFooterOptions = {
  reportName?: string;
  userName?: string;
  extraLeft?: string;
  extraRight?: string;
  endLabel?: string;
};

export function reportFooter(options: ReportFooterOptions = {}): string {
  const {
    reportName = "Report",
    userName = "",
    extraLeft = "",
    extraRight = "",
    endLabel = "End of report",
  } = options;

  const printed = printDateTimeNow();
  const left =
    extraLeft ||
    `Print: ${escapeHtml(printed)}${userName ? ` | User: ${escapeHtml(userName)}` : ""}`;
  const right =
    extraRight || `Report: ${escapeHtml(reportName)} | ${escapeHtml(endLabel)}`;

  return `
    <div class="report-footer">
      <div class="footer-left">${left}</div>
      <div class="footer-right">${right}</div>
    </div>`;
}


export function amountInWordsHtml(amount: number): string {
  const words = numberToWords(amount);
  
 return `
  <div class="row grand" style="background-color: #0b4ca1; color: #ffffff; border-bottom: none; font-size: 10px;">
    <span style="white-space: nowrap;">Amount in Words:&nbsp;</span>
    <span style="text-align: right;">${words}</span>
  </div>
`;
}

/* ------------------------------------------------------------------ */
/*  buildReportDocument                                                */
/* ------------------------------------------------------------------ */
export type BuildReportDocumentOptions = {
  title: string;
  headerHtml: string;
  bodyHtml: string;
  footerHtml: string;
  extraCss?: string;
  autoPrint?: boolean;
  
  showPrintButton?: boolean;
  /**
   * "fixed"  – force REPORT_FONT_PX on almost everything.
   * "native" – keep sizes from CSS (default).
   */
  fontMode?: "fixed" | "native";
  /**
   * Optional page orientation for print / PDF output.
   * If omitted, no `@page size` is written.
   */
  orientation?: ReportOrientation;
};

export function buildReportDocument(opts: BuildReportDocumentOptions): string {
  const {
    title,
    headerHtml,
    bodyHtml,
    footerHtml,
    extraCss = "",
    autoPrint = false,
    showPrintButton = true,
    fontMode = "native",
    orientation,
  } = opts;

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    ${REPORT_HEADER_CSS}
    ${REPORT_FOOTER_CSS}
    ${REPORT_APPLIED_FILTERS_CSS}
    ${commonReportCss(orientation)}
    ${extraCss}
    ${fontMode === "fixed" ? REPORT_FONT_CSS : ""}
  </style>
</head>
<body>
  ${
    showPrintButton
      ? `<div class="actions no-print"><button class="primary" onclick="window.print()">Print / Save PDF</button></div>`
      : ""
  }
  <div class="sheet">
    <div class="page-border"></div>
    <div class="paper">
      <table class="report-shell">
        <thead>
          <tr><td>${headerHtml}</td></tr>
        </thead>
        <tbody>
          <tr><td>${bodyHtml}</td></tr>
        </tbody>
        <tfoot>
          <tr><td>${footerHtml}</td></tr>
        </tfoot>
      </table>
    </div>
  </div>
  ${
    autoPrint
      ? `<script>window.addEventListener('load', () => setTimeout(() => window.print(), 300));</script>`
      : ""
  }
</body>
</html>`;
}