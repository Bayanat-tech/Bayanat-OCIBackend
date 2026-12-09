import oracledb from 'oracledb';
import {PlatformError} from './platformAdmin.service';

const definitions:Record<string,{label:string;cap:number;columns:string[]}>={
 companyName:{label:'Company name',cap:80,columns:['MS_COMPANY.COMPANY_NAME','MS_COMPANYINFO.COMPANY_NAME','MS_HR_COMPANY.COMP_NAME']},
 address:{label:'Address line 1',cap:100,columns:['MS_COMPANY.ADDRESS1','MS_COMPANYINFO.ADDRESS1','MS_HR_COMPANY.COMP_ADDR1','MS_HR_DIVISION.DIV_ADDRESS1']},
 address2:{label:'Address line 2',cap:100,columns:['MS_COMPANY.ADDRESS2','MS_COMPANYINFO.ADDRESS2','MS_HR_COMPANY.COMP_ADDR2','MS_HR_DIVISION.DIV_ADDRESS2']},
 adminName:{label:'Administrator full name',cap:50,columns:['SEC_LOGIN.USERNAME']},
 loginid:{label:'Admin login ID',cap:15,columns:['SEC_LOGIN.LOGINID']},
 email:{label:'Admin email',cap:254,columns:['MS_COMPANY.EMAIL','MS_COMPANYINFO.EMAIL','MS_HR_COMPANY.EMAIL','MS_HR_DIVISION.EMAIL','SEC_LOGIN.EMAIL_ID']},
};
export class RegistrationFieldError extends PlatformError {
 constructor(public field:string,message:string,status=400){super(message,status);}
}
export type RegistrationFieldLimits=Record<string,{maxLength:number;maxBytes:number}>;
export async function readRegistrationLimits(c:oracledb.Connection,owner:string) {
 const result=await c.execute<any>(`SELECT TABLE_NAME,COLUMN_NAME,CHAR_LENGTH,DATA_LENGTH FROM ALL_TAB_COLUMNS WHERE OWNER=:owner
  AND TABLE_NAME IN ('MS_COMPANY','MS_COMPANYINFO','MS_HR_COMPANY','MS_HR_DIVISION','SEC_LOGIN') AND DATA_TYPE IN ('VARCHAR2','CHAR')`,{owner},{outFormat:oracledb.OUT_FORMAT_OBJECT});
 const fields:RegistrationFieldLimits={};
 for(const [field,definition] of Object.entries(definitions)){
  const columns=(result.rows||[]).filter(row=>definition.columns.includes(`${row.TABLE_NAME}.${row.COLUMN_NAME}`));
  fields[field]={maxLength:Math.min(definition.cap,...columns.map(row=>Number(row.CHAR_LENGTH)||definition.cap)),maxBytes:Math.min(definition.cap*4,...columns.map(row=>Number(row.DATA_LENGTH)||definition.cap*4))};
 }
 return {companyCode:8,companyName:fields.companyName.maxLength,address:fields.address.maxLength,address2:fields.address2.maxLength,adminName:fields.adminName.maxLength,email:fields.email.maxLength,fields};
}
export function validateRegistrationText(input:any,fields:RegistrationFieldLimits,completing=false) {
 const values:Record<string,string>={};
 for(const [field,definition] of Object.entries(definitions)){
  const value=String(input[field]??'').trim(),limit=fields[field];values[field]=value;
  if(Array.from(value).length>limit.maxLength||Buffer.byteLength(value,'utf8')>limit.maxBytes){
   const maximum=limit.maxBytes<=limit.maxLength?`${limit.maxBytes} bytes (${limit.maxBytes} English characters)`:`${limit.maxLength} characters`;
   throw new RegistrationFieldError(field,`${definition.label} is too long. Maximum ${maximum}.${completing?' Return to registration, correct this field and request a new verification email.':''}`);
  }
 }
 return values;
}
