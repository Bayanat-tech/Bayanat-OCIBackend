import { Response } from "express";
import oracledb from "oracledb";
import { getCurrentTenantId } from "../../../middleware/tenantContext.middleware";
import TenantManager from "../../../database/TenantManager";
import { RequestWithUser } from "../../../interfaces/common.interface";
import { buildReportDocument, reportFooter, reportHeader } from "../../common/report_common";

// ─── Helpers ──────────────────────────────────────────────────────────────────

const REPORT_NAME = "Manpower Requisition Form";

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

// ─── Fetch one requisition ────────────────────────────────────────────────────

const MANREQ_SQL = `
  SELECT COMPANY_CODE, DOC_TYPE, DOC_NO, DOC_REF_NO, POS_TITLE, NO_OF_POS,
         REPORTS_TO, DEPT, REQ_DATE, DEPT_MGR, TOTAL_EXP, REV_EXP, QUAL,
         SAL_RANGE_FRM, SAL_RANGE_TO, REQ_SKILLS, SEC_SKILLS, ROLE_DESC,
         REQ_REASON, DISQUAL, TGT_COMPANY, OTHER_INFO,
         SIGN_1, SIGN_2, SIGN_3, SIGN_4, COMMENTS, USER_ID, USER_DT
    FROM HR_MAN_REQ
   WHERE COMPANY_CODE = :company_code
     AND DOC_NO = :doc_no`;

