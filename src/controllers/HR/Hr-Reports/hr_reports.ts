/**
 * Dynamic HR Reports Controller
 * Route:  GET|POST  /hr-reports/:type/:report
 *   type   = html | excel
 *   report = joiner | register | leavers | tenure | attendance | accrual | payunit | passport | airticket | listing | airfare | advance_deduction
 *
 * Uses PROC_BUILD_DYNAMIC_SQL_HR_REPORT + report_common (header/footer/CSS).
 * Config-driven so adding another report is mostly a new entry in REPORT_CONFIG.
 *
 * Grouping: driven by the `group_by` value sent from the UI
 *   (DIV, DEPT, SECT, DESG, LABOUR_DESG, SEP_REASON, REASON_SUB, GRADE_DESG, EMP, GRADE, CATEGORY).
 *   Each group renders: header (code - name) -> rows -> subtotal; grand total at the end.
 *   Groups are sorted with "unassigned" (blank) groups last, numeric-aware.
 *
 * `attendance` uses a custom layout (Division/Dept/Section -> Employee -> period lines -> total).
 * `listing` builds its columns per request (the column it is grouped by is hidden).
 * `payunit` builds its columns per request from the "Report Type" dropdown (pay_unit_type).
 * `accrual` builds its title + columns per request from the "Accrual Type" dropdown (accrual_type:
 *           LEAVE | GRATUITY).
 *
 * Employee column: wherever a report has "Employee Code" + "Employee Name" side by side they are
 *   merged into ONE "Employee" column ("CODE - NAME") – see mergeEmployeeColumns().
 *
 * Currency / decimals: read from MS_AC_SETUP (SELECT_BASE_CURR_CODE, PRICE_DECIMAL_NOS,
 *   AMOUNT_DECIMAL_NOS, QTY_DECIMAL_NOS). Amount columns use AMOUNT_DECIMAL_NOS and their
 *   header shows the base currency, e.g. "Basic (OMR)".
 *
 * HTML layout: the table always fits the page width (no clipping, no horizontal scroll).
 * Font size shrinks with the column count (see densityCss).
 */

import { Response } from "express";
import oracledb from "oracledb";
const AdmZip = require("adm-zip");
import TenantManager from "../../../database/TenantManager";
import { getCurrentTenantId } from "../../../middleware/tenantContext.middleware";
import { RequestWithUser } from "../../../interfaces/common.interface";
import {
  buildReportDocument,
  reportFooter,
  reportHeader,
  reportAppliedFilters,
  AppliedFilter,
} from "../../../controllers/common/report_common";

// ─── Types ────────────────────────────────────────────────────────────────

type ReportRow = Record<string, any>;

type OutputType = "html" | "excel";
type ReportKey =
  | "joiner"
  | "register"
  | "leavers"
  | "tenure"
  | "attendance"
  | "accrual"
  | "payunit"
  | "passport"
  | "airticket"
  | "listing"
  | "airfare"
  | "advance_deduction";

interface HrBinds {
  parameter: string;
  loginid: string;
  code1: string | null;
  code2: string | null;
  code3: string | null;
  code4: string | null;
  code5: string | null;
  code6: string | null;
  code7: string | null;
  code8: string | null;
  code9: string | null;
  code10: string | null;
  code11: string | null;
  code12: string | null;
  code13: string | null;
  code14: string | null;
  code15: string | null;
  code16: string | null;
  code17: string | null;
  code18: string | null;
  code19: string | null;
  code20: string | null;
  number1: number | null;
  number2: number | null;
  number3: number | null;
  number4: number | null;
  // Dates travel as 'YYYY-MM-DD' strings end-to-end (no JS Date / timezone shifts)
  date1: string | null;
  date2: string | null;
  date3: string | null;
  date4: string | null;
}

interface ColumnDef {
  key: string;           // row field (lowercase)
  header: string;        // column title
  align?: "left" | "right" | "center";
  width?: number;        // HTML column width in % (Excel auto-fits instead)
  format?: "text" | "date" | "number" | "amount" | "sno";
  /** for the merged "employee" column: which row field holds the name */
  nameKey?: string;
  codeKey?: string;
  /** optional custom cell renderer for HTML */
  html?: (row: ReportRow, index: number) => string;
}

interface ReportConfig {
  key: ReportKey;
  procedureParam: string;          // value for P_PARAMETER
  title: string;
  /** build the title per request (e.g. accrual: Leave Days / Gratuity) */
  titleFor?: (req: RequestWithUser) => string;
  orientation: "portrait" | "landscape";
  columns: ColumnDef[];
  /** build columns per request (e.g. hide the column the report is grouped by) */
  columnsFor?: (req: RequestWithUser) => ColumnDef[];
  /** custom layout renderer (HTML + Excel) instead of the generic grouped table */
  custom?: "attendance";
  /** group sub-total label, receives the group header text (default: "Total No. of Employees in …") */
  totalLabel?: (groupText: string) => string;
  /** append " : <count>" to total labels (default true) */
  showCount?: boolean;
  /** build binds from request body / query */
  buildBinds: (req: RequestWithUser, loginid: string) => HrBinds;
  /** applied-filters strip */
  buildFilters: (req: RequestWithUser) => AppliedFilter[];
  /** optional extra HTML after title (period text etc.) */
  subtitle?: (req: RequestWithUser, rows: ReportRow[]) => string;
}

// ─── Shared helpers ───────────────────────────────────────────────────────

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

function normalize(rows: any[] = []): ReportRow[] {
  return rows.map((row) =>
    Object.keys(row).reduce((acc: ReportRow, key) => {
      acc[key.toLowerCase()] = row[key];
      return acc;
    }, {})
  );
}

function text(v: unknown): string {
  if (v == null) return "";
  return String(v).trim();
}

function num(v: unknown): number {
  const n = parseFloat(String(v));
  return Number.isFinite(n) ? n : 0;
}

function dateText(v: unknown): string {
  if (!v) return "—";
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) return String(v).substring(0, 10);
  return d.toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" });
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

/** "EMPCODE - Employee Name" (skips the dash if either part is blank) */
const empLabel = (code: unknown, name: unknown): string =>
  [text(code), text(name)].filter(Boolean).join(" - ") || "—";

function pick(req: RequestWithUser, ...keys: string[]): string {
  const b = req.body || {};
  const q = req.query || {};
  for (const k of keys) {
    const v = b[k] ?? q[k];
    if (v != null && String(v).trim() !== "") return String(v).trim();
  }
  return "";
}

/** company_code sent by the frontend (useAuth) – always feeds code1 */
function companyOf(req: RequestWithUser): string {
  return (
    pick(req, "company_code", "as_companycode", "as_company_code") ||
    text(req.user?.company_code) ||
    "All"
  );
}

/** loginid = user_id sent by the frontend (useAuth) */
function loginOf(req: RequestWithUser): string {
  return pick(req, "loginid", "user_id") || text(req.user?.loginid) || "ADMIN";
}

/**
 * Returns the date as a 'YYYY-MM-DD' string (or null).
 * Accepts 'YYYY-MM-DD[...]' (ISO, incl. timestamps) and 'DD/MM/YYYY' or 'DD-MM-YYYY'.
 * No Date object is used, so there is no timezone shift. "All"/blank/invalid -> null.
 */
function pickDate(req: RequestWithUser, ...keys: string[]): string | null {
  const raw = pick(req, ...keys);
  if (!raw) return null;

  const valid = (y: string, m: string, d: string): string | null => {
    const mm = Number(m);
    const dd = Number(d);
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  };

  let m = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return valid(m[1], m[2], m[3]);

  m = raw.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/);
  if (m) return valid(m[3], m[2], m[1]);

  return null;
}

function emptyBinds(loginid: string, parameter: string): HrBinds {
  return {
    parameter,
    loginid,
    code1: null, code2: null, code3: null, code4: null, code5: null,
    code6: null, code7: null, code8: null, code9: null, code10: null,
    code11: null, code12: null, code13: null, code14: null, code15: null,
    code16: null, code17: null, code18: null, code19: null, code20: null,
    number1: null, number2: null, number3: null, number4: null,
    date1: null, date2: null, date3: null, date4: null,
  };
}

// ─── Account setup (currency + decimals from MS_AC_SETUP) ─────────────────

interface AcSetup {
  baseCurr: string;
  priceDec: number;
  amountDec: number;
  qtyDec: number;
}

const DEFAULT_SETUP: AcSetup = { baseCurr: "", priceDec: 3, amountDec: 3, qtyDec: 0 };

