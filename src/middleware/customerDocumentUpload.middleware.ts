import type {Request,Response,NextFunction} from 'express';
import TenantManager from '../database/TenantManager';
import {readCustomerProfile} from '../services/Security/customerLoginProfile.service';
import {jobDocumentAllowed} from '../services/Freight/freightDocumentMaster';
export async function customerDocumentUpload(req:Request,res:Response,next:NextFunction){
 const user:any=(req as any).user;if(user?.user_type!=='CUSTOMER')return next();let c;
 try{
  c=await TenantManager.getConnection(user.tenantId);
  const profile=await readCustomerProfile(c,user.company_code,user.loginid);
  const {job_no:job,prin_code:prin,doc_nr:doc,type}=req.body;
  if(profile.USER_TYPE!=='CUSTOMER'||prin!==profile.PRIN_CODE||!job||!doc||type!=='FRT_JOB_DOC')throw new Error('Select a shipment document before uploading');
  const own=await c.execute(`SELECT 1 FROM TI_JOB WHERE COMPANY_CODE=:company AND PRIN_CODE=:prin AND CUST_CODE=:cust AND JOB_NO=:job`,{company:user.company_code,prin,cust:profile.CUST_CODE,job});
  if(own.rows?.length!==1)throw new Error('Shipment access denied');
  if(!await jobDocumentAllowed(c,user.company_code,prin,job,doc))throw new Error('Document is not configured for this shipment');
  req.body.request_number=`${job}-${doc}`;
  next();
 }catch(e:any){res.status(403).json({success:false,message:e.message});}finally{if(c)await c.close();}
}
