const fs=require('fs'),path=require('path');
const file='src/localization/main.json',directory=process.argv[2]||'artifacts/localization',data=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const tokens=s=>[...s.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g)].map(m=>m[1]).sort().join(',');
const glossary=JSON.parse(fs.readFileSync('scripts/localization/draft-terminology.json','utf8').replace(/^\uFEFF/,''));
const cache={};for(const name of fs.readdirSync(directory).filter(name=>/^arabic-draft-cache(?:-\d+)?\.json$/.test(name))){try{Object.assign(cache,JSON.parse(fs.readFileSync(path.join(directory,name),'utf8')));}catch{/* A generator may be checkpointing; retry on the next run. */}}
let applied=0,identifiers=0;const pending=[];
for(const entry of data.entries){
 if(entry.ar&&!/^[?\s.,:;!]+$/.test(entry.ar))continue;
 let translated=cache[entry.en.trim()];if(!translated){pending.push(entry.key);continue;}
 for(const rule of glossary){if(!entry.en.toLowerCase().includes(rule.english)||rule.modules&&!rule.modules.includes(entry.module))continue;for(const [before,after]of Object.entries(rule.replacements))translated=translated.split(before).join(after);}
 if(!translated.trim()||translated.length>1000||Buffer.byteLength(translated)>4000||tokens(entry.en)!==tokens(translated)||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/.test(translated)){pending.push(entry.key);continue;}
 const literal=translated===entry.en.trim();if(literal)identifiers++;
 const leading=entry.en.match(/^\s*/)?.[0]||'',trailing=entry.en.match(/\s*$/)?.[0]||'';
 entry.ar=leading+translated.trim()+trailing;entry.reviewed=false;entry.draftSource=literal?'preserved-identifier':'local-opus-mt-en-ar-q8';applied++;
}
const temporary=file+'.'+process.pid+'.tmp';fs.writeFileSync(temporary,JSON.stringify(data,null,2)+'\n');fs.renameSync(temporary,file);
if(fs.existsSync('src/localization/coverage.json')){const report=JSON.parse(fs.readFileSync('src/localization/coverage.json','utf8'));report.arabicPresent=data.entries.filter(e=>e.ar).length;report.arabicPending=data.entries.filter(e=>!e.ar).length;report.arabicReviewed=data.entries.filter(e=>e.reviewed).length;report.machineDrafts=data.entries.filter(e=>e.draftSource==='local-opus-mt-en-ar-q8').length;report.preservedIdentifiers=data.entries.filter(e=>e.draftSource==='preserved-identifier').length;fs.writeFileSync('src/localization/coverage.json',JSON.stringify(report,null,2)+'\n');}
console.log(JSON.stringify({applied,preservedIdentifiers:identifiers,pending:pending.length,catalogueKeys:data.entries.length},null,2));