async function fetchAcSetup(conn: oracledb.Connection, companyCode: string): Promise<AcSetup> {
  try {
    const hasCo = !!companyCode && companyCode.toLowerCase() !== "all";
    const r = await conn.execute(
      `SELECT SELECT_BASE_CURR_CODE, PRICE_DECIMAL_NOS, AMOUNT_DECIMAL_NOS, QTY_DECIMAL_NOS
         FROM MS_AC_SETUP
        WHERE ${hasCo ? "COMPANY_CODE = :company_code AND " : ""}ROWNUM = 1`,
      hasCo ? { company_code: companyCode } : {},
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const row: any = (r.rows as any[])?.[0];
    if (!row) return DEFAULT_SETUP;
    const numOr = (v: any, d: number) => (v != null && Number.isFinite(Number(v)) ? Number(v) : d);
    return {
      baseCurr: text(row.SELECT_BASE_CURR_CODE),
      priceDec: numOr(row.PRICE_DECIMAL_NOS, DEFAULT_SETUP.priceDec),
      amountDec: numOr(row.AMOUNT_DECIMAL_NOS, DEFAULT_SETUP.amountDec),
      qtyDec: numOr(row.QTY_DECIMAL_NOS, DEFAULT_SETUP.qtyDec),
    };
  } catch (e) {
    console.warn("MS_AC_SETUP read failed, using defaults:", e);
    return DEFAULT_SETUP;
  }
}

const makeFmt = (s: AcSetup) => ({
  amt: (v: unknown): string => {
    const n = Number(v);
    return (Number.isFinite(n) ? n : 0).toLocaleString("en-US", {
      minimumFractionDigits: s.amountDec,
      maximumFractionDigits: s.amountDec,
    });
  },
});
type Fmt = ReturnType<typeof makeFmt>;

// ─── Column post-processing (employee merge + currency headers) ───────────

const NAME_KEYS = ["rpt_name", "emp_name", "employee_name"];

/** employee_code + (rpt_name | emp_name | employee_name) side by side -> one "Employee" column */
function mergeEmployeeColumns(cols: ColumnDef[]): ColumnDef[] {
  const out: ColumnDef[] = [];
  for (let i = 0; i < cols.length; i++) {
    const c = cols[i];
    const n = cols[i + 1];
    if (c.key === "employee_code" && n && NAME_KEYS.includes(n.key)) {
      const nameKey = n.key;
      out.push({
        key: "employee",
        header: "Employee",
        align: "left",
        width: (c.width || 0) + (n.width || 0) || undefined,
        nameKey,
        html: (r) => escapeHtml(empLabel(r.employee_code, r[nameKey])),
      });
      i++;
    } else {
      out.push(c);
    }
  }
  return out;
}

/** amount columns get the base currency in the header: "Basic (OMR)". Unit / leave-day columns are skipped. */
function withCurrencyHeaders(cols: ColumnDef[], s: AcSetup): ColumnDef[] {
  if (!s.baseCurr) return cols;
  return cols.map((c) =>
    c.format === "amount" && !/unit|^lve_/i.test(c.key)
      ? { ...c, header: `${c.header} (${s.baseCurr})` }
      : c
  );
}

// ─── Grouping ─────────────────────────────────────────────────────────────

interface GroupDef {
  label: string;                       // e.g. "Division"
  labelFn: (r: ReportRow) => string;   // e.g. "10 - Finance"
}

const codeName = (c: string, n: string) => (r: ReportRow) =>
  [text(r[c]), text(r[n])].filter(Boolean).join(" - ") || "—";

/**
 * Keys match the `group_by` values sent by the UI.
 * SEP_REASON / REASON_SUB need those columns in the Leavers SELECT + GROUP BY
 * (column names below are assumptions – adjust to your view).
 */
const GROUP_DEFS: Record<string, GroupDef> = {
  DIV:         { label: "Division",           labelFn: codeName("div_code", "div_name") },
  DEPT:        { label: "Department",         labelFn: codeName("dept_code", "dept_name") },
  SECT:        { label: "Section",            labelFn: codeName("section_code", "section_name") },
  DESG:        { label: "Designation",        labelFn: codeName("desg_code", "desg_name") },
  FORMAL_DESG: { label: "Formal Designation", labelFn: codeName("labour_desg_code", "labour_desg_name") },
  LABOUR_DESG: { label: "Formal Designation", labelFn: codeName("labour_desg_code", "labour_desg_name") },
  SEP_REASON:  { label: "Separation Reason",  labelFn: codeName("sep_reason_code", "sep_reason_name") },
  REASON_SUB:  { label: "Reason SubCategory", labelFn: codeName("reason_sub_code", "reason_sub_name") },
  GRADE_DESG: {
    label: "Grade + Designation",
    labelFn: (r) =>
      `${codeName("grade_code", "grade_name")(r)} / ${codeName("desg_code", "desg_name")(r)}`,
  },
  EMP:         { label: "Employee",           labelFn: codeName("employee_code", "rpt_name") },
  // Air ticket request listing
  STATUS:      { label: "Status",             labelFn: (r) => text(r.ticket_status) || "—" },
  AGENT:       { label: "Agent",              labelFn: (r) => text(r.travel_agent_code) || "—" },
};

/** Name-only labels (code only if the name is missing), as in the legacy Employee Listing */
const nameOnly = (c: string, n: string) => (r: ReportRow) =>
  text(r[n]) || text(r[c]) || "—";

/** Group definitions for the Employee Listing report (keys match the UI `group_by` values) */
const LISTING_GROUP_DEFS: Record<string, GroupDef> = {
  DESG:        { label: "Designation",        labelFn: nameOnly("desg_code", "desg_name") },
  GRADE:       { label: "Grade",              labelFn: nameOnly("grade_code", "grade_name") },
  GRADE_DESG: {
    label: "Grade + Designation",
    labelFn: (r) =>
      `${nameOnly("grade_code", "grade_name")(r)} / ${nameOnly("desg_code", "desg_name")(r)}`,
  },
  DIV:         { label: "Division",           labelFn: nameOnly("div_code", "div_name") },
  DEPT:        { label: "Department",         labelFn: nameOnly("dept_code", "dept_name") },
  SECT:        { label: "Section",            labelFn: nameOnly("section_code", "section_name") },
  LABOUR_DESG: { label: "Formal Designation", labelFn: nameOnly("labour_desg_code", "labour_desg_name") },
  CATEGORY:    { label: "Category",           labelFn: nameOnly("category_code", "category_name") },
};

// ─── Pay Unit report types ────────────────────────────────────────────────

type PayUnitType = "LIST" | "DETAIL" | "GROSS" | "BASIC_DOB" | "EMP_DET" | "GROSS_TENURE";

const PAYUNIT_LABELS: Record<PayUnitType, string> = {
  LIST: "Master Pay Unit List",
  DETAIL: "Master Pay Unit Detail",
  GROSS: "Master Pay Unit Gross",
  GROSS_TENURE: "Master Pay Unit Gross With Tenure",
  BASIC_DOB: "Employee Master Basic With DOB",
  EMP_DET: "Employee Pay Unit List",
};

function payUnitType(req: RequestWithUser): PayUnitType {
  const k = pick(req, "pay_unit_type").toUpperCase();
  return (k in PAYUNIT_LABELS ? k : "LIST") as PayUnitType;
}

/** Detail report: one block per employee, one line per pay component */
const PAYUNIT_DETAIL_GROUP: GroupDef = {
  label: "",
  labelFn: (r) =>
    `${codeName("employee_code", "rpt_name")(r)}   |   Grade: ${
      text(r.grade_short_name) || text(r.grade_name) || "—"
    }   |   Join Date: ${dateText(r.join_date)}`,
};

// ─── Accrual report types ─────────────────────────────────────────────────

type AccrualType = "LEAVE" | "GRATUITY";

/** "Accrual Type" dropdown: LEAVE (default) or GRATUITY */
const accrualType = (req: RequestWithUser): AccrualType =>
  pick(req, "accrual_type").toUpperCase() === "GRATUITY" ? "GRATUITY" : "LEAVE";

function resolveGroup(req: RequestWithUser, cfg: ReportConfig): GroupDef | null {
  // no generic grouping for these
  if (
    cfg.key === "tenure" ||
    cfg.key === "attendance" ||
    cfg.key === "accrual" ||
    cfg.key === "passport" ||
    cfg.key === "airfare"
  )
    return null;
  const k = pick(req, "group_by").toUpperCase();
  // Air ticket: Status wise (default) or Agent wise – same query, different grouping
  if (cfg.key === "airticket") return k === "AGENT" ? GROUP_DEFS.AGENT : GROUP_DEFS.STATUS;
  // Employee Listing: name-only labels, Designation by default
  if (cfg.key === "listing") return LISTING_GROUP_DEFS[k] || LISTING_GROUP_DEFS.DESG;
  // Pay Unit: Detail is always grouped per employee, others follow "Group Criteria"
  if (cfg.key === "payunit") {
    if (payUnitType(req) === "DETAIL") return PAYUNIT_DETAIL_GROUP;
    return (k && GROUP_DEFS[k]) || GROUP_DEFS.DESG;
  }
  if (k && GROUP_DEFS[k]) return GROUP_DEFS[k];
  if (cfg.key === "register") {
    // No group_by sent from the UI: keep Division | Dept | Section path
    return { label: "", labelFn: (r) => r._org_path || "—" };
  }
  return GROUP_DEFS.DIV;
}

/** True when a group label is only placeholders ("—", "— / —") i.e. nothing assigned */
const isEmptyGroupLabel = (k: string): boolean => k.replace(/[—\s/]/g, "") === "";

/**
 * Stable sort so each group is contiguous.
 *  - unassigned ("—") groups go LAST (instead of an empty group at the top)
 *  - numeric-aware, case-insensitive comparison
 *  - original SQL order is kept inside a group
 */
function applyGrouping(rows: ReportRow[], g: GroupDef | null): ReportRow[] {
  if (!g) return rows;
  const keyed = rows.map((r, i) => ({ r, i, k: g.labelFn(r) }));
  keyed.sort((a, b) => {
    const ae = isEmptyGroupLabel(a.k);
    const be = isEmptyGroupLabel(b.k);
    if (ae !== be) return ae ? 1 : -1;
    const c = a.k.localeCompare(b.k, undefined, { numeric: true, sensitivity: "base" });
    return c !== 0 ? c : a.i - b.i;
  });
  return keyed.map((x) => x.r);
}

function groupHeaderText(g: GroupDef, row: ReportRow): string {
  return g.label ? `${g.label} : ${g.labelFn(row)}` : g.labelFn(row);
}

/** Label spans up to the first amount column; sums sit under the amount columns */
function totalsLayout(cfg: ReportConfig) {
  const first = cfg.columns.findIndex((c) => c.format === "amount");
  const labelSpan = first > -1 ? first : cfg.columns.length;
  return { labelSpan, sumCols: cfg.columns.slice(labelSpan) };
}

const groupTotalLabel = (cfg: ReportConfig, groupText: string): string =>
  cfg.totalLabel ? cfg.totalLabel(groupText) : `Total No. of Employees in ${groupText}`;

const withCount = (cfg: ReportConfig, label: string, n: number): string =>
  cfg.showCount === false ? label : `${label} : ${n}`;

// ─── Attendance helpers ───────────────────────────────────────────────────

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/**
 * ASSUMPTION: an ATTEND_TYPE containing "PRESENT" (e.g. "NORMAL DAYS PRESENT") counts as
 * present days; every other attendance type counts as absent days. Adjust here if your
 * attendance types are classified differently (e.g. by a flag column in the view).
 */
const isPresentType = (t: string): boolean => t.toUpperCase().includes("PRESENT");

interface AttLine {
  period: string;
  type: string;
  present: number;
  absent: number;
}
interface AttEmp {
  code: string;
  name: string;
  lines: AttLine[];
  present: number;
  absent: number;
}
interface AttOrg {
  div: { code: string; name: string };
  dept: { code: string; name: string };
  sect: { code: string; name: string };
  employees: AttEmp[];
}

/** SQL returns rows ordered by company/div/dept/section/employee/year/month – group them */
function buildAttendanceBlocks(rows: ReportRow[]): AttOrg[] {
  const orgs: AttOrg[] = [];
  let org: AttOrg | null = null;
  let orgKey = "";
  let emp: AttEmp | null = null;
  let empKey = "";

  for (const r of rows) {
    const ok = [r.company_code, r.div_code, r.dept_code, r.section_code].map(text).join("|");
    if (!org || ok !== orgKey) {
      org = {
        div: { code: text(r.div_code), name: text(r.div_name) },
        dept: { code: text(r.dept_code), name: text(r.dept_name) },
        sect: { code: text(r.section_code), name: text(r.section_name) },
        employees: [],
      };
      orgs.push(org);
      orgKey = ok;
      emp = null;
      empKey = "";
    }

    const ek = text(r.employee_id);
    if (!emp || ek !== empKey) {
      emp = { code: text(r.employee_code), name: text(r.rpt_name), lines: [], present: 0, absent: 0 };
      org.employees.push(emp);
      empKey = ek;
    }

    const days = num(r.compute_no_of_days);
    const type = text(r.attend_type);
    const present = isPresentType(type);
    emp.lines.push({
      period: `${MONTHS[num(r.pay_month) - 1] || ""} ${text(r.pay_year)}`.trim(),
      type,
      present: present ? days : 0,
      absent: present ? 0 : days,
    });
    emp.present += present ? days : 0;
    emp.absent += present ? 0 : days;
  }
  return orgs;
}

const dayFmt = (n: number): string => (n ? String(Math.round(n * 1000) / 1000) : "");

const ADVANCE_DEDUCTION_MEMO_COLUMNS: ColumnDef[] = [
  { key: "_sno", header: "SNo.", align: "center", width: 5, format: "sno" },
  { key: "doc_no", header: "Doc No.", width: 11 },
  { key: "doc_type", header: "Doc Type", width: 8, align: "center" },
  { key: "doc_date", header: "Doc Date", width: 11, format: "date", align: "center" },
  { key: "employee_code", header: "Employee Code", width: 12 },
  { key: "emp_name", header: "Employee Name", width: 22 },
  { key: "lettr_subject", header: "Letter Subject", width: 18 },
  { key: "pay_comp_desc", header: "Pay Unit", width: 16 },
  { key: "amount", header: "Add/Ded Amount", width: 12, format: "amount", align: "right" },
  { key: "recover_from_dt", header: "Recover From", width: 11, format: "date", align: "center" },
];

const ADVANCE_DEDUCTION_RECOVERY_COLUMNS: ColumnDef[] = [
  { key: "_sno", header: "SNo.", align: "center", width: 5, format: "sno" },
  { key: "doc_type", header: "Doc Type", width: 7, align: "center" },
  { key: "doc_no", header: "Doc No.", width: 10 },
  { key: "doc_date", header: "Doc Date", width: 10, format: "date", align: "center" },
  { key: "employee_code", header: "Employee Code", width: 11 },
  { key: "emp_name", header: "Employee Name", width: 18 },
  { key: "lettr_subject", header: "Letter Subject", width: 16 },
  { key: "pay_comp_desc", header: "Pay Unit", width: 14 },
  { key: "amount", header: "Add/Ded Amount", width: 10, format: "amount", align: "right" },
  { key: "recover_mth_amt", header: "Monthly Amount", width: 10, format: "amount", align: "right" },
  { key: "recover_from_dt", header: "Recover From", width: 10, format: "date", align: "center" },
  { key: "allocated_amt", header: "Recovered Amount", width: 10, format: "amount", align: "right" },
  { key: "balance_amt", header: "Balance Amount", width: 10, format: "amount", align: "right" },
];

const ADVANCE_DEDUCTION_PAY_UNIT_COLUMNS: ColumnDef[] = [
  { key: "_sno", header: "SNo.", align: "center", width: 5, format: "sno" },
  { key: "doc_type", header: "Doc Type", width: 7, align: "center" },
  { key: "doc_no", header: "Doc No.", width: 10 },
  { key: "doc_date", header: "Doc Date", width: 10, format: "date", align: "center" },
  { key: "employee_code", header: "Employee Code", width: 11 },
  { key: "emp_name", header: "Employee Name", width: 18 },
  { key: "lettr_subject", header: "Letter Subject", width: 16 },
  { key: "pay_comp_id", header: "Pay Unit Code", width: 10 },
  { key: "pay_comp_desc", header: "Pay Unit", width: 14 },
  { key: "amount", header: "Amount", width: 10, format: "amount", align: "right" },
  { key: "deduct_from_leave", header: "Deduct From Leave", width: 10 },
  { key: "ref_leave_doc_no", header: "Ref. Leave Doc.", width: 10 },
  { key: "recover_from_dt", header: "Recover From", width: 10, format: "date", align: "center" },
];

const ADVANCE_DEDUCTION_WARNING_COLUMNS: ColumnDef[] = [
  { key: "_sno", header: "SNo.", align: "center", width: 6, format: "sno" },
  { key: "doc_type", header: "Doc Type", width: 10, align: "center" },
  { key: "doc_no", header: "Doc No.", width: 14 },
  { key: "doc_date", header: "Doc Date", width: 14, format: "date", align: "center" },
  { key: "lettr_subject", header: "Letter Subject", width: 56 },
];

function advanceDeductionColumns(req: RequestWithUser): ColumnDef[] {
  const variant = pick(req, "report_variant").toUpperCase();
  if (variant === "ADVANCE_DEDUCTION_PAY_UNIT_LIST") return ADVANCE_DEDUCTION_PAY_UNIT_COLUMNS;
  if (variant === "WARNING_LETTER") return ADVANCE_DEDUCTION_WARNING_COLUMNS;
  if (variant === "MONTH_RECOVERY" || variant === "ADVANCE_DEDUCTION_LIST") {
    return ADVANCE_DEDUCTION_RECOVERY_COLUMNS;
  }
  return ADVANCE_DEDUCTION_MEMO_COLUMNS;
}

// ─── REPORT CONFIG (HTML + Excel share the same config) ───────────────────

const REPORT_CONFIG: Record<ReportKey, ReportConfig> = {
  // 1. Employee Joiner List
  joiner: {
    key: "joiner",
    procedureParam: "Hr_Report_EMPLOYEE_JOINER_LIST",
    title: "Employee Joiners Listing (Confirmed + Probation)",
    orientation: "landscape",
    columns: [
      { key: "_sno", header: "SNo.", align: "center", width: 6, format: "sno" },
      { key: "employee_code", header: "Employee Code", width: 14 },
      { key: "rpt_name", header: "Employee Name", width: 28 },
      { key: "desg_name", header: "Designation", width: 22 },
      { key: "join_date", header: "Join Date", width: 12, format: "date", align: "center" },
      { key: "basic", header: "Basic", width: 12, format: "amount", align: "right" },
      { key: "hra", header: "HRA", width: 12, format: "amount", align: "right" },
      { key: "oth_earn", header: "Other Allowance", width: 14, format: "amount", align: "right" },
      { key: "total_earn", header: "Total Earnings", width: 14, format: "amount", align: "right" },
    ],
    buildBinds(req, loginid) {
      const b = emptyBinds(loginid, "Hr_Report_EMPLOYEE_JOINER_LIST");
      b.code1 = companyOf(req);
      b.code2 = pick(req, "div_code", "as_divcode") || "All";
      b.code3 = pick(req, "dept_code", "as_deptcode") || "All";
      b.code4 = pick(req, "section_code", "as_sectcode") || "All";
      b.code5 = pick(req, "grade_code", "as_gradecode") || "All";
      b.code6 = pick(req, "desg_code", "as_desgcode") || "All";
      b.code7 = pick(req, "labour_desg_code", "as_labordesgcode") || "All";
      b.code8 = pick(req, "emp_status", "as_empstatus") || "All";
      b.date1 = pickDate(req, "join_from", "adt_join_from", "date_from");
      b.date2 = pickDate(req, "join_to", "adt_join_to", "date_to");
      return b;
    },
    buildFilters(req) {
      return [
        { label: "Division", value: pick(req, "div_code", "as_divcode") || "All" },
        { label: "Department", value: pick(req, "dept_code", "as_deptcode") || "All" },
        { label: "Section", value: pick(req, "section_code", "as_sectcode") || "All" },
        { label: "From", value: pick(req, "join_from", "adt_join_from", "date_from") },
        { label: "To", value: pick(req, "join_to", "adt_join_to", "date_to") },
        { label: "Status", value: pick(req, "emp_status", "as_empstatus") || "All" },
      ];
    },
    subtitle(req) {
      const div = pick(req, "div_code", "as_divcode");
      const from = pick(req, "join_from", "adt_join_from", "date_from");
      const to = pick(req, "join_to", "adt_join_to", "date_to");
      const period = from || to ? `${from || "…"} – ${to || "…"}` : "—";
      return `for the period ${period}${div && div.toLowerCase() !== "all" ? `  ( Division : ${div} )` : ""}`;
    },
  },

  // 2. Employee Register
  register: {
    key: "register",
    procedureParam: "Hr_Report_EMPLOYEE_REGISTER",
    title: "Employee Register",
    orientation: "landscape",
    columns: [
      { key: "_sno", header: "#", align: "center", width: 5, format: "sno" },
      {
        key: "employee",
        header: "Employee",
        width: 32,
        nameKey: "rpt_name",
        html: (r) => escapeHtml(empLabel(r.employee_code, r.rpt_name)),
      },
      { key: "desg_name", header: "Designation", width: 22 },
      { key: "grade_name", header: "Grade", width: 16 },
      { key: "join_date", header: "Join Date", width: 12, format: "date", align: "center" },
      { key: "empstatus_name", header: "Status", width: 12, align: "center" },
      { key: "sponsor_name", header: "Sponsor", width: 14 },
    ],
    buildBinds(req, loginid) {
      const b = emptyBinds(loginid, "Hr_Report_EMPLOYEE_REGISTER");
      b.code1 = companyOf(req);
      b.code2 = pick(req, "div_code", "as_divcode") || "All";
      b.code3 = pick(req, "dept_code", "as_deptcode") || "All";
      b.code4 = pick(req, "section_code", "as_sectcode") || "All";
      b.code5 = pick(req, "employee_code", "as_empid") || "All";
      b.code6 = pick(req, "grade_code", "as_gradecode") || "All";
      b.code7 = pick(req, "desg_code", "as_desgcode") || "All";
      b.code8 = pick(req, "emp_status", "as_emp_status") || "All";
      b.date1 = pickDate(req, "join_from", "adt_join_from", "date_from");
      b.date2 = pickDate(req, "join_to", "adt_join_to", "date_to");
      return b;
    },
    buildFilters(req) {
      return [
        { label: "Division", value: pick(req, "div_code", "as_divcode") || "All" },
        { label: "Department", value: pick(req, "dept_code", "as_deptcode") || "All" },
        { label: "Section", value: pick(req, "section_code", "as_sectcode") || "All" },
        { label: "Employee", value: pick(req, "employee_code", "as_empid") || "All" },
        { label: "From", value: pick(req, "join_from", "adt_join_from", "date_from") },
        { label: "To", value: pick(req, "join_to", "adt_join_to", "date_to") },
      ];
    },
    subtitle(req) {
      const div = pick(req, "div_code", "as_divcode");
      return div && div.toLowerCase() !== "all" ? `( Division : ${div} )` : "";
    },
  },

  // 3. Employee Leavers
  leavers: {
    key: "leavers",
    procedureParam: "Hr_Report_EMPLOYEE_LEAVERS",
    title: "Employee Leavers Listing",
    orientation: "landscape",
    columns: [
      { key: "_sno", header: "SNo.", align: "center", width: 6, format: "sno" },
      { key: "employee_code", header: "Employee Code", width: 14 },
      { key: "rpt_name", header: "Employee Name", width: 26 },
      { key: "desg_name", header: "Designation", width: 20 },
      { key: "join_date", header: "Join Date", width: 12, format: "date", align: "center" },
      { key: "separation_eff_date", header: "Separation Date", width: 13, format: "date", align: "center" },
      { key: "duration", header: "Duration (Days)", width: 12, format: "number", align: "right" },
      { key: "basic", header: "Basic", width: 11, format: "amount", align: "right" },
      { key: "hra", header: "HRA", width: 11, format: "amount", align: "right" },
      { key: "oth_earn", header: "Other Allowance", width: 13, format: "amount", align: "right" },
      { key: "total_earn", header: "Total Earnings", width: 13, format: "amount", align: "right" },
    ],
    buildBinds(req, loginid) {
      const b = emptyBinds(loginid, "Hr_Report_EMPLOYEE_LEAVERS");
      b.code1 = companyOf(req);
      b.code2 = pick(req, "div_code", "as_divcode") || "All";
      b.code3 = pick(req, "dept_code", "as_deptcode") || "All";
      b.code4 = pick(req, "section_code", "as_sectcode") || "All";
      b.code5 = pick(req, "grade_code", "as_gradecode") || "All";
      b.code6 = pick(req, "desg_code", "as_desgcode") || "All";
      b.code7 = pick(req, "labour_desg_code", "as_labordesgcode") || "All";
      b.date1 = pickDate(req, "sep_from", "adt_join_from", "date_from");
      b.date2 = pickDate(req, "sep_to", "adt_join_to", "date_to");
      return b;
    },
    buildFilters(req) {
      return [
        { label: "Division", value: pick(req, "div_code", "as_divcode") || "All" },
        { label: "Department", value: pick(req, "dept_code", "as_deptcode") || "All" },
        { label: "From", value: pick(req, "sep_from", "adt_join_from", "date_from") },
        { label: "To", value: pick(req, "sep_to", "adt_join_to", "date_to") },
      ];
    },
    subtitle(req) {
      const div = pick(req, "div_code", "as_divcode");
      const from = pick(req, "sep_from", "adt_join_from", "date_from");
      const to = pick(req, "sep_to", "adt_join_to", "date_to");
      const period = from || to ? `${from || "…"} – ${to || "…"}` : "—";
      return `for the period ${period}${div && div.toLowerCase() !== "all" ? `  ( Division : ${div} )` : ""}`;
    },
  },

  // 4. Employee Tenure
  tenure: {
    key: "tenure",
    procedureParam: "Hr_Report_EMPLOYEE_TENURE",
    title: "Employee Tenure Report",
    orientation: "portrait",
    columns: [
      {
  key: "employee",
  header: "Employee",
  width: 46,
  nameKey: "rpt_name",
  codeKey: "employee_id",
  html: (r) => escapeHtml(empLabel(r.employee_id, r.rpt_name)),
},
      { key: "join_date", header: "Join Date", width: 12, format: "date", align: "center" },
      // days from join date to today (or to the "To Date" if given) – calculated in the procedure
      { key: "service_days", header: "Service Days", width: 14, format: "number", align: "right" },
    ],
    buildBinds(req, loginid) {
      const b = emptyBinds(loginid, "Hr_Report_EMPLOYEE_TENURE");
      b.code1 = companyOf(req);
      b.code2 = pick(req, "div_code", "as_divcode") || "All";
      b.code3 = pick(req, "dept_code", "as_deptcode") || "All";
      b.code4 = pick(req, "section_code", "as_sectcode") || "All";
      b.code5 = pick(req, "grade_code", "as_gradecode") || "All";
      b.code6 = pick(req, "desg_code", "as_desgcode") || "All";
      b.code7 = pick(req, "employee_id", "as_employee_id") || "All";
      b.date1 = pickDate(req, "as_of_date"); // blank -> procedure uses today
      return b;
    },
    buildFilters(req) {
      return [
        { label: "Division", value: pick(req, "div_code", "as_divcode") || "All" },
        { label: "Department", value: pick(req, "dept_code", "as_deptcode") || "All" },
        { label: "Employee ID", value: pick(req, "employee_id", "as_employee_id") || "All" },
        { label: "As of", value: pickDate(req, "as_of_date") || "" },
      ];
    },
    subtitle(req) {
      const div = pick(req, "div_code", "as_divcode");
      return div && div.toLowerCase() !== "all" ? `( Division : ${div} )` : "";
    },
  },

  // 5. Attendance Register
  attendance: {
    key: "attendance",
    procedureParam: "Hr_Report_ATTENDANCE_REGISTER",
    title: "Employee Attendance Register",
    orientation: "portrait",
    custom: "attendance",
    columns: [
      { key: "employee", header: "Employee", width: 34 },
      { key: "period", header: "Period", width: 14, align: "center" },
      { key: "attendance", header: "Attendance", width: 28 },
      { key: "present_days", header: "Present Days", width: 12, align: "right", format: "number" },
      { key: "absent_days", header: "Absent Days", width: 12, align: "right", format: "number" },
    ],
    buildBinds(req, loginid) {
      const b = emptyBinds(loginid, "Hr_Report_ATTENDANCE_REGISTER");
      b.code1 = companyOf(req);
      b.code2 = pick(req, "div_code", "as_divcode") || "All";
      b.code3 = pick(req, "dept_code", "as_deptcode") || "All";
      b.code4 = pick(req, "section_code", "as_sectcode") || "All";
      b.code5 = pick(req, "emp_from", "as_empid_from") || "All";
      b.code6 = pick(req, "emp_to", "as_empid_to") || "All";
      b.code7 = pick(req, "history") || "N";
      b.date1 = pickDate(req, "period_from", "date_from");
      b.date2 = pickDate(req, "period_to", "date_to");
      return b;
    },
    buildFilters(req) {
      return [
        { label: "Division", value: pick(req, "div_code", "as_divcode") || "All" },
        { label: "Department", value: pick(req, "dept_code", "as_deptcode") || "All" },
        { label: "Section", value: pick(req, "section_code", "as_sectcode") || "All" },
        { label: "Employee From", value: pick(req, "emp_from", "as_empid_from") || "All" },
        { label: "Employee To", value: pick(req, "emp_to", "as_empid_to") || "All" },
        { label: "From", value: pick(req, "period_from", "date_from") },
        { label: "To", value: pick(req, "period_to", "date_to") },
      ];
    },
    subtitle(req) {
      const from = pick(req, "period_from", "date_from");
      const to = pick(req, "period_to", "date_to");
      if (from || to) return `for the period ${from || "…"} – ${to || "…"}`;
      return pick(req, "history") === "Y" ? "All periods (history)" : "";
    },
  },

  // 6. Employee Accrual Balance (Leave Days / Gratuity – chosen from the "Accrual Type" dropdown)
  accrual: {
    key: "accrual",
    procedureParam: "Hr_Report_EMPLOYEE_ACCRUAL_BALANCE",
    title: "Accrual - Leave Days",
    titleFor: (req) =>
      accrualType(req) === "GRATUITY" ? "Accrual - Gratuity" : "Accrual - Leave Days",
    orientation: "portrait",
    columns: [], // replaced per request by columnsFor
    columnsFor(req) {
      if (accrualType(req) === "GRATUITY") {
        return [
          {
            key: "employee",
            header: "Employee",
            width: 40,
            nameKey: "rpt_name",
            html: (r) => escapeHtml(empLabel(r.employee_code, r.rpt_name)),
          },
          { key: "join_date", header: "Join Date", width: 12, format: "date", align: "center" },
          { key: "service_days", header: "Service Days", width: 12, format: "number", align: "right" },
          { key: "days_per_year", header: "Days Per Year", width: 12, format: "number", align: "right" },
          { key: "gr_units", header: "Gratuity Units", width: 12, format: "amount", align: "right" },
          { key: "gr_amount", header: "Gratuity Amount (Local)", width: 12, format: "amount", align: "right" },
        ];
      }
      return [
        { key: "employee_code", header: "Employee Code", width: 16 },
        { key: "employee_name", header: "Employee Name", width: 34 },
        { key: "leave_type", header: "Leave Type", width: 12, align: "center" },
        { key: "lve_accrued", header: "Leave Accrued", width: 13, format: "amount", align: "right" },
        { key: "lve_taken", header: "Leave Taken", width: 13, format: "amount", align: "right" },
        { key: "lve_balance", header: "Leave Balance", width: 13, format: "amount", align: "right" },
      ];
    },
    buildBinds(req, loginid) {
      const b = emptyBinds(loginid, "Hr_Report_EMPLOYEE_ACCRUAL_BALANCE");
      b.code1 = companyOf(req);
      b.code2 = pick(req, "div_code", "as_divcode") || "All";
      b.code3 = pick(req, "dept_code", "as_deptcode") || "All";
      b.code4 = pick(req, "section_code", "as_sectcode") || "All";
      b.code5 = pick(req, "employee_code", "as_empcode") || "All";
      b.code6 = accrualType(req); // LEAVE | GRATUITY
      b.date1 = pickDate(req, "as_of_date", "date_to"); // blank -> procedure uses today
      return b;
    },
    buildFilters(req) {
      return [
        { label: "Accrual Type", value: accrualType(req) === "GRATUITY" ? "Gratuity" : "Leave Accrual" },
        { label: "Division", value: pick(req, "div_code", "as_divcode") || "All" },
        { label: "Department", value: pick(req, "dept_code", "as_deptcode") || "All" },
        { label: "Section", value: pick(req, "section_code", "as_sectcode") || "All" },
        { label: "Employee", value: pick(req, "employee_code", "as_empcode") || "All" },
        { label: "Date To", value: pickDate(req, "as_of_date", "date_to") || "" },
      ];
    },
    subtitle(req) {
      const to = pickDate(req, "as_of_date", "date_to");
      return to ? `as of ${to}` : "";
    },
  },

  // 7. Employee Pay Unit List (type chosen from the "Report Type" dropdown)
  payunit: {
    key: "payunit",
    procedureParam: "Hr_Report_EMPLOYEE_PAYUNIT_LIST",
    title: "Employee Listing (Pay Units)",
    orientation: "landscape",
    showCount: false,
    // "Designation : X   |   ..." -> only the first part is used in the total label
    totalLabel: (g) => `Total for ${g.split("   |   ")[0]}`,
    columns: [], // replaced per request by columnsFor
    columnsFor(req) {
      const sno: ColumnDef = { key: "_sno", header: "SNo.", align: "center", format: "sno" };
      const code: ColumnDef = { key: "employee_code", header: "Employee Code" };
      const name: ColumnDef = { key: "rpt_name", header: "Employee Name" };
      const grade: ColumnDef = { key: "grade_short_name", header: "Grade", align: "center" };
      const desg: ColumnDef = { key: "desg_name", header: "Designation" };
      const join: ColumnDef = { key: "join_date", header: "Join Date", format: "date", align: "center" };
      const amt = (key: string, header: string, width: number): ColumnDef => ({
        key, header, width, format: "amount", align: "right",
      });
      const w = (c: ColumnDef, width: number): ColumnDef => ({ ...c, width });

      switch (payUnitType(req)) {
        case "DETAIL":
          return [
            { key: "pay_comp_id", header: "Code", width: 12 },
            { key: "pay_comp_desc", header: "Pay Component", width: 48 },
            amt("earn", "Earnings", 20),
            amt("ded", "Deductions", 20),
          ];

        case "EMP_DET":
          return [
            w(sno, 6), w(code, 16), w(name, 38),
            amt("earn", "Earnings", 13),
            amt("ded", "Deductions", 13),
            amt("net_amt", "Earn/Ded", 14),
          ];

        case "GROSS":
          return [
            w(sno, 3), w(code, 9), w(name, 15), w(desg, 11), w(grade, 5), w(join, 7),
            amt("basic", "Basic", 6),
            amt("hra", "HRA", 6),
            amt("trp_alw", "Transport Allowance", 6),
            amt("costlv_alw", "Cost of Living Allowance", 6),
            amt("ph_alw", "Telephone Allowance", 6),
            amt("food_alw", "Food Allowance", 6),
            amt("other_alw", "Other Allowance", 6),
            amt("gross_sal", "Gross Salary", 6),
          ];

        case "GROSS_TENURE":
          // widths add up to 99.5% – amounts get 6% each because they can have 3 decimals
          return [
            w(sno, 3), w(code, 7), w(name, 13), w(desg, 10), w(grade, 4), w(join, 6.5),
            { key: "tenure", header: "Tenure (Yrs/Mths/Days)", width: 8, align: "center" },
            amt("basic", "Basic", 6),
            amt("hra", "HRA", 6),
            amt("trp_alw", "Transport Allowance", 6),
            amt("costlv_alw", "Cost of Living Allowance", 6),
            amt("ph_alw", "Telephone Allowance", 6),
            amt("food_alw", "Food Allowance", 6),
            amt("other_alw", "Other Allowance", 6),
            amt("gross_sal", "Gross Salary", 6),
          ];

        case "BASIC_DOB":
          return [
            w(sno, 4), w(code, 10), w(name, 20), w(grade, 6),
            { key: "nationality", header: "Nationality", width: 8, align: "center" },
            { key: "dob", header: "DOB", width: 8, format: "date", align: "center" },
            w(join, 8), w(desg, 14),
            amt("basic", "Basic", 7),
            amt("hra", "HRA", 7),
            amt("oth_earn", "Other Allowance", 7),
            amt("total_earn", "Total Earnings", 7),
          ];

        case "LIST":
        default:
          return [
            w(sno, 5), w(code, 13), w(name, 28), w(grade, 8), w(join, 11),
            amt("basic", "Basic", 12),
            amt("hra", "HRA", 12),
            amt("oth_earn", "Other Allowance", 14),
            amt("total_earn", "Total Earnings", 14),
          ];
      }
    },
    buildBinds(req, loginid) {
      const b = emptyBinds(loginid, "Hr_Report_EMPLOYEE_PAYUNIT_LIST");
      b.code1 = companyOf(req);
      b.code2 = pick(req, "div_code", "as_divcode") || "All";
      b.code3 = pick(req, "dept_code", "as_deptcode") || "All";
      b.code4 = pick(req, "section_code", "as_sectcode") || "All";
      b.code5 = pick(req, "grade_code", "as_gradecode") || "All";
      b.code6 = pick(req, "desg_code", "as_desgcode") || "All";
      b.code7 = pick(req, "employee_code", "as_empcode") || "All";
      b.code8 = pick(req, "emp_status", "as_empstatus") || "All";
      b.code9 = pick(req, "pay_comp_id", "as_pay_comp_id") || "All";
      b.code10 = payUnitType(req); // report type
      b.code11 = pick(req, "category_code", "as_category") || "All";
      b.date1 = pickDate(req, "join_from", "adt_join_from", "date_from");
      b.date2 = pickDate(req, "join_to", "adt_join_to", "date_to");
      return b;
    },
    buildFilters(req) {
      return [
        { label: "Report Type", value: PAYUNIT_LABELS[payUnitType(req)] },
        { label: "Division", value: pick(req, "div_code", "as_divcode") || "All" },
        { label: "Department", value: pick(req, "dept_code", "as_deptcode") || "All" },
        { label: "Section", value: pick(req, "section_code", "as_sectcode") || "All" },
        { label: "Employee", value: pick(req, "employee_code", "as_empcode") || "All" },
        { label: "Category", value: pick(req, "category_code", "as_category") || "All" },
        { label: "Pay Component", value: pick(req, "pay_comp_id", "as_pay_comp_id") || "All" },
        { label: "From", value: pick(req, "join_from", "adt_join_from", "date_from") },
        { label: "To", value: pick(req, "join_to", "adt_join_to", "date_to") },
        { label: "Status", value: pick(req, "emp_status", "as_empstatus") || "All" },
      ];
    },
    subtitle(req) {
      const t = payUnitType(req);
      if (t === "DETAIL") return `(${PAYUNIT_LABELS[t]})`;
      const k = pick(req, "group_by").toUpperCase();
      const g = k && GROUP_DEFS[k] ? GROUP_DEFS[k] : GROUP_DEFS.DESG;
      return `(${PAYUNIT_LABELS[t]} – By ${g.label})`;
    },
  },

  // 8. Passport Expiry Listing
  passport: {
    key: "passport",
    procedureParam: "Hr_Report_PASSPORT_EXPIRY_LISTING",
    title: "Passport Expiry List",
    orientation: "landscape",
    columns: [
      { key: "_sno", header: "SNo.", align: "center", width: 4, format: "sno" },
      { key: "employee_code", header: "Employee Code", width: 8 },
      { key: "rpt_name", header: "Employee Name", width: 14 },
      { key: "div_name", header: "Division", width: 9 },
      { key: "dept_name", header: "Department", width: 9 },
      { key: "section_name", header: "Section", width: 8 },
      { key: "desg_name", header: "Designation", width: 9 },
      { key: "ppt_no", header: "Passport No.", width: 8 },
      { key: "ppt_country", header: "Country", width: 7 },
      { key: "ppt_valid_from", header: "Valid From", width: 7, format: "date", align: "center" },
      { key: "ppt_valid_to", header: "Valid To", width: 7, format: "date", align: "center" },
      { key: "passport_with", header: "Ppt With", width: 6, align: "center" },
      { key: "valid_days", header: "Valid Days", width: 6, format: "number", align: "right" },
    ],
    buildBinds(req, loginid) {
      const b = emptyBinds(loginid, "Hr_Report_PASSPORT_EXPIRY_LISTING");
      b.code1 = companyOf(req);
      b.code2 = pick(req, "div_code", "as_divcode") || "All";
      b.code3 = pick(req, "dept_code", "as_deptcode") || "All";
      b.code4 = pick(req, "section_code", "as_sectcode") || "All";
      b.code5 = pick(req, "grade_code", "as_gradecode") || "All";
      b.code6 = pick(req, "desg_code", "as_desgcode") || "All";
      b.code7 = pick(req, "employee_code", "as_empcode") || "All";
      b.code8 = pick(req, "emp_status", "as_emp_status") || "All";
      b.date1 = pickDate(req, "pp_expiry_from", "adt_pp_expiry_from", "date_from");
      b.date2 = pickDate(req, "pp_expiry_to", "adt_pp_expiry_to", "date_to");
      return b;
    },
    buildFilters(req) {
      return [
        { label: "Division", value: pick(req, "div_code", "as_divcode") || "All" },
        { label: "Department", value: pick(req, "dept_code", "as_deptcode") || "All" },
        { label: "Section", value: pick(req, "section_code", "as_sectcode") || "All" },
        { label: "Grade", value: pick(req, "grade_code", "as_gradecode") || "All" },
        { label: "Designation", value: pick(req, "desg_code", "as_desgcode") || "All" },
        { label: "Employee", value: pick(req, "employee_code", "as_empcode") || "All" },
        { label: "From", value: pick(req, "pp_expiry_from", "adt_pp_expiry_from", "date_from") },
        { label: "To", value: pick(req, "pp_expiry_to", "adt_pp_expiry_to", "date_to") },
        { label: "Status", value: pick(req, "emp_status", "as_emp_status") || "All" },
      ];
    },
    subtitle(req) {
      const from = pick(req, "pp_expiry_from", "adt_pp_expiry_from", "date_from");
      const to = pick(req, "pp_expiry_to", "adt_pp_expiry_to", "date_to");
      return from || to ? `For the Period of ${from || "…"} – ${to || "…"}` : "";
    },
  },

  // 9. Air Ticket Request Listing (Status wise / Agent wise – same query, grouped differently)
  airticket: {
    key: "airticket",
    procedureParam: "Hr_Report_AIRTICKET_REQUEST_LIST",
    title: "Air Ticket Request Listing",
    orientation: "landscape",
    showCount: false,
    totalLabel: (g) => `Total for ${g}`,
    columns: [
      { key: "doc_no", header: "Doc No", width: 6, align: "center" },
      { key: "doc_date", header: "Doc Date", width: 8, format: "date", align: "center" },
      { key: "employee_code", header: "Employee Code", width: 8 },
      { key: "rpt_name", header: "Employee Name", width: 14 },
      { key: "fare_description", header: "Fare Description", width: 15 },
      { key: "oneortwo_way", header: "One/Two Way", width: 6, align: "center" },
      { key: "travell_class", header: "Travel Class", width: 7, align: "center" },
      { key: "outbound_date", header: "Departure Date", width: 8, format: "date", align: "center" },
      { key: "inbound_date", header: "Return Date", width: 8, format: "date", align: "center" },
      { key: "noof_adult", header: "No. Adult", width: 4, format: "number", align: "right" },
      { key: "noof_child", header: "No. Child", width: 4, format: "number", align: "right" },
      { key: "noof_infent", header: "No. Infant", width: 4, format: "number", align: "right" },
      { key: "total_amount", header: "Total Amount", width: 8, format: "amount", align: "right" },
    ],
    buildBinds(req, loginid) {
      const b = emptyBinds(loginid, "Hr_Report_AIRTICKET_REQUEST_LIST");
      b.code1 = companyOf(req);
      b.code2 = pick(req, "div_code", "as_div_code") || "All";
      b.code3 = pick(req, "dept_code", "as_dept_code") || "All";
      b.code4 = pick(req, "section_code", "as_section_code") || "All";
      b.code5 = pick(req, "employee_code", "as_emplyoee_code") || "All";
      b.date1 = pickDate(req, "req_from", "adt_from", "date_from");
      b.date2 = pickDate(req, "req_to", "adt_to", "date_to");
      return b;
    },
    buildFilters(req) {
      return [
        { label: "Division", value: pick(req, "div_code", "as_div_code") || "All" },
        { label: "Department", value: pick(req, "dept_code", "as_dept_code") || "All" },
        { label: "Section", value: pick(req, "section_code", "as_section_code") || "All" },
        { label: "Employee", value: pick(req, "employee_code", "as_emplyoee_code") || "All" },
        { label: "From", value: pick(req, "req_from", "adt_from", "date_from") },
        { label: "To", value: pick(req, "req_to", "adt_to", "date_to") },
      ];
    },
    subtitle(req) {
      const agent = pick(req, "group_by").toUpperCase() === "AGENT";
      const from = pick(req, "req_from", "adt_from", "date_from");
      const to = pick(req, "req_to", "adt_to", "date_to");
      const period = from || to ? ` for the period ${from || "…"} – ${to || "…"}` : "";
      return `(${agent ? "Agent" : "Status"} wise)${period}`;
    },
  },

  // 10. Employee Listing (grouped by Designation / Grade / Division / … – name-only labels)
  listing: {
    key: "listing",
    procedureParam: "Hr_Report_EMPLOYEE_LISTING",
    title: "Employee Listing",
    orientation: "landscape",
    showCount: true,
    // group text arrives as "Designation : Accountant" -> "Total No. of Accountant : 1"
    totalLabel: (g) => `Total No. of ${g.replace(/^[^:]*:\s*/, "")}`,
    columns: [], // replaced per request by columnsFor
    columnsFor(req) {
      const k = pick(req, "group_by").toUpperCase() || "DESG";
      // the column the report is grouped by is hidden (it is already in the group header)
      const hide: Record<string, string[]> = {
        DIV: ["div_name"],
        DEPT: ["dept_name"],
        SECT: ["section_name"],
        GRADE: ["grade_name"],
        DESG: ["desg_name"],
        GRADE_DESG: ["grade_name", "desg_name"],
      };
      const all: ColumnDef[] = [
        { key: "employee_code", header: "Employee Code", width: 12 },
        { key: "rpt_name", header: "Employee Name", width: 24 },
        { key: "join_date", header: "Join Date", width: 9, format: "date", align: "center" },
        { key: "div_name", header: "Division", width: 14 },
        { key: "dept_name", header: "Department", width: 14 },
        { key: "section_name", header: "Section", width: 11 },
        { key: "grade_name", header: "Grade", width: 9 },
        { key: "desg_name", header: "Designation", width: 14 },
        { key: "nationality", header: "Nationality", width: 8, align: "center" },
      ];
      const cols = all.filter((c) => !(hide[k] || []).includes(c.key));
      // re-normalise widths to 100% so the table fills the page after hiding a column
      const sum = cols.reduce((s, c) => s + (c.width || 0), 0) || 1;
      return cols.map((c) => ({ ...c, width: Math.round(((c.width || 0) / sum) * 1000) / 10 }));
    },
    buildBinds(req, loginid) {
      const b = emptyBinds(loginid, "Hr_Report_EMPLOYEE_LISTING");
      b.code1 = companyOf(req);
      b.code2 = pick(req, "div_code", "as_divcode") || "All";
      b.code3 = pick(req, "dept_code", "as_deptcode") || "All";
      b.code4 = pick(req, "section_code", "as_sectcode") || "All";
      b.code5 = pick(req, "grade_code", "as_gradecode") || "All";
      b.code6 = pick(req, "desg_code", "as_desgcode") || "All";
      b.code7 = pick(req, "labour_desg_code", "as_labordesgcode") || "All";
      b.code8 = pick(req, "emp_status", "as_empstatus") || "All";
      b.code9 = pick(req, "employee_code", "as_empcode") || "All";
      b.code10 = pick(req, "group_by").toUpperCase() || "DESG"; // category columns only when 'CATEGORY'
      b.code11 = pick(req, "category_code") || "All";
      b.date1 = pickDate(req, "join_from", "adt_join_from", "date_from");
      b.date2 = pickDate(req, "join_to", "adt_join_to", "date_to");
      return b;
    },
    buildFilters(req) {
      return [
        { label: "Division", value: pick(req, "div_code", "as_divcode") || "All" },
        { label: "Department", value: pick(req, "dept_code", "as_deptcode") || "All" },
        { label: "Section", value: pick(req, "section_code", "as_sectcode") || "All" },
        { label: "Grade", value: pick(req, "grade_code", "as_gradecode") || "All" },
        { label: "Designation", value: pick(req, "desg_code", "as_desgcode") || "All" },
        { label: "Employee", value: pick(req, "employee_code", "as_empcode") || "All" },
        { label: "From", value: pick(req, "join_from", "adt_join_from", "date_from") },
        { label: "To", value: pick(req, "join_to", "adt_join_to", "date_to") },
        { label: "Status", value: pick(req, "emp_status", "as_empstatus") || "All" },
      ];
    },
    subtitle(req) {
      const k = pick(req, "group_by").toUpperCase();
      return `(By ${(LISTING_GROUP_DEFS[k] || LISTING_GROUP_DEFS.DESG).label})`;
    },
  },

  // 11. Employee Airfare Report (Opening / Accrued / Availed / Closing – units & amounts)
  airfare: {
    key: "airfare",
    procedureParam: "Hr_Report_AIRFARE_REPORT",
    title: "Employee Airfare Report",
    orientation: "landscape",
    showCount: false,
    columns: [
      { key: "_sno", header: "SNo.", align: "center", width: 5, format: "sno" },
      { key: "employee_code", header: "Employee Code", width: 12 },
      { key: "rpt_name", header: "Employee Name", width: 24 },
      { key: "accrual_type", header: "Type", width: 6, align: "center" },
      { key: "opening_bal_units", header: "Opening Unit", width: 9, format: "amount", align: "right" },
      { key: "opening_bal_amt", header: "Opening Amnt", width: 9, format: "amount", align: "right" },
      { key: "air_acr_unit", header: "Accrued Unit", width: 9, format: "amount", align: "right" },
      { key: "air_acr_amnt", header: "Accrued Amnt", width: 9, format: "amount", align: "right" },
      { key: "air_avl_unit", header: "Availed Unit", width: 9, format: "amount", align: "right" },
      { key: "air_avl_amnt", header: "Availed Amnt", width: 9, format: "amount", align: "right" },
      { key: "balance_unit", header: "Closing Unit", width: 9, format: "amount", align: "right" },
      { key: "balance_amnt", header: "Closing Amnt", width: 9, format: "amount", align: "right" },
    ],
    buildBinds(req, loginid) {
      const b = emptyBinds(loginid, "Hr_Report_AIRFARE_REPORT");
      b.code1 = companyOf(req);
      b.code2 = pick(req, "div_code", "as_divcode") || "All";
      b.code3 = pick(req, "dept_code", "as_deptcode") || "All";
      b.code4 = pick(req, "section_code", "as_sectcode") || "All";
      b.code5 = pick(req, "employee_code", "as_empid") || "All";
      b.code7 = pick(req, "history") || "N";
      const m = parseInt(pick(req, "pay_month"), 10);
      b.number1 = Number.isFinite(m) && m >= 1 && m <= 12 ? m : null;
      const y = parseInt(pick(req, "pay_year"), 10);
      b.number2 = Number.isFinite(y) && y > 1900 ? y : null;
      return b;
    },
    buildFilters(req) {
      return [
        { label: "Division", value: pick(req, "div_code", "as_divcode") || "All" },
        { label: "Department", value: pick(req, "dept_code", "as_deptcode") || "All" },
        { label: "Section", value: pick(req, "section_code", "as_sectcode") || "All" },
        { label: "Employee", value: pick(req, "employee_code", "as_empid") || "All" },
        { label: "Pay Month", value: pick(req, "pay_month") || "All" },
        { label: "Pay Year", value: pick(req, "pay_year") || "" },
        { label: "History", value: pick(req, "history") || "N" },
      ];
    },
    subtitle(req) {
      const MONTH_NAMES = ["", "January", "February", "March", "April", "May", "June",
        "July", "August", "September", "October", "November", "December"];
      const m = parseInt(pick(req, "pay_month"), 10);
      const y = pick(req, "pay_year");
      let period = "";
      if (Number.isFinite(m) && m >= 1 && m <= 12) period = MONTH_NAMES[m];
      if (y) period = period ? `${period} ${y}` : `Year ${y}`;
      if (!period) period = pick(req, "history") === "Y" ? "All periods (history)" : "—";
      return `for the month ${period}`;
    },
  },

  // 12. Employee Advance / Deduction List
  advance_deduction: {
    key: "advance_deduction",
    procedureParam: "Hr_Report_EMPLOYEE_ADVANCE_DEDUCTION_LIST",
    title: "Employee Advance/Deduction List",
    orientation: "landscape",
    showCount: false,
    totalLabel: (groupText) => `Total for ${groupText}`,
    columns: ADVANCE_DEDUCTION_MEMO_COLUMNS,
    columnsFor: advanceDeductionColumns,
    buildBinds(req, loginid) {
      const b = emptyBinds(loginid, "Hr_Report_EMPLOYEE_ADVANCE_DEDUCTION_LIST");
      b.code1 = companyOf(req);
      b.code2 = pick(req, "div_code", "as_divcode") || "All";
      b.code3 = pick(req, "dept_code", "as_deptcode") || "All";
      b.code4 = pick(req, "section_code", "as_sectcode") || "All";
      b.code5 = pick(req, "grade_code", "as_gradecode") || "All";
      b.code6 = pick(req, "employee_id", "as_employee_id") || "All";
      b.code7 = pick(req, "desg_code", "as_desgcode") || "All";
      b.code8 = pick(req, "labour_desg_code", "as_labour_desg_code") || "All";
      b.code9 = pick(req, "emp_status", "as_empstatus") || "All";
      b.code10 = pick(req, "memo_type", "as_memo_type") || "All";
      b.code11 = pick(req, "pay_units", "as_pay_units") || "All";
      b.code12 = pick(req, "group_by") || "DESG";
      b.code13 = pick(req, "report_variant").toUpperCase() || "CURRENT_MONTH_MEMOS";
      b.code14 = pick(req, "description_required").toUpperCase() || "N";

      const month = Number.parseInt(pick(req, "pay_month"), 10);
      b.number1 = Number.isFinite(month) && month >= 1 && month <= 12 ? month : null;
      const year = Number.parseInt(pick(req, "pay_year"), 10);
      b.number2 = Number.isFinite(year) && year >= 1900 ? year : null;

      b.date1 = pickDate(req, "adt_join_from", "doc_from");
      b.date2 = pickDate(req, "adt_join_to", "doc_to");
      b.date3 = pickDate(req, "adt_recover_from", "recover_from");
      b.date4 = pickDate(req, "adt_recover_to", "recover_to");
      return b;
    },
    buildFilters(req) {
      return [
        { label: "Report Type", value: pick(req, "report_variant") || "CURRENT_MONTH_MEMOS" },
        { label: "Division", value: pick(req, "div_code", "as_divcode") || "All" },
        { label: "Department", value: pick(req, "dept_code", "as_deptcode") || "All" },
        { label: "Section", value: pick(req, "section_code", "as_sectcode") || "All" },
        { label: "Grade", value: pick(req, "grade_code", "as_gradecode") || "All" },
        { label: "Employee", value: pick(req, "employee_id", "as_employee_id") || "All" },
        { label: "Designation", value: pick(req, "desg_code", "as_desgcode") || "All" },
        { label: "Document From", value: pickDate(req, "adt_join_from", "doc_from") || "" },
        { label: "Document To", value: pickDate(req, "adt_join_to", "doc_to") || "" },
        { label: "Recover From", value: pickDate(req, "adt_recover_from", "recover_from") || "" },
        { label: "Recover To", value: pickDate(req, "adt_recover_to", "recover_to") || "" },
        { label: "Employee Status", value: pick(req, "emp_status", "as_empstatus") || "All" },
        { label: "Memo Type", value: pick(req, "memo_type", "as_memo_type") || "All" },
      ];
    },
    subtitle(req) {
      const variant = pick(req, "report_variant").replace(/_/g, " ").toLowerCase();
      const groupKey = pick(req, "group_by").toUpperCase();
      const group = GROUP_DEFS[groupKey] || GROUP_DEFS.DESG;
      return `${variant || "current month memos"} (By ${group.label})`;
    },
  },
};

// ─── Data loader ──────────────────────────────────────────────────────────

async function loadReportData(
  req: RequestWithUser,
  cfg: ReportConfig
): Promise<{ rows: ReportRow[]; setup: AcSetup }> {
  const loginid = loginOf(req);
  const binds = cfg.buildBinds(req, loginid);
  binds.code1 = companyOf(req); // company_code is ALWAYS code1, for every report
  binds.loginid = loginid;
  console.log(`Loading report data for ${cfg.key} (loginid=${loginid}) with binds:`, binds);
  const conn = await getConn(req);
  try {
    const procBinds: any = {
      parameter: binds.parameter,
      loginid: binds.loginid,
      code1: binds.code1,
      code2: binds.code2,
      code3: binds.code3,
      code4: binds.code4,
      code5: binds.code5,
      code6: binds.code6,
      code7: binds.code7,
      code8: binds.code8,
      code9: binds.code9,
      code10: binds.code10,
      code11: binds.code11,
      code12: binds.code12,
      code13: binds.code13,
      code14: binds.code14,
      code15: binds.code15,
      code16: binds.code16,
      code17: binds.code17,
      code18: binds.code18,
      code19: binds.code19,
      code20: binds.code20,
      number1: binds.number1,
      number2: binds.number2,
      number3: binds.number3,
      number4: binds.number4,
      date1: binds.date1,
      date2: binds.date2,
      date3: binds.date3,
      date4: binds.date4,
      out_sql: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 32767 },
    };

    const result = await conn.execute(
      `DECLARE
         v_sql VARCHAR2(32767);
       BEGIN
         PROC_BUILD_DYNAMIC_SQL_HR_REPORT(
           :parameter, :loginid,
           :code1,  :code2,  :code3,  :code4,  :code5,
           :code6,  :code7,  :code8,  :code9,  :code10,
           :code11, :code12, :code13, :code14, :code15,
           :code16, :code17, :code18, :code19, :code20,
           :number1, :number2, :number3, :number4,
           :date1,   :date2,   :date3,   :date4,
           v_sql
         );
         :out_sql := v_sql;
       END;`,
      procBinds
    );

    const rawSql = (result.outBinds as any).out_sql as string;
    if (!rawSql || rawSql === "INVALID PARAMETER VALUE") {
      throw new Error("Procedure did not return a valid SQL query.");
    }

    console.log("=== HR REPORT SQL ===\n", rawSql, "\n=== END ===");

    const dataResult = await conn.execute(rawSql, [], {
      outFormat: oracledb.OUT_FORMAT_OBJECT,
    });
    let rows = normalize(dataResult.rows as any[]);

    // Enrich register rows with a composite group key (default grouping)
    if (cfg.key === "register") {
      rows = rows.map((r) => ({
        ...r,
        _org_path: [
          r.div_name ? `Division: ${r.div_code || ""} ${r.div_name}` : null,
          r.dept_name ? `Department: ${r.dept_code || ""} ${r.dept_name}` : null,
          r.section_name ? `Section: ${r.section_code || ""} ${r.section_name}` : null,
        ]
          .filter(Boolean)
          .join("  |  "),
      }));
    }

    // Pay Unit "Gross with Tenure": build the Yrs/Mths/Days text
    if (cfg.key === "payunit" && payUnitType(req) === "GROSS_TENURE") {
      rows = rows.map((r) => ({
        ...r,
        tenure: `${num(r.years)}Y / ${num(r.months)}M / ${num(r.days)}D`,
      }));
    }

    // currency + decimal settings (MS_AC_SETUP)
    const setup = await fetchAcSetup(conn, text(binds.code1));

    return { rows, setup };
  } finally {
    await closeConn(conn);
  }
}

