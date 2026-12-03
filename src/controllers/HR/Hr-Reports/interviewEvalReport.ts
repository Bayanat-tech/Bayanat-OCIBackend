import { Response } from "express";
import oracledb from "oracledb";
import { getCurrentTenantId } from "../../../middleware/tenantContext.middleware";
import TenantManager from "../../../database/TenantManager";
import { RequestWithUser } from "../../../interfaces/common.interface";
import { buildReportDocument, reportFooter, reportHeader } from "../../common/report_common";

// ─── Helpers ──────────────────────────────────────────────────────────────────

const REPORT_NAME = "Interview Evaluation Form";

const text = (v: any): string => (v == null ? "" : String(v).trim());

const escapeHtml = (v: unknown): string =>
  text(v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");

// Interview date: 15/01/2013 (empty / 1970 placeholder -> blank)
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

// ─── Fetch one evaluation ─────────────────────────────────────────────────────

const EVAL_SQL = `
  SELECT COMPANY_CODE, DOC_TYPE, DOC_NO, DOC_REF_NO, CAND_NO, CAND_NAME,
         POS_APPL_FOR, DEPT, INTVR_NAME, INTRVW_DATE, HIRE_FLAG,
         SPEC_JOB_SKILL, REL_JOB_EXP, REL_EDU_TRAINING, INITIATIVE,
         COMM_SKILLS, ATTITUDE, INTEREST_COMP_POS, POS_POINTS, NEG_POINTS,
         OBS_COMMENT, SIGN_4, USER_ID, USER_DT, DOC_DATE
    FROM HR_INT_EVAL_FORM
   WHERE COMPANY_CODE = :company_code
     AND DOC_NO = :doc_no`;

async function fetchEvaluation(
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
      EVAL_SQL,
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

const EVAL_CSS = `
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

  .field-list { padding: 4px 10px 10px 10px; }
  .field-list .field { padding: 7px 0 5px 0; }
  .field-list .field-label { width: 140px; }

  .hire-row { display: flex; align-items: center; gap: 28px; padding: 9px 10px; }
  .hire-option { display: flex; align-items: center; gap: 7px; font-size: 11.5px; color: #1e293b; }
  .hire-box {
    width: 18px; height: 18px; border: 1px solid #94a3b8; border-radius: 2px;
    display: flex; align-items: center; justify-content: center;
    font-size: 12px; font-weight: 700; color: #00378c;
  }

  .grade-row {
    display: flex; gap: 16px; padding: 6px 10px;
    border-bottom: 1px solid #e2e8f0; font-size: 11.5px; color: #1e293b;
  }
  .grade-row:last-child { border-bottom: 0; }
  .grade-row span:first-child { width: 55%; }
  .grade-row span:last-child { font-weight: 700; }
  .grade-head { background: #dbe4f0; color: #00378c; font-size: 11px; font-weight: 700; }

  .plain-block .comment-head { height: auto; border-radius: 3px 3px 0 0; }
  .plain-block .comment-text { min-height: 36px; background: #fafcfe; }
`;

// ─── Body ─────────────────────────────────────────────────────────────────────

const RATINGS = [
  { code: "P", label: "Poor" },
  { code: "F", label: "Fair" },
  { code: "S", label: "Satisfactory" },
  { code: "G", label: "Good" },
  { code: "E", label: "Excellent" },
];

const CRITERIA = [
  { key: "spec_job_skill", label: "Knowledge of Specific Job Skills" },
  { key: "rel_job_exp", label: "Related Job Experience" },
  { key: "rel_edu_training", label: "Related Education / Training" },
  { key: "initiative", label: "Initiative" },
  { key: "comm_skills", label: "Communication Skills / Listening Skills" },
  { key: "attitude", label: "Attitude" },
  { key: "interest_comp_pos", label: "Interest in Company / Position" },
];

function renderEvalBody(r: Record<string, any>, deptName: string, interviewerName: string): string {
  // Hired: Y -> Yes box mein tick, N -> No box mein tick, khaali ho to dono khaali
  const hireFlag = text(r.hire_flag).toUpperCase();
  const hireOption = (code: string, label: string) =>
    `<span class="hire-option"><span class="hire-box">${hireFlag === code ? "&#10003;" : ""}</span>${label}</span>`;

  const field = (label: string, value: unknown) =>
    `<div class="field"><span class="field-label">${label} :</span><span class="field-value">${escapeHtml(value)}</span></div>`;

  const gradeRows = CRITERIA.map(({ key, label }) => {
    const code = text(r[key]).toUpperCase();
    const grade = RATINGS.find((x) => x.code === code)?.label ?? code;
    return `<div class="grade-row"><span>${label}</span><span>${escapeHtml(grade)}</span></div>`;
  }).join("");

  // NOTE: comment-text ke andar extra space/newline mat daalna (white-space: pre-wrap)
  const textBlock = (label: string, value: unknown) => `
    <div class="block plain-block">
      <div class="comment-head">${label}</div>
      <div class="comment-text">${escapeHtml(value)}</div>
    </div>`;

  return `
    <h1 class="report-title">Interview Evaluation Form</h1>
    <div class="report-meta"><span>HR Department</span><span>Date: ${formatReportDate(new Date())}</span></div>

    <div class="block">
      <div class="block-title">Applicant Information</div>
      <div class="field-list">
        ${field("Candidate Name", r.cand_name)}
        ${field("Position Applied For", r.pos_appl_for)}
        ${field("Department", deptName)}
        ${field("Interviewer Name", interviewerName)}
        ${field("Interview Date", formatDateStr(r.intrvw_date))}
      </div>
    </div>

    <div class="block">
      <div class="block-title">Hiring Recommendation</div>
      <div class="hire-row"><span class="field-label">Hired :</span>${hireOption("Y", "Yes")}${hireOption("N", "No")}</div>
    </div>

    <div class="block">
      <div class="block-title">Candidate Evaluation</div>
      <div class="grade-row grade-head"><span>Criteria</span><span>Grades</span></div>
      ${gradeRows}
    </div>

    ${textBlock("Positive Points", r.pos_points)}
    ${textBlock("Negative Points", r.neg_points)}

    <div class="block comment-block">
      <div class="comment-main">
        <div class="comment-head">Observation / Comment</div>
        <div class="comment-text">${escapeHtml(r.obs_comment)}</div>
      </div>
      <div class="sign-box">
        <div class="sign-label">Interviewer Signature :</div>
        <div class="sign-value">${escapeHtml(r.sign_4)}</div>
      </div>
    </div>
  `;
}

// ─── Controller ───────────────────────────────────────────────────────────────
// Body: { loginid, company_code, doc_no }                  -> saved record (DB se)
//       { loginid, company_code, record: {...} }           -> Add screen ka unsaved data
//       dept_name, interviewer_name (optional)             -> code ki jagah naam

export const getInterviewEvalReport = async (req: RequestWithUser, res: Response): Promise<void> => {
  try {
    const { loginid, company_code, doc_no, record, dept_name, interviewer_name } = req.body;
    const userName = text(loginid) || "ADMIN";
    const companyCode = text(company_code) || text(req.user?.company_code);

    let row: Record<string, any> | null = record && typeof record === "object" ? record : null;

    if (!row) {
      const docNo = Number(doc_no);
      if (!companyCode || !Number.isFinite(docNo) || docNo <= 0) {
        res.status(400).json({ success: false, message: "company_code and doc_no are required" });
        return;
      }
      row = await fetchEvaluation(userName, companyCode, docNo);
      if (!row) {
        res.status(404).json({ success: false, message: "Interview evaluation record not found" });
        return;
      }
    }

    const headerHtml = await reportHeader({ company_code: companyCode, req });
    const bodyHtml = renderEvalBody(
      row,
      text(dept_name) || text(row.dept),
      text(interviewer_name) || text(row.intvr_name)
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
      extraCss: EVAL_CSS,
      autoPrint: req.query.print !== "false",
      showPrintButton: true,
      fontMode: "native",
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.status(200).send(html);
  } catch (error: any) {
    console.error("Interview Eval Report Error:", error);
    res.status(500).json({ success: false, message: "Unable to generate report", details: error.message });
  }
};