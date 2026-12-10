import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const profile = await mkdtemp(join(tmpdir(), "gvr-chrome-"));
const server = spawn("python3", ["-m", "http.server", "8765", "--bind", "127.0.0.1", "--directory", "_site"], {stdio:"ignore"});
const chrome = spawn(process.env.CHROME_BIN || "google-chrome", ["--headless=new", "--no-sandbox", "--disable-dev-shm-usage", "--disable-extensions", "--disable-background-networking", "--no-first-run", "--remote-debugging-port=9222", "--user-data-dir="+profile, "--window-size=1440,900", "about:blank"], {stdio:"ignore"});
let socket, chromeError, nextId=0;
chrome.on("error", err => {chromeError=err;});
const pending = new Map();
async function until(fn, timeout=30000, label="condition"){
  const start=Date.now();
  let last;
  while(Date.now()-start<timeout){
    if(chromeError)throw chromeError;
    try{const value=await fn();if(value)return value;}catch(error){last=error;}
    await sleep(250);
  }
  throw Error("Timeout: "+label+(last?"; "+last.message:""));
}
function send(method, params={}){
  return new Promise((resolve,reject)=>{
    const id=++nextId;
    const timeout=setTimeout(()=>{pending.delete(id);reject(Error("CDP timeout: "+method));},15000);
    pending.set(id,{resolve,reject,timeout});
    socket.send(JSON.stringify({id,method,params}));
  });
}
async function evaluate(expression){
  const out=await send("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});
  if(out.exceptionDetails)throw Error(out.exceptionDetails.text+" "+(out.exceptionDetails.exception?.description||""));
  return out.result.value;
}
async function click(x,y){
  await send("Input.dispatchMouseEvent",{type:"mouseMoved",x,y});
  await send("Input.dispatchMouseEvent",{type:"mousePressed",x,y,button:"left",clickCount:1});
  await send("Input.dispatchMouseEvent",{type:"mouseReleased",x,y,button:"left",clickCount:1});
}
try{
  const target=await until(async()=>{
    const r=await fetch("http://127.0.0.1:9222/json/list");return (await r.json()).find(t=>t.type==="page");
  },20000,"Chrome startup");
  socket=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{socket.addEventListener("open",resolve,{once:true});socket.addEventListener("error",reject,{once:true});});
  socket.addEventListener("message", event=>{
    const msg=JSON.parse(event.data), task=pending.get(msg.id);
    if(!task)return;
    pending.delete(msg.id);clearTimeout(task.timeout);
    if(msg.error)task.reject(Error(msg.error.message));else task.resolve(msg.result);
  });
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride",{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await until(async()=>{const r=await fetch("http://127.0.0.1:8765/release.json");return r.ok;},10000,"local static site");
  await send("Page.navigate",{url:"http://127.0.0.1:8765/karta-gvr/"});
  await until(()=>evaluate("Boolean(document.querySelector('.leaflet-container .leaflet-map-pane')) && Boolean(document.querySelector('.explorer-search-box input'))"),45000,"GVR map hydration");
  await until(()=>evaluate("Boolean(document.querySelector('.explorer-top-stats b')?.textContent.replace(/[^0-9]/g,'').includes('51518'))"),30000,"current GVR overview");
  const legend=await evaluate("document.querySelector('.explorer-map-legend').textContent");
  assert.ok(!legend.includes("Водоканал")&&!legend.includes("Торги"),legend);
  assert.match(legend,/Координаты|координаты/);
  await evaluate("Array.from(document.querySelectorAll('.explorer-search-modes button')).find(b=>b.textContent.trim()==='Координаты').click()");
  await until(()=>evaluate("document.querySelector('.explorer-search-box button[type=submit]')?.textContent.includes('Показать')"),5000,"coordinate tab");
  // Click inside the 115-point Vodokanal record, clear of the coordinate search marker.
  const targetLat=55.8042362338625,targetLon=49.09040784124039,searchLon=targetLon+0.00035;
  const query=targetLat+", "+searchLon;
  await evaluate("(function(){const input=document.querySelector('.explorer-search-box input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,"+JSON.stringify(query)+");input.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await sleep(250);
  await evaluate("document.querySelector('.explorer-search-box button[type=submit]').click()");
  await until(()=>evaluate("Boolean(document.querySelector('.leaflet-historical-source-geometry-pane canvas'))"),45000,"historical geometry at detail zoom");
  await sleep(1800);
  const rect=await evaluate("(function(){const r=document.querySelector('.federal-map-canvas').getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height};})()");
  const x=rect.x+rect.w/2-(searchLon-targetLon)*256*2**16/360,y=rect.y+rect.h/2;
  for(let attempt=0;attempt<5;attempt++){
    await click(x+(attempt===1?4:attempt===2?-4:0),y+(attempt===3?4:attempt===4?-4:0));
    await sleep(500);
    const found=await evaluate("(function(){const card=document.querySelector('.explorer-record-card');if(card?.querySelector('.record-holder')?.textContent.includes('Водоканал'))return true;const row=Array.from(document.querySelectorAll('.hit-inspector-row .hit-open')).find(b=>b.textContent.includes('11010000121412100000010')&&b.textContent.includes('Координаты из источника'));if(row){row.click();return true;}return false;})()");
    if(found)break;
    await sleep(700);
  }
  await until(()=>evaluate("document.querySelector('.explorer-record-card.pass .record-holder')?.textContent.includes('Водоканал')"),15000,"historical source standard record card");
  const result=await evaluate("(function(){const c=document.querySelector('.explorer-record-card');const details=c.querySelector('.record-technical-details');return {text:c.innerText,technical:details.textContent,kmlDisabled:c.querySelector('.record-kml-export button').disabled};})()");
  assert.doesNotMatch(result.text,/22\.10\.2026|предыдущей выписки|сверка с ГВР/iu);
  assert.match(result.technical,/22\.10\.2026/);
  assert.match(result.technical,/gvr-a-63ce6b670b9f3f21faab233e/);
  assert.match(result.text,/Водоканал/);
  assert.match(result.text,/Координаты из ГВР/iu);
  assert.match(result.text,/115 исходных точек/);
  assert.match(result.text,/Срок до\s+30\.11\.2033/);
  assert.equal(result.kmlDisabled,true);
  console.log("BROWSER VERIFIED: ordinary map selection, standard record card, source date in technical details, guarded KML and no old-extract badge");
}catch(error){
  if(socket?.readyState===WebSocket.OPEN){
    const state=await evaluate("(function(){return {map:!!document.querySelector('.leaflet-map-pane'),historical:!!document.querySelector('.leaflet-historical-source-geometry-pane canvas'),card:document.querySelector('.record-card-head')?.textContent,hitCount:document.querySelectorAll('.hit-inspector-row').length,layer:document.querySelector('.explorer-load-state')?.textContent,legend:document.querySelector('.explorer-map-legend')?.textContent};})()").catch(()=>null);
    console.log("BROWSER DEBUG",JSON.stringify(state));
  }
  throw error;
}finally{
  if(socket?.readyState===WebSocket.OPEN)socket.close();
  chrome.kill("SIGTERM");server.kill("SIGTERM");
  await sleep(300);
  await rm(profile,{recursive:true,force:true}).catch(()=>{});
}
