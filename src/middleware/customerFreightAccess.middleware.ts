import type {Request,Response,NextFunction} from "express";
import oracledb from "oracledb";
import TenantManager from "../database/TenantManager";
import {getCurrentTenantId} from "./tenantContext.middleware";
import {readCustomerProfile} from "../services/Security/customerLoginProfile.service";
// An explicit allowlist keeps customer credentials out of staff operations even if a role is edited later.
export async function enforceCustomerFreightAccess(req:Request,res:Response,next:NextFunction) {
  const user:any=(req as any).user;let c;
  try {
    c=await TenantManager.getConnection(getCurrentTenantId()||user?.tenantId);
    const profile=await readCustomerProfile(c,user?.company_code,user?.loginid);
    const centralType=(req as any).accountUserType || user?.user_type;
    if(centralType && centralType!==profile.USER_TYPE)throw new Error('Customer login profile is inconsistent. Contact your administrator.');
    if(profile.USER_TYPE!=='CUSTOMER'){next();return;}
    (req as any).customerProfile=profile;
    const path=req.path.toLowerCase();
    const global=new Set(['/tracker/user-nav','/tracker/customer-shipments']);
    const jobPaths=new Set(['/tracker/get','/job-documents/list','/attachments/list','/attachments/save','/attachments/rename','/attachments/delete']);
    if(!global.has(path)&&!jobPaths.has(path)){res.status(403).json({success:false,message:'Customer access is limited to shipment tracking and documents.'});return;}
    const body=req.body||{},record=body.file||body;
    for(const item of [body,record]) {
      item.company_code=user.company_code;item.COMPANY_CODE=user.company_code;
      item.cust_code=profile.CUST_CODE;item.CUST_CODE=profile.CUST_CODE;
      if(item.prin_code && item.prin_code!==profile.PRIN_CODE || item.PRIN_CODE && item.PRIN_CODE!==profile.PRIN_CODE){res.status(403).json({success:false,message:'Shipment access denied.'});return;}
      item.prin_code=profile.PRIN_CODE;item.PRIN_CODE=profile.PRIN_CODE;
    }
    const job=record.job_no||record.JOB_NO||body.job_no||body.JOB_NO;
    if(jobPaths.has(path)||job) {
      if(!job){res.status(400).json({success:false,message:'Select a shipment.'});return;}
      const own=await c.execute(`SELECT 1 FROM TI_JOB WHERE COMPANY_CODE=:company AND PRIN_CODE=:prin AND CUST_CODE=:cust AND JOB_NO=:job`,{company:user.company_code,prin:profile.PRIN_CODE,cust:profile.CUST_CODE,job});
      if(own.rows?.length!==1){res.status(403).json({success:false,message:'Shipment access denied.'});return;}
    }
    if(path==='/attachments/list'){body.context='DOC';body.CONTEXT='DOC';}
    if(['/attachments/save','/attachments/rename','/attachments/delete'].includes(path)) {
      if(String(record.context||record.CONTEXT||body.context||'').toUpperCase()!=='DOC'){res.status(403).json({success:false,message:'Customers may upload shipment documents only.'});return;}
    }
    next();
  }catch(e:any){res.status(403).json({success:false,message:e.message||'Could not verify customer access.'});}
  finally{if(c)await c.close();}
}