// ─── Cell value helpers ───────────────────────────────────────────────────

function cellValue(col: ColumnDef, row: ReportRow, index: number, fmt: Fmt): string {
  if (col.format === "sno") return String(index + 1);
  if (col.html) return col.html(row, index);

  const raw = row[col.key];
  switch (col.format) {
    case "date":
      return dateText(raw);
    case "amount":
      return fmt.amt(raw);
    case "number":
      return String(num(raw));
    default:
      return text(raw);
  }
}

// ─── HTML renderer ────────────────────────────────────────────────────────

/**
 * Fit-to-page rules:
 *  - everything is border-box and never wider than the page
 *  - table-layout: fixed + width: 100%  -> the table always equals the page width
 *  - cells WRAP instead of being clipped (no ellipsis, no overflow:hidden)
 *  - numbers / amounts / dates are `nowrap` (kept on one line); their column % must be wide enough
 *  - the font size shrinks with the column count (see densityCss)
 */
const HR_EXTRA_CSS = `
  *, *::before, *::after { box-sizing: border-box; }
  /*
   * NewReportDialog injects its own !important CSS into this document (table-layout:auto,
   * nowrap on .center/.num, overflow-x:auto on html/body, 9px font). Our rules come later in
   * the <head> and use equal-or-higher specificity + !important, so they win.
   */
  html, body {
    width: 100% !important;
    max-width: 100% !important;
    margin: 0 !important;
    overflow-x: hidden !important;   /* never let the preview iframe scroll sideways */
  }
  body > * { max-width: 100% !important; min-width: 0 !important; }
  .sheet { overflow: hidden !important; }
  /* outer shell: lock to the page width (dialog forces table-layout:auto on every table) */
  table.report-shell {
    table-layout: fixed !important;
    width: 100% !important;
    max-width: 100% !important;
  }
  table.report-shell > thead > tr > td,
  table.report-shell > tbody > tr > td,
  table.report-shell > tfoot > tr > td { min-width: 0 !important; max-width: 100% !important; }
  @media print {
    html, body, .sheet { overflow: visible !important; }
  }

  .doc-title-row { margin: 0 0 6px 0; }
  .doc-title-row h1 {
    margin: 0;
    font-size: 15px;
    font-weight: 800;
    color: #00378c;
    overflow-wrap: anywhere;
  }
  .doc-title-row .doc-sub {
    margin: 2px 0 0;
    font-size: 11px;
    color: #64748b;
    overflow-wrap: anywhere;
  }

  table.data-table {
    width: 100% !important;
    min-width: 0 !important;
    max-width: 100% !important;
    table-layout: fixed !important;   /* dialog forces "auto" – column % widths must win */
    border-collapse: collapse !important;
  }
  table.data-table th,
  table.data-table td {
    min-width: 0 !important;
    padding: 2px 3px !important;
    overflow: visible !important;     /* never clip */
    text-overflow: clip !important;
    white-space: normal !important;   /* text wraps (also beats the dialog's nowrap on .center / .num) */
    overflow-wrap: anywhere !important;
    word-break: normal !important;
  }
  table.data-table th.center,
  table.data-table td.center,
  table.data-table th.num,
  table.data-table td.num { white-space: normal !important; }
  /* numbers, amounts and dates stay on one line – must stay AFTER the rules above */
  table.data-table td.nowrap { white-space: nowrap !important; }
  table.data-table thead { display: table-header-group; }
  table.data-table tr { page-break-inside: avoid; }

  .group-strip {
    background: #eaf0f8;
    color: #00378c;
    font-weight: 800;
    font-size: 11px;
    padding: 4px 6px;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  tr.group-total td {
    background: #f1f5f9;
    font-weight: 700;
    color: #00378c;
  }
  tr.grand-total td {
    background: #e2e8f0;
    font-weight: 800;
    color: #00378c;
  }
  tr.emp-head td {
    font-weight: 800;
    border-top: 1px solid #cbd5e1;
    padding-top: 5px;
  }
  .muted { color: #64748b; font-size: 0.95em; }
  @media screen {
    .doc-title-row h1 { font-size: 12px; }
    .doc-title-row .doc-sub { font-size: 9px; }
  }
`;

