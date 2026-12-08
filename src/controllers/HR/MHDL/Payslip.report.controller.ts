import { Response } from "express";
import { RequestWithUser } from "../../../interfaces/common.interface";
import { QueryExecutor } from "../../../database/QueryExecutor";

// ─── Types ────────────────────────────────────────────────────────────────

type ReportRow = Record<string, any>;
type Binds = Record<string, any>;

interface ReqParams {
  loginid:    string;
  employeeId: string;
  month:      string;
  year:       string;
}

interface IPaySlipHeader {
  employee_id: string;
  alternate_id: string;
  rpt_name: string;
  desg_name: string;
  div_name: string;
  dept_name: string;
  dept_code: string;
  section_name: string;
  payment_mode: string;
  salary_acct_no: string;
  bank_name?: string;
  pay_month: number | string;
  pay_year: number | string;
  curr_name: string;
  company_code?: string;
  div_code?: string;
  ref_jv_doc_no?: string;
  gross_earnings?: number;
  gross_deductions?: number;
  net_salary?: number;
}

interface IPayComponent {
  pay_comp_id?: string;
  pay_comp_desc: string;
  pay_comp_amt: number;
  sort_order?: number;
}

interface IAttendanceRow {
  attend_type: string;
  no_of_days: number;
  attend_desc: string;
}

