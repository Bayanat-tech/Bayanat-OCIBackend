import { Request, Response } from "express";
import oracledb from "oracledb";
import TenantManager from "../../database/TenantManager";
import { getCurrentTenantId } from "../../middleware/tenantContext.middleware";
import { scopeAlmsApprovalQuery } from "../../utils/workflowVisibility";
import { assertSafeDynamicSecuritySql } from "../../middleware/companySecurity.middleware";

const readClob = async (lob: oracledb.Lob | null | undefined): Promise<string> => {
  if (!lob) return "";
  try {
    return (await lob.getData()) as string;
  } finally {
    lob.destroy();
  }
};

type EdiInvalidRow = {
  row: number; // 1-based position in the submitted rows
  errors: { column: string; value: string | null; message: string }[];
};

export const procBuildCommonProcedurewmc = async (
  req: Request,
  res: Response
): Promise<void> => {
  let connection;

  try {
    const body = req.body;
    console.log('inside procBuildCommon 1')
    if (!body?.parameter || !body?.loginid) {
      res.status(400).json({
        success: false,
        message: "parameter and loginid are required"
      });
      return;
    }
    console.log('inside procBuildCommon 2')
    let tenantId: string | undefined;
    try {
      tenantId = getCurrentTenantId();
    } catch (e) { }
    if (!tenantId && (req as any).body?.loginid) {
      tenantId = await TenantManager.getTenantForUser((req as any).body.loginid);
    }
    console.log('inside procBuildCommon 3')
    if (!tenantId) {
      res.status(400).json({ success: false, message: "Tenant not found for request" });
      return;
    }
    console.log('inside procBuildCommon 4')
    connection = await TenantManager.getConnection(tenantId);
    console.log('inside procBuildCommon 5')
    const result = await connection.execute(
      `
      DECLARE
        v_msg CLOB;
      BEGIN
        PROC_BUILD_COMMON_PROCEDURE_WMS(
          :parameter,
          :loginid,

          :val1s1, :val1s2, :val1s3, :val1s4, :val1s5,
          :val1s6, :val1s7, :val1s8, :val1s9, :val1s10,
          :val1s11, :val1s12, :val1s13, :val1s14, :val1s15,
          :val1s16, :val1s17, :val1s18, :val1s19, :val1s20,

          :val1n1, :val1n2, :val1n3, :val1n4, :val1n5,
          :val1n6, :val1n7, :val1n8, :val1n9, :val1n10,

          v_msg
        );

        :out_msg := v_msg;
      END;
      `,
      {
        parameter: body.parameter,
        loginid: body.loginid,

        // STRING VALUES
        val1s1: body.val1s1 ?? null, val1s2: body.val1s2 ?? null,
        val1s3: body.val1s3 ?? null, val1s4: body.val1s4 ?? null,
        val1s5: body.val1s5 ?? null, val1s6: body.val1s6 ?? null,
        val1s7: body.val1s7 ?? null, val1s8: body.val1s8 ?? null,
        val1s9: body.val1s9 ?? null, val1s10: body.val1s10 ?? null,
        val1s11: body.val1s11 ?? null, val1s12: body.val1s12 ?? null,
        val1s13: body.val1s13 ?? null, val1s14: body.val1s14 ?? null,
        val1s15: body.val1s15 ?? null, val1s16: body.val1s16 ?? null,
        val1s17: body.val1s17 ?? null, val1s18: body.val1s18 ?? null,
        val1s19: body.val1s19 ?? null, val1s20: body.val1s20 ?? null,

        // NUMBER VALUES
        val1n1: body.val1n1 ?? null, val1n2: body.val1n2 ?? null,
        val1n3: body.val1n3 ?? null, val1n4: body.val1n4 ?? null,
        val1n5: body.val1n5 ?? null, val1n6: body.val1n6 ?? null,
        val1n7: body.val1n7 ?? null, val1n8: body.val1n8 ?? null,
        val1n9: body.val1n9 ?? null, val1n10: body.val1n10 ?? null,

        out_msg: {
          dir: oracledb.BIND_OUT,
          type: oracledb.STRING,
          maxSize: 32767
        }
      }
    );

    await connection.commit();

    const message = (result.outBinds as any)?.out_msg;

    res.json({
      success: !message?.toLowerCase().includes("unsuccess"),
      message: message ?? "Procedure executed"
    });

  } catch (err: any) {
    console.error("Oracle error:", err);
    res.status(500).json({
      success: false,
      message: "Procedure execution failed",
      details: err.message
    });
  } finally {
    if (connection) await connection.close().catch(() => { });
  }
};

