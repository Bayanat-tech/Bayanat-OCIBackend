import oracledb from "oracledb";
export const freightTabColumns={job:'FRT_JOB_TAB',packlist:'FRT_PACK_TAB',activities:'FRT_ACTIVITY_TAB',tracking:'FRT_TRACKER_TAB'} as const;
export type FreightTab=keyof typeof freightTabColumns;
export type FreightTabs=Record<FreightTab,boolean>;
export const defaultFreightTabs=():FreightTabs=>({job:true,packlist:true,activities:true,tracking:true});
export function freightMovementPath(jobType:string,mode:string){
 const transport=['A','AIR'].includes(mode.toUpperCase())?'air':['L','R','LAND','ROAD'].includes(mode.toUpperCase())?'road':'sea';
 const direction=jobType.toUpperCase()==='EXP'?'export':jobType.toUpperCase()==='IRE'?'import%reexport':'import';
 return `%/freight_${transport}/${direction}`;
}
export function isFreightMovementScreen(screen:any){return /freight_(?:air|sea|road)\/(?:import|export)/i.test(String(screen.URL_PATH||''));}
export async function readFreightTabs(c:oracledb.Connection,company:string,login:string,jobType?:string,mode?:string,aggregate:'any'|'all'='any'):Promise<FreightTabs>{
 const binds:any={comp:company,login};if(jobType&&mode)binds.path=freightMovementPath(jobType,mode);
 const query=await c.execute(`SELECT a.FRT_JOB_TAB,a.FRT_PACK_TAB,a.FRT_ACTIVITY_TAB,a.FRT_TRACKER_TAB FROM SEC_ROLE_FUNCTION_ACCESS_USER a
  WHERE a.COMPANY_CODE=:comp AND UPPER(TRIM(a.LOGINID))=UPPER(TRIM(:login)) AND EXISTS(SELECT 1 FROM SEC_MODULE_DATA m
  WHERE m.SERIAL_NO=a.SERIAL_NO_OR_ROLE_ID AND ${jobType&&mode?"LOWER(RTRIM(REPLACE(TRIM(m.URL_PATH),' ',''),'/')) LIKE :path":"REGEXP_LIKE(m.URL_PATH,'freight_(air|sea|road)/(import|export)','i')"})`,binds,{outFormat:oracledb.OUT_FORMAT_OBJECT});
 const rows=(query.rows||[]) as any[];const result=defaultFreightTabs();
 for(const [tab,column] of Object.entries(freightTabColumns))result[tab as FreightTab]=!rows.length|| ((jobType&&mode)||aggregate==='all' ? rows.every(row=>row[column]!=='N') : rows.some(row=>row[column]!=='N'));
 return result;
}

export async function freightScreenOperations(c:oracledb.Connection,company:string,login:string,jobType?:string,mode?:string){
 const binds:any={comp:company,login};if(jobType&&mode)binds.path=freightMovementPath(jobType,mode);
 const path=jobType&&mode?"LOWER(RTRIM(REPLACE(TRIM(m.URL_PATH),' ',''),'/')) LIKE :path":"REGEXP_LIKE(m.URL_PATH,'freight_(air|sea|road)/(import|export)','i')";
 const result=await c.execute<any>(`SELECT a.SSEARCH,a.SNEW,a.SSAVE,a.SMODIFY FROM SEC_ROLE_FUNCTION_ACCESS_USER a JOIN SEC_MODULE_DATA m ON m.SERIAL_NO=a.SERIAL_NO_OR_ROLE_ID WHERE a.COMPANY_CODE=:comp AND UPPER(TRIM(a.LOGINID))=UPPER(TRIM(:login)) AND ${path}
 UNION ALL SELECT a.SSEARCH,a.SNEW,a.SSAVE,a.SMODIFY FROM SEC_ROLE_APP_ACCESS a JOIN SEC_ROLE_FUNCTION_ACCESS_USER u ON u.SERIAL_NO_OR_ROLE_ID=a.ROLE_ID JOIN SEC_MODULE_DATA m ON m.SERIAL_NO=a.SERIAL_NO WHERE u.COMPANY_CODE=:comp AND (a.COMPANY_CODE=:comp OR a.COMPANY_CODE IS NULL) AND UPPER(TRIM(u.LOGINID))=UPPER(TRIM(:login)) AND ${path}`,binds,{outFormat:oracledb.OUT_FORMAT_OBJECT});
 const rows=result.rows||[];return {assigned:rows.length>0,read:rows.some(r=>r.SSEARCH==='Y'),write:rows.some(r=>r.SSAVE==='Y'&&(r.SNEW==='Y'||r.SMODIFY==='Y'))};
}
