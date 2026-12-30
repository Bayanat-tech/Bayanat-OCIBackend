import { Response } from "express";
import oracledb from "oracledb";
const AdmZip = require("adm-zip");
import TenantManager from "../../../database/TenantManager";
import { getCurrentTenantId } from "../../../middleware/tenantContext.middleware";
import { RequestWithUser } from "../../../interfaces/common.interface";
import { buildReportDocument, reportFooter, reportHeader } from "../../../controllers/common/report_common";

type Row = Record<string, any>;
type Cell = string | number | null;
interface Line { type: "group" | "row" | "total"; cells: Cell[] }
interface Report { title: string; headers: string[]; lines: Line[]; count: number }

const REPORT_NAME = "rep_tp_vh_fuel_usage";

const text = (v: unknown): string => (v == null ? "" : String(v));
const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);
const esc = (v: unknown): string =>
    text(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const dateText = (v: unknown): string => {
    if (!v) return "";
    const d = v instanceof Date ? v : new Date(String(v));
    return Number.isNaN(d.getTime()) ? String(v).substring(0, 10) : d.toLocaleDateString("en-GB");
};
const nowText = () => new Date().toLocaleString("en-GB", {
    day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: true,
});

// ─── Request ────────────────────────────────────────────────────────────────

function extractParams(req: RequestWithUser) {
    const b = req.body || {};
    const company = text(req.user?.company_code) || text(b.company_code);
    if (!company) throw Object.assign(new Error("Company code not found"), { status: 400 });
    const all = (v: unknown) => text(v) || "All";
    const date = (v: unknown) => (!v || text(v).toUpperCase() === "ALL" ? null : text(v).substring(0, 10));
    return {
        loginid: text(req.user?.loginid) || text(b.loginid) || "ADMIN",
        company_code: company,
        vehicle: all(b.vehicle_codes),
        driver: all(b.driver_codes),
        other: JSON.stringify({
            fuel_type: all(b.fuel_types),
            payment_mode: all(b.payment_modes),
            doc_no: all(b.doc_nos),
            cost_centre: all(b.cost_centres),
            station: all(b.station),
        }),
        group_by: text(b.group_by) || "Vehicle Wise",
        summary: text(b.report_type).toUpperCase() === "SUMMARY",
        date1: date(b.fromdate),
        date2: date(b.todate),
        date3: date(b.filling_fromdate),
        date4: date(b.filling_todate),
    };
}
type Params = ReturnType<typeof extractParams>;

function procParameter(p: Params): string {
    switch (p.group_by) {
        case "Fuel Card Wise": return "TMS_FUELCARD_WISE_SUMMARY"; // same SQL for summary and detail
        case "Driver Wise": return p.summary ? "TMS_DRIVERWISE_SUMMARY" : "TMS_DRIVERWISE_DETAIL";
        case "Doc No Wise": return "DOCNO_WISE_DETAIL"; // summary is totalled below
        default: return p.summary ? "TMS_VEHICLEWISE_SUMMARY" : "TMS_VEHICLEWISE_DETAIL";
    }
}

// ─── Data ───────────────────────────────────────────────────────────────────

async function loadRows(req: RequestWithUser, p: Params): Promise<Row[]> {
    let tenantId = getCurrentTenantId();
    if (!tenantId && req.user?.loginid) tenantId = await TenantManager.getTenantForUser(req.user.loginid);
    if (!tenantId) throw Object.assign(new Error("Unable to determine tenant database"), { status: 400 });

    const conn: oracledb.Connection = await TenantManager.getConnection(tenantId);
    try {
        const parameter = procParameter(p);
        const result = await conn.execute(
            `BEGIN
               PROC_BUILD_DYNAMIC_TMS_REPORTS(
                 :parameter, :loginid, :code1, :code2, :code3, :code4,
                 NULL, NULL, NULL, NULL,
                 TO_DATE(:date1,'YYYY-MM-DD'), TO_DATE(:date2,'YYYY-MM-DD'),
                 TO_DATE(:date3,'YYYY-MM-DD'), TO_DATE(:date4,'YYYY-MM-DD'),
                 :out_sql);
             END;`,
            {
                parameter, loginid: p.loginid,
                code1: p.company_code, code2: p.vehicle, code3: p.driver, code4: p.other,
                date1: p.date1, date2: p.date2, date3: p.date3, date4: p.date4,
                out_sql: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 32767 },
            }
        );
        const sql = (result.outBinds as any).out_sql;
        if (!sql || sql === "INVALID PARAMETER VALUE") {
            throw new Error(`Procedure did not return SQL for ${parameter}.`);
        }
        console.log(`=== ${parameter} ===\n${sql}`);
        const data = await conn.execute(sql, [], { outFormat: oracledb.OUT_FORMAT_OBJECT });
        return ((data.rows || []) as Row[]).map((r) =>
            Object.fromEntries(Object.entries(r).map(([k, v]) => [k.toLowerCase(), v])));
    } finally {
        await conn.close().catch((e: unknown) => console.warn("Close conn error:", e));
    }
}