/** Shrink the table font as the column count grows so every column fits the page width */
function densityCss(colCount: number): string {
  const fs =
    colCount >= 15 ? 7 :
    colCount >= 13 ? 7.5 :
    colCount >= 11 ? 8 : 9;
  // report_common's @media print sets `table.data-table thead th / tbody td { font-size: 11px }`
  // (higher specificity than a plain `table.data-table td`). We cannot edit report_common, so
  // these selectors are more specific AND !important -> they win on screen and in print/PDF.
  // NewReportDialog forces `body *:not(h1)…:not(.group-title) { font-size: 9px !important }`
  // (specificity 0,2,9). Repeating a class 4x gives 0,4,x, so these rules out-rank it.
  const T = "table.report-shell.report-shell table.data-table.data-table.data-table";
  return `
  ${T} th, ${T} td,
  ${T} thead th, ${T} tbody td, ${T} tfoot td {
    font-size: ${fs}px !important;
    line-height: 1.2 !important;
    padding: 2px 3px !important;
  }
  ${T} td.group-strip { font-size: ${Math.min(fs + 1, 9)}px !important; padding: 3px 4px !important; }`;
}

/** Attendance: Division/Dept/Section strip -> employee -> period lines -> employee total */
function renderAttendanceBody(cfg: ReportConfig, rows: ReportRow[], req: RequestWithUser): string {
  const subtitle = cfg.subtitle ? cfg.subtitle(req, rows) : "";
  const filtersHtml = reportAppliedFilters(cfg.buildFilters(req), { includeAll: false });
  const colCount = cfg.columns.length;
  const orgs = buildAttendanceBlocks(rows);

  let html = `
    <div class="doc-title-row">
      <h1>${escapeHtml(cfg.title)}</h1>
      ${subtitle ? `<div class="doc-sub">${escapeHtml(subtitle)}</div>` : ""}
    </div>
    ${filtersHtml}
    <table class="data-table">
      <thead>
        <tr>
          ${cfg.columns
            .map(
              (c) =>
                `<th class="${c.align || "left"}" style="${c.width ? `width:${c.width}%` : ""}">${escapeHtml(
                  c.header
                )}</th>`
            )
            .join("")}
        </tr>
      </thead>
      <tbody>
  `;

  const orgLine = (label: string, o: { code: string; name: string }) =>
    `<div>${label} : <strong>${escapeHtml(o.code)}</strong>&nbsp;&nbsp;${escapeHtml(o.name)}</div>`;

  for (const org of orgs) {
    html += `<tr><td colspan="${colCount}" class="group-strip">${orgLine("Division", org.div)}${orgLine(
      "Department",
      org.dept
    )}${orgLine("Section", org.sect)}</td></tr>`;

    for (const emp of org.employees) {
      html += `<tr class="emp-head"><td colspan="${colCount}">${escapeHtml(
        empLabel(emp.code, emp.name)
      )}</td></tr>`;

      for (const l of emp.lines) {
        html += `<tr>
          <td></td>
          <td class="center nowrap"><strong>${escapeHtml(l.period)}</strong></td>
          <td class="left">${escapeHtml(l.type)}</td>
          <td class="right nowrap">${dayFmt(l.present)}</td>
          <td class="right nowrap">${dayFmt(l.absent)}</td>
        </tr>`;
      }

      html += `<tr class="group-total">
        <td colspan="3" class="right">Total :</td>
        <td class="right nowrap">${num(emp.present)}</td>
        <td class="right nowrap">${num(emp.absent)}</td>
      </tr>`;
    }
  }

  html += `</tbody></table>`;
  return html;
}

