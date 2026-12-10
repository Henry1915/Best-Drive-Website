(function(){
var $=function(i){return document.getElementById(i)},E=BR.esc,me=null,drv=null;
var PILL={draft:["grey","Draft"],submitted:["warn","Pending review"],under_review:["info","Under review"],needs_correction:["warn","Needs correction"],approved:["good","Approved"],rejected:["bad","Rejected"],deactivated:["bad","Deactivated"]};
var COPY={draft:["Application not submitted","Finish and submit your application."],submitted:["Application received","Staff will review your identity, licence and vehicle documents."],under_review:["Under review","Staff are checking your details."],
 approved:["You are approved","Your permanent Driver ID is below. Use it, with your phone code, to activate your Driver App account."],deactivated:["Your account is not active","You cannot go online until your account is reactivated. Your Driver ID is kept."]};
var mode="driver",purpose="activate";
document.querySelectorAll("#lmode button").forEach(function(b){b.onclick=function(){document.querySelectorAll("#lmode button").forEach(function(x){x.setAttribute("aria-selected",x===b)});$("m-driver").hidden=b.dataset.m!=="driver";$("m-applicant").hidden=b.dataset.m!=="applicant"}});
function setup(pu,e){e.preventDefault();purpose=pu;$("dsetup").hidden=false;$("dsmsg").textContent=pu==="reset"?"We send a code to your registered phone to reset your password.":"We send a code to the phone number on your application."}
$("dfirst").onclick=function(e){setup("activate",e)};$("dforgot").onclick=function(e){setup("reset",e)};
$("dsend").onclick=async function(){$("derr").textContent="";try{var r=await API("POST","/driver-auth/code",{driverId:$("did").value,purpose:purpose});$("dsmsg").textContent=r.message+(r.devCode?" (test code: "+r.devCode+")":"")}catch(x){$("derr").textContent=x.message}};
$("dsave").onclick=async function(){$("derr").textContent="";try{await API("POST","/driver-auth/set-password",{driverId:$("did").value,code:$("dcode").value,password:$("dnew").value});await load()}catch(x){$("derr").textContent=x.message}};
$("dgo").onclick=async function(){$("derr").textContent="";try{await API("POST","/driver-auth/login",{driverId:$("did").value,password:$("dpw").value});await load()}catch(x){if(x.code==="activation_required"){setup("activate",{preventDefault:function(){}});}$("derr").textContent=x.message}};
$("lsend").onclick=async function(){
 $("lerr").textContent="";$("lmsg").textContent="Sending...";
 try{var r=await API("POST","/auth/otp/request",{phone:$("lphone").value,purpose:"applicant"});
  $("lmsg").textContent="Code sent."+(r.devCode?" (test code: "+r.devCode+")":"")}catch(x){$("lmsg").textContent="";$("lerr").textContent=x.message}};
$("lgo").onclick=async function(){
 $("lerr").textContent="";
 try{await API("POST","/auth/otp/verify",{phone:$("lphone").value,code:$("lcode").value});await load()}catch(x){$("lerr").textContent=x.message}};
$("out").onclick=async function(){try{await API("POST","/auth/logout")}catch(e){}location.reload()};
async function load(){
 var m=await API("GET","/me");me=m;drv=null;
 if(m.driver){try{drv=await API("GET","/driver/me")}catch(e){}}
 $("login").hidden=true;$("app").hidden=false;render()}
function status(){
 var a=me.application;
 if(!a){$("t-status").innerHTML='<div class="note"><strong>No application yet</strong><p>You have not started an application with this number.</p></div><a class="btn btn-primary" href="apply.html">Start your application</a>';return}
 var k=a.status,p=PILL[k]||["grey",k],c=COPY[k]||["",""];
 var txt=k==="needs_correction"?(a.correction&&a.correction.reason):k==="rejected"?(a.rejection&&a.rejection.reason):c[1];
 var title=k==="needs_correction"?"We need a correction":k==="rejected"?"Application not approved":c[0];
 var h='<div class="grid"><div class="panel"><span class="pill '+p[0]+'">'+p[1]+'</span><h2 style="margin-top:12px">'+E(title)+'</h2><p>'+E(txt||"")+'</p>';
 if(k==="needs_correction")h+='<p class="muted">Reference '+E(a.id)+'. Reapply with the corrected details from the application page.</p><a class="btn btn-primary" href="apply.html">Update my application</a>';
 if(k==="rejected"&&a.canResubmit)h+='<a class="btn btn-primary" href="apply.html">Update and resubmit</a>';
 h+='</div><div class="panel"><h3>History</h3><ol class="timeline">'+a.history.map(function(x){return '<li><b>'+E((PILL[x.status]||[0,x.status])[1])+'</b><time>'+BR.fmt(x.at)+'</time></li>'}).join("")+'</ol></div></div>';
 if(a.driverId)h+='<div class="idcard" style="margin-top:20px"><small>Permanent Driver ID</small><span class="big mono">'+E(a.driverId)+'</span><small>Never share this ID. It does not give access on its own.</small></div>';
 $("t-status").innerHTML=h}
function brk(){
 if(!drv||drv.driver.status!=="active"){$("t-break").innerHTML='<div class="note"><strong>Not available</strong><p>Temporary breaks are for approved, active drivers.</p></div>';return}
 var min=new Date(Date.now()+10*864e5),reqs=drv.breaks;
 $("t-break").innerHTML='<div class="split"><div class="panel"><h2>Request a break</h2><p class="muted">Ask at least 10 days before it starts. A break can last up to 40 days. An administrator must approve it. While an approved break is active, the 30-day inactivity count is paused.</p><form id="bf" novalidate><div class="fgrid"><div class="field"><label for="bs">Start date</label><input id="bs" type="date" min="'+BR.iso(min)+'"></div><div class="field"><label for="be">End date</label><input id="be" type="date"></div></div><div class="field"><label for="br">Reason</label><textarea id="br"></textarea></div><div class="field err" id="berr" role="alert" style="margin:0 0 8px"></div><button class="btn btn-primary" type="submit">Send request</button></form></div><div><h3>Your requests</h3>'+
 (reqs.length?'<div class="tablewrap"><table><thead><tr><th>Dates</th><th>Days</th><th>Status</th></tr></thead><tbody>'+reqs.map(function(r){var c={pending:"warn",approved:"good",rejected:"bad"}[r.status];return '<tr><td>'+BR.fmt(r.start)+' to '+BR.fmt(r.end)+(r.decisionReason?'<br><span class="muted">'+E(r.decisionReason)+'</span>':'')+'</td><td class="num">'+r.days+'</td><td><span class="pill '+c+'">'+r.status+'</span></td></tr>'}).join("")+'</tbody></table></div>':'<p class="muted">No requests yet.</p>')+'</div></div>';
 $("bf").onsubmit=async function(e){e.preventDefault();$("berr").textContent="";
  try{await API("POST","/driver/breaks",{start:$("bs").value,end:$("be").value,reason:$("br").value});BR.toast("Request sent for approval");drv=await API("GET","/driver/me");brk()}catch(x){$("berr").textContent=x.message}}}
function react(){
 if(!drv||drv.driver.status!=="inactive"){$("t-react").innerHTML='<div class="note"><strong>Nothing to do</strong><p>Reactivation applies only to deactivated accounts.</p></div>';return}
 var r=drv.reactivation;
 $("t-react").innerHTML='<div class="split"><div class="panel"><h2>Reactivate your account</h2><p>'+E(drv.driver.deactivation?drv.driver.deactivation.reason:"")+'. To go online again, pay the reactivation fee. Your Driver ID <b class="mono">'+E(drv.driver.driverId)+'</b> stays the same.</p><dl class="kv"><dt>Fee</dt><dd>'+(r.feeGhs?"GHS "+r.feeGhs:"To be confirmed by Best Ride")+'</dd></dl><div class="field err" id="rerr" role="alert"></div><button class="btn btn-primary" id="pay" type="button"'+(r.paymentsEnabled?"":" disabled")+'>Pay reactivation fee</button>'+(r.paymentsEnabled?"":'<p class="muted" style="margin-top:8px;font-size:.88rem">Payment is not switched on yet. Contact support.</p>')+'</div><div class="panel"><h3>If you think this is wrong</h3><p class="muted">Being online with no ride requests is not inactivity. If you were online or on an approved break, contact support with your Driver ID.</p><a class="btn btn-ghost" href="support.html">Contact support</a></div></div>';
 var b=$("pay");if(b)b.onclick=async function(){b.disabled=true;try{var c=await API("POST","/driver/reactivation/checkout");location.href=c.authorizationUrl}catch(x){$("rerr").textContent=x.message;b.disabled=false}}}
function render(){status();brk();react()}
document.querySelectorAll("#tabs button").forEach(function(b){b.onclick=function(){document.querySelectorAll("#tabs button").forEach(function(x){x.setAttribute("aria-selected",x===b)});["status","break","react"].forEach(function(t){$("t-"+t).hidden=t!==b.dataset.t})}});
API("GET","/me").then(load).catch(function(){});
})();
