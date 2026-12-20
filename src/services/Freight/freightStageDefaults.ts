import oracledb from "oracledb";

export const DEFAULT_STAGE_TEMPLATES = [
  {
    stage_code: "FFD_REVIEW",
    title: "FFD Review",
    subtitle: "B/L & ETA Verification",
    icon: "FileText",
    form_template: "FFD_REVIEW",
    sla_hours: 24,
  },
  {
    stage_code: "PRO_PERMITS",
    title: "PRO Permits",
    subtitle: "Ministry Inspection & Permits",
    icon: "ShieldCheck",
    form_template: "PRO_PERMITS",
    sla_hours: 48,
  },
  {
    stage_code: "CUSTOMS_BAYAN",
    title: "Customs Bayan",
    subtitle: "Bayan Declaration & Duty",
    icon: "Landmark",
    form_template: "CUSTOMS_BAYAN",
    sla_hours: 24,
  },
  {
    stage_code: "SHIPPING_LINE_DO",
    title: "Delivery Order (DO)",
    subtitle: "Shipping Line DO & Validity",
    icon: "Ship",
    form_template: "SHIPPING_LINE_DO",
    sla_hours: 24,
  },
  {
    stage_code: "CCRO",
    title: "CCRO / Port Police",
    subtitle: "Customs & Port Police Clearance",
    icon: "Lock",
    form_template: "CCRO",
    sla_hours: 24,
  },
  {
    stage_code: "TRANSPORT",
    title: "Transport Dispatch",
    subtitle: "Fleet & Truck Allocation",
    icon: "Truck",
    form_template: "TRANSPORT",
    sla_hours: 24,
  },
  {
    stage_code: "DC_OFFLOAD",
    title: "DC Offloading",
    subtitle: "Warehouse Gate & Offloading",
    icon: "Warehouse",
    form_template: "DC_OFFLOAD",
    sla_hours: 24,
  },
];

/** One statement keeps first-time stage setup atomic, including registration's surrounding transaction. */
export async function ensureStandardFreightStages(connection:oracledb.Connection,company:string,options:{schema?:string;onlyWhenEmpty?:boolean;codes?:string[];autoCommit?:boolean}={}){
 if(options.schema && !/^[A-Z][A-Z0-9_$#]*$/.test(options.schema))throw new Error('Invalid tenant schema');
 const table=(options.schema?options.schema+'.':'')+'TRK_STAGE_MASTER';
 const templates=options.codes?DEFAULT_STAGE_TEMPLATES.filter(stage=>options.codes!.includes(stage.stage_code)):DEFAULT_STAGE_TEMPLATES;
 if(!templates.length)return;
 const binds:Record<string,any>={company};
 const sources=templates.map((stage,index)=>{
  const values={code:stage.stage_code,title:stage.title,subtitle:stage.subtitle,icon:stage.icon,template:stage.form_template,sla:stage.sla_hours};
  for(const [key,value] of Object.entries(values))binds[key+index]=value;
  return `SELECT :code${index} STAGE_CODE,:title${index} TITLE,:subtitle${index} SUBTITLE,:icon${index} ICON,:template${index} FORM_TEMPLATE,:sla${index} SLA_HOURS FROM DUAL`;
 });
 const sql=`MERGE INTO ${table} dst USING(SELECT :company COMPANY_CODE,seeds.* FROM (${sources.join(' UNION ALL ')}) seeds
 ${options.onlyWhenEmpty?`WHERE NOT EXISTS(SELECT 1 FROM ${table} existing WHERE UPPER(TRIM(existing.COMPANY_CODE))=UPPER(TRIM(:company)))`:''}) src
 ON(UPPER(TRIM(dst.COMPANY_CODE))=UPPER(TRIM(src.COMPANY_CODE)) AND UPPER(TRIM(dst.STAGE_CODE))=UPPER(TRIM(src.STAGE_CODE)))
 WHEN NOT MATCHED THEN INSERT(COMPANY_CODE,STAGE_CODE,TITLE,SUBTITLE,ICON,FORM_TEMPLATE,SLA_HOURS,IS_ACTIVE,UPDATED_BY,UPDATED_DT)
 VALUES(src.COMPANY_CODE,src.STAGE_CODE,src.TITLE,src.SUBTITLE,src.ICON,src.FORM_TEMPLATE,src.SLA_HOURS,'Y','SYSTEM',SYSDATE)`;
 try{await connection.execute(sql,binds,{autoCommit:options.autoCommit??false});}
 catch(error:any){
  if(error.errorNum!==1)throw error;
  // A competing initializer can win the same unique keys. Never overwrite its rows.
  const existing=await connection.execute(`SELECT STAGE_CODE FROM ${table} WHERE COMPANY_CODE=:company`,{company});
  if(options.onlyWhenEmpty){if(!existing.rows?.length)throw error;}
  else await connection.execute(sql,binds,{autoCommit:options.autoCommit??false});
 }
}
