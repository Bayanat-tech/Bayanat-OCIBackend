// Read-only Oracle deployment preflight. Does not execute migrations or write business data.
require('dotenv').config({quiet:true});
const db = require('oracledb');
async function main() {
  try { if(process.env.ORACLE_INSTANT_CLIENT_PATH) db.initOracleClient({libDir:process.env.ORACLE_INSTANT_CLIENT_PATH}); } catch(error) { if(!db.thin) throw error; }
  const connection = await db.getConnection({user:process.env.ORACLE_USER,password:process.env.ORACLE_PASSWORD,connectString:process.env.ORACLE_CONNECTION_STRING});
  connection.callTimeout=15000;
  try {
    const requested=process.argv[2];
    const configs=await connection.execute(`SELECT DISTINCT r.TENANT_ID,r.SCHEMA_NAME FROM TENANT_REGISTRY r
      WHERE r.IS_ACTIVE='Y' AND (:tenant IS NOT NULL AND r.TENANT_ID=:tenant OR :tenant IS NULL AND r.TENANT_ID IN
        (SELECT TENANT_ID FROM CUSTOMERS.USER_TENANT_MAPPING WHERE LOWER(TRIM(LOGINID)) IN ('2012020136','abdullah') AND IS_DEFAULT='Y'))`,{tenant:requested || null},{outFormat:db.OUT_FORMAT_OBJECT});
    if(!configs.rows.length) throw new Error('NO_TARGET_TENANT_FOUND');
    for(const config of configs.rows) {
      const schema=String(config.SCHEMA_NAME).toUpperCase();
      if(!/^[A-Z][A-Z0-9_$#]*$/.test(schema)) throw new Error('INVALID_SCHEMA');
      const columns=await connection.execute(`SELECT TABLE_NAME,COLUMN_NAME,CHAR_LENGTH FROM ALL_TAB_COLUMNS WHERE OWNER=:owner AND TABLE_NAME IN ('TRK_JOB_WORKFLOW','TRK_SHIPMENT','TRK_FLOW_STAGES','MS_DOCUMENTS','SEC_ROLE_FUNCTION_ACCESS_USER','TRK_ALERT_CC_CONFIGS','NOTIFICATION_EMAIL_INFO')`,{owner:schema},{outFormat:db.OUT_FORMAT_OBJECT});
      const has=(table,column)=>columns.rows.some(row=>row.TABLE_NAME===table && row.COLUMN_NAME===column);
      const missing=[...['FRT_JOB_TAB','FRT_PACK_TAB','FRT_ACTIVITY_TAB','FRT_TRACKER_TAB'].map(column=>['SEC_ROLE_FUNCTION_ACCESS_USER',column]),['TRK_JOB_WORKFLOW','FLOW_JSON'],['TRK_JOB_WORKFLOW','VERSION_ID'],['TRK_FLOW_STAGES','REQUIRED_FIELDS'],['TRK_FLOW_STAGES','DOC_MATCH_MODE'],['MS_DOCUMENTS','COMPANY_CODE'],['MS_DOCUMENTS','IS_ACTIVE'],['MS_DOCUMENTS','IS_STARTER'],['TRK_SHIPMENT','TOTAL_LEVELS'],['TRK_SHIPMENT','CURRENT_LEVEL'],['TRK_SHIPMENT','BAYAN_DATE']].filter(([table,column])=>!has(table,column)).map(([table,column])=>`${table}.${column}`);
      const constraints=await connection.execute(`SELECT CONSTRAINT_NAME,STATUS FROM ALL_CONSTRAINTS WHERE OWNER=:owner AND TABLE_NAME='TRK_SHIPMENT' AND CONSTRAINT_NAME='CHK_TRK_STAGE'`,{owner:schema},{outFormat:db.OUT_FORMAT_OBJECT});
      const procedures=await connection.execute(`SELECT STATUS FROM ALL_OBJECTS WHERE OWNER=:owner AND OBJECT_NAME='PROC_TRK_CHECK_COMPLETION' AND OBJECT_TYPE='PROCEDURE'`,{owner:schema},{outFormat:db.OUT_FORMAT_OBJECT});
      const source=await connection.execute(`SELECT TEXT FROM ALL_SOURCE WHERE OWNER=:owner AND NAME='PROC_TRK_CHECK_COMPLETION' AND TYPE='PROCEDURE' ORDER BY LINE`,{owner:schema},{outFormat:db.OUT_FORMAT_OBJECT});
      const body=source.rows.map(row=>row.TEXT).join('');
      const result={tenant:config.TENANT_ID,schema,missingColumns:missing,fixedStageConstraint:constraints.rows.some(row=>row.STATUS==='ENABLED'),completionProcedureValid:procedures.rows[0]?.STATUS==='VALID',legacyCompletionLimit:/LAST_LEVEL|NORMAL_IMPORT/.test(body),procedureSourceVisible:!!body};
      const outputs=(await connection.execute(`SELECT OBJECT_NAME,DATA_TYPE FROM ALL_ARGUMENTS WHERE OWNER=:owner AND OBJECT_NAME IN ('PROC_TRK_CHECK_COMPLETION','PROC_TRK_TASK_UPDATE') AND ARGUMENT_NAME='P_IS_COMPLETED' AND IN_OUT='OUT'`,{owner:schema},{outFormat:db.OUT_FORMAT_OBJECT})).rows;
      result.completionOutputsExact=outputs.length===2&&outputs.every(row=>row.DATA_TYPE==='VARCHAR2');
      const widths=(await connection.execute(`SELECT TABLE_NAME,CHAR_LENGTH FROM ALL_TAB_COLUMNS WHERE OWNER=:owner AND TABLE_NAME IN ('MS_DEPARTMENT','MS_TRANSPORTER') AND COLUMN_NAME='USER_ID'`,{owner:schema},{outFormat:db.OUT_FORMAT_OBJECT})).rows;
      result.registrationAuditWidthReady=widths.length===2&&widths.every(row=>Number(row.CHAR_LENGTH)>=50);
      const documentKey=(await connection.execute(`SELECT cc.COLUMN_NAME FROM ALL_CONSTRAINTS c JOIN ALL_CONS_COLUMNS cc ON cc.OWNER=c.OWNER AND cc.CONSTRAINT_NAME=c.CONSTRAINT_NAME WHERE c.OWNER=:owner AND c.TABLE_NAME='MS_DOCUMENTS' AND c.CONSTRAINT_TYPE='P'`,{owner:schema},{outFormat:db.OUT_FORMAT_OBJECT})).rows;
      result.companyDocumentKeyReady=documentKey.length===2&&['COMPANY_CODE','DOC_NR'].every(name=>documentKey.some(row=>row.COLUMN_NAME===name));
      const documentProcedures=(await connection.execute(`SELECT OBJECT_NAME,STATUS FROM ALL_OBJECTS WHERE OWNER=:owner AND OBJECT_TYPE='PROCEDURE' AND OBJECT_NAME IN('PROC_FRT_JOB_DOC_LIST','PROC_FRT_JOB_DOC_INIT')`,{owner:schema},{outFormat:db.OUT_FORMAT_OBJECT})).rows;
      result.documentProceduresReady=documentProcedures.length===2&&documentProcedures.every(row=>row.STATUS==='VALID');
      const numbering=(await connection.execute(`SELECT OBJECT_NAME,STATUS FROM DBA_OBJECTS WHERE OWNER=:owner AND ((OBJECT_TYPE='TRIGGER' AND OBJECT_NAME='TRG_FREIGHT_DOCUMENT_NR') OR (OBJECT_TYPE='SEQUENCE' AND OBJECT_NAME='SEQ_FREIGHT_DOCUMENT_NR'))`,{owner:schema},{outFormat:db.OUT_FORMAT_OBJECT})).rows;
      const numberingTrigger=(await connection.execute(`SELECT STATUS FROM ALL_TRIGGERS WHERE OWNER=:owner AND TRIGGER_NAME='TRG_FREIGHT_DOCUMENT_NR'`,{owner:schema},{outFormat:db.OUT_FORMAT_OBJECT})).rows;
      result.automaticDocumentNumbersReady=numbering.length===2&&numbering.every(row=>row.STATUS==='VALID')&&numberingTrigger[0]?.STATUS==='ENABLED';
      result.mailSettingsReady=columns.rows.some(row=>row.TABLE_NAME==='TRK_ALERT_CC_CONFIGS'&&row.COLUMN_NAME==='TEAM_CODE'&&Number(row.CHAR_LENGTH)>=50)&&columns.rows.some(row=>row.TABLE_NAME==='TRK_ALERT_CC_CONFIGS'&&row.COLUMN_NAME==='CC_EMAIL'&&Number(row.CHAR_LENGTH)>=254)&&has('NOTIFICATION_EMAIL_INFO','SERIAL_NO');
      result.ready=result.mailSettingsReady&&result.automaticDocumentNumbersReady&&result.companyDocumentKeyReady&&result.documentProceduresReady&&missing.length===0&&!result.fixedStageConstraint&&result.completionProcedureValid&&!result.legacyCompletionLimit&&result.procedureSourceVisible&&result.completionOutputsExact&&result.registrationAuditWidthReady;
      console.log(JSON.stringify(result));
      if(!result.ready)process.exitCode=2;
    }
  } finally { await connection.close(); }
}
main().catch(error=>{console.error(JSON.stringify({preflightFailed:error.code || error.message || error.name}));process.exitCode=1;});
