"use strict";
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const MINUTE = 60_000, DAY = 1440 * MINUTE, JST = 9 * 60 * MINUTE;
const ARCHIVE = "hibi-journal.enc.json";
function minute(value) {
  if (typeof value !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) throw Error("Invalid quiet time");
  const [h,m] = value.split(":").map(Number);
  return h*60+m;
}
function isQuiet(now, start, end) {
  const m = Math.floor((((now+JST)%DAY)+DAY)%DAY/MINUTE);
  return start < end ? m >= start && m < end : m >= start || m < end;
}
function awakeMinutes(from, to, start, end) {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return 0;
  // Full local days contribute a constant amount; inspect only boundary days.
  const a=from+JST, b=to+JST;
  const first=Math.floor(a/DAY), last=Math.floor(b/DAY);
  const quiet = start < end ? [[start,end]] : [[0,end],[start,1440]];
  const count = (day, lo, hi) => {
    const left=Math.max(lo,day*DAY), right=Math.min(hi,(day+1)*DAY);
    let duration=Math.max(0,right-left);
    for (const [s,e] of quiet) duration-=Math.max(0,Math.min(right,day*DAY+e*MINUTE)-Math.max(left,day*DAY+s*MINUTE));
    return duration/MINUTE;
  };
  if(first===last) return count(first,a,b);
  const daily=1440-quiet.reduce((n,[s,e])=>n+e-s,0);
  return count(first,a,b)+count(last,a,b)+Math.max(0,last-first-1)*daily;
}
// Report only whitelisted diagnostic codes; never include secret contents.
class ReminderError extends Error {
  constructor(code) { super(code); this.code=code; }
}
function check(condition, code) {
  if (!condition) throw new ReminderError(code);
}
function normalizedKey(value, size, code) {
  check(typeof value==="string" && /^[A-Za-z0-9+/_-]+={0,2}$/.test(value),code);
  const bytes=Buffer.from(value,"base64url");
  check(bytes.length===size,code);
  if(size===65)check(bytes[0]===4,code);
  return bytes.toString("base64url");
}
function parseConfig(raw) {
  if (!raw || !raw.trim()) return null;
  let c;
  try { c=JSON.parse(raw.trim()); } catch { throw new ReminderError("CONFIG_NOT_JSON"); }
  check(c && typeof c==="object" && c.version===1,"CONFIG_VERSION");
  let start,end;
  try { start=minute(c.quietStart);end=minute(c.quietEnd); }
  catch { throw new ReminderError("CONFIG_QUIET_TIME"); }
  check(start!==end && Number.isInteger(c.hours) && c.hours>=1 && c.hours<=24,"CONFIG_HOURS");
  const publicKey=normalizedKey(c.publicKey,65,"CONFIG_PUBLIC_KEY");
  const privateKey=normalizedKey(c.privateKey,32,"CONFIG_PRIVATE_KEY");
  let endpoint;
  try { endpoint=new URL(c.subscription?.endpoint); }
  catch { throw new ReminderError("CONFIG_ENDPOINT"); }
  check(endpoint.protocol==="https:" && !endpoint.username && !endpoint.password && !endpoint.port
    && (["web.push.apple.com","fcm.googleapis.com","updates.push.services.mozilla.com"].includes(endpoint.hostname)
        || endpoint.hostname.endsWith(".push.apple.com")),"CONFIG_ENDPOINT_HOST");
  const p256dh=normalizedKey(c.subscription.keys?.p256dh,65,"CONFIG_SUBSCRIPTION_KEY");
  const auth=normalizedKey(c.subscription.keys?.auth,16,"CONFIG_SUBSCRIPTION_AUTH");
  return {...c,publicKey,privateKey,subscription:{endpoint:endpoint.href,keys:{p256dh,auth}},start,end};
}
async function latestRecord(fetcher=fetch) {
  const repo=process.env.GITHUB_REPOSITORY;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo||"")) throw Error("Invalid repository");
  const url="https://api.github.com/repos/"+repo+"/commits?path="+ARCHIVE+"&per_page=1";
  const res=await fetcher(url,{headers:{Authorization:"Bearer "+process.env.GITHUB_TOKEN,Accept:"application/vnd.github+json"},signal:AbortSignal.timeout(15000)});
  if(!res.ok) throw Error("Cannot check journal update");
  const rows=await res.json(), commit=rows[0];
  if(!commit) return null;
  const ms=Date.parse(commit.commit?.committer?.date);
  if(!/^[a-f0-9]{40}$/.test(commit.sha)||!Number.isFinite(ms)) throw Error("Invalid journal update");
  return {sha:commit.sha,ms};
}
function due(config, record, now=Date.now()) {
  return Boolean(config&&record&&!isQuiet(now,config.start,config.end)
    && awakeMinutes(record.ms,now,config.start,config.end)>=config.hours*60);
}
function cacheKey(config,record) {
  return "hibi-reminder-v1-"+record.sha+"-"+createHash("sha256").update(config.publicKey).digest("hex").slice(0,16);
}
function output(key,value) {
  if(process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT,key+"="+value+"\n");
}
async function main(){
  const config=parseConfig(process.env.HIBI_PUSH_CONFIG);
  if(!config){
    if(process.env.REMINDER_TEST==="true")throw new ReminderError("CONFIG_MISSING");
    console.log("Reminder is not configured.");return;
  }
  const test=process.env.REMINDER_TEST==="true";
  const record=test?null:await latestRecord();
  const key=test?"":record?cacheKey(config,record):"";
  if(process.argv[2]==="check"){
    const eligible=test||due(config,record);
    output("eligible",eligible?"true":"false");
    if(eligible&&!test)output("cache_key",key);
    return;
  }
  if(process.argv[2]!=="send")throw Error("Unknown mode");
  // Recheck immediately before sending, so newly synced records suppress stale reminders.
  if(!test&&(!due(config,record)||key!==process.env.EXPECTED_KEY))return;
  const webpush=require(path.join(process.env.PUSH_DEPS,"node_modules","web-push"));
  // Keep the endpoint, keys and errors containing them out of job logs.
  try { await webpush.sendNotification(config.subscription,JSON.stringify({type:"record-reminder"}),{
    vapidDetails:{subject:"https://tomot084.github.io/hibi-no-hitokoto/",publicKey:config.publicKey,privateKey:config.privateKey},
    TTL:300, urgency:"normal", timeout:15000
  }); } catch(error) {
    const code=Number(error?.statusCode);
    if([400,401,403,404,410,413,429,500,502,503].includes(code))throw new ReminderError("PUSH_HTTP_"+code);
    throw new ReminderError("PUSH_SEND_FAILED");
  }
  output("sent","true");
  if(!test)fs.writeFileSync(".hibi-reminder-sent","sent\n");
  console.log("Reminder notification sent.");
}
if(require.main===module) main().catch(error=>{
  console.error("Reminder failed: "+(error instanceof ReminderError?error.code:"INTERNAL")+" (no private data logged).");
  process.exitCode=1;
});
module.exports={minute,isQuiet,awakeMinutes,parseConfig,due,cacheKey,latestRecord};
