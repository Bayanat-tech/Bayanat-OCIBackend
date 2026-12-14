import { Response } from "express";
import { RequestWithUser } from "../../interfaces/common.interface";
import { IUser } from "../../interfaces/user.interface";
import constants from "../../helpers/constants";
import { secmasterSchema } from "../../validation/Security/Security.validation";
import { SecmasterService } from "../../services/Security/secmaster.service";
import { PlatformAdminService } from "../../services/Security/platformAdmin.service";
import { CompanySecurityService } from "../../services/Security/companySecurity.service";
import TenantManager from "../../database/TenantManager";

async function syncUserPrinCode(loginId: unknown, prinCode: unknown) {
  const cleanLogin = String(loginId || "").trim();
  if (!cleanLogin) return;
  const cleanPrin = prinCode === undefined || prinCode === null ? null : (String(prinCode).trim() || null);
  try {
    const central = await (TenantManager as any).getCentralConnection();
    try {
      await central.execute(
        `UPDATE CUSTOMERS.SEC_LOGINTEST SET PRIN_CODE = :prin WHERE UPPER(TRIM(LOGINID)) = UPPER(TRIM(:loginid))`,
        { prin: cleanPrin, loginid: cleanLogin },
        { autoCommit: true }
      );
    } finally {
      await central.close();
    }
  } catch {
    // Non-blocking fallback
  }
}

export class SecmasterController {
  static async createsecmaster(req: RequestWithUser, res: Response) {
    try {
      const requestUser: IUser = req.user;

      if (!await PlatformAdminService.getAccess(requestUser.loginid)) {
        const result = await PlatformAdminService.provisionCompanyUser(requestUser.loginid, (requestUser as any).tenantId,
          requestUser.company_code, { loginid: req.body.loginid, username: req.body.username, email: req.body.email_id, password: req.body.userpass, active: req.body.active_flag, contact: req.body.contact_no });
        if (req.body.prin_code) {
          await syncUserPrinCode(req.body.loginid, req.body.prin_code);
        }
        res.json({ success: true, message: "Company user and central sign-in account created. Assign an application module and screen access before sign-in.", data: result });
        return;
      }

      const { error } = secmasterSchema(req.body);
      if (error) {
        res
          .status(constants.STATUS_CODES.BAD_REQUEST)
          .json({ success: false, message: error.message });
        return;
      }

      const {
        loginid,
        username,
        contact_no,
        email_id,
        userpass,
        company_code,
        active_flag,
      } = req.body;

      // Check if email already exists
      const emailExists = await SecmasterService.findByEmailAndCompany(
        email_id,
        company_code
      );

      if (emailExists) {
        res.status(constants.STATUS_CODES.BAD_REQUEST).json({
          success: false,
          message: "Email already exists.",
        });
        return;
      }

      // Check for duplicate user
      const duplicateUser = await SecmasterService.checkDuplicateUser({
        company_code,
        contact_no,
        email_id,
        username,
      });

      if (duplicateUser) {
        res.status(constants.STATUS_CODES.BAD_REQUEST).json({
          success: false,
          message: constants.MESSAGES.SECMASTER_WMS.SECMASTER_ALREADY_EXISTS,
        });
        return;
      }

      // Create user
      const createdUser = await SecmasterService.createUser({
        loginid,
        company_code,       
        contact_no,
        email_id,
        username,
        userpass,
        active_flag,
        created_by: requestUser.loginid,
        updated_by: requestUser.loginid,
      });

      if (!createdUser) {
        res
          .status(constants.STATUS_CODES.INTERNAL_SERVER_ERROR)
          .json({ success: false, message: "Error while creating user" });
        return;
      }

      if (req.body.prin_code) {
        await syncUserPrinCode(loginid, req.body.prin_code);
      }

      res.status(constants.STATUS_CODES.OK).json({
        success: true,
        message:
          constants.MESSAGES.SECMASTER_WMS.SECMASTER_CREATED_SUCCESSFULLY,
      });
    } catch (error: any) {
      console.error("Error in createsecmaster:", error);
      res
        .status(constants.STATUS_CODES.BAD_REQUEST)
        .json({ success: false, message: error.message });
    }
  }

  static async updatesecmaster(req: RequestWithUser, res: Response) {
    try {
      const requestUser: IUser = req.user;

      const { error } = secmasterSchema(req.body);
      if (error) {
        res
          .status(constants.STATUS_CODES.BAD_REQUEST)
          .json({ success: false, message: error.message });
        return;
      }

      const { id, company_code, loginid, email_id } = req.body;

      // Check if user exists
      const existingUser = await SecmasterService.findByIdAndCompany(
        id,
        company_code,
        loginid
      );
      if (!existingUser) {
        res.status(constants.STATUS_CODES.BAD_REQUEST).json({
          success: false,
          message: constants.MESSAGES.SECMASTER_WMS.SECMASTER_DOES_NOT_EXISTS,
        });
        return;
      }

      // Check for duplicate email only when the email is changed.
      if (email_id && email_id !== existingUser.email_id) {
        const emailExists =
          await SecmasterService.checkEmailExistsExcludingCurrent(
            email_id,
            company_code,
            loginid 
          );

        if (emailExists) {
          res.status(constants.STATUS_CODES.BAD_REQUEST).json({
            success: false,
            message: "Email already exists.",
          });
          return;
        }
      }

      // Update user
      const updateData = {
        ...req.body,
        updated_by: requestUser.loginid,
      };

      const isUpdated = !await PlatformAdminService.getAccess(requestUser.loginid) ? await CompanySecurityService.updateUser(requestUser as any, updateData) : await SecmasterService.updateUser(
        loginid,
        id,
        company_code,
        email_id,
        updateData
      );

      if (!isUpdated) {
        res
          .status(constants.STATUS_CODES.INTERNAL_SERVER_ERROR)
          .json({ success: false, message: "Error while updating user" });
        return;
      }

      if (req.body.prin_code !== undefined) {
        await syncUserPrinCode(loginid, req.body.prin_code);
      }

      res.status(constants.STATUS_CODES.OK).json({
        success: true,
        message:
          constants.MESSAGES.SECMASTER_WMS.SECMASTER_UPDATED_SUCCESSFULLY,
      });
    } catch (error: any) {
      console.error("Error in updatesecmaster:", error);
      res
        .status(constants.STATUS_CODES.BAD_REQUEST)
        .json({ success: false, message: error.message });
    }
  }
}
