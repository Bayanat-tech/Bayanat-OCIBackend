import oracledb from "oracledb";
import type {Request,Response,NextFunction} from "express";
import TenantManager from "../database/TenantManager";
import {getCurrentTenantId} from "./tenantContext.middleware";
import {readFreightTabs,type FreightTab} from "../services/Freight/freightTabAccess";
export async function enforceFreightTabPermissions(req:Request,res:Response,next:NextFunction){
 if(req.is('multipart/form-data') && !(req as any).file)return next();
 if((req as any).customerProfile?.USER_TYPE==='CUSTOMER')return next();
 const path=req.path.toLowerCase();
 if(path.includes('/tracker/masters/')||path.includes('/tracker/admin/')||path.endsWith('/tracker/user-nav'))return next();
 let tab:FreightTab|undefined;
 if(/^\/(packlist|container)(?:[/-]|$)/.test(path))tab='packlist';
 else if(/\/job-activities|\/workspace\/dashboard/.test(path))tab='activities';
 else if(/\/tracker\/|\/job-documents\/|\/attachments\//.test(path))tab='tracking';
 else if(/\/job\/(save|cancel)|\/job-(instructions|alerts)\//.test(path))tab='job';
 else if(/\/job-deposits\//.test(path))tab='activities';
 if(path.includes('/tracker/smart-doc/')||path.includes('customer-create-shipment'))tab='job';
 const anyTab=/\/job\/(list|get)$/.test(path);
 if(!tab&&!anyTab)return next();
 const context=String(req.body?.context||req.body?.CONTEXT||req.body?.file?.context||req.body?.file?.CONTEXT||'').toUpperCase();
 if(path.includes('/attachments/')&&context==='PACKLIST')tab='packlist';
 const required:any[] = anyTab?['job','packlist','activities','tracking']:path.includes('/attachments/')&&context==='JOB'?['job','tracking']:[tab];
 const permitted=(access:any)=>required.some(key=>access[key]);
 const user=(req as any).user||{};if(!user.loginid||!user.company_code){res.status(401).json({success:false,message:'Authentication required.'});return;}
 let c;
 try{
  const tenant=getCurrentTenantId()||(req as any).tenantId||user.tenantId;c=await TenantManager.getConnection(tenant);
  const body=req.body||{},record=body.job||body.header||body.packlist||body.file||body;
  const job=record.job_no||record.JOB_NO||body.job_no||body.JOB_NO||req.query.job_no;
  const principal=record.prin_code||record.PRIN_CODE||body.prin_code||body.PRIN_CODE||req.query.prin_code;
  let jobType=record.job_type||record.JOB_TYPE||body.job_type,mode=record.transport_mode||record.TRANSPORT_MODE||body.transport_mode;
  if(job){const result=await c.execute<any>(`SELECT JOB_TYPE,TRANSPORT_MODE FROM TI_JOB WHERE COMPANY_CODE=:company AND JOB_NO=:job AND (:principal IS NULL OR PRIN_CODE=:principal)`,{company:user.company_code,job,principal:principal||null},{outFormat:oracledb.OUT_FORMAT_OBJECT});
   const movements=result.rows||[];for(const movement of movements){const access=await readFreightTabs(c,user.company_code,user.loginid,movement.JOB_TYPE,movement.TRANSPORT_MODE);if(!permitted(access)){res.status(403).json({success:false,message:`Access to the ${tab} tab is disabled for this screen.`});return;}}
   if(movements.length){next();return;}
  }
  const access=await readFreightTabs(c,user.company_code,user.loginid,jobType,mode,path.endsWith('/tracker/dashboard')?'any':'all');
  if(!permitted(access)){res.status(403).json({success:false,message:`Access to the ${tab} tab is disabled for this screen.`});return;}
  next();
 }catch(error:any){res.status(503).json({success:false,message:'Could not verify Freight tab access. Apply the Freight tab-access migration and retry.'});}
 finally{if(c)await c.close();}
}
