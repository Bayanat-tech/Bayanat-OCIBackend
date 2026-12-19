import oracledb from 'oracledb';
const fit=(value:string,bytes:number)=>{let text=value;while(Buffer.byteLength(text,'utf8')>bytes)text=Array.from(text).slice(0,-1).join('');return text;};
export async function queueFreightEmail(c:oracledb.Connection,input:{company:string;to:string;cc?:string|null;subject:string;body:string;sent?:boolean}){
 if(Buffer.byteLength(input.to,'utf8')>1000||Buffer.byteLength(input.cc||'','utf8')>1000)throw Error('Notification recipients exceed the email queue limit');
 // Compatible with legacy producers: table lock makes MAX(serial)+1 allocation atomic.
 await c.execute('LOCK TABLE NOTIFICATION_EMAIL_INFO IN EXCLUSIVE MODE WAIT 5');
 const serial=await c.execute<any>('SELECT NVL(MAX(SERIAL_NO),0)+1 ID FROM NOTIFICATION_EMAIL_INFO',{},{outFormat:oracledb.OUT_FORMAT_OBJECT});
 const id=serial.rows?.[0]?.ID;if(!id)throw Error('Could not allocate a notification serial number');
 const text=input.body.replace(/<br\s*\/?\s*>|<\/(?:p|div|li|tr|h[1-6])>/gi,'\n').replace(/<[^>]*>/g,' ').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/[ \t]+/g,' ').trim();
 await c.execute(`INSERT INTO NOTIFICATION_EMAIL_INFO(SERIAL_NO,COMPANY_CODE,TXN_NO,EMAIL_TO,EMAIL_CC,MAIL_BODY,SUBJECT,EMAIL_SENT)
 VALUES(:serial,:company,:txn,:recipient,:cc,:body,:subject,:sent)`,{serial:id,company:input.company,txn:`FRT${id}`,recipient:input.to,cc:input.cc||null,body:fit(text,4000),subject:fit(input.subject,400),sent:input.sent?'Y':'N'});
}
