import { Response } from "express";
import oracledb from "oracledb";
import { getCurrentTenantId } from "../../../middleware/tenantContext.middleware";
import TenantManager from "../../../database/TenantManager";
import { RequestWithUser } from "../../../interfaces/common.interface";
import { buildReportDocument, reportFooter, reportHeader } from "../../common/report_common";

// ─── Helpers ──────────────────────────────────────────────────────────────────

const REPORT_NAME = "Confirmatory Review Form";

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

// ─── Fetch one confirmation review ────────────────────────────────────────────

const CONF_SQL = `
  SELECT COMPANY_CODE, DOC_TYPE, DOC_NO, DOC_REF_NO, DOC_DATE, CAND_NO, CAND_NAME,
         DESIG, GRADE, DIVISION, REVIEWER, DOJ, CONF_DUE_DT,
         KR_1, KR_2, KR_3, KR_4, KR_5,
         ASSESMNT_AREA1, ASSESMNT_AREA2, ASSESMNT_AREA3, ASSESMNT_AREA4, ASSESMNT_AREA5,
         RATING_1, RATING_2, RATING_3, RATING_4, RATING_5,
         COMMENT1, COMMENT2, COMMENT3, COMMENT4, COMMENT5,
         CONFIRMED, EXTENDED, EXTENDED_TILL,
         SIGN_1, DATE_1, SIGN_2, DATE_2, SIGN_3, DATE_3, USER_ID, USER_DT
    FROM HR_CONF_REVW_FORM
   WHERE COMPANY_CODE = :company_code
     AND DOC_NO = :doc_no`;