export const proc_build_dynamic_del_common = async (req: Request, res: Response): Promise<void> => {
  let connection;

  try {
    const {
      parameter,
      loginid,
      code1,
      code2,
      code3,
      code4,
      number1,
      number2,
      number3,
      number4,
      date1,
      date2,
      date3,
      date4
    } = req.body;

    console.log('Check dynamic delete request:', req.body);

    if (!parameter) {
      res.status(400).json({ success: false, message: "Missing required parameter 'parameter'" });
      return;
    }

    let tenantId: string | undefined;
    try {
      tenantId = getCurrentTenantId();
    } catch (e) { }
    if (!tenantId && (req as any).body?.loginid) {
      tenantId = await TenantManager.getTenantForUser((req as any).body.loginid);
    }

    if (!tenantId) {
      res.status(400).json({ success: false, message: "Tenant not found for request" });
      return;
    }

    connection = await TenantManager.getConnection(tenantId);

    if (await handleCityDropdown(connection, req, res)) {
      return;
    }

    const result = await connection.execute(
      `
      DECLARE
        v_sql VARCHAR2(32767);
      BEGIN
        PROC_BUILD_DYNAMIC_DEL_common(
          :parameter,
          :loginid,
          :code1,
          :code2,
          :code3,
          :code4,
          null,
          :number1,
          :number2,
          :number3,
          :number4,
          :date1,
          :date2,
          :date3,
          :date4,
          v_sql
        );
        :out_sql := v_sql;
      END;
      `,
      {
        parameter,
        loginid,
        code1,
        code2,
        code3,
        code4,
        number1,
        number2,
        number3,
        number4,
        date1,
        date2,
        date3,
        date4,
        out_sql: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 32767 }
      }
    );

    // TypeScript typing for out binds
    interface ProcOutBinds {
      out_sql: string | null;
    }

    const outBinds = result.outBinds as ProcOutBinds;
    const rawSql = outBinds?.out_sql;

    if (!rawSql) {
      res.status(400).json({ success: false, message: "Invalid delete parameter or procedure returned nothing" });
      return;
    }

    console.log("Generated DELETE SQL:", rawSql);

    try {
      // Execute the DELETE SQL
      assertSafeDynamicSecuritySql(req, rawSql);
      await connection.execute(rawSql, [], { autoCommit: true });

      res.json({
        success: true,
        message: "Record Deleted Successfully"
      });
    } catch (deleteError: any) {
      console.error("Failed to execute DELETE SQL:", deleteError);
      res.status(500).json({
        success: false,
        message: "Record not deleted successfully",
        details: deleteError.message
      });
    }

  } catch (error: any) {
    console.error("Oracle Error:", error);
    res.status(500).json({ success: false, message: "Failed to execute procedure", details: error.message });
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (closeErr) {
        console.error("Failed to close Oracle connection:", closeErr);
      }
    }
  }
};


export const proc_build_dynamic_ins_upd_common = async (
  req: Request,
  res: Response
): Promise<void> => {
  let connection;

  try {
    const {
      parameter,
      loginid,

      // INSERT / UPDATE VALUES
      val1s1,
      val1s2,
      val1s3,
      val1s4,
      val1s5,
      val1s6,
      val1s7,
      val1s8,
      val1s9,
      val1s10,

      val1n1,
      val1n2,
      val1n3,
      val1n4,
      val1n5,

      val1d1,
      val1d2,
      val1d3,
      val1d4,
      val1d5,

      // WHERE VALUES
      wval1s1,
      wval1s2,
      wval1s3,
      wval1s4,
      wval1s5,

      wval1n1,
      wval1n2,
      wval1n3,
      wval1n4,
      wval1n5,

      wval1d1,
      wval1d2,
      wval1d3,
      wval1d4,
      wval1d5
    } = req.body;

    if (!parameter) {
      res.status(400).json({
        success: false,
        message: "Missing required parameter 'parameter'"
      });
      return;
    }

    let tenantId: string | undefined;
    try {
      tenantId = getCurrentTenantId();
    } catch (e) { }
    if (!tenantId && (req as any).body?.loginid) {
      tenantId = await TenantManager.getTenantForUser((req as any).body.loginid);
    }

    if (!tenantId) {
      res.status(400).json({ success: false, message: "Tenant not found for request" });
      return;
    }

    connection = await TenantManager.getConnection(tenantId);

    if (await handleCityDropdown(connection, req, res)) {
      return;
    }

    const result = await connection.execute(
      `
      DECLARE
        v_sql CLOB;
      BEGIN
        PROC_BUILD_DYNAMIC_INS_UPD_common(
          :parameter,
          :loginid,

          :val1s1, :val1s2, :val1s3, :val1s4, :val1s5,
          :val1s6, :val1s7, :val1s8, :val1s9, :val1s10,

          :val1n1, :val1n2, :val1n3, :val1n4, :val1n5,

          :val1d1, :val1d2, :val1d3, :val1d4, :val1d5,

          :wval1s1, :wval1s2, :wval1s3, :wval1s4, :wval1s5,

          :wval1n1, :wval1n2, :wval1n3, :wval1n4, :wval1n5,

          :wval1d1, :wval1d2, :wval1d3, :wval1d4, :wval1d5,

          v_sql
        );
        :out_sql := v_sql;
      END;
      `,
      {
        parameter,
        loginid,

        val1s1,
        val1s2,
        val1s3,
        val1s4,
        val1s5,
        val1s6,
        val1s7,
        val1s8,
        val1s9,
        val1s10,

        val1n1,
        val1n2,
        val1n3,
        val1n4,
        val1n5,

        val1d1,
        val1d2,
        val1d3,
        val1d4,
        val1d5,

        wval1s1,
        wval1s2,
        wval1s3,
        wval1s4,
        wval1s5,

        wval1n1,
        wval1n2,
        wval1n3,
        wval1n4,
        wval1n5,

        wval1d1,
        wval1d2,
        wval1d3,
        wval1d4,
        wval1d5,

        out_sql: {
          dir: oracledb.BIND_OUT,
          type: oracledb.STRING,
          maxSize: 32767
        }
      }
    );

    interface ProcOut {
      out_sql: string | null;
    }

    const outBinds = result.outBinds as ProcOut;
    const dynamicSql = outBinds?.out_sql;

    if (!dynamicSql) {
      res.status(400).json({
        success: false,
        message: "Procedure returned no SQL"
      });
      return;
    }

    console.log("Generated INSERT/UPDATE SQL:", dynamicSql);

    // Execute INSERT / UPDATE
    assertSafeDynamicSecuritySql(req, dynamicSql);
    await connection.execute(dynamicSql, [], { autoCommit: true });

    res.json({
      success: true,
      message: "Record inserted / updated successfully"
    });

  } catch (error: any) {
    console.error("Oracle Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to execute insert/update",
      details: error.message
    });
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (err) {
        console.error("Connection close error:", err);
      }
    }
  }
};



