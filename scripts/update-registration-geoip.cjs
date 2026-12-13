// Downloads country ranges, never applicant IP addresses. Run monthly and mount
// the resulting directory read-only into the backend container.
const fs=require('node:fs/promises');
const path=require('node:path');
const {gunzipSync}=require('node:zlib');
const {Reader}=require('maxmind');
async function main(){
 const target=path.resolve(process.env.REGISTRATION_GEOIP_DB||'geoip/registration-country.mmdb');
 const month=new Date().toISOString().slice(0,7);
 const url=`https://download.db-ip.com/free/dbip-country-lite-${month}.mmdb.gz`;
 const response=await fetch(url,{signal:AbortSignal.timeout(60000)});
 if(!response.ok)throw new Error(`Country database download returned HTTP ${response.status}`);
 const compressed=Buffer.from(await response.arrayBuffer());
 if(compressed.length>30*1024*1024)throw new Error('Country database exceeds expected size');
 const data=gunzipSync(compressed,{maxOutputLength:80*1024*1024});
 const database=new Reader(data);
 if(!database.get('8.8.8.8')?.country?.iso_code)throw new Error('Downloaded file is not a country database');
 await fs.mkdir(path.dirname(target),{recursive:true});
 const temp=target+'.tmp';await fs.writeFile(temp,data);await fs.rename(temp,target);
 await fs.writeFile(path.join(path.dirname(target),'ATTRIBUTION.txt'),`IP Geolocation by DB-IP (https://db-ip.com)\nDB-IP Country Lite ${month}; CC BY 4.0 https://creativecommons.org/licenses/by/4.0/\nDownloaded from ${url}\n`);
 console.log(`Country database installed at ${target}. No applicant data was sent to DB-IP.`);
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
