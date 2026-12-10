(function(){
var $=function(i){return document.getElementById(i)},E=BR.esc,tm,cur=null;
var LABEL={requested:"Looking for a driver",assigned:"Driver assigned",arrived:"Driver arrived",started:"Trip started",completed:"Completed",cancelled:"Cancelled"},ORDER=["requested","assigned","arrived","started","completed"];
function ready(){$("plogin").hidden=true;$("rf").hidden=false;poll();tm=setInterval(poll,5000)}
$("psend").onclick=async function(){$("perr").textContent="";$("pmsg").textContent="Sending...";
 try{var r=await API("POST","/auth/otp/request",{phone:$("pn0").value,purpose:"passenger"});$("pmsg").textContent="Code sent."+(r.devCode?" (test code: "+r.devCode+")":"")}catch(x){$("pmsg").textContent="";$("perr").textContent=x.message}};
$("pgo").onclick=async function(){$("perr").textContent="";try{await API("POST","/auth/otp/verify",{phone:$("pn0").value,code:$("pc0").value});ready()}catch(x){$("perr").textContent=x.message}};
function syncParcel(){var m=document.querySelector("[name=rt]:checked").value==="Moto";$("parcel").hidden=!m;document.querySelector("#rf button[type=submit]").textContent=m?"Request delivery":"Request ride"}
document.querySelectorAll("[name=rt]").forEach(function(r){r.addEventListener("change",syncParcel)});syncParcel();
$("rf").onsubmit=async function(e){e.preventDefault();$("rerr").textContent="";
 try{var ty=document.querySelector("[name=rt]:checked").value,body={pickup:$("pu").value,destination:$("de").value,type:ty};if(ty==="Moto")body.parcel={item:$("pi").value,receiverName:$("pn").value,receiverPhone:$("pp").value};await API("POST","/trips",body);BR.toast(ty==="Moto"?"Delivery requested":"Ride requested");poll()}catch(x){$("rerr").textContent=x.message}};
async function poll(){
 try{var r=await API("GET","/trips/me");cur=r.trips.filter(function(t){return ["requested","assigned","arrived","started"].indexOf(t.status)>-1})[0]||r.trips[0]||null;draw()}catch(x){if(x.status===401){clearInterval(tm);$("plogin").hidden=false;$("rf").hidden=true}}}
function draw(){
 if(!cur){$("tmsg").hidden=false;$("tbody").hidden=true;return}
 $("tmsg").hidden=true;$("tbody").hidden=false;
 $("tid").textContent=cur.id;$("tpill").textContent=LABEL[cur.status];$("tpill").className="pill "+(cur.status==="completed"?"good":cur.status==="cancelled"?"grey":"info");
 $("troute").textContent=cur.pickup+" to "+cur.destination;$("ttype").textContent=cur.type;$("tdrv").textContent=(cur.driver?cur.driver.firstName+" · "+[cur.driver.vehicle.colour,cur.driver.vehicle.model,cur.driver.vehicle.registration].filter(Boolean).join(" "):"Looking for a driver")+(cur.status==="completed"&&cur.fare!=null?" · Fare GHS "+cur.fare:cur.estimatedFare?" · Est. GHS "+cur.estimatedFare:"");
 $("tline").innerHTML=ORDER.map(function(s){var done=ORDER.indexOf(s)<=ORDER.indexOf(cur.status);return '<li class="'+(done?'':'pending')+'"><b>'+LABEL[s]+'</b></li>'}).join("");
 $("cancel").hidden=["started","completed","cancelled"].indexOf(cur.status)>-1}
$("cancel").onclick=async function(){try{await API("POST","/trips/"+cur.id+"/cancel");poll()}catch(x){BR.toast(x.message)}};
(function(){try{var q=new URLSearchParams(location.search);if(q.get("pu"))$("pu").value=q.get("pu");if(q.get("de"))$("de").value=q.get("de");var r=document.querySelector("[name=rt][value=\""+(q.get("rt")||"")+"\"]");if(r)r.checked=true}catch(x){}})();
API("GET","/me").then(function(){ready()}).catch(function(){});
})();