async function fetchManReq(
  loginid: string,
  companyCode: string,
  docNo: number
): Promise<Record<string, any> | null> {
  let tenantId = getCurrentTenantId();
  if (!tenantId && loginid) tenantId = await TenantManager.getTenantForUser(loginid);
  if (!tenantId) throw new Error("Tenant not found");

  const connection = await TenantManager.getConnection(tenantId);
  try {
    const result = await connection.execute(
      MANREQ_SQL,
      { company_code: companyCode, doc_no: docNo },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const row = (result.rows as any[])?.[0];
    if (!row) return null;
    return Object.keys(row).reduce((acc: any, key) => {
      acc[key.toLowerCase()] = row[key];
      return acc;
    }, {});
  } finally {
    try { await connection.close(); } catch (e) { console.error(e); }
  }
}

// ─── Layout CSS – common report styling (same as Visa Expiry report) ─────────

const MANREQ_CSS = `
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

  .detail-row {
    display: flex; border-bottom: 1px solid #e2e8f0; break-inside: avoid; page-break-inside: avoid;
  }
  .detail-row:last-child { border-bottom: 0; }
  .detail-label {
    width: 30%; padding: 8px 10px; background: #f1f5f9; border-right: 1px solid #e2e8f0;
    font-size: 11px; font-weight: 700; color: #00378c;
  }
  .detail-label small { display: block; margin-top: 3px; font-size: 9px; font-weight: 400; color: #64748b; }
  .detail-value {
    flex: 1; min-width: 0; padding: 8px 10px; font-size: 11.5px; color: #1e293b;
    white-space: pre-wrap; overflow-wrap: anywhere; min-height: 30px;
  }
  .note { padding: 8px 10px; font-size: 10px; color: #64748b; border-bottom: 1px solid #e2e8f0; }

  .sign-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; padding: 12px 10px 4px 10px; }
  .sign-cell { text-align: center; }
  .sign-cell .sv { min-height: 40px; padding-top: 14px; font-size: 11.5px; color: #1e293b; overflow-wrap: anywhere; }
  .sign-cell .sl {
    border-top: 1px solid #94a3b8; padding-top: 4px;
    font-size: 10px; font-weight: 700; color: #475569;
  }
  .ceo-box { margin: 10px; border: 1px solid #e2e8f0; border-radius: 4px; }
  .ceo-box .comment-head { height: auto; border-radius: 3px 3px 0 0; }
  .ceo-box .comment-text { min-height: 56px; background: #fafcfe; }
`;

// ─── Body ─────────────────────────────────────────────────────────────────────

const numText = (v: unknown): string => (v === null || v === undefined || v === "" ? "" : String(v));

function renderManReqBody(
  r: Record<string, any>,
  names: { dept: string; deptMgr: string; reportsTo: string }
): string {
  const field = (label: string, value: unknown) =>
    `<div class="field"><span class="field-label">${label} :</span><span class="field-value">${escapeHtml(value)}</span></div>`;

  // NOTE: detail-value ke andar extra space/newline mat daalna (white-space: pre-wrap)
  const row = (label: string, value: unknown, hint = "") =>
    `<div class="detail-row"><div class="detail-label">${label}${hint ? `<small>${hint}</small>` : ""}</div><div class="detail-value">${escapeHtml(value)}</div></div>`;

  const salary =
    numText(r.sal_range_frm) || numText(r.sal_range_to)
      ? `${numText(r.sal_range_frm)}  To  ${numText(r.sal_range_to)}`
      : "";

  const sign = (label: string, value: unknown) =>
    `<div class="sign-cell"><div class="sv">${escapeHtml(value)}</div><div class="sl">${label}</div></div>`;

  return `
    <h1 class="report-title">Manpower Requisition Form</h1>
    <div class="report-meta"><span>HR Department</span><span>Date: ${formatReportDate(new Date())}</span></div>

    <div class="block">
      <div class="block-title">Requisition Details</div>
      <div class="field-grid">
        ${field("Document No", r.doc_no)}
        ${field("Ref No", r.doc_ref_no)}
        ${field("Position Title", r.pos_title)}
        ${field("No of Positions", numText(r.no_of_pos))}
        ${field("Position Reports To", names.reportsTo)}
        ${field("Department", names.dept)}
        ${field("Request Date", formatDateStr(r.req_date))}
        ${field("Department Manager", names.deptMgr)}
      </div>
    </div>

    <div class="block">
      <div class="block-title">Position Details</div>
      <div class="note">Please fill in all relevant details, the CEO's approval required in case of Non Budgeted positions</div>
      ${row("Total Experience", numText(r.total_exp))}
      ${row("Relevant Exp", numText(r.rev_exp))}
      ${row("Qualification", r.qual)}
      ${row("Salary Range", salary)}
      ${row("Desired Skills", r.req_skills, "(Please enter the preferred / most wanted / important skills)")}
      ${row("Secondary Skills", r.sec_skills, "(Please enter if any additional / optional skills required)")}
      ${row("Role Description", r.role_desc)}
      ${row("Reason for Request", r.req_reason, "(CEO's approval required in case of Non Budgeted positions)")}
      ${row("Disqualifiers (if any)", r.disqual)}
      ${row("Target Companies (if any)", r.tgt_company)}
      ${row("Any Other Information", r.other_info)}
    </div>

    <div class="block">
      <div class="block-title">Approvals</div>
      <div class="sign-grid">
        ${sign("Administration HR Manager", r.sign_1)}
        ${sign("Department Head", r.sign_2)}
      </div>
      <div class="ceo-box">
        <div class="comment-head">Comments and Signature of CEO</div>
        <div class="comment-text">${escapeHtml(r.comments)}</div>
      </div>
    </div>
  `;
}

// ─── Controller ───────────────────────────────────────────────────────────────
// Body: { loginid, company_code, doc_no }                  -> saved record (DB se)
//       { loginid, company_code, record: {...} }           -> Add screen ka unsaved data
//       dept_name, dept_mgr_name, reports_to_name (optional)             -> code ki jagah naam

export const getManpowerRequisitionReport = async (req: RequestWithUser, res: Response): Promise<void> => {
  try {
    const { loginid, company_code, doc_no, record, dept_name, dept_mgr_name, reports_to_name } = req.body;
    const userName = text(loginid) || "ADMIN";
    const companyCode = text(company_code) || text(req.user?.company_code);

    let row: Record<string, any> | null = record && typeof record === "object" ? record : null;

    if (!row) {
      const docNo = Number(doc_no);
      if (!companyCode || !Number.isFinite(docNo) || docNo <= 0) {
        res.status(400).json({ success: false, message: "company_code and doc_no are required" });
        return;
      }
      row = await fetchManReq(userName, companyCode, docNo);
      if (!row) {
        res.status(404).json({ success: false, message: "Requisition not found" });
        return;
      }
    }

    const headerHtml = await reportHeader({ company_code: companyCode, req });
    const bodyHtml = renderManReqBody(row, {
      dept: text(dept_name) || text(row.dept),
      deptMgr: text(dept_mgr_name) || text(row.dept_mgr),
      reportsTo: text(reports_to_name) || text(row.reports_to),
    });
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
      extraCss: MANREQ_CSS,
      autoPrint: req.query.print !== "false",
      showPrintButton: true,
      fontMode: "native",
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.status(200).send(html);
  } catch (error: any) {
    console.error("Manpower Requisition Report Error:", error);
    res.status(500).json({ success: false, message: "Unable to generate report", details: error.message });
  }
};