function renderHtmlBody(
  cfg: ReportConfig,
  rows: ReportRow[],
  req: RequestWithUser,
  group: GroupDef | null,
  setup: AcSetup
): string {
  const fmt = makeFmt(setup);
  const subtitle = cfg.subtitle ? cfg.subtitle(req, rows) : "";
  const filtersHtml = reportAppliedFilters(cfg.buildFilters(req), { includeAll: false });

  if (!rows.length) {
    return `
      <div class="doc-title-row">
        <h1>${escapeHtml(cfg.title)}</h1>
        ${subtitle ? `<div class="doc-sub">${escapeHtml(subtitle)}</div>` : ""}
      </div>
      ${filtersHtml}
      <div class="empty">No records found for the selected criteria.</div>
    `;
  }

  if (cfg.custom === "attendance") return renderAttendanceBody(cfg, rows, req);

  const colCount = cfg.columns.length;
  let html = `
    <div class="doc-title-row">
      <h1>${escapeHtml(cfg.title)}</h1>
      ${subtitle ? `<div class="doc-sub">${escapeHtml(subtitle)}</div>` : ""}
    </div>
    ${filtersHtml}
    <table class="data-table">
      <thead>
        <tr>
          ${cfg.columns
            .map(
              (c) =>
                `<th class="${c.align || "left"}" style="${c.width ? `width:${c.width}%` : ""}">${escapeHtml(
                  c.header
                )}</th>`
            )
            .join("")}
        </tr>
      </thead>
      <tbody>
  `;

  const { labelSpan, sumCols } = totalsLayout(cfg);
  let currentGroup = "";
  let groupRows: ReportRow[] = [];
  const allRows: ReportRow[] = [];

  const totalRow = (cls: string, label: string, list: ReportRow[]) => {
    const cells = sumCols
      .map((c) =>
        c.format === "amount"
          ? `<td class="right strong nowrap">${fmt.amt(list.reduce((s, r) => s + num(r[c.key]), 0))}</td>`
          : `<td></td>`
      )
      .join("");
    return `<tr class="${cls}"><td colspan="${labelSpan}" class="right">${escapeHtml(
      withCount(cfg, label, list.length)
    )}</td>${cells}</tr>`;
  };

  const flush = () => {
    if (group && groupRows.length) {
      html += totalRow("group-total", groupTotalLabel(cfg, currentGroup), groupRows);
    }
  };

  let sno = 0;
  for (const row of rows) {
    if (group) {
      const g = groupHeaderText(group, row);
      if (g !== currentGroup) {
        flush();
        currentGroup = g;
        groupRows = [];
        html += `
        <tr>
          <td colspan="${colCount}" class="group-strip">${escapeHtml(g)}</td>
        </tr>`;
      }
    }

    sno += 1;
    groupRows.push(row);
    allRows.push(row);

    html += `<tr>`;
    for (const col of cfg.columns) {
      const cls = [
        col.align || "left",
        col.key === "rpt_name" || col.key === "employee" ? "wrap" : "",
        // numbers, amounts, dates and S.No never wrap or clip
        col.format && col.format !== "text" ? "nowrap" : "",
      ]
        .filter(Boolean)
        .join(" ");
      html += `<td class="${cls}">${cellValue(col, row, sno - 1, fmt)}</td>`;
    }
    html += `</tr>`;
  }

  flush();
  if (group) html += totalRow("grand-total", "Grand Total", allRows);

  html += `</tbody></table>`;
  return html;
}