// ─── Report model (used by both HTML and Excel) ─────────────────────────────

const GROUPS: Record<string, { label: string; key: (r: Row) => string; name: (r: Row) => string }> = {
    "Vehicle Wise": { label: "Vehicle", key: (r) => text(r.vehicle_code), name: (r) => text(r.asset_name) },
    "Fuel Card Wise": { label: "Fuel Card", key: (r) => text(r.fuel_card_no), name: () => "" },
    "Driver Wise": { label: "Driver", key: (r) => text(r.emp_id), name: (r) => text(r.driver_name) },
    "Doc No Wise": { label: "Doc No", key: (r) => text(r.doc_no), name: () => "" },
};

const totalKm = (r: Row): number | null =>
    num(r.end_meter_reading) > num(r.start_meter_reading)
        ? num(r.end_meter_reading) - num(r.start_meter_reading) : null;
const value = (v: unknown): number | null => (v == null ? null : num(v));
const sum = (rows: Row[], key: string) => rows.reduce((s, r) => s + num(r[key]), 0);

const DETAIL: [string, (r: Row) => Cell][] = [
    ["Doc No", (r) => text(r.doc_no)],
    ["Doc Date", (r) => dateText(r.doc_date)],
    ["Vehicle", (r) => text(r.vehicle_code)],
    ["Meter Reading", (r) => value(r.meter_reading)],
    ["Start Reading", (r) => value(r.start_meter_reading)],
    ["End Reading", (r) => value(r.end_meter_reading)],
    ["Total KM", totalKm],
    ["LT/KM", (r) => (totalKm(r) ? num(r.qty_gallon) / totalKm(r)! : null)],
    ["Driver", (r) => text(r.driver_name || r.emp_id)],
    ["Fuel Type", (r) => text(r.fuel_type)],
    ["Uom", (r) => text(r.uom)],
    ["Qty Gallon", (r) => num(r.qty_gallon)],
    ["Unit Price", (r) => num(r.unit_price)],
    ["Amount", (r) => num(r.amount)],
    ["Station Name", (r) => text(r.station_name)],
    ["Invoice No", (r) => text(r.invoice_no || r.bill_number)],
    ["Payment Mode", (r) => text(r.payment_mode)],
    ["Fuel Card No", (r) => text(r.fuel_card_no)],
    ["Emp Id", (r) => text(r.emp_id)],
];

function buildReport(rows: Row[], p: Params): Report {
    const group = GROUPS[p.group_by] || GROUPS["Vehicle Wise"];
    const title = `Fuel Analysis - ${group.label} Wise ${p.summary ? "Summary" : "Detail"}`;
    const groups = new Map<string, Row[]>();
    rows.forEach((r) => {
        const key = group.key(r);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(r);
    });
    const sorted = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
    const lines: Line[] = [];

    
if (p.summary) {

    // Vehicle Wise Summary - PB format
    if (p.group_by === "Vehicle Wise") {
        const headers = [
            "Vehicle",
            "Vehicle Name",
            "Emp Name",
            "Qty Gallon",
            "Unit Price",
            "Amount",
            "Fuel Card No",
        ];

        rows.forEach((r) => {
            lines.push({
                type: "row",
                cells: [
                    r.vehicle_code ?? "-",
                    r.asset_name ?? "-",
                    r.emp_name ?? "-",
                    r.qty_gallon ?? 0,
                    r.unit_price ?? 0,
                    r.amount ?? 0,
                    r.fuel_card_no ?? "-",
                ],
            });
        });

        return {
            title,
            headers,
            lines,
            count: rows.length,
        };
    }

    // Other Summary reports - existing logic
    const headers = [
        group.label,
        "Name",
        "Entries",
        "Qty Gallon",
        "Amount",
        "Avg Unit Price",
    ];

    const totals = (first: string, name: string, list: Row[]): Cell[] => {
        const qty = sum(list, "qty_gallon");
        const amount = sum(list, "amount");

        return [
            first,
            name,
            String(list.length),
            qty,
            amount,
            qty ? amount / qty : null,
        ];
    };

    sorted.forEach(([key, list]) =>
        lines.push({
            type: "row",
            cells: totals(key || "-", group.name(list[0]), list),
        })
    );

    if (rows.length) {
        lines.push({
            type: "total",
            cells: totals("Grand Total", "", rows),
        });
    }

    return { title, headers, lines, count: rows.length };
}


    const headers = DETAIL.map(([h]) => h);
    const totalLine = (label: string, list: Row[]): Line => ({
        type: "total",
        cells: headers.map((h, i) =>
            i === 0 ? label : h === "Qty Gallon" ? sum(list, "qty_gallon") : h === "Amount" ? sum(list, "amount") : null),
    });
    sorted.forEach(([key, list]) => {
        lines.push({ type: "group", cells: [`${group.label}: ${key || "-"} ${group.name(list[0])}`.trim()] });
        list.forEach((r) => lines.push({ type: "row", cells: DETAIL.map(([, get]) => get(r)) }));
        lines.push(totalLine("Total", list));
    });
    if (rows.length) lines.push(totalLine("Grand Total", rows));
    return { title, headers, lines, count: rows.length };
}

