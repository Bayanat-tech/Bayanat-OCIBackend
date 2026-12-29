const fs=require('fs');
const data=JSON.parse(fs.readFileSync('src/localization/main.json','utf8').replace(/^\uFEFF/,''));
const tokens=s=>[...s.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g)].map(x=>x[1]).sort().join(',');
const quote=s=>"'"+s.replace(/'/g,"''")+"'",seen=new Set();
let sql=`-- Run after 14_CENTRAL_LOCALIZATION.sql as CUSTOMERS. UTF-8 input required.
-- Insert-only seeds preserve all administrator translations. No tenant business tables change.
SET DEFINE OFF
SET SERVEROUTPUT ON
SET SQLBLANKLINES ON
WHENEVER SQLERROR EXIT SQL.SQLCODE ROLLBACK
DECLARE
 PROCEDURE add_column(name VARCHAR2,definition VARCHAR2) IS n NUMBER; BEGIN
 SELECT COUNT(*) INTO n FROM ALL_TAB_COLUMNS WHERE OWNER='CUSTOMERS' AND TABLE_NAME='SEC_I18N_TEXT' AND COLUMN_NAME=name;
 IF n=0 THEN EXECUTE IMMEDIATE 'ALTER TABLE CUSTOMERS.SEC_I18N_TEXT ADD ('||definition||')'; END IF; END;
BEGIN
 add_column('REVIEW_STATUS','REVIEW_STATUS VARCHAR2(10 CHAR) DEFAULT ''DRAFT'' NOT NULL');
 add_column('REVIEWED_BY','REVIEWED_BY VARCHAR2(50 CHAR)');
 add_column('REVIEWED_AT','REVIEWED_AT TIMESTAMP');
 BEGIN EXECUTE IMMEDIATE 'ALTER TABLE CUSTOMERS.SEC_I18N_TEXT ADD CONSTRAINT SEC_I18N_TEXT_REVIEW_CK CHECK(REVIEW_STATUS IN(''DRAFT'',''REVIEWED''))'; EXCEPTION WHEN OTHERS THEN IF SQLCODE<>-2264 THEN RAISE; END IF; END;
 BEGIN EXECUTE IMMEDIATE 'CREATE TABLE CUSTOMERS.SEC_I18N_SOURCE(KEY_CODE VARCHAR2(160 CHAR) NOT NULL,SOURCE_FILE VARCHAR2(260 CHAR) NOT NULL,SOURCE_LINE NUMBER NOT NULL,SOURCE_KIND VARCHAR2(30 CHAR) NOT NULL,CONSTRAINT SEC_I18N_SOURCE_PK PRIMARY KEY(KEY_CODE,SOURCE_FILE,SOURCE_LINE,SOURCE_KIND),CONSTRAINT SEC_I18N_SOURCE_KEY_FK FOREIGN KEY(KEY_CODE) REFERENCES CUSTOMERS.SEC_I18N_KEYS(KEY_CODE))'; EXCEPTION WHEN OTHERS THEN IF SQLCODE<>-955 THEN RAISE; END IF; END;
END;
/
`;
for(const e of data.entries){if(seen.has(e.key)||!/^(?:ui|api)\.[a-z0-9_]+\.[a-f0-9]{20}$/.test(e.key)||!e.en||e.en.length>1000||Buffer.byteLength(e.en)>4000)throw Error('Invalid catalogue entry '+e.key);seen.add(e.key);
 sql+=`MERGE INTO CUSTOMERS.SEC_I18N_KEYS t USING(SELECT ${quote(e.key)} KEY_CODE FROM DUAL)s ON(t.KEY_CODE=s.KEY_CODE) WHEN NOT MATCHED THEN INSERT(KEY_CODE,MODULE_CODE,DEFAULT_EN)VALUES(${quote(e.key)},${quote(e.module)},${quote(e.en)});\n`;
 for(const [lang,text]of [['en',e.en],['ar',e.ar]]){if(!text)continue;if(typeof text!=='string'||text.length>1000||Buffer.byteLength(text)>4000||tokens(e.en)!==tokens(text))throw Error('Invalid translation or placeholders: '+e.key);sql+=`MERGE INTO CUSTOMERS.SEC_I18N_TEXT t USING(SELECT ${quote(e.key)} KEY_CODE,${quote(lang)} LANG_CODE FROM DUAL)s ON(t.TENANT_ID='*' AND t.COMPANY_CODE='*' AND t.LANG_CODE=s.LANG_CODE AND t.KEY_CODE=s.KEY_CODE) WHEN NOT MATCHED THEN INSERT(TENANT_ID,COMPANY_CODE,LANG_CODE,KEY_CODE,TEXT_VALUE,UPDATED_BY,REVIEW_STATUS)VALUES('*','*',${quote(lang)},${quote(e.key)},${quote(text)},'I18N_CATALOGUE','DRAFT');\n`;}
 for(const l of e.locations)sql+=`MERGE INTO CUSTOMERS.SEC_I18N_SOURCE t USING(SELECT ${quote(e.key)} KEY_CODE,${quote(l.file)} SOURCE_FILE,${l.line} SOURCE_LINE,${quote(l.kind)} SOURCE_KIND FROM DUAL)s ON(t.KEY_CODE=s.KEY_CODE AND t.SOURCE_FILE=s.SOURCE_FILE AND t.SOURCE_LINE=s.SOURCE_LINE AND t.SOURCE_KIND=s.SOURCE_KIND) WHEN NOT MATCHED THEN INSERT(KEY_CODE,SOURCE_FILE,SOURCE_LINE,SOURCE_KIND)VALUES(s.KEY_CODE,s.SOURCE_FILE,s.SOURCE_LINE,s.SOURCE_KIND);\n`;
}
sql+='UPDATE CUSTOMERS.SEC_I18N_VERSION SET VERSION_NO=VERSION_NO+1 WHERE VERSION_ID=1;\nCOMMIT;\n';fs.writeFileSync('src/database/sql/15_CENTRAL_ALL_MODULE_CATALOGUE.sql',sql);console.log('Generated '+seen.size+' unique keys and source locations.');