// ─── Excel builder (lightweight OOXML) ────────────────────────────────────

function buildExcelBuffer(
  cfg: ReportConfig,
  rows: ReportRow[],
  loginId: string,
  group: GroupDef | null,
  setup: AcSetup
): Buffer {
  const fmt = makeFmt(setup);
  const amtNumFmt = setup.amountDec > 0 ? `#,##0.${"0".repeat(setup.amountDec)}` : "#,##0";

  const BLUE = "FF00378C";
  const WHITE = "FFFFFFFF";
  const STRIP = "FFEAF0F8";

  interface XlCell {
    v: unknown;
    styleKey: string;
  }
  type XlRow = (XlCell | null)[];

  const sheetRows: XlRow[] = [];
  const merges: { s: { r: number; c: number }; e: { r: number; c: number } }[] = [];
  const cell = (v: unknown, styleKey: string): XlCell => ({ v, styleKey });
  const COL = cfg.columns.length;

  // Title
  sheetRows.push([cell(cfg.title, "title"), ...Array(COL - 1).fill(null)]);
  merges.push({ s: { r: 0, c: 0 }, e: { r: 0, c: COL - 1 } });

  // Meta
  const printed = new Date().toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  sheetRows.push([
    cell(`Print: ${printed}  |  User: ${loginId}`, "meta"),
    ...Array(COL - 1).fill(null),
  ]);
  merges.push({ s: { r: 1, c: 0 }, e: { r: 1, c: COL - 1 } });

  sheetRows.push(Array(COL).fill(null));

  // Header
  sheetRows.push(cfg.columns.map((c) => cell(c.header, "header")));

  if (cfg.custom === "attendance") {
    // ── Attendance layout ──
    const fullRow = (r: number) => merges.push({ s: { r, c: 0 }, e: { r, c: COL - 1 } });

    for (const org of buildAttendanceBlocks(rows)) {
      let r = sheetRows.length;
      const strip: XlRow = Array(COL).fill(null);
      strip[0] = cell(
        `Division: ${org.div.code} ${org.div.name}  |  Department: ${org.dept.code} ${org.dept.name}  |  Section: ${org.sect.code} ${org.sect.name}`,
        "groupStrip"
      );
      sheetRows.push(strip);
      fullRow(r);

      for (const emp of org.employees) {
        r = sheetRows.length;
        const head: XlRow = Array(COL).fill(null);
        head[0] = cell(empLabel(emp.code, emp.name), "empHeader");
        sheetRows.push(head);
        fullRow(r);

        for (const l of emp.lines) {
          sheetRows.push([
            cell("", "data"),
            cell(l.period, "dataCenter"),
            cell(l.type, "data"),
            l.present ? cell(l.present, "dataNum") : cell("", "data"),
            l.absent ? cell(l.absent, "dataNum") : cell("", "data"),
          ]);
        }

        r = sheetRows.length;
        const tot: XlRow = Array(COL).fill(null);
        tot[0] = cell("Total :", "groupTotal");
        tot[1] = cell("", "groupTotal");
        tot[2] = cell("", "groupTotal");
        tot[3] = cell(emp.present, "totalNum");
        tot[4] = cell(emp.absent, "totalNum");
        sheetRows.push(tot);
        merges.push({ s: { r, c: 0 }, e: { r, c: 2 } });
      }
    }
  } else {
    // ── Generic grouped layout ──
    const { labelSpan, sumCols } = totalsLayout(cfg);
    let sno = 0;
    let currentGroup = "";
    let groupRows: ReportRow[] = [];
    const allRows: ReportRow[] = [];

    const pushTotal = (styleKey: string, label: string, list: ReportRow[]) => {
      const r = sheetRows.length;
      const xr: XlRow = Array(COL).fill(null);
      xr[0] = cell(withCount(cfg, label, list.length), styleKey);
      sumCols.forEach((c, i) => {
        if (c.format === "amount") {
          xr[labelSpan + i] = cell(
            list.reduce((s, x) => s + num(x[c.key]), 0),
            styleKey === "grandTotal" ? "grandTotalNum" : "totalNum"
          );
        } else {
          xr[labelSpan + i] = cell("", styleKey);
        }
      });
      sheetRows.push(xr);
      if (labelSpan > 1) merges.push({ s: { r, c: 0 }, e: { r, c: labelSpan - 1 } });
    };

    for (const row of rows) {
      if (group) {
        const g = groupHeaderText(group, row);
        if (g !== currentGroup) {
          if (currentGroup) {
            pushTotal("groupTotal", groupTotalLabel(cfg, currentGroup), groupRows);
          }
          currentGroup = g;
          groupRows = [];
          const r = sheetRows.length;
          const gr: XlRow = Array(COL).fill(null);
          gr[0] = cell(g, "groupStrip");
          sheetRows.push(gr);
          merges.push({ s: { r, c: 0 }, e: { r, c: COL - 1 } });
        }
      }

      sno += 1;
      groupRows.push(row);
      allRows.push(row);

      const dataRow: XlRow = cfg.columns.map((col) => {
        if (col.format === "sno") return cell(sno, "dataCenter");
        const raw = row[col.key];
        if (col.format === "amount") return cell(num(raw), "dataNum");
        if (col.format === "number") return cell(num(raw), "dataInt"); // whole numbers (days, durations)
        if (col.format === "date") return cell(dateText(raw), "dataCenter");
        if (col.key === "employee") {
        return cell(
  empLabel(row[col.codeKey || "employee_code"], row[col.nameKey || "rpt_name"]),
  "data"
);
        }
        if (col.align === "center") return cell(text(raw), "dataCenter");
        return cell(text(raw), "data");
      });
      sheetRows.push(dataRow);
    }

    if (group && currentGroup) {
      pushTotal("groupTotal", groupTotalLabel(cfg, currentGroup), groupRows);
    }
    if (group) pushTotal("grandTotal", "Grand Total", allRows);
  }

  sheetRows.push(Array(COL).fill(null));
  const foot: XlRow = Array(COL).fill(null);
  foot[COL - 1] = cell("Powered by AWARE", "footer");
  sheetRows.push(foot);

  // ── Style engine ──
  interface FontDef {
    bold?: boolean;
    italic?: boolean;
    sz?: number;
    color?: string;
  }
  interface FillDef {
    color?: string;
  }
  interface BorderDef {
    top?: string;
    bottom?: string;
    left?: string;
    right?: string;
  }
  interface XfDef {
    fontId: number;
    fillId: number;
    borderId: number;
    numFmtId: number;
    align?: string;
    wrap?: boolean;
  }

  const styleDefs: Record<string, any> = {
    title: {
      font: { bold: true, sz: 14, color: { rgb: WHITE } },
      fill: { fgColor: { rgb: BLUE } },
      alignment: { horizontal: "center", vertical: "center" },
    },
    meta: { font: { sz: 9, color: { rgb: "FF475569" } } },
    header: {
      font: { bold: true, sz: 10, color: { rgb: WHITE } },
      fill: { fgColor: { rgb: BLUE } },
      alignment: { horizontal: "center", vertical: "center", wrapText: true },
      border: {
        top: { color: { rgb: BLUE } },
        bottom: { color: { rgb: BLUE } },
        left: { color: { rgb: BLUE } },
        right: { color: { rgb: BLUE } },
      },
    },
    groupStrip: {
      font: { bold: true, sz: 10, color: { rgb: BLUE } },
      fill: { fgColor: { rgb: STRIP } },
    },
    empHeader: {
      font: { bold: true, sz: 10 },
      border: { bottom: { color: { rgb: "FFCBD5E1" } } },
    },
    groupTotal: {
      font: { bold: true, sz: 10, color: { rgb: BLUE } },
      fill: { fgColor: { rgb: "FFF1F5F9" } },
      alignment: { horizontal: "right", vertical: "center" },
    },
    grandTotal: {
      font: { bold: true, sz: 11, color: { rgb: WHITE } },
      fill: { fgColor: { rgb: BLUE } },
      alignment: { horizontal: "right", vertical: "center" },
    },
    totalNum: {
      font: { bold: true, sz: 10, color: { rgb: BLUE } },
      fill: { fgColor: { rgb: "FFF1F5F9" } },
      alignment: { horizontal: "right", vertical: "center" },
      numFmt: amtNumFmt,
    },
    grandTotalNum: {
      font: { bold: true, sz: 11, color: { rgb: WHITE } },
      fill: { fgColor: { rgb: BLUE } },
      alignment: { horizontal: "right", vertical: "center" },
      numFmt: amtNumFmt,
    },
    data: {
      font: { sz: 10 },
      alignment: { vertical: "center" },
      border: { bottom: { color: { rgb: "FFE2E8F0" } } },
    },
    dataCenter: {
      font: { sz: 10 },
      alignment: { horizontal: "center", vertical: "center" },
      border: { bottom: { color: { rgb: "FFE2E8F0" } } },
    },
    dataNum: {
      font: { sz: 10 },
      alignment: { horizontal: "right", vertical: "center" },
      numFmt: amtNumFmt,
      border: { bottom: { color: { rgb: "FFE2E8F0" } } },
    },
    dataInt: {
      font: { sz: 10 },
      alignment: { horizontal: "right", vertical: "center" },
      numFmt: "#,##0",
      border: { bottom: { color: { rgb: "FFE2E8F0" } } },
    },
    footer: {
      font: { italic: true, sz: 8, color: { rgb: "FF64748B" } },
      alignment: { horizontal: "right" },
    },
  };

  const fonts: FontDef[] = [{}];
  const fills: FillDef[] = [{}, {}];
  const borders: BorderDef[] = [{}];
  const numFmts: Array<{ id: number; code: string }> = [];
  const cellXfs: XfDef[] = [{ fontId: 0, fillId: 0, borderId: 0, numFmtId: 0 }];
  const sigCache = new Map<string, number>();
  let nextCustomNumFmtId = 164;

  const registerFont = (f: any): number => {
    const def: FontDef = {
      bold: !!f?.bold,
      italic: !!f?.italic,
      sz: f?.sz ?? 10,
      color: f?.color?.rgb,
    };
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
      top: b.top?.color?.rgb,
      bottom: b.bottom?.color?.rgb,
      left: b.left?.color?.rgb,
      right: b.right?.color?.rgb,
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

  // ── Auto-fit column widths ──
  // `cfg.columns[].width` is a % used by the HTML table, so it is NOT used for Excel.
  // Excel widths come from the longest header / cell value in each column
  // (merged title / group / total rows are skipped so they do not stretch column A).
  const FIT_STYLES = new Set(["data", "dataCenter", "dataNum", "dataInt"]);
  const fitLen = new Array<number>(COL).fill(0);
  cfg.columns.forEach((c, i) => {
    fitLen[i] = Math.min(text(c.header).length, 18); // headers wrap, so cap their weight
  });
  sheetRows.forEach((row) => {
    row.forEach((c, ci) => {
      if (!c || ci >= COL || !FIT_STYLES.has(c.styleKey)) return;
      const len = typeof c.v === "number" ? fmt.amt(c.v).length : text(c.v).length;
      if (len > fitLen[ci]) fitLen[ci] = len;
    });
  });
  const colWidth = (i: number): number => Math.min(Math.max(fitLen[i] + 3, 10), 50);

  const colXml = cfg.columns
    .map(
      (_c, i) =>
        `<col min="${i + 1}" max="${i + 1}" width="${colWidth(i)}" customWidth="1"/>`
    )
    .join("");

  let sheetDataXml = "";
  sheetRows.forEach((row, ri) => {
    const rn = ri + 1;
    let rowXml = `<row r="${rn}">`;
    row.forEach((c, ci) => {
      if (c === null) return;
      const ref = String.fromCharCode(65 + ci) + rn;
      const s = styleIndexFor(c.styleKey);
      if (typeof c.v === "number") {
        rowXml += `<c r="${ref}" s="${s}"><v>${c.v}</v></c>`;
      } else {
        rowXml += `<c r="${ref}" s="${s}" t="inlineStr"><is><t>${escapeXml(
          c.v ?? ""
        )}</t></is></c>`;
      }
    });
    rowXml += `</row>`;
    sheetDataXml += rowXml;
  });

  const mergesXml = merges
    .map(
      (m) =>
        `<mergeCell ref="${String.fromCharCode(65 + m.s.c)}${m.s.r + 1}:${String.fromCharCode(
          65 + m.e.c
        )}${m.e.r + 1}"/>`
    )
    .join("");
  const mergeFinal = merges.length
    ? `<mergeCells count="${merges.length}">${mergesXml}</mergeCells>`
    : "";

  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
           xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetFormatPr defaultRowHeight="15"/>
  <cols>${colXml}</cols>
  <sheetData>${sheetDataXml}</sheetData>
  ${mergeFinal}
</worksheet>`;

  const numFmtsXml = numFmts.length
    ? `<numFmts count="${numFmts.length}">${numFmts
        .map((n) => `<numFmt numFmtId="${n.id}" formatCode="${escapeXml(n.code)}"/>`)
        .join("")}</numFmts>`
    : "";

  const fontsXml = `<fonts count="${fonts.length}">${fonts
    .map(
      (f) => `
    <font>
      ${f.sz ? `<sz val="${f.sz}"/>` : '<sz val="10"/>'}
      ${f.color ? `<color rgb="${f.color}"/>` : '<color rgb="FF000000"/>'}
      <name val="Arial"/>
      ${f.bold ? "<b/>" : ""}
      ${f.italic ? "<i/>" : ""}
    </font>`
    )
    .join("")}</fonts>`;

  const fillsXml = `<fills count="${fills.length}">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    ${fills
      .slice(2)
      .map(
        (f) => `
    <fill>
      <patternFill patternType="solid">
        <fgColor rgb="${f.color}"/>
        <bgColor rgb="${f.color}"/>
      </patternFill>
    </fill>`
      )
      .join("")}
  </fills>`;

  const borderEdge = (rgb?: string) => (rgb ? `<color rgb="${rgb}"/>` : "");
  const bordersXml = `<borders count="${borders.length}">${borders
    .map(
      (b) => `
    <border>
      <left style="${b.left ? "thin" : "none"}">${borderEdge(b.left)}</left>
      <right style="${b.right ? "thin" : "none"}">${borderEdge(b.right)}</right>
      <top style="${b.top ? "thin" : "none"}">${borderEdge(b.top)}</top>
      <bottom style="${b.bottom ? "thin" : "none"}">${borderEdge(b.bottom)}</bottom>
      <diagonal/>
    </border>`
    )
    .join("")}</borders>`;

  const cellXfsXml = `<cellXfs count="${cellXfs.length}">${cellXfs
    .map((xf) => {
      const applyAlign = xf.align || xf.wrap;
      return `
    <xf numFmtId="${xf.numFmtId}" fontId="${xf.fontId}" fillId="${xf.fillId}" borderId="${xf.borderId}"
        applyFont="1" applyFill="${xf.fillId ? 1 : 0}" applyBorder="${xf.borderId ? 1 : 0}"
        applyNumberFormat="${xf.numFmtId ? 1 : 0}" applyAlignment="${applyAlign ? 1 : 0}">
      ${
        applyAlign
          ? `<alignment${xf.align ? ` horizontal="${xf.align}"` : ""}${
              xf.wrap ? ` wrapText="1"` : ""
            } vertical="center"/>`
          : ""
      }
    </xf>`;
    })
    .join("")}</cellXfs>`;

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
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="${escapeXml(cfg.title).substring(0, 31)}" sheetId="1" r:id="rId1"/></sheets>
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

// ─── Single route handler ─────────────────────────────────────────────────

/**
 * GET|POST /hr-reports/:type/:report
 * type   = html | excel
 * report = joiner | register | leavers | tenure | attendance | accrual | payunit | passport | airticket | listing | airfare | advance_deduction
 */
export const getHrReport = async (req: RequestWithUser, res: Response): Promise<void> => {
  try {
    const type = String(req.params.type || "").toLowerCase() as OutputType;
    const reportKey = String(req.params.report || "").toLowerCase() as ReportKey;

    if (type !== "html" && type !== "excel") {
      res.status(400).json({ success: false, message: "type must be 'html' or 'excel'" });
      return;
    }

    const baseCfg = REPORT_CONFIG[reportKey];
    if (!baseCfg) {
      res.status(400).json({
        success: false,
        message: `Unknown report '${reportKey}'. Valid: ${Object.keys(REPORT_CONFIG).join(", ")}`,
      });
      return;
    }

    // Per-request columns / title (Listing, Pay Unit and Accrual change with their dropdowns).
    // Employee Code + Employee Name are merged into one "Employee" column (not for attendance).
    const rawCols = baseCfg.columnsFor ? baseCfg.columnsFor(req) : baseCfg.columns;
    const cfg: ReportConfig = {
      ...baseCfg,
      columns: baseCfg.custom ? rawCols : mergeEmployeeColumns(rawCols),
      title: baseCfg.titleFor ? baseCfg.titleFor(req) : baseCfg.title,
    };

    const group = resolveGroup(req, cfg);
    const { rows: loaded, setup } = await loadReportData(req, cfg);
    cfg.columns = withCurrencyHeaders(cfg.columns, setup); // "Basic" -> "Basic (OMR)"
    const rows = applyGrouping(loaded, group);
    const loginid = loginOf(req);

    if (type === "excel") {
      const buffer = buildExcelBuffer(cfg, rows, loginid, group, setup);
      const filename = `HR_${reportKey}_${Date.now()}.xlsx`;
      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.end(buffer);
      return;
    }

    // HTML
    const company = companyOf(req);
    const companyCode = company === "All" ? "BSG" : company;

    const headerHtml = await reportHeader({ company_code: companyCode, req });
    const footerHtml = reportFooter({
      reportName: cfg.title,
      userName: loginid,
      endLabel: "Powered by AWARE",
    });
    const bodyHtml = renderHtmlBody(cfg, rows, req, group, setup);

    const html = buildReportDocument({
      title: cfg.title,
      headerHtml,
      bodyHtml,
      footerHtml,
      // fit-to-page CSS + font size that shrinks with the number of columns
      extraCss: HR_EXTRA_CSS + densityCss(cfg.columns.length),
      autoPrint: false,
      showPrintButton: true,
      orientation: cfg.orientation,
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  } catch (error: any) {
    console.error("HR Report error:", error);
    res.status(error.status || 500).json({
      success: false,
      message: error.message || "Unable to generate report",
    });
  }
};

// Optional: individual named exports if you prefer separate routes
export const getHrJoinerReport = (req: RequestWithUser, res: Response) => {
  req.params.report = "joiner";
  return getHrReport(req, res);
};
export const getHrRegisterReport = (req: RequestWithUser, res: Response) => {
  req.params.report = "register";
  return getHrReport(req, res);
};
export const getHrLeaversReport = (req: RequestWithUser, res: Response) => {
  req.params.report = "leavers";
  return getHrReport(req, res);
};
export const getHrTenureReport = (req: RequestWithUser, res: Response) => {
  req.params.report = "tenure";
  return getHrReport(req, res);
};
export const getHrAttendanceReport = (req: RequestWithUser, res: Response) => {
  req.params.report = "attendance";
  return getHrReport(req, res);
};
export const getHrAccrualReport = (req: RequestWithUser, res: Response) => {
  req.params.report = "accrual";
  return getHrReport(req, res);
};
export const getHrPayUnitReport = (req: RequestWithUser, res: Response) => {
  req.params.report = "payunit";
  return getHrReport(req, res);
};
export const getHrPassportReport = (req: RequestWithUser, res: Response) => {
  req.params.report = "passport";
  return getHrReport(req, res);
};
export const getHrAirTicketReport = (req: RequestWithUser, res: Response) => {
  req.params.report = "airticket";
  return getHrReport(req, res);
};
export const getHrListingReport = (req: RequestWithUser, res: Response) => {
  req.params.report = "listing";
  return getHrReport(req, res);
};
export const getHrAirfareReport = (req: RequestWithUser, res: Response) => {
  req.params.report = "airfare";
  return getHrReport(req, res);
};