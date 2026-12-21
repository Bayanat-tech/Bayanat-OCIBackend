import oracledb from "oracledb";

/**
 * Resolves MS_ACCODES.PL_BL_CODE with a read-only fallback when a company's
 * chart of accounts (e.g., AMKSA) has NULL pl_bl_code values.
 * Does not modify any database records.
 */
export function resolvedPlBlCodeSql(alias = "m"): string {
  return `COALESCE(
    NULLIF(TRIM(${alias}.pl_bl_code), ''),
    (SELECT MAX(ref.pl_bl_code)
     FROM MS_ACCODES ref
     WHERE ref.ac_code = ${alias}.ac_code
       AND NULLIF(TRIM(ref.pl_bl_code), '') IS NOT NULL),
    (SELECT STATS_MODE(ref2.pl_bl_code)
     FROM MS_ACCODES ref2
     WHERE ref2.l4_code = ${alias}.l4_code
       AND NULLIF(TRIM(ref2.pl_bl_code), '') IS NOT NULL),
    CASE
      WHEN ${alias}.l4_code = '10202' THEN '55002'
      WHEN ${alias}.l4_code IN ('10203', '10204') THEN '55001'
      WHEN SUBSTR(${alias}.ac_code, 1, 3) = '101' THEN '51001'
      WHEN SUBSTR(${alias}.ac_code, 1, 3) = '102' THEN '55003'
      WHEN SUBSTR(${alias}.ac_code, 1, 1) = '1'   THEN '55003'
      WHEN SUBSTR(${alias}.ac_code, 1, 3) = '201' THEN '60001'
      WHEN ${alias}.l4_code IN ('20201', '20202') THEN '65002'
      WHEN ${alias}.ac_code = '2021000002' THEN '55005'
      WHEN ${alias}.l4_code = '20210' THEN '65005'
      WHEN SUBSTR(${alias}.ac_code, 1, 3) = '202' THEN '65003'
      WHEN SUBSTR(${alias}.ac_code, 1, 1) = '2'   THEN '65003'
      WHEN SUBSTR(${alias}.ac_code, 1, 3) = '301' THEN '75001'
      WHEN SUBSTR(${alias}.ac_code, 1, 3) = '302' THEN '75004'
      WHEN SUBSTR(${alias}.ac_code, 1, 1) = '3'   THEN '75004'
      WHEN SUBSTR(${alias}.ac_code, 1, 1) = '4' THEN '29001'
      WHEN SUBSTR(${alias}.ac_code, 1, 1) = '5' THEN '29002'
      ELSE NULL
    END
  )`;
}

/**
 * Returns the company's local currency decimal places (e.g., 2 for SAR/INR/USD, 3 for OMR/BHD/KWD).
 */
export async function getCompanyCurrencyInfo(
  conn: oracledb.Connection,
  companyCode: string,
  fallbackDec = 3
): Promise<{ currCode: string; decimals: number }> {
  try {
    const res = await conn.execute(
      `SELECT s.base_curr_code,
              NVL(s.lcur_decimal_nos, s.amount_decimal_nos) AS setup_dec,
              c.subdivision AS curr_dec
       FROM MS_AC_SETUP s
       LEFT JOIN MS_CURRENCY c
         ON TRIM(UPPER(c.company_code)) = TRIM(UPPER(s.company_code))
        AND TRIM(UPPER(c.curr_code))    = TRIM(UPPER(s.base_curr_code))
       WHERE TRIM(UPPER(s.company_code)) = TRIM(UPPER(:companyCode))
         AND ROWNUM = 1`,
      { companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const row = res.rows?.[0] as any;
    if (row) {
      const currCode = String(row.BASE_CURR_CODE || "OMR").trim().toUpperCase();
      const dec = row.SETUP_DEC ?? row.CURR_DEC;
      if (dec != null && Number.isFinite(Number(dec))) return { currCode, decimals: Number(dec) };
      if (["OMR", "BHD", "KWD", "JOD", "TND"].includes(currCode)) return { currCode, decimals: 3 };
      if (["JPY", "KRW"].includes(currCode)) return { currCode, decimals: 0 };
      if (currCode) return { currCode, decimals: 2 };
    }
    // Fallback: check MS_COMPANYINFO.CURRENCY + MS_CURRENCY.SUBDIVISION
    const compRes = await conn.execute(
      `SELECT ci.currency, c.subdivision AS curr_dec
       FROM MS_COMPANYINFO ci
       LEFT JOIN MS_CURRENCY c
         ON TRIM(UPPER(c.company_code)) = TRIM(UPPER(ci.company_code))
        AND TRIM(UPPER(c.curr_code))    = TRIM(UPPER(ci.currency))
       WHERE TRIM(UPPER(ci.company_code)) = TRIM(UPPER(:companyCode))
         AND ROWNUM = 1`,
      { companyCode },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const compRow = compRes.rows?.[0] as any;
    if (compRow?.CURRENCY) {
      const currCode = String(compRow.CURRENCY).trim().toUpperCase();
      if (compRow.CURR_DEC != null && Number.isFinite(Number(compRow.CURR_DEC))) {
        return { currCode, decimals: Number(compRow.CURR_DEC) };
      }
      if (["OMR", "BHD", "KWD", "JOD", "TND"].includes(currCode)) return { currCode, decimals: 3 };
      if (["JPY", "KRW"].includes(currCode)) return { currCode, decimals: 0 };
      return { currCode, decimals: 2 };
    }
  } catch (e) {
    console.warn("getCompanyCurrencyInfo fallback:", e);
  }
  return { currCode: "OMR", decimals: fallbackDec };
}

export async function getCompanyDecimals(
  conn: oracledb.Connection,
  companyCode: string,
  fallback = 3
): Promise<number> {
  const info = await getCompanyCurrencyInfo(conn, companyCode, fallback);
  return info.decimals;
}
