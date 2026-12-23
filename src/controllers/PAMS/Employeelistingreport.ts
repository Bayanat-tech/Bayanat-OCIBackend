import { Response } from "express";
import oracledb from "oracledb";
import TenantManager from "../../database/TenantManager";
import { getCurrentTenantId } from "../../middleware/tenantContext.middleware";
import { RequestWithUser } from "../../interfaces/common.interface";
import { buildReportDocument, reportFooter, reportHeader } from "../ALMS/report_common_pr";

type ReportRow = Record<string, any>;

interface ReqParams {
  loginid: string;
  company_code: string;
  period: string;
  division: string;
  department: string;
  designation: string;
  employee: string;
  period_label: string;
  division_label: string;
  department_label: string;
  designation_label: string;
  employee_label: string;
}

const DISPATCH_PARAM = "emp_listing_data";
const REPORT_TITLE = "EMPLOYEE APPRAISAL LISTING REPORT";
const REPORT_NAME = "rep_employee_appraisal_listing";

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
    Object.keys(row).reduce((acc: ReportRow, key) => { acc[key.toLowerCase()] = row[key]; return acc; }, {})
  );
}

const text = (v: unknown): string => (v == null ? "" : String(v));

const escapeHtml = (v: unknown): string =>
  text(v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");

const oneLine = (v: unknown): string =>
  text(v)
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/&#0*(10|13);/gi, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\u00a0/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

const clip = (v: string, max: number): string =>
  v.length > max ? `${v.slice(0, max - 1)}…` : v;

function extractParams(req: RequestWithUser): ReqParams {
  const b = req.body || {};
  const all = (v: unknown) => text(v) || "ALL";
  return {
    loginid: text(req.user?.loginid) || text(b.loginid) || "ADMIN",
    company_code: text(b.company_code),
    period: all(b.period),
    division: all(b.division),
    department: all(b.department),
    designation: all(b.designation),
    employee: all(b.employee),
    period_label: text(b.period_label),
    division_label: text(b.division_label),
    department_label: text(b.department_label),
    designation_label: text(b.designation_label),
    employee_label: text(b.employee_label),
  };
}

async function loadData(req: RequestWithUser, p: ReqParams): Promise<ReportRow[]> {
  const conn = await getConn(req);
  try {
    const binds: any = {
      parameter: DISPATCH_PARAM,
      loginid: p.loginid,
      code1: p.company_code || null,
      code2: p.division,
      code3: p.department,
      code4: p.period,
      code5: `${p.designation}$${p.employee}`,
      code6: null,
      number1: null, number2: null, number3: null, number4: null,
      date1: null, date2: null, date3: null, date4: null,
      out_sql: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 32767 },
    };

    const result = await conn.execute(
      `BEGIN
         PROC_BUILD_DYNAMIC_SQL_PAMS(
           :parameter, :loginid,
           :code1, :code2, :code3, :code4, :code5, :code6,
           :number1, :number2, :number3, :number4,
           :date1, :date2, :date3, :date4,
           :out_sql
         );
       END;`,
      binds
    );
    const rawSql = (result.outBinds as any).out_sql;
    if (!rawSql) throw new Error("Procedure did not return a valid SQL query.");

    const dataResult = await conn.execute(rawSql, [], {
      outFormat: oracledb.OUT_FORMAT_OBJECT,
      fetchArraySize: 1000,
    });
    return normalize(dataResult.rows as any[]);
  } finally {
    await closeConn(conn);
  }
}

const EL_EXTRA_CSS = `
  @page { size: A4 portrait; margin: 6mm; }

  .pr-register {
    width: 100% !important;
    font-size: 6.5px !important;
    line-height: 1.2 !important;
    color: #1e293b !important;
  }

  .pr-register table.data-table.el-listing {
    width: 100% !important;
    table-layout: auto !important;
    border-collapse: collapse !important;
    font-size: 6.5px !important;
    line-height: 1.2 !important;
  }

  .pr-register table.data-table.el-listing th,
  .pr-register table.data-table.el-listing td {
    padding: 1px 3px !important;
    font-size: 6.5px !important;
    line-height: 1.2 !important;
    vertical-align: middle !important;
    border-bottom: 1px solid #e2e8f0 !important;
    white-space: nowrap !important;
    text-align: left !important;
  }

  .pr-register table.data-table.el-listing thead th {
    background: #e8f0fa !important;
    color: #0b4ca1 !important;
    font-weight: 700 !important;
    border-bottom: 2px solid #0b4ca1 !important;
    padding: 2px 3px !important;
  }

  .pr-register table.data-table.el-listing tr.grand-total-row td {
    background: #cfe0f5 !important;
    color: #0b3d91 !important;
    font-weight: 700 !important;
    border-top: 2px solid #0b4ca1 !important;
    font-size: 7.5px !important;
    padding: 2px 3px !important;
  }

  .pr-register table.data-table.el-listing th.c-sl,
  .pr-register table.data-table.el-listing td.c-sl,
  .pr-register table.data-table.el-listing th.c-rate,
  .pr-register table.data-table.el-listing td.c-rate {
    text-align: center !important;
  }

  @media print {
    .pr-register table.data-table.el-listing {
      table-layout: auto !important;
      width: 100% !important;
    }
    .pr-register table.data-table.el-listing th,
    .pr-register table.data-table.el-listing td {
      white-space: nowrap !important;
    }
  }
`;