// ─── HTML ───────────────────────────────────────────────────────────────────

const CSS = `
  @page { size: A4 landscape; margin: 8mm; }
  .fuel { font-size: 9px; color: #1e293b; }
  .fuel h1 { margin: 6px 0 10px; text-align: center; text-transform: uppercase; text-decoration: underline; font-size: 15px; color: #00378c; }
  .fuel table { width: 100%; border-collapse: collapse; }
  .fuel .meta { border-bottom: 2px solid #00378c; margin-bottom: 8px; }
  .fuel .data th { background: #e8f0fa; color: #00378c; padding: 6px 3px; text-align: left; border-bottom: 2px solid #00378c; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .fuel .data td { padding: 4px 3px; border-bottom: 1px solid #e2e8f0; vertical-align: top; overflow-wrap: anywhere; }
  .fuel .data th.n, .fuel .data td.n { text-align: right; }
  .fuel .data tr.group td { font-weight: 700; color: #00378c; padding-top: 8px; }
  .fuel .data tr.total td { font-weight: 700; border-top: 1px solid #00378c; }
  /* Fuel Usage Detail Report - isolated styles */
.fuel-usage-detail {
  font-size: 8px;
}

.fuel-usage-detail h1 {
  text-align: center;
}


`;

const TEXT_HEADERS = ["Meter Reading", "Start Reading", "End Reading", "Total KM"]; // no decimals
const format = (cell: Cell, header: string): string => {
    if (typeof cell !== "number") return esc(cell);
    const digits = TEXT_HEADERS.includes(header) ? 0 : 3;
    return cell.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
};
const NUMERIC = [...TEXT_HEADERS, "LT/KM", "Qty Gallon", "Unit Price", "Amount", "Entries", "Avg Unit Price"];

function renderBody(report: Report, loginid: string): string {
    const { title, headers, lines } = report;

    const cls = (i: number) => (NUMERIC.includes(headers[i]) ? ' class="n"' : "");
    const body = lines.map((line) => line.type === "group"
        ? `<tr class="group"><td colspan="${headers.length}">${esc(line.cells[0])}</td></tr>`
        : `<tr class="${line.type}">${line.cells.map((c, i) => `<td${cls(i)}>${format(c, headers[i])}</td>`).join("")}</tr>`
    ).join("");

    return `
<div class="fuel ${title.toLowerCase().includes("detail") ? "fuel-usage-detail" : "fuel-usage-summary"}">
 <h1 align="center">${esc(title)}</h1>
   
   <table class="data fuel-usage-report">
      <thead><tr>${headers.map((h, i) => `<th${cls(i)}>${esc(h)}</th>`).join("")}</tr></thead>
      <tbody>${body || `<tr><td colspan="${headers.length}">No records found for the selected criteria.</td></tr>`}</tbody>
    </table>
  </div>`;
}

// ─── Excel (.xlsx written with adm-zip) ─────────────────────────────────────

// style index: 0 text, 1 title, 2 header, 3 number, 4 bold text, 5 bold number
const STYLES = `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.000"/></numFmts>
<fonts count="4"><font><sz val="9"/><name val="Calibri"/></font><font><b/><sz val="14"/><name val="Calibri"/></font><font><b/><sz val="9"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font><font><b/><sz val="9"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF00378C"/></patternFill></fill></fills>
<borders count="1"><border/></borders>
<cellStyleXfs count="1"><xf/></cellStyleXfs>
<cellXfs count="6"><xf/><xf fontId="1" applyFont="1"/><xf fontId="2" fillId="2" applyFont="1" applyFill="1"/><xf numFmtId="164" applyNumberFormat="1"/><xf fontId="3" applyFont="1"/><xf numFmtId="164" fontId="3" applyNumberFormat="1" applyFont="1"/></cellXfs>
</styleSheet>`;

