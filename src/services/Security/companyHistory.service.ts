import oracledb from 'oracledb';
import {PlatformAdminService as Platform,PlatformError} from './platformAdmin.service';
const options={outFormat:oracledb.OUT_FORMAT_OBJECT};
const secret=/(PASS|PWD|SECRET|TOKEN|CREDENTIAL|PRIVATE_KEY)/i;
const read=async(c:oracledb.Connection,sql:string,b:any={},extra:any={})=>(await c.execute<any>(sql,b,{...options,...extra})).rows||[];
export class CompanyHistoryService {
 static async authorize(actor:string,tenant:string) {
  const access=await Platform.assertTenant(actor,tenant),login=actor.trim().toLowerCase();
  if(tenant==='root'||!((login==='prodadmin'&&access.scope==='ALL')||(login==='qaadmin'&&access.scope==='SCOPED'&&tenant==='WMSTST_TENANT')))throw new PlatformError('Company history is restricted to PRODADMIN and QAADMIN in their allowed tenants',403);
 }
 static async ready(c:oracledb.Connection) {
  if(!(await read(c,"SELECT 1 FROM ALL_TABLES WHERE OWNER='CUSTOMERS' AND TABLE_NAME='SEC_COMPANY_HISTORY'")).length)throw new PlatformError('Install company history storage before permanently deleting companies',503);
 }
 // Called after the deletion plan has been verified and tables have been locked.
 // The insert participates in the deletion transaction; it must never commit here.
 static async capture(c:oracledb.Connection,owner:string,tenant:string,company:string,actor:string,operationId:string,deletedRows:number) {
  await this.ready(c);
  if(!/^[A-Z][A-Z0-9_$#]*$/.test(owner))throw new PlatformError('Invalid company history scope');
  const columns=(await Platform.columns(c,owner,'MS_COMPANY')).filter(col=>!secret.test(col.COLUMN_NAME));
  const fetchInfo:any={};for(const column of columns){if(column.DATA_TYPE==='CLOB'||column.DATA_TYPE==='NCLOB')fetchInfo[column.COLUMN_NAME]={type:oracledb.STRING};if(column.DATA_TYPE==='BLOB')fetchInfo[column.COLUMN_NAME]={type:oracledb.BUFFER};}
  const rows=await read(c,`SELECT ${columns.map(col=>'"'+col.COLUMN_NAME+'"').join(',')} FROM "${owner}".MS_COMPANY WHERE TRIM(COMPANY_CODE)=:company`,{company},{fetchInfo});
  if(rows.length!==1)throw new PlatformError('Company master changed before archiving; nothing was deleted',409);
  const snapshot=Object.fromEntries(Object.entries(rows[0]).map(([name,value])=>[name,Buffer.isBuffer(value)?{encoding:'base64',data:value.toString('base64')}:value]));
  const installed=await read(c,"SELECT 1 FROM ALL_TABLES WHERE OWNER='CUSTOMERS' AND TABLE_NAME='SEC_REG_COMPANY_CODE'");
  const publicCode=installed.length?(await read(c,'SELECT PUBLIC_CODE FROM CUSTOMERS.SEC_REG_COMPANY_CODE WHERE TENANT_ID=:tenant AND COMPANY_CODE=:company',{tenant,company}))[0]?.PUBLIC_CODE:null;
  await c.execute(`INSERT INTO CUSTOMERS.SEC_COMPANY_HISTORY(TENANT_ID,COMPANY_CODE,PUBLIC_CODE,COMPANY_NAME,DELETED_BY,DELETED_ROWS,OPERATION_ID,SNAPSHOT_JSON)
   VALUES(:tenant,:company,:publicCode,:name,:actor,:deletedRows,:operationId,:snapshot)`,{tenant,company,publicCode:publicCode||null,name:String(rows[0].COMPANY_NAME||company).slice(0,240),actor,deletedRows,operationId,snapshot:JSON.stringify(snapshot)});
 }
 static async list(actor:string,tenant:string,input:any={}) {
  await this.authorize(actor,tenant);
  const page=Math.max(1,Math.min(100000,Number.isFinite(Number(input.page))?Math.floor(Number(input.page))||1:1)),search=String(input.search||'').trim().slice(0,100);
  return Platform.root(async c=>{await this.ready(c);const binds:any={tenant},where='TENANT_ID=:tenant'+(search?' AND (UPPER(COMPANY_CODE) LIKE :search OR UPPER(PUBLIC_CODE) LIKE :search OR UPPER(COMPANY_NAME) LIKE :search OR UPPER(DELETED_BY) LIKE :search)':'');if(search)binds.search='%'+search.toUpperCase()+'%';
   const count=Number((await read(c,`SELECT COUNT(*) CNT FROM CUSTOMERS.SEC_COMPANY_HISTORY WHERE ${where}`,binds))[0].CNT);
   const rows=await read(c,`SELECT HISTORY_ID,TENANT_ID,COMPANY_CODE,PUBLIC_CODE,COMPANY_NAME,DELETED_BY,TO_CHAR(DELETED_AT,'YYYY-MM-DD HH24:MI:SS') DELETED_AT,DELETED_ROWS FROM CUSTOMERS.SEC_COMPANY_HISTORY WHERE ${where} ORDER BY DELETED_AT DESC,HISTORY_ID DESC OFFSET :offset ROWS FETCH NEXT 20 ROWS ONLY`,{...binds,offset:(page-1)*20});return {rows,count,page};
  });
 }
 static async detail(actor:string,tenant:string,id:number) {
  await this.authorize(actor,tenant);if(!Number.isSafeInteger(id)||id<1)throw new PlatformError('Choose a company history record');
  return Platform.root(async c=>{await this.ready(c);const [row]=await read(c,"SELECT HISTORY_ID,TENANT_ID,COMPANY_CODE,PUBLIC_CODE,COMPANY_NAME,DELETED_BY,TO_CHAR(DELETED_AT,'YYYY-MM-DD HH24:MI:SS') DELETED_AT,DELETED_ROWS,SNAPSHOT_JSON FROM CUSTOMERS.SEC_COMPANY_HISTORY WHERE TENANT_ID=:tenant AND HISTORY_ID=:id",{tenant,id},{fetchInfo:{SNAPSHOT_JSON:{type:oracledb.STRING}}});if(!row)throw new PlatformError('Company history record not found',404);const {SNAPSHOT_JSON,...metadata}=row;return {...metadata,fields:Object.fromEntries(Object.entries(JSON.parse(SNAPSHOT_JSON)).filter(([name])=>!secret.test(name)))};});
 }
}
