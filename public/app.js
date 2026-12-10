(function(){
var P=document.body.dataset.page||((document.getElementById("pg")||{dataset:{}}).dataset.page)||"";
var logo='<svg width="34" height="34" viewBox="0 0 96 96" aria-hidden="true"><path d="M48 6C30 6 16 20 16 38c0 22 32 50 32 50s32-28 32-50C80 20 66 6 48 6z" fill="none" stroke="#F5B700" stroke-width="9" stroke-linejoin="round"/><path d="M30 44l4-12a5 5 0 0 1 5-3.5h18a5 5 0 0 1 5 3.5l4 12v12H30z" fill="#fff"/><rect x="36" y="34" width="24" height="9" rx="2" fill="#4A1FA5"/></svg>';
var ic={home:'<path d="M3 11l9-8 9 8M5 10v10h5v-6h4v6h5V10"/>',book:'<path d="M12 21s7-5.5 7-11a7 7 0 0 0-14 0c0 5.5 7 11 7 11z"/><circle cx="12" cy="10" r="2.5"/>',drive:'<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/><path d="M12 3v6.5M4 15l6-2.5M20 15l-6-2.5"/>',portal:'<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',help:'<circle cx="12" cy="12" r="9"/><path d="M9.500 9.500a2.500 2.500 0 1 1 3.500 2.300c-.7.400-1 .9-1 1.700M12 17h.01"/>'};
var svg=function(k){return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+ic[k]+'</svg>'};
var links=[["HOME","Home","home"],["passenger.html","Book a ride","passenger"],["become-a-driver.html","Drive with us","driver"],["driver-portal.html","Driver portal","portal"],["support.html","Support","support"],["admin-login.html","Admin login","admin"]];
links[0][0]=window.BR_HOME||"index.html";
var h='<header class="topbar"><div class="wrap"><a class="logo" href="'+links[0][0]+'">'+logo+'BEST RIDE</a><nav class="nav" aria-label="Main">';
links.forEach(function(l){h+='<a href="'+l[0]+'"'+(P===l[2]?' aria-current="page"':'')+'>'+l[1]+'</a>';});
h+='<a class="cta" href="apply.html">Apply now</a></nav></div></header>';
var bn=[[links[0][0],"Home","home","home"],["passenger.html","Book","passenger","book"],["become-a-driver.html","Drive","driver","drive"],["driver-portal.html","Portal","portal","portal"],["support.html","Support","support","help"]];
var bottomNav='<nav class="bnav" aria-label="Main">'+bn.map(function(l){return '<a href="'+l[0]+'"'+(P===l[2]||(l[2]==="portal"&&P==="admin")?' aria-current="page"':'')+'>'+svg(l[3])+l[1]+'</a>'}).join("")+'</nav>';
var f='<footer class="footer"><div class="wrap"><div><a class="logo" href="'+links[0][0]+'" style="color:var(--ink)">'+logo+'BEST RIDE</a><p class="muted" style="margin-top:12px">Best Ride takes passengers safely to their destinations, across Ghana.</p></div>'+
'<div><h4>Passengers</h4><ul><li><a href="passenger.html">Book a ride</a></li><li><a href="support.html">Support</a></li><li><a href="privacy.html">Privacy</a></li><li><a href="terms.html">Terms</a></li></ul></div>'+
'<div><h4>Drivers</h4><ul><li><a href="become-a-driver.html">Become a driver</a></li><li><a href="apply.html">Apply</a></li><li><a href="driver-portal.html">Driver portal</a></li><li><a href="driver-app/">Driver App</a></li></ul></div>'+
'<div><h4>Staff</h4><ul><li><a href="admin-login.html">Admin login</a></li><li><a href="privacy.html">Data and security</a></li></ul></div>'+
'<p class="fine">Best Ride. Contact details are listed on the support page.</p></div></footer>';
var top=document.getElementById("site-top"),bot=document.getElementById("site-bottom");
if(top&&!top.hidden)top.outerHTML=h; if(bot&&!bot.hidden)bot.outerHTML=f+bottomNav;
window.BR={
 store:{get:function(k,d){try{var v=localStorage.getItem(k);return v?JSON.parse(v):d}catch(e){return d}},set:function(k,v){try{localStorage.setItem(k,JSON.stringify(v))}catch(e){}}},
 toast:function(m){var t=document.createElement("div");t.className="toast";t.setAttribute("role","status");t.textContent=m;document.body.appendChild(t);setTimeout(function(){t.remove()},3200)},
 esc:function(s){return String(s).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})},
 fmt:function(d){return new Date(d).toLocaleDateString("en-GB",{day:"numeric",month:"short",year:"numeric"})},
 iso:function(d){return d.toISOString().slice(0,10)}
};
})();

window.API=async function(method,path,body,isForm){
 var o={method:method,credentials:"same-origin",headers:{}};
 if(body){if(isForm)o.body=body;else{o.headers["content-type"]="application/json";o.body=JSON.stringify(body)}}
 var r=await fetch("/api"+path,o),j={};try{j=await r.json()}catch(e){}
 if(!r.ok){var e=new Error(j.error||"Something went wrong. Try again.");e.status=r.status;e.code=j.code;e.problems=j.problems;throw e}
 return j};
