import { Request, Response } from "express";
import oracledb from "oracledb";
import TenantManager from "../../../src/database/TenantManager";
import { getCurrentTenantId } from "../../../src/middleware/tenantContext.middleware";

export const insUpdLeaveEntitlement = async (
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

    const lines: any[] = Array.isArray(header.lines) ? header.lines : [];

    if (!header.employee_id || lines.length === 0) {
      res.status(400).json({
        success: false,
        message: "employee_id and at least one line are required",
      });
      return;
    }

    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].leave_type || lines[i].leave_slab_id == null) {
        res.status(400).json({
          success: false,
          message: `Line ${i + 1}: leave_type and leave_slab_id are required`,
        });
        return;
      }
    }

    console.log("Leave Entitlement API is called");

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

    // ================= HEADER ROWS (ONE PER LINE) =================
    const headerRows = lines.map((line) => ({
      COMPANY_CODE: company_code,
      EMPLOYEE_ID: header.employee_id,
      LEAVE_TYPE: line.leave_type,
      LEAVE_SLAB_ID: line.leave_slab_id,
      LEAVE_DAYS: line.leave_days ?? 0,
      SERVICE_DAYS: line.service_days ?? 0,
      STATUS_FLAG: line.status_flag ?? null,
      USER_DT: line.user_dt ? new Date(line.user_dt) : new Date(),
      USER_ID: user_id,
      REMARKS: line.remarks ?? null,
    }));

    // ================= EXECUTE PROCEDURE =================
    const result = await connection.execute(
      `BEGIN
         WMSTST.PROC_INS_UPD_LEAVE_ENTITLE(
           :p_header,
           :p_employee_id
         );
       END;`,
      {
        p_header: {
          type: "WMSTST.HR_EMP_LEAVE_ENTITLE_TAB",
          val: headerRows,
        },

        p_employee_id: {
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
      p_employee_id: string | null;
    };

    const employeeId =
      outBinds?.p_employee_id ?? header.employee_id;

    // ================= RESPONSE =================
    res.json({
      success: true,
      message: `Leave entitlement for employee ${employeeId} saved successfully`,
      employee_id: employeeId,
    });

  } catch (err: any) {
    if (connection) {
      await connection.rollback();
    }

    console.error("Leave Entitlement Save Error:", err);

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