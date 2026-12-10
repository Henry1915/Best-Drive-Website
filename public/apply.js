(function(){
var names=["Personal","Identity","Licence","Vehicle","Emergency","Verify"];
var f=document.getElementById("f"),steps=[].slice.call(document.querySelectorAll("[data-step]")),cur=0,otpSent=false;
var st=document.getElementById("stepper"),err=document.getElementById("stepErr");
var draft=BR.store.get("br_draft",{});
[].forEach.call(f.elements,function(el){if(el.type==="file"||!el.name)return;var v=draft[el.name];if(v==null)return;if(el.type==="radio")el.checked=(el.value===v);else el.value=v});
function vals(){var o={};[].forEach.call(f.elements,function(el){if(!el.name||el.type==="file")return;if(el.type==="radio"){if(el.checked)o[el.name]=el.value}else o[el.name]=el.value});return o}
function draw(){
 st.innerHTML=names.map(function(n,i){return '<li class="'+(i<cur?'done':i===cur?'current':'')+'"'+(i===cur?' aria-current="step"':'')+'>'+n+'</li>'}).join("");
 steps.forEach(function(s,i){s.hidden=i!==cur});
 document.getElementById("back").style.visibility=cur?"visible":"hidden";
 document.getElementById("next").textContent=cur===steps.length-1?"Submit application":"Continue";
 if(cur===5)document.getElementById("phoneShow").textContent=f.phone.value||"your phone";
 err.textContent="";window.scrollTo({top:0})}
function check(){
 var bad=null;
 steps[cur].querySelectorAll("input,select,textarea").forEach(function(el){
  el.removeAttribute("aria-invalid");
  var need=el.required&&el.type!=="radio"&&!el.hidden&&!(el.closest("[hidden]"));
  if(need&&!(el.type==="file"?el.files.length:el.value.trim())){el.setAttribute("aria-invalid","true");bad=bad||el}});
 if(cur===0&&f.dob.value){var age=(Date.now()-new Date(f.dob.value))/31557600000;if(age<18){f.dob.setAttribute("aria-invalid","true");err.textContent="Drivers must be 18 or older.";return false}}
 if(cur===2&&f.licExp.value&&new Date(f.licExp.value)<new Date()){f.licExp.setAttribute("aria-invalid","true");err.textContent="Your licence has expired. Renew it before applying.";return false}
 if(cur===3&&f.owner.value==="rented"&&document.querySelector('[name=owner]:checked').value==="rented"&&!f.vAuth.files.length){f.vAuth.setAttribute("aria-invalid","true");err.textContent="Add proof that you are allowed to use this vehicle.";return false}
 if(bad){err.textContent="Please complete the highlighted fields.";bad.focus();return false}
 return true}
document.querySelectorAll("[name=owner]").forEach(function(r){r.addEventListener("change",function(){document.getElementById("authBox").hidden=document.querySelector("[name=owner]:checked").value!=="rented"})});
document.getElementById("authBox").hidden=document.querySelector("[name=owner]:checked").value!=="rented";
document.getElementById("save").onclick=function(){BR.store.set("br_draft",vals());BR.toast("Draft saved on this device. Documents must be added again.")};
document.getElementById("back").onclick=function(){if(cur){cur--;draw()}};
document.getElementById("sendOtp").onclick=async function(){
 var m=document.getElementById("otpMsg");m.textContent="Sending...";
 try{var r=await API("POST","/auth/otp/request",{phone:f.phone.value,purpose:"applicant"});otpSent=true;m.textContent="Code sent to "+f.phone.value+"."+(r.devCode?" (test code: "+r.devCode+")":"")}
 catch(x){m.textContent=x.message}};
document.getElementById("back").onclick=function(){if(cur){cur--;draw()}};
document.getElementById("save").onclick=function(){BR.store.set("br_draft",vals());BR.toast("Draft saved on this device. Documents must be added again.")};
var FILES={ghanaCardFront:"gcFront",ghanaCardBack:"gcBack",selfie:"selfie",licenceFront:"licFront",licenceBack:"licBack",vehicleDocs:"vDocs",vehicleAuthorisation:"vAuth"};
document.getElementById("next").onclick=async function(){
 if(!check())return;
 if(cur<steps.length-1){cur++;draw();return}
 if(!otpSent){err.textContent="Send the code to your phone first.";return}
 if(!f.otp.value){f.otp.setAttribute("aria-invalid","true");err.textContent="Enter the 6-digit code.";return}
 if(!f.agree.checked){err.textContent="Please confirm the declaration to submit.";return}
 var btn=this;btn.disabled=true;
 try{
  err.textContent="Verifying your phone...";
  await API("POST","/auth/otp/verify",{phone:f.phone.value,code:f.otp.value});
  var v=vals();
  err.textContent="Saving your details...";
  await API("PUT","/applications/me",{personal:{fullName:v.fullName,dob:v.dob,email:v.email,address:v.address},identity:{ghanaCard:v.ghanaCard},
   licence:{number:v.licNo,class:v.licClass,expiry:v.licExp},vehicle:{type:v.vType,registration:v.vReg,model:v.vModel,colour:v.vColour,ownership:v.owner},
   emergency:{name:v.ecName,relationship:v.ecRel,phone:v.ecPhone}});
  for(var type in FILES){var el=f[FILES[type]];if(!el||!el.files.length)continue;
   for(var i=0;i<el.files.length;i++){err.textContent="Uploading "+el.files[i].name+"...";var fd=new FormData();fd.set("type",type);fd.set("file",el.files[i]);await API("POST","/applications/me/documents",fd,true)}}
  err.textContent="Submitting...";
  var r=await API("POST","/applications/me/submit",{});
  try{localStorage.removeItem("br_draft")}catch(e){}
  document.getElementById("ref").textContent=r.reference;f.hidden=true;document.getElementById("stepper").hidden=true;document.getElementById("done").hidden=false;window.scrollTo({top:0});
 }catch(x){err.textContent=x.message+(x.problems?" "+x.problems.join(". "):"");}
 btn.disabled=false};
draw();
})();
