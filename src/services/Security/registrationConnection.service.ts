import type {Request} from 'express';
import {isIP} from 'net';
import path from 'path';
import {open,Reader,CountryResponse} from 'maxmind';
import * as ipaddr from 'ipaddr.js';
const proxyaddr = require('proxy-addr') as { (req:Request,trust:(ip:string)=>boolean):string;compile:(entries:string[])=>((ip:string)=>boolean) };

export type RegistrationConnection={ip:string|null;source:'DIRECT'|'TRUSTED_PROXY'|'UNAVAILABLE';countryIso2:string|null;countryName:string|null;lookup:'FOUND'|'PRIVATE_IP'|'NOT_CONFIGURED'|'UNAVAILABLE'|'NOT_FOUND';at:string;provider?:'DB-IP'};
export type RegistrationSecurity={requested:RegistrationConnection;submitted?:RegistrationConnection;verificationEmails:number;lastVerificationEmailAt:string};
let trustConfig='',trust:((ip:string)=>boolean)|undefined;
function trustedProxies(){
 const config=process.env.REGISTRATION_TRUSTED_PROXIES?.trim()||'';
 if(config!==trustConfig||!trust){
  // Never infer trust from hop counts, Express global settings, or request headers.
  const entries=config.split(',').map(value=>value.trim()).filter(Boolean);
  if(entries.some(value=>['true','*','0.0.0.0/0','::/0'].includes(value)))throw new Error('Use explicit proxy addresses/CIDRs');
  trust=entries.length?proxyaddr.compile(entries):()=>false;
  trustConfig=config;
 }
 return trust;
}
export function registrationClientIp(req:Pick<Request,'headers'|'socket'>):{ip:string|null;source:RegistrationConnection['source']}{
 const peer=req.socket.remoteAddress;
 if(!peer||!isIP(peer))return {ip:null,source:'UNAVAILABLE'};
 try{
  const trusted=trustedProxies();
  const forwarded=trusted(peer)&&typeof req.headers['x-forwarded-for']==='string'&&req.headers['x-forwarded-for'].length<=2048;
  const candidate=forwarded?proxyaddr(req as Request,trusted):peer;
  if(!isIP(candidate))return {ip:ipaddr.process(peer).toString(),source:'DIRECT'};
  return {ip:ipaddr.process(candidate).toString(),source:forwarded?'TRUSTED_PROXY':'DIRECT'};
 }catch{return {ip:ipaddr.process(peer).toString(),source:'DIRECT'};}
}
let reader:Promise<Reader<CountryResponse>>|undefined,loadedPath='',retryAfter=0;
export async function registrationConnection(req:Pick<Request,'headers'|'socket'>):Promise<RegistrationConnection>{
 const client=registrationClientIp(req),base={...client,countryIso2:null,countryName:null,at:new Date().toISOString()} as const;
 if(!client.ip)return {...base,lookup:'UNAVAILABLE'};
 if(ipaddr.process(client.ip).range()!=='unicast')return {...base,lookup:'PRIVATE_IP'};
 const file=process.env.REGISTRATION_GEOIP_DB||path.resolve('geoip/registration-country.mmdb');
 try{
  if(loadedPath!==file){reader=undefined;retryAfter=0;loadedPath=file;}
  if(!reader&&Date.now()<retryAfter)return {...base,lookup:'UNAVAILABLE'};
  if(!reader)reader=open<CountryResponse>(file,{watchForUpdates:true,watchForUpdatesNonPersistent:true,watchForUpdatesErrorHook:()=>{reader=undefined;retryAfter=Date.now()+60000;}}).catch(error=>{reader=undefined;retryAfter=Date.now()+60000;throw error;});
  const result=(await reader).get(client.ip),country=result?.country;
  if(!country?.iso_code||! /^[A-Z]{2}$/.test(country.iso_code))return {...base,lookup:'NOT_FOUND'};
  return {...base,lookup:'FOUND',countryIso2:country.iso_code,countryName:country.names?.en||country.iso_code,provider:'DB-IP'};
 }catch{return {...base,lookup:'UNAVAILABLE'};}
}

// Explicit projection prevents legacy/malformed JSON from exposing arbitrary payload properties.
export function registrationSecurityView(value:any,selectedIso2?:string|null){
 const connection=(item:any):RegistrationConnection|null=>{
  if(!item||typeof item!=='object'||!Number.isFinite(Date.parse(item.at)))return null;
  const ip=typeof item.ip==='string'&&isIP(item.ip)?item.ip:null;
  return {ip,at:item.at,source:['DIRECT','TRUSTED_PROXY'].includes(item.source)?item.source:'UNAVAILABLE',
   countryIso2:typeof item.countryIso2==='string'&&/^[A-Z]{2}$/.test(item.countryIso2)?item.countryIso2:null,
   countryName:typeof item.countryName==='string'?item.countryName.slice(0,100):null,
   lookup:['FOUND','PRIVATE_IP','NOT_CONFIGURED','UNAVAILABLE','NOT_FOUND'].includes(item.lookup)?item.lookup:'UNAVAILABLE',...(item.provider==='DB-IP'?{provider:'DB-IP' as const}:{})};
 };
 const requested=connection(value?.requested),submitted=connection(value?.submitted);
 return {requested,submitted,verificationEmails:Math.max(0,Math.min(10000,Number(value?.verificationEmails)||0)),lastVerificationEmailAt:typeof value?.lastVerificationEmailAt==='string'&&Number.isFinite(Date.parse(value.lastVerificationEmailAt))?value.lastVerificationEmailAt:null,
  countryMismatch:!!selectedIso2&&[requested,submitted].some(item=>item?.lookup==='FOUND'&&!!item.countryIso2&&item.countryIso2!==selectedIso2),
  connectionCountryChanged:!!requested?.countryIso2&&!!submitted?.countryIso2&&requested.countryIso2!==submitted.countryIso2};
}
