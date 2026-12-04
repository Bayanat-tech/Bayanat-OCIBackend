import { Request, Response } from "express";
import oracledb from "oracledb";
import TenantManager from "../../../src/database/TenantManager";
import { getCurrentTenantId } from "../../../src/middleware/tenantContext.middleware";

export const insUpdAbsentMemo = async (
  req: Request,
  res: Response
): Promise<void> => {
  let connection: oracledb.Connection | undefined;

  try {
    const { company_code, user_id, header } = req.body ?? {};

    // ================= VALIDATION =================
    if (!company_code || !user_id || !header) {
      res.status(400).json({
        success: false,
        message: "company_code, user_id and header are required",
      });
      return;
    }

    if (!header.request_number) {
      res.status(400).json({
        success: false,
        message: "request_number is required",
      });
      return;
    }

    console.log("Absent Memo API is called");

    // ================= TENANT =================
    const tenantId = getCurrentTenantId();

    if (!tenantId) {
      res.status(400).json({
        success: false,
        message: "Tenant not found",
      });
      return;
    }

    connection = await TenantManager.getConnection(tenantId);

    // ================= HEADER =================
    const headerRow = {
      COMPANY_CODE: company_code,
      DOC_TYPE: header.doc_type ?? "ABM",
      REQUEST_NUMBER: String(header.request_number),
      DOC_DATE: header.doc_date ? new Date(header.doc_date) : null,
      REF_NO: header.ref_no ?? null,
      NAME_FROM: header.name_from ?? null,
      ADDR_FROM: header.addr_from ?? null,
      NAME_TO: header.name_to ?? null,
      LETTR_SUBJECT: header.lettr_subject ?? null,
      SIGNATORY_NAME: header.signatory_name ?? null,
      SIGNATORY_POSITION: header.signatory_position ?? null,
      REMARKS_1: header.remarks_1 ?? null,
      REMARKS_2: header.remarks_2 ?? null,
      LAST_ACTION: header.last_action ?? null,
      USER_ID: user_id,
      FLOW_LEVEL_RUNNING: header.flow_level_running ?? 0,
      NEXT_ACTION_BY: header.next_action_by ?? null,
      SENTBACK_REASON: header.sentback_reason ?? null,
      REJECT_REASON: header.reject_reason ?? null,
      REMARKS: header.remarks ?? null,
    };

    // ================= EXECUTE PROCEDURE =================
    const result = await connection.execute(
      `BEGIN
         WMSTST.PROC_INS_UPD_ABSENT_MEMO(
           :p_header,
           :p_request_number
         );
       END;`,
      {
        p_header: {
          type: "WMSTST.ABSENT_MEMO_HDR_TAB",
          val: [headerRow],
        },

        p_request_number: {
          dir: oracledb.BIND_OUT,
          type: oracledb.STRING,
          maxSize: 100,
        },
      },
      {
        autoCommit: false,
      }
    );

    // ================= COMMIT =================
    await connection.commit();

    // ================= OUTPUT =================
    const outBinds = result.outBinds as {
      p_request_number: string | null;
    };

    const requestNumber =
      outBinds?.p_request_number ?? String(header.request_number);

    // ================= RESPONSE =================
    res.json({
      success: true,
      message: `Request ${requestNumber} updated successfully`,
      request_number: requestNumber,
    });
  } catch (err: any) {
    if (connection) {
      await connection.rollback();
    }

    console.error("Absent Memo Update Error:", err);

    res.status(500).json({
      success: false,
      message: err.message,
    });
  } finally {
    if (connection) {
      await connection.close();
    }
  }
};