async function handleCityDropdown(connection: oracledb.Connection, req: Request, res: Response): Promise<boolean> {
  const param = String(req.body.parameter || "").trim();
  if (param.toUpperCase() !== "DROP_DOWN_CITY") return false;

  let countryCode = String(
    req.body.country_code ||
    req.body.COUNTRY_CODE ||
    (req.body.code1 && req.body.code1 !== req.body.company_code && req.body.code1 !== "01" ? req.body.code1 : req.body.code2) ||
    ""
  ).trim().toUpperCase();

  if (countryCode && countryCode.includes("-")) {
    countryCode = countryCode.split("-")[0].trim();
  }

  let query = `
    SELECT CITY_NAME AS "label", CITY_NAME AS "value", MIN(CITY_CODE) AS "city_code", MIN(COUNTRY_CODE) AS "country_code", MIN(STATE_PROVINCE) AS "state"
    FROM CUSTOMERS.MS_CITY
    WHERE IS_ACTIVE = 'Y'
  `;
  const binds: any = {};
  if (countryCode) {
    query += ` AND (
      UPPER(COUNTRY_CODE) = :cc
      OR UPPER(COUNTRY_CODE) = SUBSTR(:cc, 1, 2)
      OR UPPER(COUNTRY_CODE) IN (SELECT UPPER(COUNTRY_CODE) FROM MS_COUNTRY WHERE UPPER(COUNTRY_CODE) = :cc OR UPPER(COUNTRY_NAME) = :cc)
    )`;
    binds.cc = countryCode;
  }
  query += ` GROUP BY CITY_NAME ORDER BY CITY_NAME ASC`;

  try {
    const cityRes = await connection.execute(query, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT });
    const rows = (cityRes.rows as any[]) || [];
    res.json({
      success: true,
      data: rows,
      totalCount: rows.length,
    });
    return true;
  } catch (err: any) {
    console.error("Error executing DROP_DOWN_CITY query:", err);
    res.status(500).json({ success: false, error: "Failed to load cities", details: err.message });
    return true;
  }
}

export const proc_build_dynamic_sql_common = async (req: Request, res: Response): Promise<void> => {
  let connection;

  try {
    const {
      parameter,
      loginid,
      code1,
      code2,
      code3,
      code4,
      number1,
      number2,
      number3,
      number4,
      date1,
      date2,
      date3,
      date4
    } = req.body;
    console.log('check dynamic sql', req.body);
    if (!parameter) {
      res.status(400).json({ error: "Missing required parameter 'parameter'" });
      return;
    }

    let param = parameter;
    if (param === "Account_Currency_CODE_Search") {
      param = "Account_Currency_CODE_Serach";
    }

    let tenantId: string | undefined;
    try {
      tenantId = getCurrentTenantId();
    } catch (e) { }
    if (!tenantId && (req as any).body?.loginid) {
      tenantId = await TenantManager.getTenantForUser((req as any).body.loginid);
    }

    if (!tenantId) {
      res.status(400).json({ error: "Tenant not found for request" });
      return;
    }

    connection = await TenantManager.getConnection(tenantId);

    if (await handleCityDropdown(connection, req, res)) {
      return;
    }

    const result = await connection.execute(
      `
      DECLARE
        v_sql VARCHAR2(32767);
      BEGIN
        PROC_BUILD_DYNAMIC_SQL_common(
          :parameter,
          :loginid,
          :code1,
          :code2,
          :code3,
          :code4,
          :number1,
          :number2,
          :number3,
          :number4,
          :date1,
          :date2,
          :date3,
          :date4,
          v_sql
        );
        :out_sql := v_sql;
      END;
      `,
      {
        parameter: param,
        loginid: loginid || "",
        code1: code1 ?? null,
        code2: code2 ?? null,
        code3: code3 ?? null,
        code4: code4 ?? null,
        number1: number1 ?? null,
        number2: number2 ?? null,
        number3: number3 ?? null,
        number4: number4 ?? null,
        date1: date1 ?? null,
        date2: date2 ?? null,
        date3: date3 ?? null,
        date4: date4 ?? null,
        out_sql: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 32767 }
      }
    );

    interface ProcOutBinds {
      out_sql: string;
    }

    const outBinds = result.outBinds as ProcOutBinds;
    const rawSql = outBinds?.out_sql;

    if (!rawSql) {
      res.status(500).json({ error: "Procedure did not return SQL" });
      return;
    }

    console.log("Generated SQL:", rawSql);

    const scoped = scopeAlmsApprovalQuery(param, rawSql, (req as any).user);
    const dataResult = await connection.execute<any[]>(scoped.sql, scoped.binds, {
      outFormat: oracledb.OUT_FORMAT_ARRAY
    });

    const tableData =
      dataResult.rows?.map((row) => {
        const obj: Record<string, any> = {};
        dataResult.metaData?.forEach((col, i) => {
          obj[col.name.toLowerCase()] = row[i];
        });
        return obj;
      }) || [];

    res.json({
      success: true,
      data: tableData,
      totalCount: tableData.length,
    });

  } catch (error: any) {
    console.error("Oracle Error:", error);
    res.status(500).json({ error: "Failed to execute SQL", details: error.message });
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (closeErr) {
        console.error("Failed to close connection:", closeErr);
      }
    }
  }
};


