// Explicit deployment command: --tenant=<id> --apply. Default mode only previews.
// Never prints credentials. Oracle DDL commits; rollback requires the saved DDL and application release.
require('dotenv').config({quiet:true});
const db=require('oracledb');
const fs=require('node:fs');
const path=require('node:path');
async function main() {
  const args=process.argv.slice(2);
  const tenant=args.find(arg=>arg.startsWith('--tenant='))?.slice(9);
  const apply=args.includes('--apply');
  if(!tenant)throw new Error('Specify --tenant=<tenant-id>. Without --apply, this command only previews.');
  try {if(process.env.ORACLE_INSTANT_CLIENT_PATH)db.initOracleClient({libDir:process.env.ORACLE_INSTANT_CLIENT_PATH});}catch(error){if(!db.thin)throw error;}
  let root,connection;
  try {
    root=await db.getConnection({user:process.env.ORACLE_USER,password:process.env.ORACLE_PASSWORD,connectString:process.env.ORACLE_CONNECTION_STRING});root.callTimeout=15000;
    const config=(await root.execute(`SELECT TENANT_ID,SCHEMA_NAME,DB_USER,DB_PASSWORD,DB_HOST,DB_PORT,DB_SERVICE,CONNECTION_TYPE FROM TENANT_REGISTRY WHERE TENANT_ID=:tenant AND IS_ACTIVE='Y'`,{tenant},{outFormat:db.OUT_FORMAT_OBJECT})).rows?.[0];
    if(!config)throw new Error('Tenant is missing or inactive.');
    const schema=String(config.SCHEMA_NAME || config.DB_USER).trim().toUpperCase();
    if(!/^[A-Z][A-Z0-9_$#]*$/.test(schema))throw new Error('Invalid tenant schema.');
    const migrationArg=args.find(arg=>arg.startsWith('--migration='))?.slice(12)||'freight';
    if(!['freight','registration'].includes(migrationArg))throw new Error('Choose --migration=freight or --migration=registration');
    const sqlPath=path.join(__dirname,'../src/database/sql',migrationArg==='registration'?'05_REGISTRATION_MASTER_AUDIT_WIDTH.sql':'04_DYNAMIC_FREIGHT_WORKFLOW.sql');
    const blocks=fs.readFileSync(sqlPath,'utf8').replace(/^\uFEFF/,'').split(/^\s*\/\s*$/m).map(block=>block.trim()).filter(block=>block&&!/^\s*(--[^\n]*\n?)*\s*$/.test(block));
    console.log(JSON.stringify({tenant,schema,mode:apply?'APPLY':'PREVIEW',statementCount:blocks.length,migration:path.basename(sqlPath)}));
    if(!apply)return;
    const connectString=config.DB_HOST&&config.DB_SERVICE?`${config.DB_HOST}:${config.DB_PORT||1521}/${config.DB_SERVICE}`:process.env.ORACLE_CONNECTION_STRING;
    connection=await db.getConnection({user:config.DB_USER,password:config.DB_PASSWORD,connectString});connection.callTimeout=30000;
    await connection.execute(`ALTER SESSION SET CURRENT_SCHEMA="${schema}"`);
    const stamp=new Date().toISOString().replace(/[:.]/g,'-');
    const backupDir=path.resolve(__dirname,'../artifacts/freight-migration',`${tenant}-${stamp}`);
    fs.mkdirSync(backupDir,{recursive:true});
    const objectResult=await connection.execute(`SELECT OBJECT_NAME,OBJECT_TYPE,STATUS FROM ALL_OBJECTS WHERE OWNER=:owner AND OBJECT_NAME IN ('TRK_STAGE_MASTER','TRK_FLOW_STAGES','TRK_JOB_WORKFLOW','TRK_SHIPMENT','TRK_STAGE_DOC_CONFIG','PROC_TRK_CHECK_COMPLETION','PROC_TRK_TASK_UPDATE','MS_DEPARTMENT','MS_TRANSPORTER','PROC_INITIALIZE_COMPANY_GM_CORE','PROC_INITIALIZE_COMPANY_GENERAL_MASTERS','PROC_INITIALIZE_COMPANY_HR_SETUP','PROC_MS_HR_SEC_PAYCOMP_AC_SETUP','TRG_MS_COMPANY_SETUP_CT') AND OBJECT_TYPE IN ('TABLE','PROCEDURE','TRIGGER')`,{owner:schema},{outFormat:db.OUT_FORMAT_OBJECT});
    fs.writeFileSync(path.join(backupDir,'objects-before.json'),JSON.stringify(objectResult.rows,null,2));
    for(const object of objectResult.rows) {
      const ddl=await connection.execute(`SELECT DBMS_METADATA.GET_DDL(:type,:name,:owner) DDL FROM DUAL`,{type:object.OBJECT_TYPE,name:object.OBJECT_NAME,owner:schema},{outFormat:db.OUT_FORMAT_OBJECT,fetchInfo:{DDL:{type:db.STRING}}});
      fs.writeFileSync(path.join(backupDir,`${object.OBJECT_NAME}.sql`),ddl.rows[0].DDL);
    }
    // Stop before making changes if any backup could not be read.
    console.log(JSON.stringify({backupDir}));
    for(let index=0;index<blocks.length;index++) {
      await connection.execute(blocks[index]);
      console.log(JSON.stringify({appliedStatement:index+1}));
    }
    const errors=(await connection.execute(`SELECT LINE,POSITION,TEXT FROM ALL_ERRORS WHERE OWNER=:owner AND NAME='PROC_TRK_CHECK_COMPLETION' ORDER BY SEQUENCE`,{owner:schema},{outFormat:db.OUT_FORMAT_OBJECT})).rows;
    if(errors.length)throw new Error(`Completion procedure did not compile: ${JSON.stringify(errors)}`);
    console.log(JSON.stringify({tenant,schema,migrationApplied:true,backupDir}));
  } finally {if(connection)await connection.close();if(root)await root.close();}
}
main().catch(error=>{console.error(JSON.stringify({migrationFailed:error.code||error.message||error.name}));process.exitCode=1;});
