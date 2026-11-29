// SMTP exceptions can include addresses, credentials and message content.
// Persist and return only diagnostic codes, never the raw exception/response.
export function registrationMailError(error:any):string {
 if(error?.message==='REGISTRATION_EMAIL_NOT_CONFIGURED')return 'Registration email delivery is not configured. Check the backend SMTP settings.';
 const code=String(error?.code||'');
 const known=['EAUTH','EENVELOPE','ECONNECTION','ETIMEDOUT','ESOCKET','EDNS','ETLS','EMESSAGE','ESTREAM'];
 if(!known.includes(code))return 'Registration email delivery failed. Check the backend delivery logs and SMTP configuration.';
 const response=Number(error?.responseCode),responseText=Number.isInteger(response)&&response>=100&&response<=599?`, SMTP ${response}`:'';
 const commands=['AUTH LOGIN','AUTH PLAIN','AUTH XOAUTH2','CONN','EHLO','STARTTLS','MAIL FROM','RCPT TO','DATA'];
 const command=commands.includes(String(error?.command))?`, ${error.command}`:'';
 const help=code==='EAUTH'?'Check SMTP authentication.':code==='EENVELOPE'?'Check the recipient mailbox and SMTP relay permissions.':code==='ETIMEDOUT'||code==='ECONNECTION'||code==='ESOCKET'||code==='EDNS'?'Check SMTP connectivity and timeouts.':'Check SMTP delivery settings.';
 return `Email delivery failed (${code}${responseText}${command}). ${help}`;
}