const NW = `data-pdfmake="{'noWrap':true}"`;

function renderBody(rows: ReportRow[], p: ReqParams): string {
  const showDiv = p.division === "ALL";
  const singlePeriod = p.period !== "ALL";
  const periodText = p.period_label || p.period;
  const colCount = showDiv ? 6 : 5;

  const widthsArr = showDiv
    ? ["auto", "*", "auto", "auto", "auto", "auto"]
    : ["auto", "*", "auto", "auto", "auto"];
  const widthsAttr = JSON.stringify(widthsArr).replace(/"/g, "'");

  const lines = rows.map((r, i) => {
    const rating =
      r.final_rating === null || r.final_rating === undefined || r.final_rating === ""
        ? "-"
        : oneLine(r.final_rating);

    const emp = clip(`${oneLine(r.employee_code)} - ${oneLine(r.employee_name)}`, 48);
    const dept = clip(oneLine(r.dept_name || r.dept_code), 28);
    const desg = clip(oneLine(r.desg_name || r.desg_code), 40);
    const div = clip(oneLine(r.div_name || r.div_code), 34);

    return `
      <tr>
        <td class="c-sl" ${NW}>${i + 1}</td>
        <td class="c-emp" ${NW}>${escapeHtml(emp)}</td>
        ${showDiv ? `<td class="c-div" ${NW}>${escapeHtml(div)}</td>` : ""}
        <td class="c-dept" ${NW}>${escapeHtml(dept)}</td>
        <td class="c-desg" ${NW}>${escapeHtml(desg)}</td>
        <td class="c-rate" ${NW} style="font-weight:700;">${escapeHtml(rating)}</td>
      </tr>`;
  }).join("");

  return `
  <div id="el-report-root" class="pr-register">
    <table class="pr-title-line pr-title-tight"><tbody><tr><td><h1 class="report-title">${escapeHtml(REPORT_TITLE)}</h1></td></tr></tbody></table>${singlePeriod
      ? `<div class="el-sub" style="margin:2px 0 4px !important;font-size:9px !important;font-weight:700 !important;color:#0b4ca1 !important;"><b>Period : ${escapeHtml(periodText)}</b></div>`
      : ""}${rows.length === 0
      ? `<div class="empty">No records found for the selected criteria.</div>`
      : `
    <table class="data-table el-listing${showDiv ? " el-listing-div" : ""}" data-pdfmake="{'widths':${widthsAttr}}">
      <thead>
        <tr>
          <th class="c-sl" ${NW}>SL</th>
          <th class="c-emp" ${NW}>Employee</th>
          ${showDiv ? `<th class="c-div" ${NW}>Division</th>` : ""}
          <th class="c-dept" ${NW}>Department</th>
          <th class="c-desg" ${NW}>Designation</th>
          <th class="c-rate" ${NW}>Rating</th>
        </tr>
      </thead>
      <tbody>${lines}
        <tr class="grand-total-row">
          <td colspan="${colCount - 1}">Total Employees</td>
          <td style="text-align:center !important;">${rows.length}</td>
        </tr>
      </tbody>
    </table>`}
  </div>`;
}

export const getEmployeeListingReportHtml = async (req: RequestWithUser, res: Response): Promise<void> => {
  try {
    const params = extractParams(req);

    const companyCode =
      params.company_code || text(req.user?.company_code) || text(req.query.company_code) || "BSG";

    const [rows, headerHtml] = await Promise.all([
      loadData(req, params),
      reportHeader({ company_code: companyCode, req }),
    ]);

    const footerHtml = reportFooter({
      reportName: REPORT_NAME,
      userName: params.loginid,
      endLabel: "Powered by Bayanat Technology",
    });

    const html = buildReportDocument({
      title: REPORT_TITLE,
      headerHtml,
      bodyHtml: renderBody(rows, params),
      footerHtml,
      extraCss: EL_EXTRA_CSS,
      autoPrint: false,
      showPrintButton: true,
      orientation: "portrait",
      fontMode: "fixed",
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  } catch (error: any) {
    console.error("Employee Listing HTML error:", error);
    res.status(error.status || 500).json({ success: false, message: error.message || "Unable to generate report" });
  }
};