interface IVisaExpiryRow {
  labourcard_valid_to?: string;
  visa_valid_to?: string;
  ppt_valid_to?: string;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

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

function escapeHtml(value: unknown): string {
  return text(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
}

function formatCurrency(amount: number | undefined, decimals = 3): string {
  return (amount ?? 0).toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

const MONTH_ABBRS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
function getMonthAbbr(monthNum: string | number): string {
  const s = String(monthNum ?? "");
  return MONTH_ABBRS[parseInt(s, 10) - 1] || s;
}

function formatDate(v: unknown): string {
  if (!v) return "";
  const d = new Date(v as any);
  if (isNaN(d.getTime()) || d.getFullYear() <= 1900) return "";
  return `${String(d.getDate()).padStart(2, "0")}-${MONTH_ABBRS[d.getMonth()]}-${d.getFullYear()}`;
}

// ─── Param extraction ───────────────────────────────────────────────────────

function extractParams(req: RequestWithUser): ReqParams {
  const q = req.query || {};
  return {
    loginid:    text(q.loginid),
    employeeId: text(q.employeeId),
    month:      text(q.month),
    year:       text(q.year),
  };
}

// ─── Payroll-period helpers ────────────────────────────────────────────────

function getLivePayrollPeriod(): { payrollMonth: number; payrollYear: number } {
  const now = new Date();
  const thisMonth0 = now.getMonth();
  if (thisMonth0 === 0) {
    return { payrollMonth: 12, payrollYear: now.getFullYear() - 1 };
  }
  return { payrollMonth: thisMonth0, payrollYear: now.getFullYear() };
}

// Pichhle saal ke January se lekar agle 3 mahine tak
function isAllowedPeriod(month: string, year: string): boolean {
  const m = Number(month);
  const y = Number(year);
  if (!Number.isInteger(m) || !Number.isInteger(y) || m < 1 || m > 12) return false;

  const now = new Date();
  const selected = new Date(y, m - 1, 1);
  const min = new Date(now.getFullYear() - 1, 0, 1);
  const max = new Date(now.getFullYear(), now.getMonth() + 3, 1);
  return selected >= min && selected <= max;
}

// ─── Permission check ───────────────────────────────────────────────────────

// async function hasPayslipPermission(loginid: string, employeeId: string): Promise<boolean> {
//   if (!loginid || !employeeId) return false;
//   if (loginid === employeeId) return true;
//
//   const sql = `
//     SELECT DISTINCT *
//     FROM (
//         SELECT EMPLOYEE_ID
//         FROM VW_HR_EMPLOYEE
//         WHERE EMP_STATUS <> 'S'
//         START WITH
//             EMPLOYEE_ID = :loginid
//             OR SUPERVISOR_EMPID = :loginid
//             OR DEPT_HEAD_EMPID = :loginid
//             OR MANGR_EMPID = :loginid
//         CONNECT BY NOCYCLE PRIOR EMPLOYEE_ID = SUPERVISOR_EMPID
//             OR PRIOR EMPLOYEE_ID = DEPT_HEAD_EMPID
//             OR PRIOR EMPLOYEE_ID = MANGR_EMPID
//     )
//   `;
//   const result = await QueryExecutor.executeRawQuery(sql, { loginid });
//   const rows = normalize((result.rows as any[]) || []);
//   return rows.some((r) => r.employee_id === employeeId);
// }

// ─── Data loader ────────────────────────────────────────────────────────────

interface PayslipData {
  header: IPaySlipHeader;
  earnings: IPayComponent[];
  deductions: IPayComponent[];
  attendance: IAttendanceRow[];
  visaExpiry?: IVisaExpiryRow;
  logoUrl: string | null;
  isExpatriate: boolean;
  decimals: number;
}

const HISTORY_SOURCE_FLAG = "P";
const EXPATRIATE_CATEGORY_CODE = "002";

async function runQuery(sql: string, binds: Binds): Promise<ReportRow[]> {
  const result = await QueryExecutor.executeRawQuery(sql, binds);
  return normalize((result.rows as any[]) || []);
}

// Try the primary query; if it returns no rows, try the fallback (if any)
async function queryWithFallback(
  label: string,
  primary: { sql: string; binds: Binds },
  fallback?: { sql: string; binds: Binds }
): Promise<ReportRow[]> {
  const rows = await runQuery(primary.sql, primary.binds);
  if (rows.length > 0 || !fallback) return rows;

  console.log(`[payslip] ${label}: current-month view empty, falling back to history view`);
  return runQuery(fallback.sql, fallback.binds);
}

async function loadHeader(employeeId: string, month: string, year: string): Promise<IPaySlipHeader | undefined> {
  const rows = await runQuery(
    `SELECT * FROM VW_LOCAL_PAYSLIP_HDR
     WHERE EMPLOYEE_ID = :employeeId AND PAY_MONTH = :month AND PAY_YEAR = :year`,
    { employeeId, month, year }
  );
  return rows[0] as IPaySlipHeader | undefined;
}

// Decimals by currency: MS_CURRENCY.SUBDIVISION -> fallback MS_AC_SETUP.AMOUNT_DECIMAL_NOS -> 3
function validDecimals(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 6 ? n : null;
}

async function loadDecimals(companyCode: string | undefined, currCode: string | undefined): Promise<number> {
  let decimals: number | null = null;

  if (currCode) {
    const curRows = await runQuery(
      `SELECT SUBDIVISION FROM MS_CURRENCY
       WHERE COMPANY_CODE = :companyCode AND CURR_CODE = :currCode`,
      { companyCode, currCode }
    );
    decimals = validDecimals(curRows[0]?.subdivision);
  }

  if (decimals === null) {
    const setupRows = await runQuery(
      `SELECT AMOUNT_DECIMAL_NOS FROM MS_AC_SETUP WHERE COMPANY_CODE = :companyCode`,
      { companyCode }
    );
    decimals = validDecimals(setupRows[0]?.amount_decimal_nos);
  }

  return decimals ?? 3;
}

async function loadPayslipData(employeeId: string, month: string, year: string): Promise<PayslipData | null> {
  // Dropdown EMPLOYEE_CODE bheje to use EMPLOYEE_ID mein badlo
  const match = await runQuery(
    `SELECT EMPLOYEE_ID FROM VW_HR_EMPLOYEE WHERE EMPLOYEE_CODE = :employeeId`,
    { employeeId }
  );
  if (match[0]) employeeId = match[0].employee_id;

  const header = await loadHeader(employeeId, month, year);
  console.log("[payslip] header", { employeeId, month, year, found: !!header });
  if (!header) return null;

  const { payrollMonth: liveMonth, payrollYear: liveYear } = getLivePayrollPeriod();
  // Previous, current aur future months: pehle current view, phir history
  const isCurrentMonthView = Number(year) * 12 + Number(month) >= liveYear * 12 + liveMonth;

  // ── Current-month queries ──
  const currentBinds: Binds = { employeeId, month, year };

  const currentEarningsSql = `SELECT DISTINCT PAY_COMP_ID, PAY_COMP_DESC, PAY_COMP_AMT, SORT_ORDER
       FROM VW_CURRENTMONTH_EARNING
       WHERE EMPLOYEE_ID = :employeeId AND PAY_MONTH = :month AND PAY_YEAR = :year
       ORDER BY SORT_ORDER`;

  const currentDeductionsSql = `SELECT DISTINCT PAY_COMP_ID, PAY_COMP_DESC, PAY_COMP_AMT, SORT_ORDER
       FROM VW_CURRENTMONTH_DEDUCTION
       WHERE EMPLOYEE_ID = :employeeId AND PAY_MONTH = :month AND PAY_YEAR = :year
       ORDER BY SORT_ORDER`;

  const currentAttendanceSql = `SELECT ATTEND_TYPE, NO_OF_DAYS, ATTEND_DESC
       FROM VW_CURRENTMONTH_ATTENDANCE
       WHERE EMPLOYEE_ID = :employeeId AND COMPANY_CODE = :companyCode AND PAY_MONTH = :month AND PAY_YEAR = :year`;

  const currentVisaSql = `SELECT LABOURCARD_VALID_TO, VISA_VALID_TO, PPT_VALID_TO
       FROM VW_CURRENTMONTH_VISAEXPIRY WHERE EMPLOYEE_ID = :employeeId`;

  // ── History queries ──
  const historyBinds: Binds = {
    employeeId,
    month,
    year,
    companyCode: header.company_code,
    sourceFlag: HISTORY_SOURCE_FLAG,
  };

  const historyEarningsSql = `SELECT PAY_COMP_ID, PAY_COMP_AMT, ARREARS, COMPANY_CODE, PAY_COMP_DESC, SORT_ORDER, QUOTE_CURR
       FROM VW_HISTORY_EARNING
       WHERE PAY_MONTH = :month AND PAY_YEAR = :year AND COMPANY_CODE = :companyCode
       AND SOURCE_FLAG = :sourceFlag AND EMPLOYEE_ID = :employeeId
       ORDER BY SORT_ORDER`;

  const historyDeductionsSql = `SELECT PAY_COMP_ID, PAY_COMP_AMT, ARREARS, COMPANY_CODE, PAY_COMP_DESC, SORT_ORDER, QUOTE_CURR
       FROM VW_HISTORY_DEDUCTION
       WHERE PAY_MONTH = :month AND PAY_YEAR = :year AND COMPANY_CODE = :companyCode
       AND SOURCE_FLAG = :sourceFlag AND EMPLOYEE_ID = :employeeId
       ORDER BY SORT_ORDER`;

  const historyAttendanceSql = `SELECT ATTEND_TYPE, NO_OF_DAYS, ATTEND_DESC
       FROM VW_HISTORY_ATTENDANCE
       WHERE EMPLOYEE_ID = :employeeId AND COMPANY_CODE = :companyCode AND PAY_MONTH = :month AND PAY_YEAR = :year`;

  const historyVisaSql = `SELECT LABOURCARD_VALID_TO, VISA_VALID_TO, PPT_VALID_TO
       FROM VW_HISTORY_VISAEXPIRY WHERE EMPLOYEE_ID = :employeeId`;

  const attendBinds: Binds = { employeeId, companyCode: header.company_code, month, year };
  const visaBinds: Binds = { employeeId };

  const pick = (
    label: string,
    cur: { sql: string; binds: Binds },
    hist: { sql: string; binds: Binds }
  ) =>
    isCurrentMonthView
      ? queryWithFallback(label, cur, hist)
      : queryWithFallback(label, hist);

  const [earningsRows, deductionsRows, attendanceRows, visaRows] = await Promise.all([
    pick("earnings",
      { sql: currentEarningsSql, binds: currentBinds },
      { sql: historyEarningsSql, binds: historyBinds }),
    pick("deductions",
      { sql: currentDeductionsSql, binds: currentBinds },
      { sql: historyDeductionsSql, binds: historyBinds }),
    pick("attendance",
      { sql: currentAttendanceSql, binds: attendBinds },
      { sql: historyAttendanceSql, binds: attendBinds }),
    pick("visa",
      { sql: currentVisaSql, binds: visaBinds },
      { sql: historyVisaSql, binds: visaBinds }),
  ]);

  console.log("[payslip] counts", {
    isCurrentMonthView,
    earnings: earningsRows.length,
    deductions: deductionsRows.length,
    attendance: attendanceRows.length,
    visa: visaRows.length,
  });

  // Currency view mein na mile to earnings ya company master se lo
  if (!header.curr_name) {
    const company = await runQuery(
      `SELECT CURR_CODE FROM MS_COMPANY WHERE COMPANY_CODE = :companyCode`,
      { companyCode: header.company_code }
    );
    header.curr_name = (earningsRows[0] as any)?.quote_curr || company[0]?.curr_code || "";
  }

  // Decimals based on currency (must run after curr_name is resolved)
  const decimals = await loadDecimals(header.company_code, header.curr_name);
  console.log("[payslip] decimals", { currency: header.curr_name, decimals });

  // Logo
  let logoUrl: string | null = null;
  if (header.company_code) {
    const logoRows = await runQuery(
      `SELECT COMPANY_LOGO AS LOGO_URL FROM MS_COMPANY WHERE COMPANY_CODE = :COMPANY_CODE`,
      { COMPANY_CODE: header.company_code }
    );
    logoUrl = logoRows[0]?.logo_url || null;
  }

  // Expiry Details sirf expatriate employee ko dikhana hai
  const category = await runQuery(
    `SELECT CATEGORY_CODE FROM MS_HR_EMPLOYEE
     WHERE EMPLOYEE_ID = :employeeId AND COMPANY_CODE = :companyCode`,
    { employeeId, companyCode: header.company_code }
  );
  const isExpatriate = category[0]?.category_code === EXPATRIATE_CATEGORY_CODE;

  return {
    header,
    earnings: earningsRows as IPayComponent[],
    deductions: deductionsRows as IPayComponent[],
    attendance: attendanceRows as IAttendanceRow[],
    visaExpiry: visaRows[0] as IVisaExpiryRow | undefined,
    logoUrl,
    isExpatriate,
    decimals,
  };
}

// ─── HTML render ────────────────────────────────────────────────────────────

function renderLabelValue(label: string, value: unknown, labelWidth = 115): string {
  return `
    <div style="display:flex;font-size:0.75rem;line-height:1.4;">
      <span style="font-weight:700;color:#000;flex-shrink:0;width:${labelWidth}px;">${escapeHtml(label)}</span>
      <span style="color:#000;">: ${escapeHtml(value ?? "")}</span>
    </div>`;
}

function renderPayslipContent(data: PayslipData): string {
  const { header, earnings, deductions, attendance, visaExpiry, logoUrl, isExpatriate, decimals } = data;
  const fmt = (n?: number) => formatCurrency(n, decimals);

  const grossEarnings = header.gross_earnings ?? earnings.reduce((sum, item) => sum + (item.pay_comp_amt || 0), 0);
  const grossDeductions = header.gross_deductions ?? deductions.reduce((sum, item) => sum + (item.pay_comp_amt || 0), 0);
  const netSalary = header.net_salary ?? grossEarnings - grossDeductions;
  const payRowCount = Math.max(earnings.length, deductions.length, 1);

  const payRows = Array.from({ length: payRowCount })
    .map((_, i) => `
      <tr>
        <td style="padding:0.125rem 0 0.125rem 0.5rem;font-size:0.75rem;color:#000;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(earnings[i]?.pay_comp_desc || "")}</td>
        <td style="border-right:1px solid #000;padding:0.125rem 0.5rem 0.125rem 0;text-align:right;font-size:0.75rem;color:#000;">${earnings[i] ? fmt(earnings[i].pay_comp_amt) : ""}</td>
        <td style="padding:0.125rem 0 0.125rem 0.5rem;font-size:0.75rem;color:#000;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(deductions[i]?.pay_comp_desc || "")}</td>
        <td style="padding:0.125rem 0.5rem 0.125rem 0;text-align:right;font-size:0.75rem;color:#000;">${deductions[i] ? fmt(deductions[i].pay_comp_amt) : ""}</td>
      </tr>`)
    .join("");

  const attendanceRows = attendance.length > 0
    ? attendance.map((row) => `
        <tr>
          <td style="padding:0.125rem 0;font-size:0.72rem;color:#000;">${escapeHtml(row.attend_desc)}</td>
          <td style="padding:0.125rem 0;text-align:right;font-size:0.72rem;font-weight:600;color:#000;">${escapeHtml(row.no_of_days)}</td>
        </tr>`).join("")
    : `<tr><td style="padding:0.125rem 0;font-size:0.7rem;color:#9ca3af;">No attendance data available</td></tr>`;

  const expiryBox = isExpatriate
    ? `
          <div style="width:200px;flex-shrink:0;border:1px solid #d1d5db;padding:0.25rem 0.625rem;">
            <p style="margin:0 0 0.125rem 0;font-size:0.72rem;font-weight:700;color:#000;">Expiry Details</p>
            ${renderLabelValue("Civil Card", formatDate(visaExpiry?.labourcard_valid_to))}
            ${renderLabelValue("Visa", formatDate(visaExpiry?.visa_valid_to), 85)}
            ${renderLabelValue("Passport", formatDate(visaExpiry?.ppt_valid_to), 85)}
          </div>`
    : "";

  return `
    <div id="payslip-content" style="max-width:48rem;margin:0 auto;background:#fff;padding:1.5rem 1.75rem;font-family:'Segoe UI',Arial,sans-serif;">
      ${logoUrl
        ? `<img src="${escapeHtml(logoUrl)}" alt="Company Logo" style="height:auto;max-height:80px;max-width:100%;object-fit:contain;" />`
        : `<div style="height:80px;"></div>`}

      <div style="margin-bottom:0.5rem;margin-top:0.125rem;border-top:2px solid #000;"></div>

      <p style="margin:0 0 1rem 0;border-bottom:1px solid #d1d5db;padding-bottom:0.5rem;font-size:0.95rem;font-weight:700;letter-spacing:3px;color:#000;">
        P a y s l i p &nbsp;( Division : ${escapeHtml(header.div_code ?? "")} )
      </p>

      <div class="payslip-info-grid" style="margin-bottom:1rem;display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:0;">
        <div style="grid-column:span 6 / span 6;">
          ${renderLabelValue("Employee Code", header.alternate_id)}
          ${renderLabelValue("Name", header.rpt_name)}
          ${renderLabelValue("Designation", header.desg_name)}
          ${renderLabelValue("Division", header.div_name)}
          ${renderLabelValue("Department", header.dept_name)}
          ${renderLabelValue("Section", header.section_name)}
        </div>
        <div style="grid-column:span 6 / span 6;">
          ${renderLabelValue("Period", `${getMonthAbbr(header.pay_month)} / ${header.pay_year ?? ""}`)}
          ${renderLabelValue("Currency", header.curr_name)}
          ${renderLabelValue("Bank Name", header.bank_name)}
          ${renderLabelValue("Account No.", header.salary_acct_no)}
          ${renderLabelValue("Mode of Payment",
            header.payment_mode === 'B' ? 'Bank Transfer' :
            header.payment_mode === 'C' ? 'Cash' :
            header.payment_mode
          )}
          ${renderLabelValue("Ref JV Doc No", header.ref_jv_doc_no)}
        </div>
      </div>

      <div class="print-avoid-break" style="border:1px solid #000;">
        <table style="width:100%;table-layout:fixed;border-collapse:collapse;background:#fff;">
          <colgroup>
            <col style="width:34%" /><col style="width:16%" /><col style="width:34%" /><col style="width:16%" />
          </colgroup>
          <tbody>
            <tr>
              <td colspan="2" style="border-bottom:1px solid #000;border-right:1px solid #000;padding:0.25rem 0;text-align:center;font-size:0.85rem;font-weight:700;color:#000;">Earnings</td>
              <td colspan="2" style="border-bottom:1px solid #000;padding:0.25rem 0;text-align:center;font-size:0.85rem;font-weight:700;color:#000;">Deductions</td>
            </tr>
            <tr>
              <td colspan="2" style="border-bottom:1px solid #000;border-right:1px solid #000;padding:0.125rem 0;font-size:0.7rem;font-weight:700;color:#555;">&nbsp;${escapeHtml(header.curr_name)}</td>
              <td colspan="2" style="border-bottom:1px solid #000;padding:0.125rem 0;"></td>
            </tr>
            ${payRows}
            <tr><td colspan="4" style="height:60px;padding:0;"></td></tr>
            <tr>
              <td style="border-right:1px solid #000;border-top:1px solid #000;padding:0.25rem 0 0.25rem 0.5rem;font-size:0.75rem;font-weight:700;color:#000;">Gross Earnings</td>
              <td style="border-right:1px solid #000;border-top:1px solid #000;padding:0.25rem 0.5rem 0.25rem 0;text-align:right;font-size:0.75rem;font-weight:700;color:#000;">${fmt(grossEarnings)}</td>
              <td style="border-top:1px solid #000;padding:0.25rem 0 0.25rem 0.5rem;font-size:0.75rem;font-weight:700;color:#000;">Gross Deductions</td>
              <td style="border-top:1px solid #000;padding:0.25rem 0.5rem 0.25rem 0;text-align:right;font-size:0.75rem;font-weight:700;color:#000;">${fmt(grossDeductions)}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="print-avoid-break" style="display:flex;align-items:center;justify-content:space-between;border:1px solid #000;border-top:none;padding:0.375rem 0.75rem;">
        <p style="font-size:0.7rem;color:#555;margin:0;">Normal OT (Hrs): &nbsp;&nbsp;&nbsp; Holiday OT (Hrs):</p>
        <p style="font-size:0.85rem;font-weight:700;color:#000;margin:0;">Total Paid Salary : ${escapeHtml(header.curr_name)} ${fmt(netSalary)}</p>
      </div>

      <div class="print-avoid-break" style="border:1px solid #d1d5db;border-top:none;">
        <p style="border-bottom:1px solid #d1d5db;padding:0.25rem 0.75rem;font-size:0.78rem;font-weight:700;color:#000;margin:0;">Attendance Details</p>
        <div style="display:flex;flex-wrap:wrap;gap:1.5rem;padding:0.375rem 0.75rem;">
          <div style="min-width:140px;flex:1 1 0%;">
            <table style="width:100%;background:#fff;border-collapse:collapse;">
              <tbody>${attendanceRows}</tbody>
            </table>
          </div>
          ${expiryBox}
        </div>
      </div>
    </div>`;
}

function renderMessagePage(title: string, message: string, isError: boolean): string {
  const accent = isError ? "#dc2626" : "#b45309";
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>
<body style="font-family:'Segoe UI',Arial,sans-serif;background:#fff;padding:2.5rem 1rem;">
  <div style="max-width:42rem;margin:0 auto;border:1px solid #fecaca;border-radius:8px;overflow:hidden;">
    <div style="background:#fef2f2;border-bottom:1px solid #fee2e2;padding:1rem 1.5rem;">
      <h2 style="margin:0;font-size:1.125rem;font-weight:600;color:${accent};">${escapeHtml(title)}</h2>
    </div>
    <div style="padding:1.25rem 1.5rem;">
      <p style="color:#374151;margin:0;">${escapeHtml(message)}</p>
    </div>
  </div>
</body></html>`;
}

function buildPayslipDocument(contentHtml: string, embed = false): string {
  const pdfLibs = embed ? "" : `
        <script src="https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js"></script>
        <script src="https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js"></script>`;

  const actionBar = embed ? "" : `
        <div class="no-print" style="margin-bottom:1rem;display:flex;justify-content:flex-end;gap:0.5rem;">
        <button onclick="window.print()" style="border:1px solid #d1d5db;background:#fff;padding:0.5rem 0.75rem;border-radius:6px;cursor:pointer;">Print</button>
        <button onclick="exportPayslipToPDF()" style="border:1px solid #d1d5db;background:#fff;padding:0.5rem 0.75rem;border-radius:6px;cursor:pointer;">Download PDF</button>
        </div>`;
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<title>Payslip</title>
<style>
  @media print {
    @page { size: A4; margin: 0; }
    html, body { margin: 0; padding: 0; background-color: #fff; }
    body * { visibility: hidden; }
    #payslip-content, #payslip-content * { visibility: visible; }
    .no-print, .no-print * { display: none !important; }
    #payslip-content {
      position: fixed; top: 0; left: 0; width: 100%; margin: 0; border: none; box-shadow: none;
    }
    .payslip-info-grid { display: grid !important; grid-template-columns: 7fr 5fr !important; }
    .print-avoid-break { page-break-inside: avoid; }
  }
</style>
${pdfLibs}
</head>
<body style="margin:0;background:${embed ? "#fff" : "#f3f4f6"};">
  <div style="max-width:48rem;margin:0 auto;padding:${embed ? "0" : "1.5rem 1rem"};">
    ${actionBar}
    ${contentHtml}
  </div>

  <script>
    async function exportPayslipToPDF() {
      const element = document.getElementById('payslip-content');
      if (!element) { alert('Cannot generate PDF: Payslip content not found'); return; }
      try {
        const clone = element.cloneNode(true);
        clone.querySelectorAll('.no-print').forEach((el) => el.remove());
        clone.style.position = 'absolute';
        clone.style.left = '-9999px';
        clone.style.top = '0';
        clone.style.width = '800px';
        clone.style.backgroundColor = 'white';
        clone.style.height = 'auto';
        clone.style.overflow = 'visible';
        clone.style.visibility = 'visible';
        document.body.appendChild(clone);
        await new Promise((resolve) => setTimeout(resolve, 500));

        const canvas = await html2canvas(clone, {
          scale: 2, useCORS: true, logging: false, backgroundColor: '#ffffff',
          width: clone.scrollWidth, height: clone.scrollHeight,
        });
        document.body.removeChild(clone);

        const imgData = canvas.toDataURL('image/png');
        const { jsPDF } = window.jspdf;
        const pdf = new jsPDF('p', 'mm', 'a4');
        const pageWidth = pdf.internal.pageSize.getWidth();
        const pageHeight = pdf.internal.pageSize.getHeight();
        const margin = 10;
        const usableWidth = pageWidth - margin * 2;
        const usableHeight = pageHeight - margin * 2;
        const imgHeight = (canvas.height * usableWidth) / canvas.width;

        let heightLeft = imgHeight;
        let position = margin;
        pdf.addImage(imgData, 'PNG', margin, position, usableWidth, imgHeight);
        heightLeft -= usableHeight;
        while (heightLeft > 0) {
          position = margin - (imgHeight - heightLeft);
          pdf.addPage();
          pdf.addImage(imgData, 'PNG', margin, position, usableWidth, imgHeight);
          heightLeft -= usableHeight;
        }
        pdf.save('Payslip.pdf');
      } catch (err) {
        console.error('Error generating PDF:', err);
        alert('Error generating PDF. Please try again.');
      }
    }
  </script>
</body>
</html>`;
}

// ─── Route handler ──────────────────────────────────────────────────────────
// GET /hr/reports/payslip?employeeId=..&month=..&year=..

export const getPayslipReportHtml = async (req: RequestWithUser, res: Response): Promise<void> => {
  try {
    const params = extractParams(req);

    if (!params.employeeId || !params.month || !params.year) {
      res.status(400).json({ success: false, message: "employeeId, month and year are required." });
      return;
    }

    if (!isAllowedPeriod(params.month, params.year)) {
      res.status(400).json({ success: false, message: "Selected pay period is not available." });
      return;
    }

    // TODO: live karne se pehle permission check on karo (loginid auth token se lo).
    // const permitted = await hasPayslipPermission(params.loginid, params.employeeId);
    // if (!permitted) {
    //   res.status(403).send(renderMessagePage(
    //     "Access Denied",
    //     "You don't have permission to view this employee's payslip.",
    //     true
    //   ));
    //   return;
    // }

    const embed = ["1", "true"].includes(text(req.query.embed));
    const data = await loadPayslipData(params.employeeId, params.month, params.year);

    if (!data) {
      if (embed) {
        // the React page reads this and shows it in the toast and preview
        res.status(404).json({ success: false, message: "No data found for the selected employee and pay period." });
      } else {
        res.status(200).send(renderMessagePage(
          "No Data Found",
          "No payslip data was found for the selected employee, month, and year.",
          false
        ));
      }
      return;
    }

    const html = buildPayslipDocument(renderPayslipContent(data), embed);

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  } catch (error: any) {
    console.error("Payslip report error:", error);
    res.status(error.status || 500).json({ success: false, message: error.message || "Unable to generate payslip report" });
  }
};