export const proc_build_dynamic_sql_common20 = async (
  req: Request,
  res: Response
): Promise<void> => {

  let connection;

  try {

    const {
      parameter,
      loginid,

      code1,
      code2,
      code3,
      code4,
      code5,
      code6,
      code7,
      code8,
      code9,
      code10,
      code11,
      code12,
      code13,
      code14,
      code15,
      code16,
      code17,
      code18,
      code19,
      code20,

      number1,
      number2,
      number3,
      number4,

      date1,
      date2,
      date3,
      date4

    } = req.body;

    console.log('check dynamic sql common20', req.body);

    if (!parameter) {
      res.status(400).json({
        error: "Missing required parameter 'parameter'"
      });
      return;
    }

    let tenantId: string | undefined;

    try {
      tenantId = getCurrentTenantId();
    } catch (e) { }

    if (!tenantId && (req as any).body?.loginid) {
      tenantId = await TenantManager.getTenantForUser(
        (req as any).body.loginid
      );
    }

    if (!tenantId) {
      res.status(400).json({
        error: "Tenant not found for request"
      });
      return;
    }

    connection = await TenantManager.getConnection(tenantId);

    if (await handleCityDropdown(connection, req, res)) {
      return;
    }

    const result = await connection.execute(

      `
      DECLARE
        v_sql VARCHAR2(32767);
      BEGIN

        PROC_BUILD_DYNAMIC_SQL_COMMON20(

          :parameter,
          :loginid,

          :code1,
          :code2,
          :code3,
          :code4,
          :code5,
          :code6,
          :code7,
          :code8,
          :code9,
          :code10,
          :code11,
          :code12,
          :code13,
          :code14,
          :code15,
          :code16,
          :code17,
          :code18,
          :code19,
          :code20,

          :number1,
          :number2,
          :number3,
          :number4,

          :date1,
          :date2,
          :date3,
          :date4,

          v_sql

        );

        :out_sql := v_sql;

      END;
      `,

      {
        parameter,
        loginid: loginid || "",
        code1: code1 ?? null,
        code2: code2 ?? null,
        code3: code3 ?? null,
        code4: code4 ?? null,
        code5: (code5 && typeof code5 === 'string' && (code5.includes('NaN') || code5.trim() === '' || code5.toLowerCase() === 'null' || code5.toLowerCase() === 'undefined')) ? null : (code5 || null),
        code6: (code6 && typeof code6 === 'string' && (code6.includes('NaN') || code6.trim() === '' || code6.toLowerCase() === 'null' || code6.toLowerCase() === 'undefined')) ? null : (code6 || null),
        code7: (code7 && typeof code7 === 'string' && (code7.includes('NaN') || code7.trim() === '' || code7.toLowerCase() === 'null' || code7.toLowerCase() === 'undefined')) ? null : (code7 || null),
        code8: (code8 && typeof code8 === 'string' && (code8.includes('NaN') || code8.trim() === '' || code8.toLowerCase() === 'null' || code8.toLowerCase() === 'undefined')) ? null : (code8 || null),
        code9: code9 ?? null,
        code10: code10 ?? null,
        code11: code11 ?? null,
        code12: code12 ?? null,
        code13: code13 ?? null,
        code14: code14 ?? null,
        code15: code15 ?? null,
        code16: code16 ?? null,
        code17: code17 ?? null,
        code18: code18 ?? null,
        code19: code19 ?? null,
        code20: code20 ?? null,
        number1: number1 ?? null,
        number2: number2 ?? null,
        number3: number3 ?? null,
        number4: number4 ?? null,
        date1: date1 ?? null,
        date2: date2 ?? null,
        date3: date3 ?? null,
        date4: date4 ?? null,
        out_sql: {
          dir: oracledb.BIND_OUT,
          type: oracledb.STRING,
          maxSize: 32767
        }
      }

    );

    interface ProcOutBinds {
      out_sql: string;
    }

    const outBinds = result.outBinds as ProcOutBinds;

    const rawSql = outBinds?.out_sql
      ?.replace(/[\r\n]+/g, " ")
      ?.replace(/\s+/g, " ")
      ?.trim();

    if (!rawSql) {

      res.status(500).json({
        error: "Procedure did not return SQL"
      });

      return;
    }

    console.log("Generated SQL:", rawSql);

    if (code20?.toUpperCase() === 'RAWSQL') {

      res.json({
        success: true,
        rawSql
      });

      return;
    }


    const dataResult = await connection.execute<any[]>(
      rawSql,
      [],
      {
        outFormat: oracledb.OUT_FORMAT_ARRAY
      }
    );

    const tableData =
      dataResult.rows?.map((row) => {

        const obj: Record<string, any> = {};

        dataResult.metaData?.forEach((col, i) => {
          obj[col.name.toLowerCase()] = row[i];
        });

        return obj;

      }) || [];

    res.json({

      success: true,
      data: tableData,
      totalCount: tableData.length

    });

  } catch (error: any) {

    console.error("Oracle Error:", error);

    res.status(500).json({

      error: "Failed to execute SQL",
      details: error.message

    });

  } finally {

    if (connection) {

      try {

        await connection.close();

      } catch (closeErr) {

        console.error(
          "Failed to close connection:",
          closeErr
        );

      }

    }

  }

};

