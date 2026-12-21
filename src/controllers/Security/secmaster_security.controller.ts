import {secmasterSchema} from "../../validation/Security/Security.validation";
import {Response} from "express";
import oracledb from "oracledb";
import {RequestWithUser} from "../../interfaces/common.interface";
import {PlatformAdminService} from "../../services/Security/platformAdmin.service";
import {CompanySecurityService} from "../../services/Security/companySecurity.service";
export class SecmasterController {
  static async customerOptions(req:RequestWithUser,res:Response) {
    try {
      const actor:any=req.user;
      if (!await PlatformAdminService.getAccess(actor.loginid)) await CompanySecurityService.capability(actor,['sec_login']);
      const result=await PlatformAdminService.scope(actor.tenantId,async(c,owner)=> {
        const principal=String(req.query.prin_code||'').trim();
        const principals=(await c.execute<any>(`SELECT PRIN_CODE,PRIN_NAME FROM ${owner}.MS_PRINCIPAL WHERE COMPANY_CODE=:company ORDER BY PRIN_NAME`,{company:actor.company_code},{outFormat:oracledb.OUT_FORMAT_OBJECT})).rows||[];
        const customers=principal?(await c.execute<any>(`SELECT PRIN_CODE,CUST_CODE,CUST_NAME FROM ${owner}.MS_CUSTOMER WHERE COMPANY_CODE=:company AND PRIN_CODE=:principal ORDER BY CUST_NAME`,{company:actor.company_code,principal},{outFormat:oracledb.OUT_FORMAT_OBJECT})).rows||[]:[];
        return {principals,customers};
      });
      res.json({success:true,data:result});
    }catch(e:any){res.status(e.status||400).json({success:false,message:e.message});}
  }
  static async createsecmaster(req:RequestWithUser,res:Response) {
    try {
      const actor:any=req.user;
      const input={loginid:req.body.loginid,username:req.body.username,email:req.body.email_id,password:req.body.userpass,active:req.body.active_flag,contact:req.body.contact_no,user_type:req.body.user_type,prin_code:req.body.prin_code,cust_code:req.body.cust_code};
      const platform=await PlatformAdminService.getAccess(actor.loginid);
      const result=platform?await PlatformAdminService.provisionUser(actor.loginid,actor.tenantId,actor.company_code,input):await PlatformAdminService.provisionCompanyUser(actor.loginid,actor.tenantId,actor.company_code,input);
      res.json({success:true,message:input.user_type==='CUSTOMER'?'Customer login and portal access created.':'Company user and central sign-in account created.',data:result});
    }catch(e:any){res.status(e.status||400).json({success:false,message:e.message});}
  }
  static async updatesecmaster(req:RequestWithUser,res:Response) {
    try {
      const {error}=secmasterSchema(req.body);if(error){res.status(400).json({success:false,message:error.message});return;}
      const actor:any=req.user;
      if(await PlatformAdminService.getAccess(actor.loginid)) {
        const rid=await PlatformAdminService.scope(actor.tenantId,async(c,owner)=>(await c.execute<any>(`SELECT ROWIDTOCHAR(ROWID) RID FROM ${owner}.SEC_LOGIN WHERE COMPANY_CODE=:company AND LOGINID=:loginid AND ID=:id`,{company:actor.company_code,loginid:req.body.loginid,id:req.body.id},{outFormat:oracledb.OUT_FORMAT_OBJECT})).rows?.[0]?.RID);
        if(!rid)throw new Error('Company user was not found');
        const allowed=['username','email_id','contact_no','active_flag','userpass','user_type','prin_code','cust_code'];
        const values=Object.fromEntries(allowed.filter(k=>req.body[k]!==undefined && (k!=='userpass'||req.body[k])).map(k=>[k.toUpperCase(),req.body[k]]));
        await PlatformAdminService.mutate(actor.loginid,actor.tenantId,'SEC_LOGIN',actor.company_code,{rowid:rid,values});
      }else await CompanySecurityService.updateUser(actor,req.body);
      res.json({success:true,message:'Company user and central sign-in account updated.'});
    }catch(e:any){res.status(e.status||400).json({success:false,message:e.message});}
  }
}
