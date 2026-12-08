import { Response } from "express";
import oracledb from "oracledb";
import { getCurrentTenantId } from "../../../middleware/tenantContext.middleware";
import TenantManager from "../../../database/TenantManager";
import { RequestWithUser } from "../../../interfaces/common.interface";
import { buildReportDocument, reportFooter, reportHeader } from "../../common/report_common";

// ─── Helpers ──────────────────────────────────────────────────────────────────

const REPORT_NAME = "Joining Report";

const text = (v: any): string => (v == null ? "" : String(v).trim());

const escapeHtml = (v: unknown): string =>
  text(v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");

// Date: 15/01/2013 (empty / 1970 placeholder -> blank)
const formatDateStr = (v: any): string => {
  if (!v) return "";
  const d = new Date(v);
  if (isNaN(d.getTime())) return String(v);
  if (d.getFullYear() <= 1970) return "";
  return d.toLocaleDateString("en-GB");
};

// Report date: 30-Nov-2026
const formatReportDate = (d: Date): string => {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${String(d.getDate()).padStart(2, "0")}-${months[d.getMonth()]}-${d.getFullYear()}`;
};

const formatAmount = (v: any): string =>
  Number(v || 0).toLocaleString("en-US", { minimumFractionDigits: 3, maximumFractionDigits: 3 });

// ─── Fetch one joining record + pay components ───────────────────────────────

const HEADER_SQL = `
  SELECT COMPANY_CODE, DOC_TYPE, DOC_NO, DOC_REF_NO, CAND_NO, CAND_NAME,
         DESIG, JOIN_DATE, DIVISION, BANK, BRANCH, BANK_ACCT_NUMBER,
         SIGN_1, DATE_1, USER_ID, USER_DT
    FROM HR_JOIN_RPT
   WHERE COMPANY_CODE = :company_code
     AND DOC_NO = :doc_no`;

// Alag query isliye, taaki pay component na ho tab bhi report ka header aaye
const COMPONENT_SQL = `
  SELECT HEC.EMPLOYEE_ID,
         HEC.PAY_COMP_ID,
         HEC.PAY_COMP_AMT,
         HEC.PAY_COMP_PERC,
         HEC.PAY_COMP_AMT_OLD,
         HEC.ENTERED_ON,
         HEC.ENTERED_BY,
         HEC.VERIFIED_ON,
         HEC.VERIFIED_BY,
         HEC.APPROVED_ON,
         HEC.APPROVED_BY,
         HEC.REVISED_ON,
         HEC.REVISED_BY,
         HEC.FREEZED_ON,
         HEC.FREEZED_REASON,
         HEC.FREEZED_TILL,
         HEC.REMARKS,
         HEC.STATUS_FLAG,
         HEC.USER_ID,
         HEC.USER_DT,
         HEC.COMPANY_CODE,
         HEC.PAY_COMP_EARN_DED,
         HEC.PAY_ROLL_STATUS,
         HEC.COMP_STATUS,
         HEC.ARREARS_AMT,
         HEC.ARREARS_TYPE,
         HEC.ARREARS_POSTED,
         HEC.REF_DOC_TYPE,
         HEC.REF_DOC_NO,
         HEC.PAY_COMP_AMT_VAC,
         HEC.VAC_UPDATED,
         HEC.SOURCE_FROM,
         HEC.SOURCE_UPDATED,
         HEC.CURR_CODE,
         HEC.DOC_NO,
         MPC.PAY_COMP_DESC
    FROM HR_JOIN_RPT JR
   INNER JOIN MS_HR_EMPLOYEE MHE
      ON MHE.COMPANY_CODE = JR.COMPANY_CODE
     AND MHE.ALTERNATE_ID = JR.CAND_NO
   INNER JOIN HR_EMP_COMPONENTS HEC
      ON HEC.COMPANY_CODE = MHE.COMPANY_CODE
     AND HEC.EMPLOYEE_ID = MHE.EMPLOYEE_ID
     AND HEC.DOC_NO = JR.DOC_NO
   INNER JOIN MS_HR_PAY_COMPONENTS MPC
      ON MPC.PAY_COMP_ID = HEC.PAY_COMP_ID
   WHERE JR.COMPANY_CODE = :company_code
     AND JR.DOC_NO = :doc_no
     AND MPC.PAY_COMP_TYPE = 'F'
     AND MPC.PAY_COMP_EARN_DED = 'E'
     AND HEC.PAY_COMP_AMT > 0
   ORDER BY HEC.PAY_COMP_ID`;

const lowerKeys = (row: any): Record<string, any> =>
  Object.keys(row).reduce((acc: any, key) => {
    acc[key.toLowerCase()] = row[key];
    return acc;
  }, {});

async function fetchJoining(
  loginid: string,
  companyCode: string,
  docNo: number
): Promise<Record<string, any> | null> {
  let tenantId = getCurrentTenantId();
  if (!tenantId && loginid) tenantId = await TenantManager.getTenantForUser(loginid);
  if (!tenantId) throw new Error("Tenant not found");

  const connection = await TenantManager.getConnection(tenantId);
  try {
    const binds = { company_code: companyCode, doc_no: docNo };
    const options = { outFormat: oracledb.OUT_FORMAT_OBJECT };

    const header = await connection.execute(HEADER_SQL, binds, options);
    const row = (header.rows as any[])?.[0];
    if (!row) return null;

    const comps = await connection.execute(COMPONENT_SQL, binds, options);
    return { ...lowerKeys(row), payComponents: ((comps.rows as any[]) || []).map(lowerKeys) };
  } finally {
    try { await connection.close(); } catch (e) { console.error(e); }
  }
}

// ─── Layout CSS – common report styling (same as Visa Expiry report) ─────────

const JOINING_CSS = `
  @page { size: A4 portrait; margin: 6mm 12mm 12mm 12mm; }

  * {
    -webkit-print-color-adjust: exact !important;
    print-color-adjust: exact !important;
    box-sizing: border-box;
  }

  html, body { width: 100%; max-width: 100%; overflow-x: hidden; }

  body::before,
  body::after { display: none !important; content: none !important; }

  .company-header {
    border-bottom: 2px solid #00378c;
    padding: 0 0 10px 0;
    margin: 0 0 8px 0;
  }
  .company-name       { font-size: 16px; font-weight: 700; color: #172033; margin: 0 0 2px 0; }
  .company-address    { font-size: 9.5px; line-height: 1.4; }
  .company-logo-wrap  { max-width: 180px; }
  .company-logo       { max-height: 56px; max-width: 180px; }

  h1.report-title {
    margin: 16px 0 4px 0;
    font-size: 18px;
    font-weight: 700;
    color: #00378c !important;
  }
  .report-meta {
    display: flex; justify-content: space-between;
    font-size: 10.5px; color: #475569; margin-bottom: 14px;
  }

  .block {
    border: 1px solid #e2e8f0; border-radius: 4px; margin: 0 1px 12px 1px;
    break-inside: avoid; page-break-inside: avoid;
  }
  .block-title {
    background: #00378c; color: #fff; font-size: 11.5px; font-weight: 700;
    padding: 8px 10px; border-radius: 3px 3px 0 0;
  }

  .field-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 16px; padding: 12px 10px; }
  .field {
    display: flex; align-items: baseline; gap: 6px; min-width: 0;
    border-bottom: 1px solid #e2e8f0; padding-bottom: 5px;
  }
  .field-label { font-size: 10.5px; font-weight: 700; color: #475569; white-space: nowrap; }
  .field-value { flex: 1; min-width: 0; font-size: 11.5px; color: #1e293b; overflow-wrap: anywhere; }

  /* left: heading + comment, right: poori height ka signature box */
  .comment-block { display: flex; }
  .comment-main { flex: 1; min-width: 0; background: #fafcfe; }
  /* heading aur Signature : dono ka same background aur same height */
  .comment-head, .sign-label {
    background: #dbe4f0; color: #00378c; font-size: 11px; font-weight: 700;
    line-height: 14px; height: 30px; padding: 8px 10px; white-space: nowrap;
  }
  .comment-head { border-radius: 3px 0 0 0; }
  .sign-label   { border-radius: 0 3px 0 0; }
  .comment-text {
    min-height: 54px; padding: 8px 10px;
    font-size: 11.5px; color: #1e293b; white-space: pre-wrap; overflow-wrap: anywhere;
  }
  .sign-box {
    width: 32%; display: flex; flex-direction: column;
    border-left: 1px solid #cbd5e1; overflow-wrap: anywhere;
  }
  .sign-value {
    flex: 1; display: flex; align-items: center; justify-content: center;
    text-align: center; padding: 8px 10px; font-size: 11.5px; color: #1e293b;
  }
  .report-footer {
    width: 100% !important; max-width: 100% !important; padding-right: 2px;
    font-size: 9px; overflow: visible !important;
    overflow-wrap: anywhere; word-break: break-word;
  }
  .report-footer * { max-width: 100%; }

  .memo { display: flex; justify-content: space-between; gap: 16px; padding: 10px; font-size: 11.5px; line-height: 1.8; color: #1e293b; }
  .memo b { color: #475569; }
  .memo-right { text-align: right; white-space: nowrap; }

  table.salary { width: 100%; table-layout: fixed; border-collapse: collapse; }
  table.salary th, table.salary td {
    border-bottom: 1px solid #e2e8f0; padding: 7px 10px; font-size: 11.5px;
    text-align: left; color: #1e293b; background: #fff; overflow-wrap: anywhere;
  }
  table.salary th { background: #dbe4f0; color: #00378c; font-size: 11px; }
  table.salary .amt { text-align: right; width: 28%; font-variant-numeric: tabular-nums; }
  table.salary .cur { text-align: center; width: 18%; }
  table.salary tr.total td { font-weight: 700; color: #00378c; background: #f1f5f9; border-bottom: 0; }

  .sign-row { display: flex; margin-top: 28px; }
  .sign-row .comment-main { background: #fff; }
  .sign-row .sign-value { min-height: 54px; }
`;

// ─── Body ─────────────────────────────────────────────────────────────────────

function renderJoiningBody(r: Record<string, any>, divisionName: string, designationName: string): string {
  const field = (label: string, value: unknown) =>
    `<div class="field"><span class="field-label">${label} :</span><span class="field-value">${escapeHtml(value)}</span></div>`;

  const components: any[] = (Array.isArray(r.payComponents) ? r.payComponents : []).filter(
    (p: any) => Number(p.pay_comp_amt) > 0
  );
  const total = components.reduce((sum, p) => sum + Number(p.pay_comp_amt), 0);

  const salaryRows = components.length
    ? components
        .map(
          (p) =>
            `<tr><td>${escapeHtml(p.pay_comp_desc || p.pay_comp_id)}</td><td class="amt">${formatAmount(p.pay_comp_amt)}</td><td class="cur">${escapeHtml(p.curr_code)}</td></tr>`
        )
        .join("") +
      `<tr class="total"><td class="amt" style="width:auto">Total :</td><td class="amt">${formatAmount(total)}</td><td></td></tr>`
    : `<tr><td colspan="3" style="text-align:center;color:#64748b">No pay components found</td></tr>`;

  return `
    <h1 class="report-title">Joining Report</h1>
    <div class="report-meta"><span>HR Department</span><span>Date: ${formatReportDate(new Date())}</span></div>

    <div class="block">
      <div class="memo">
        <div><b>To :</b> The Finance Department<br/><b>From :</b> The Administration And Human Resource Department</div>
        <div class="memo-right"><b>Doc No :</b> ${escapeHtml(r.doc_no)}<br/><b>Doc Ref No :</b> ${escapeHtml(r.doc_ref_no)}</div>
      </div>
    </div>

    <div class="block">
      <div class="block-title">Employee Details</div>
      <div class="field-grid">
        ${field("Name", r.cand_name)}
        ${field("Bank", r.bank)}
        ${field("Date of Joining", formatDateStr(r.join_date))}
        ${field("Branch", r.branch)}
        ${field("Division", divisionName)}
        ${field("Designation", designationName)}
      </div>
    </div>

    <div class="block">
      <div class="block-title">Salary Details</div>
      <table class="salary">
        <thead><tr><th>Pay Components</th><th class="amt">Amount</th><th class="cur">Currency</th></tr></thead>
        <tbody>${salaryRows}</tbody>
      </table>
    </div>

    <div class="block sign-row">
      <div class="comment-main">
        <div class="comment-head">Signature of Administration and HR Manager</div>
        <div class="sign-value">${escapeHtml(r.sign_1)}</div>
      </div>
      <div class="sign-box">
        <div class="sign-label">Date :</div>
        <div class="sign-value">${escapeHtml(formatDateStr(r.date_1))}</div>
      </div>
    </div>
  `;
}

// ─── Controller ───────────────────────────────────────────────────────────────
// Body: { loginid, company_code, doc_no }                  -> saved record (DB se)
//       { loginid, company_code, record: {...} }           -> Add screen ka unsaved data
//       division_name, designation_name (optional)             -> code ki jagah naam

export const getJoiningReport = async (req: RequestWithUser, res: Response): Promise<void> => {
  try {
    const { loginid, company_code, doc_no, record, division_name, designation_name } = req.body;
    const userName = text(loginid) || "ADMIN";
    const companyCode = text(company_code) || text(req.user?.company_code);

    let row: Record<string, any> | null = record && typeof record === "object" ? record : null;

    if (!row) {
      const docNo = Number(doc_no);
      if (!companyCode || !Number.isFinite(docNo) || docNo <= 0) {
        res.status(400).json({ success: false, message: "company_code and doc_no are required" });
        return;
      }
      row = await fetchJoining(userName, companyCode, docNo);
      if (!row) {
        res.status(404).json({ success: false, message: "Joining record not found" });
        return;
      }
    }

    const headerHtml = await reportHeader({ company_code: companyCode, req });
    const bodyHtml = renderJoiningBody(
      row,
      text(division_name) || text(row.division),
      text(designation_name) || text(row.desig)
    );
    const footerHtml = reportFooter({
      reportName: REPORT_NAME,
      userName,
      endLabel: "Powered by Bayanat Technology",
      extraLeft: `User: ${escapeHtml(userName)}`,
    });

    const html = buildReportDocument({
      title: REPORT_NAME,
      headerHtml,
      bodyHtml,
      footerHtml,
      extraCss: JOINING_CSS,
      autoPrint: req.query.print !== "false",
      showPrintButton: true,
      fontMode: "native",
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.status(200).send(html);
  } catch (error: any) {
    console.error("Joining Report Error:", error);
    res.status(500).json({ success: false, message: "Unable to generate report", details: error.message });
  }
};