export const proc_build_dynamic_ins_upd_column90 = async (
  req: Request,
  res: Response
): Promise<void> => {
  let connection;

  try {
    const { parameter, loginid } = req.body;

    if (!parameter) {
      res.status(400).json({
        success: false,
        message: "Missing required parameter 'parameter'"
      });
      return;
    }

    // Resolve tenantId from context or fallback to loginid lookup
    let tenantId: string | undefined;
    try {
      tenantId = getCurrentTenantId();
    } catch (e) { }
    if (!tenantId && (req as any).body?.loginid) {
      tenantId = await TenantManager.getTenantForUser((req as any).body.loginid);
    }

    if (!tenantId) {
      res.status(400).json({ success: false, message: "Tenant not found for request" });
      return;
    }

    connection = await TenantManager.getConnection(tenantId);

    let dynamicSql: string | null = null;

    if (String(parameter).trim().toLowerCase() === "ms_company_ins_upd") {
      const companyCode = String(req.body.val1s1 ?? "").trim();
      if (!companyCode) {
        res.status(400).json({ success: false, message: "Company Code is required." });
        return;
      }

      const str = (n: number, def?: string) => {
        const raw = req.body[`val1s${n}`];
        const trimmed = raw != null ? String(raw).trim() : "";
        return trimmed ? trimmed : (def ?? null);
      };
      const rawStr = (n: number) => {
        const raw = req.body[`val1s${n}`];
        if (raw == null) return null;
        const s = String(raw);
        return s.trim() ? s : null;
      };
      const dateStr = (n: number) => {
        const s = str(n);
        return s ? s.substring(0, 10) : null;
      };
      const numVal = (n: number, def?: number) => {
        const raw = req.body[`val1n${n}`];
        if (raw == null || String(raw).trim() === "") return def ?? null;
        const parsed = Number(raw);
        return Number.isFinite(parsed) ? parsed : (def ?? null);
      };
      const numFromStr = (n: number, def?: number) => {
        const s = str(n);
        if (!s) return def ?? null;
        const parsed = Number(s);
        return Number.isFinite(parsed) ? parsed : (def ?? null);
      };

      const colsRes = await connection.execute<{ COLUMN_NAME: string }>(
        `SELECT COLUMN_NAME FROM USER_TAB_COLUMNS WHERE TABLE_NAME = 'MS_COMPANY'`,
        [],
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      const validCols = new Set((colsRes.rows || []).map((r) => String(r.COLUMN_NAME).toUpperCase()));

      const colSpecs: Array<{ col: string; val: any; isDate?: boolean; keepIfBlankOnUpdate?: boolean }> = [
        { col: "COMPANY_NAME", val: rawStr(2) },
        { col: "ADDRESS1", val: rawStr(3) },
        { col: "ADDRESS2", val: rawStr(4) },
        { col: "ADDRESS3", val: rawStr(5) },
        { col: "CITY", val: rawStr(6) },
        { col: "COUNTRY", val: rawStr(7) },
        { col: "BL_SECTION_1", val: rawStr(8) },
        { col: "BL_SECTION_2", val: rawStr(9) },
        { col: "STMT_OF_ACCOUNTS", val: rawStr(10) },
        { col: "APP_LICENSE_001", val: rawStr(11) },
        { col: "PICKING_PATH", val: rawStr(12) },
        { col: "MAIL_SERVER", val: rawStr(13) },
        { col: "MAIL_EMAIL", val: rawStr(14) },
        { col: "MAIL_PWD", val: rawStr(15), keepIfBlankOnUpdate: true },
        { col: "BILL_AUTH_PWD", val: rawStr(16), keepIfBlankOnUpdate: true },
        { col: "COMPANY_LOGO", val: rawStr(17) },
        { col: "COMPANY_LOGO_AWSURL", val: rawStr(18) },
        { col: "CONTACT_NUMBER", val: rawStr(19) },
        { col: "COMP_SHORT_NAME", val: rawStr(20) },
        { col: "PHONE", val: rawStr(21) },
        { col: "FAX", val: rawStr(22) },
        { col: "EMAIL", val: rawStr(23) },
        { col: "CURR_CODE", val: rawStr(24) },
        { col: "PAYROLL_DATE", val: dateStr(25), isDate: true },
        { col: "PAY_MONTH", val: numVal(1) },
        { col: "PAY_YEAR", val: numVal(2) },
        { col: "PAYROLL_STATUS", val: rawStr(26) },
        { col: "TAX_INCLUDED", val: rawStr(27) },
        { col: "PROBATION_PERIOD", val: numVal(3) },
        { col: "MIDMONTH_PAYROLL", val: rawStr(28) },
        { col: "REMARKS", val: rawStr(29) },
        { col: "STATUS", val: rawStr(30) },
        { col: "ENTERPRICE_CODE", val: rawStr(31) },
        { col: "NORMAL_WORKING_HRS", val: numVal(4) },
        { col: "DAY_OFF1", val: rawStr(32) },
        { col: "DAY_OFF2", val: rawStr(33) },
        { col: "PAYROLL_CALC_TYPE", val: rawStr(34) },
        { col: "LIEU_DAYS_EXTRA_HOURS", val: numVal(5) },
        { col: "DAY_OFF1_HALF_DAY", val: rawStr(35) },
        { col: "DAY_OFF2_HALF_DAY", val: rawStr(36) },
        { col: "FIN_YEAR_START", val: dateStr(37), isDate: true },
        { col: "FIN_YEAR_END", val: dateStr(38), isDate: true },
        { col: "EMP_DOCUMENT_PATH", val: rawStr(39) },
        { col: "PAYROLL_DAY", val: numVal(6) },
        { col: "HR_PAYROLL_EMAIL", val: rawStr(40) },
        { col: "ANNVY_LEAVE_DT", val: dateStr(41), isDate: true },
        { col: "PAYROLL_CUTOFF_DATE", val: dateStr(42), isDate: true },
        { col: "PREV_PAYROLL_MONTH", val: numVal(7) },
        { col: "PREV_PAYROLL_YEAR", val: numVal(8) },
        { col: "EMP_PREFIX", val: str(43, "0") },
        { col: "DEFAULT_DIV", val: str(44, "10") },
        { col: "EMPLOYER_CR_NO", val: rawStr(45) },
        { col: "PAY_CR_NO", val: rawStr(46) },
        { col: "WIPS_FILE_PATH", val: rawStr(47) },
        { col: "PAYROLL_LOCK", val: str(48, "N") },
        { col: "COLA_THRESHOLD_VAL", val: numVal(9, 500) },
        { col: "COLA_LOW_VAL", val: numVal(10, 25) },
        { col: "COLA_HIGH_VAL", val: numFromStr(62, 35) },
        { col: "SAL_REG_FMT", val: str(49, "V1") },
        { col: "MONTH_PAYROLL_CALC", val: rawStr(50) },
        { col: "JV_PASS_MANDATORY", val: str(51, "N") },
        { col: "LVE_RESUME_VALIDATE", val: str(52, "Y") },
        { col: "HR_PAYROLL_EMAIL_PWD", val: rawStr(53), keepIfBlankOnUpdate: true },
        { col: "HR_PAYROLL_EMAIL_SUBJECT", val: rawStr(54) },
        { col: "HR_PAYROLL_EMAIL_MESG", val: rawStr(55) },
        { col: "HR_PAYROLL_EMAIL_FILEPATH", val: rawStr(56) },
        { col: "HR_PAYROLL_EMAIL_CC", val: rawStr(57) },
        { col: "PREV_PAYROLL_DAY", val: numFromStr(63) },
        { col: "MULTI_CURRENCY", val: str(58, "N") },
        { col: "LVE_DAYS_CALC", val: str(59, "Y") },
        { col: "OT_FORMAT", val: str(60, "V2") },
        { col: "CURRENT_PAYROLL_RUN", val: str(61, "N") },
      ].filter((s) => validCols.has(s.col));

      const existsRes = await connection.execute<{ CNT: number }>(
        `SELECT COUNT(*) AS CNT FROM MS_COMPANY WHERE COMPANY_CODE = :companyCode`,
        { companyCode },
        { outFormat: oracledb.OUT_FORMAT_OBJECT }
      );
      const exists = Number(existsRes.rows?.[0]?.CNT || 0) > 0;
      const actor = String(loginid || "USER_PM");

      if (!exists) {
        const cols: string[] = ["COMPANY_CODE"];
        const placeholders: string[] = [":companyCode"];
        const binds: Record<string, any> = { companyCode, actor };

        colSpecs.forEach((spec, idx) => {
          const b = `p_${idx}`;
          cols.push(spec.col);
          placeholders.push(spec.isDate ? `TO_DATE(:${b}, 'YYYY-MM-DD')` : `:${b}`);
          binds[b] = spec.val;
        });

        if (validCols.has("CREATED_AT")) { cols.push("CREATED_AT"); placeholders.push("SYSDATE"); }
        if (validCols.has("CREATED_BY")) { cols.push("CREATED_BY"); placeholders.push(":actor"); }
        if (validCols.has("UPDATED_AT")) { cols.push("UPDATED_AT"); placeholders.push("SYSDATE"); }
        if (validCols.has("UPDATED_BY")) { cols.push("UPDATED_BY"); placeholders.push(":actor"); }

        await connection.execute(
          `INSERT INTO MS_COMPANY (${cols.join(", ")}) VALUES (${placeholders.join(", ")})`,
          binds,
          { autoCommit: true }
        );
      } else {
        const sets: string[] = [];
        const binds: Record<string, any> = { companyCode, actor };

        colSpecs.forEach((spec, idx) => {
          if (spec.keepIfBlankOnUpdate && (spec.val == null || String(spec.val).trim() === "")) {
            return;
          }
          const b = `p_${idx}`;
          sets.push(spec.isDate ? `${spec.col} = TO_DATE(:${b}, 'YYYY-MM-DD')` : `${spec.col} = :${b}`);
          binds[b] = spec.val;
        });

        if (validCols.has("UPDATED_AT")) sets.push("UPDATED_AT = SYSDATE");
        if (validCols.has("UPDATED_BY")) sets.push("UPDATED_BY = :actor");

        await connection.execute(
          `UPDATE MS_COMPANY SET ${sets.join(", ")} WHERE COMPANY_CODE = :companyCode`,
          binds,
          { autoCommit: true }
        );
      }

      res.json({
        success: true,
        message: "Record inserted / updated successfully"
      });
      return;
    }

    if (String(parameter).trim().toLowerCase() === "ms_companyinfo_ins_upd") {
      // Call dedicated procedure for Company Info
      const binds: Record<string, any> = {
        loginid: loginid || "USER_PM",
        out_sql: {
          dir: oracledb.BIND_OUT,
          type: oracledb.STRING,
          maxSize: 32767
        }
      };

      const validCompanyIndices = [
        ...Array.from({ length: 42 }, (_, i) => i + 1),
        ...Array.from({ length: 26 }, (_, i) => i + 45), // 45..70
        ...Array.from({ length: 6 }, (_, i) => i + 72),  // 72..77
      ];

      const bindDefs: string[] = ["P_LOGINID => :loginid"];
      for (const idx of validCompanyIndices) {
        const key = `val1s${idx}`;
        const val = req.body[key];
        binds[key] = val != null ? String(val) : null;
        bindDefs.push(`P_${key.toUpperCase()} => :${key}`);
      }

      // Safeguard: Preserve existing NOT NULL columns if not passed in req.body
      if (binds.val1s1) {
        try {
          const existingRes = await connection.execute(
            `SELECT COMPANY_NAME, ADDRESS1, ADDRESS2, CITY, COUNTRY, EMAIL FROM MS_COMPANYINFO WHERE COMPANY_CODE = :cc AND ROWNUM = 1`,
            { cc: binds.val1s1 },
            { outFormat: oracledb.OUT_FORMAT_OBJECT }
          );
          if (existingRes.rows && existingRes.rows.length > 0) {
            const row: any = existingRes.rows[0];
            const cName = row.COMPANY_NAME ?? row[0];
            const a1 = row.ADDRESS1 ?? row[1];
            const a2 = row.ADDRESS2 ?? row[2];
            const city = row.CITY ?? row[3];
            const ctry = row.COUNTRY ?? row[4];
            const email = row.EMAIL ?? row[5];

            if (!binds.val1s2) binds.val1s2 = cName;
            if (!binds.val1s3) binds.val1s3 = a1 || "Address 1";
            if (!binds.val1s4) binds.val1s4 = a2 || "Address 2";
            if (!binds.val1s6) binds.val1s6 = city || "City";
            if (!binds.val1s7) binds.val1s7 = ctry || "Country";
            if (!binds.val1s8) binds.val1s8 = email || "info@bayanat.com";
          }
        } catch (fetchErr) {
          console.warn("Could not fetch existing MS_COMPANYINFO for fallback:", fetchErr);
        }
      }

      // Hard fallback defaults for required NOT NULL fields in MS_COMPANYINFO
      if (!binds.val1s3) binds.val1s3 = "Address 1";
      if (!binds.val1s4) binds.val1s4 = "Address 2";
      if (!binds.val1s6) binds.val1s6 = "City";
      if (!binds.val1s7) binds.val1s7 = "OMAN";
      if (!binds.val1s8) binds.val1s8 = "info@bayanat.com";

      for (let i = 1; i <= 10; i++) {
        const key = `val1n${i}`;
        const val = req.body[key];
        binds[key] = val != null && val !== "" ? Number(val) : null;
        bindDefs.push(`P_${key.toUpperCase()} => :${key}`);
      }
      bindDefs.push(`P_SQL_OUT => v_sql`);

      const result = await connection.execute(
        `
        DECLARE
          v_sql CLOB;
        BEGIN
          PROC_BUILD_DYNAMIC_INS_UPD_COMPANYINFO(
            ${bindDefs.join(",\n            ")}
          );
          :out_sql := v_sql;
        END;
        `,
        binds
      );

      dynamicSql = (result.outBinds as any)?.out_sql;
    } else {
      // General PROC_BUILD_DYNAMIC_INS_UPD_COLUMN90
      const binds: Record<string, any> = {
        parameter,
        loginid: loginid || "USER_PM",
        out_sql: {
          dir: oracledb.BIND_OUT,
          type: oracledb.STRING,
          maxSize: 32767
        }
      };

      for (let i = 1; i <= 90; i++) {
        const key = `val1s${i}`;
        const val = req.body[key];
        binds[key] = val != null ? String(val) : null;
      }

      for (let i = 1; i <= 10; i++) {
        const key = `val1n${i}`;
        const val = req.body[key];
        binds[key] = val != null && val !== "" ? Number(val) : null;
      }

      const sPlaceholders = Array.from({ length: 90 }, (_, i) => `:val1s${i + 1}`).join(", ");
      const nPlaceholders = Array.from({ length: 10 }, (_, i) => `:val1n${i + 1}`).join(", ");

      const result = await connection.execute(
        `
        DECLARE
          v_sql CLOB;
        BEGIN
          PROC_BUILD_DYNAMIC_INS_UPD_COLUMN90(
            :parameter,
            :loginid,
            ${sPlaceholders},
            ${nPlaceholders},
            v_sql
          );
          :out_sql := v_sql;
        END;
        `,
        binds
      );

      dynamicSql = (result.outBinds as any)?.out_sql;
    }

    if (!dynamicSql || dynamicSql.toUpperCase().includes("INVALID PARAMETER")) {
      res.status(400).json({
        success: false,
        message: `Procedure returned: ${dynamicSql || "no SQL"}`
      });
      return;
    }

    console.log("Generated INSERT/UPDATE SQL:", dynamicSql);

    // Execute INSERT / UPDATE
    assertSafeDynamicSecuritySql(req, dynamicSql);
    await connection.execute(dynamicSql, [], { autoCommit: true });

    res.json({
      success: true,
      message: "Record inserted / updated successfully"
    });

  } catch (error: any) {
    console.error("Oracle Error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to execute insert/update",
      details: error.message
    });
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (err) {
        console.error("Connection close error:", err);
      }
    }
  }
};