async function fetchConfReview(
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
      CONF_SQL,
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

const CONF_CSS = `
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

  .sub-title { font-size: 10.5px; color: #475569; margin: -6px 1px 12px 1px; }

  .kr-row {
    display: flex; gap: 8px; padding: 7px 10px; border-bottom: 1px solid #e2e8f0;
    font-size: 11.5px; color: #1e293b; break-inside: avoid; page-break-inside: avoid;
  }
  .kr-row:last-child { border-bottom: 0; }
  .kr-no { width: 22px; font-weight: 700; color: #00378c; }
  .kr-text { flex: 1; min-width: 0; min-height: 16px; white-space: pre-wrap; overflow-wrap: anywhere; }

  .scale { padding: 8px 10px; font-size: 10.5px; line-height: 1.7; color: #334155; }
  .scale b { color: #00378c; display: inline-block; width: 22px; }

  table.assess { width: 100%; table-layout: fixed; border-collapse: collapse; }
  table.assess th, table.assess td {
    border-bottom: 1px solid #e2e8f0; padding: 7px 10px; font-size: 11.5px;
    text-align: left; color: #1e293b; background: #fff; overflow-wrap: anywhere; white-space: pre-wrap;
  }
  table.assess th { background: #dbe4f0; color: #00378c; font-size: 11px; }
  table.assess tr { break-inside: avoid; page-break-inside: avoid; }
  table.assess .c-no { width: 32px; text-align: center; }
  table.assess .c-rate { width: 70px; text-align: center; font-weight: 700; }
  table.assess .c-area { width: 33%; }

  .sign-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; padding: 12px 10px 10px 10px; }
  .sign-cell { text-align: center; break-inside: avoid; }
  .sign-cell .sv { min-height: 36px; padding-top: 12px; font-size: 11.5px; color: #1e293b; overflow-wrap: anywhere; }
  .sign-cell .sl { border-top: 1px solid #94a3b8; padding-top: 4px; font-size: 10px; font-weight: 700; color: #475569; }
  .sign-cell .sd { font-size: 10px; color: #64748b; margin-top: 3px; }

  /* compact: poora form 1 A4 page mein */
  h1.report-title { margin-top: 8px; }
  .report-meta { margin-bottom: 6px; }
  .block { margin-bottom: 8px; }
  .block-title { padding: 6px 10px; }
  .field-grid { gap: 6px 16px; padding: 8px 10px; }
  .field { padding-bottom: 3px; }
  .kr-row { padding: 4px 10px; }
  .scale { padding: 5px 10px; line-height: 1.45; }
  table.assess th, table.assess td { padding: 4px 10px; }
  .sign-grid { padding: 6px 10px 8px 10px; }
  .sign-cell .sv { min-height: 24px; padding-top: 6px; }
  .conf-grid { grid-template-columns: 1fr 1fr 1fr; }
`;

// ─── Body ─────────────────────────────────────────────────────────────────────

const RATING_SCALE = [
  "Performance falls below expectations on most of the responsibilities",
  "Performance falls below expectations on one or two job responsibilities",
  "Performance is achieved along established expectations",
  "Performance exceeds expectations on all the responsibilities",
  "Performance consistently surpasses all defined expectations on the listed responsibilities",
];

const DEFAULT_AREAS = [
  "Competence/Job Knowledge",
  "Accountability/Adherence to schedules",
  "Commitment /Job involvement /Responsiveness",
  "Learning Ability",
  "Communication Skills",
];

interface ConfNames { division: string; designation: string; reviewer: string; grade: string }

function renderConfBody(r: Record<string, any>, names: ConfNames): string {
  const field = (label: string, value: unknown) =>
    `<div class="field"><span class="field-label">${label} :</span><span class="field-value">${escapeHtml(value)}</span></div>`;

  const confirmedFlag = text(r.confirmed).toUpperCase();
  const confirmed = confirmedFlag === "Y" ? "Yes" : confirmedFlag === "N" ? "No" : "";

  // NOTE: kr-text / td ke andar extra space/newline mat daalna (white-space: pre-wrap)
  const krRows = [1, 2, 3, 4, 5]
    .map((n) => `<div class="kr-row"><span class="kr-no">${n})</span><span class="kr-text">${escapeHtml(r["kr_" + n])}</span></div>`)
    .join("");

  const scale = RATING_SCALE.map((t, i) => `<div><b>${i + 1})</b>${t}</div>`).join("");

  const assessRows = [1, 2, 3, 4, 5]
    .map((n) => {
      const area = text(r["assesmnt_area" + n]) || DEFAULT_AREAS[n - 1];
      return `<tr><td class="c-no">${n})</td><td class="c-area">${escapeHtml(area)}</td><td class="c-rate">${escapeHtml(r["rating_" + n])}</td><td>${escapeHtml(r["comment" + n])}</td></tr>`;
    })
    .join("");

  const signCell = (n: number) =>
    `<div class="sign-cell"><div class="sv">${escapeHtml(r["sign_" + n])}</div><div class="sl">Sign ${n}</div><div class="sd">Date ${n} : ${escapeHtml(formatDateStr(r["date_" + n]))}</div></div>`;

  return `
    <h1 class="report-title">Confirmatory Review Form</h1>
    <div class="report-meta"><span>HR Department</span><span>Date: ${formatReportDate(new Date())}</span></div>
    <div class="sub-title">Appendix 6 : CONFIRMATORY REVIEW FORM</div>

    <div class="block">
      <div class="block-title">Probationer Details</div>
      <div class="field-grid">
        ${field("Company Code", r.company_code)}
        ${field("Doc No", r.doc_no)}
        ${field("Doc Type", r.doc_type)}
        ${field("Doc Ref No", r.doc_ref_no)}
        ${field("Candidate No", r.cand_no)}
        ${field("Name", r.cand_name)}
        ${field("Designation", names.designation)}
        ${field("Grade", names.grade)}
        ${field("Division", names.division)}
        ${field("Reviewer", names.reviewer)}
        ${field("Date of Joining", formatDateStr(r.doj))}
        ${field("Confirmation Due Date", formatDateStr(r.conf_due_dt))}
      </div>
    </div>

    <div class="block">
      <div class="block-title">Key Responsibilities during Probation</div>
      ${krRows}
    </div>

    <div class="block">
      <div class="block-title">Performance Assessment</div>
      <div class="scale"><b style="width:auto">Please use the following rating scale for assessment</b>${scale}</div>
      <table class="assess">
        <thead><tr><th class="c-no">#</th><th class="c-area">Assessment Area</th><th class="c-rate">Rating</th><th>Comments</th></tr></thead>
        <tbody>${assessRows}</tbody>
      </table>
    </div>

    <div class="block">
      <div class="block-title">Confirmation Decision</div>
      <div class="field-grid conf-grid">
        ${field("Confirmed", confirmed)}
        ${field("Extended", r.extended)}
        ${field("Extended Till", formatDateStr(r.extended_till))}
      </div>
    </div>

    <div class="block">
      <div class="block-title">Signatories</div>
      <div class="sign-grid">${signCell(1)}${signCell(2)}${signCell(3)}</div>
    </div>
  `;
}

// ─── Controller ───────────────────────────────────────────────────────────────
// Body: { loginid, company_code, doc_no }                  -> saved record (DB se)
//       { loginid, company_code, record: {...} }           -> Add screen ka unsaved data
//       division_name, designation_name, reviewer_name, grade_name (optional)             -> code ki jagah naam

export const getConfReviewReport = async (req: RequestWithUser, res: Response): Promise<void> => {
  try {
    const { loginid, company_code, doc_no, record, division_name, designation_name, reviewer_name, grade_name } = req.body;
    const userName = text(loginid) || "ADMIN";
    const companyCode = text(company_code) || text(req.user?.company_code);

    let row: Record<string, any> | null = record && typeof record === "object" ? record : null;

    if (!row) {
      const docNo = Number(doc_no);
      if (!companyCode || !Number.isFinite(docNo) || docNo <= 0) {
        res.status(400).json({ success: false, message: "company_code and doc_no are required" });
        return;
      }
      row = await fetchConfReview(userName, companyCode, docNo);
      if (!row) {
        res.status(404).json({ success: false, message: "Confirmation review not found" });
        return;
      }
    }

    const headerHtml = await reportHeader({ company_code: companyCode, req });
    const bodyHtml = renderConfBody(row, {
      division: text(division_name) || text(row.division),
      designation: text(designation_name) || text(row.desig),
      reviewer: text(reviewer_name) || text(row.reviewer),
      grade: text(grade_name) || text(row.grade),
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
      extraCss: CONF_CSS,
      autoPrint: req.query.print !== "false",
      showPrintButton: true,
      fontMode: "native",
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.status(200).send(html);
  } catch (error: any) {
    console.error("Confirmation Review Report Error:", error);
    res.status(500).json({ success: false, message: "Unable to generate report", details: error.message });
  }
};