import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import constants from "../helpers/constants";
import { CompanyAccountService } from "../services/Security/companyAccount.service";
import { PlatformAdminService, PlatformError } from "../services/Security/platformAdmin.service";
export async function companyAccountGate(req: Request, res: Response, next: NextFunction) {
  if(req.method==='GET'&&req.originalUrl.split('?')[0].toLowerCase()==='/api/localization/public-bundle')return next();
  const token = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return next();
  let actor: any;
  try { actor = jwt.verify(token, constants.AUTHENTICATION.APP_SECRET || process.env.APP_SECRET || "BAYANAT"); } catch { return next(); }
  // Login and password recovery remain available with an expired/old session.
  if (/^\/api\/auth\/(login|registration|forgotPassword|resetPassword|change-password|reset-password-loginid)(\/|$)/i.test(req.originalUrl.split("?")[0])) return next();
  if (!actor.tenantId || !actor.company_code || !actor.loginid) return next();
  try {
    const profile=await PlatformAdminService.root(async c=>(await c.execute<any>(`SELECT USER_TYPE FROM CUSTOMERS.SEC_LOGINTEST WHERE UPPER(TRIM(LOGINID))=UPPER(TRIM(:loginid)) AND ACTIVE_FLAG='Y'`,{loginid:actor.loginid},{outFormat:4002})).rows);
    if(profile?.length!==1){res.status(403).json({success:false,message:'Login account is unavailable'});return;}
    (req as any).accountUserType=profile[0].USER_TYPE;
    if(profile[0].USER_TYPE==='CUSTOMER') {
      const path=req.originalUrl.split('?')[0].toLowerCase();
      if(!path.startsWith('/api/freight/') && !['/api/auth/me','/api/auth/company-logo','/api/files/uploadfileaf','/api/localization/bundle','/api/localization/preference','/api/user/edit_lang_pref'].includes(path)) {
        res.status(403).json({success:false,message:'Customer access is limited to shipment tracking and documents.'});return;
      }
    }
    const admin = await PlatformAdminService.getAccess(actor.loginid);
    if (admin && (admin.scope === "ALL" || admin.tenants.includes(actor.tenantId))) return next();
    await CompanyAccountService.assertActive(actor.tenantId, actor.company_code, actor.loginid);
    next();
  } catch (e: any) { res.status(e instanceof PlatformError ? e.status : 503).json({ success: false, code: "ACCOUNT_UNAVAILABLE", message: e instanceof PlatformError ? e.message : "Unable to verify company account status" }); }
}