// ---- add to the same controller file as proc_build_dynamic_sql_common20 ----
export const proc_build_dynamic_edi_save = async (req: Request, res: Response): Promise<void> => {
  let connection: oracledb.Connection | undefined;

  try {
    const { ediKey, loginid, rows } = req.body;

    if (!ediKey || !Array.isArray(rows) || rows.length === 0) {
      res.status(400).json({ success: false, message: "ediKey and rows are required" });
      return;
    }

    let tenantId: string | undefined;
    try { tenantId = getCurrentTenantId(); } catch (e) { }
    if (!tenantId && loginid) tenantId = await TenantManager.getTenantForUser(loginid);
    if (!tenantId) {
      res.status(400).json({ success: false, message: "Tenant not found for request" });
      return;
    }

    connection = await TenantManager.getConnection(tenantId);

    // 1) procedure returns INSERT/UPDATE statements (CHR(30) separated)
    //    plus a JSON array of rows whose parent-table values do not exist
    const result = await connection.execute(
      `
      DECLARE
        v_sql CLOB;
        v_err CLOB;
      BEGIN
        PROC_BUILD_DYNAMIC_EDI_SAVE(:ediKey, :rows, v_sql, v_err);
        :out_sql := v_sql;
        :out_err := v_err;
      END;
      `,
      {
        ediKey: String(ediKey),
        rows: { dir: oracledb.BIND_IN, type: oracledb.CLOB, val: JSON.stringify(rows) },
        out_sql: { dir: oracledb.BIND_OUT, type: oracledb.CLOB },
        out_err: { dir: oracledb.BIND_OUT, type: oracledb.CLOB },
      }
    );

    const outBinds = result.outBinds as any;
    const allSql = await readClob(outBinds?.out_sql);
    const errJson = await readClob(outBinds?.out_err);

    // 2) any invalid row -> nothing is saved, rows are returned to the frontend
    let invalidRows: EdiInvalidRow[] = [];
    if (errJson) {
      try { invalidRows = JSON.parse(errJson); } catch { invalidRows = []; }
    }
    if (invalidRows.length) {
      res.status(422).json({
        success: false,
        message: `${invalidRows.length} row(s) contain values that do not exist in the master tables`,
        invalidRows,
      });
      return;
    }

    const statements = allSql.split("\x1E").map((s: string) => s.trim()).filter(Boolean);
    if (!statements.length) {
      res.status(400).json({ success: false, message: "Procedure returned no SQL" });
      return;
    }

    // 3) run all in one transaction (all rows saved or none)
    let current = 0;
    try {
      for (const stmt of statements) {
        current++;
        assertSafeDynamicSecuritySql(req, stmt);
        await connection.execute(stmt, [], { autoCommit: false });
      }
      await connection.commit();
    } catch (execErr: any) {
      await connection.rollback().catch(() => { });
      console.error(`EDI save failed at row ${current}:`, execErr);
      res.status(500).json({ success: false, message: "Failed to save EDI rows", details: `Row ${current}: ${execErr.message}` });
      return;
    }

    res.json({ success: true, message: `${statements.length} rows saved successfully`, count: statements.length });
  } catch (error: any) {
    console.error("Oracle Error:", error);
    res.status(500).json({ success: false, message: "Failed to build EDI save statements", details: error.message });
  } finally {
    if (connection) await connection.close().catch(() => { });
  }
};

// body limit for big files: app.use(express.json({ limit: "20mb" }));