function buildExcel(report: Report, loginid: string): Buffer {
    const rows: { cells: Cell[]; style: number }[] = [
        { cells: [report.title], style: 1 },
        { cells: [`Date: ${nowText()}`, null, null, `User: ${loginid}`, null, null, `Report: ${REPORT_NAME}`], style: 0 },
        { cells: [], style: 0 },
        { cells: report.headers, style: 2 },
        ...report.lines.map((l) => ({ cells: l.cells, style: l.type === "row" ? 0 : 4 })),
    ];

    const sheetRows = rows.map((row, r) => {
        const cells = row.cells.map((cell, c) => {
            if (cell === null || cell === "") return "";
            const ref = `${String.fromCharCode(65 + c)}${r + 1}`;
            if (typeof cell === "number") {
                return `<c r="${ref}" s="${row.style === 4 ? 5 : 3}"><v>${cell}</v></c>`;
            }
            const safe = esc(cell).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "");
            return `<c r="${ref}" s="${row.style}" t="inlineStr"><is><t>${safe}</t></is></c>`;
        }).join("");
        return `<row r="${r + 1}">${cells}</row>`;
    }).join("");

    const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const pkg = "http://schemas.openxmlformats.org/package/2006";
    const type = "application/vnd.openxmlformats-officedocument.spreadsheetml";

    const files: Record<string, string> = {
        "[Content_Types].xml": `<Types xmlns="${pkg}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${type}.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/></Types>`,
        "_rels/.rels": `<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
        "xl/workbook.xml": `<workbook xmlns="${main}" xmlns:r="${rel}"><sheets><sheet name="Fuel Analysis" sheetId="1" r:id="rId1"/></sheets></workbook>`,
        "xl/_rels/workbook.xml.rels": `<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${rel}/styles" Target="styles.xml"/></Relationships>`,
        "xl/styles.xml": STYLES,
        "xl/worksheets/sheet1.xml": `<worksheet xmlns="${main}"><cols><col min="1" max="${report.headers.length}" width="16" customWidth="1"/></cols><sheetData>${sheetRows}</sheetData></worksheet>`,
    };

    const zip = new AdmZip();
    Object.entries(files).forEach(([name, content]) => zip.addFile(name, Buffer.from(content, "utf8")));
    return zip.toBuffer();
}

// ─── Route handlers ─────────────────────────────────────────────────────────

const fail = (res: Response, error: any, message: string) => {
    console.error(message, error);
    res.status(error.status || 500).json({ success: false, message: error.message || message });
};

export const getFuelUsageReportHtml = async (req: RequestWithUser, res: Response): Promise<void> => {
    try {
        const params = extractParams(req);
        const report = buildReport(await loadRows(req, params), params);
        console.error("FUEL REPORT TITLE:", report.title);
console.error("FUEL REPORT COLUMNS:", report.headers.length);
console.error("FUEL REPORT HEADERS:", JSON.stringify(report.headers));
console.error("FUEL REPORT ROWS:", report.lines.length);
        const headerHtml = await reportHeader({
    company_code: params.company_code,
    req,
});



const html = buildReportDocument({
    title: report.title,
    headerHtml,
            bodyHtml: renderBody(report, params.loginid),
            footerHtml: reportFooter({
                reportName: REPORT_NAME,
                userName: params.loginid,
                endLabel: "Powered by Bayanat Technology",
            }),
            extraCss: CSS,
            autoPrint: false,
            showPrintButton: false,
        });

        


        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.send(html);
    } catch (error: any) {
        fail(res, error, "Unable to generate report");
    }
};

export const getFuelUsageReportExcel = async (req: RequestWithUser, res: Response): Promise<void> => {
    try {
        const params = extractParams(req);
        const report = buildReport(await loadRows(req, params), params);
        if (!report.count) {
            res.status(404).json({ success: false, message: "No data found for the selected criteria." });
            return;
        }
        res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        res.setHeader("Content-Disposition", 'attachment; filename="Fuel_Analysis_Report.xlsx"');
        res.end(buildExcel(report, params.loginid));
    } catch (error: any) {
        fail(res, error, "Unable to generate Excel");
    }
};