// Coworker Rooms: draws Rerun coworkers as people in a 3D office, one room per Box.
// Data comes from /api/rooms. Without a Rerun key it shows made-up sample data.
// No coworker or business names live in this file: this repository is public.
(function(){
var stage=document.getElementById('stage');
if(!window.THREE){stage.textContent='The 3D library did not load. Check your connection and refresh.';return;}
var reduce=matchMedia('(prefers-reduced-motion: reduce)').matches;
var renderer;
try{renderer=new THREE.WebGLRenderer({antialias:true});}
catch(e){stage.textContent='This browser cannot draw 3D. Try Chrome or Edge with hardware acceleration on.';return;}
renderer.setPixelRatio(Math.min(devicePixelRatio,2));
renderer.shadowMap.enabled=true;
stage.appendChild(renderer.domElement);
var scene=new THREE.Scene();
scene.background=new THREE.Color(0xffffff);
var cam=new THREE.PerspectiveCamera(28,1,1,500);
renderer.shadowMap.type=THREE.PCFSoftShadowMap;
scene.add(new THREE.HemisphereLight(0xffffff,0xc9d1e0,0.78));
var sun=new THREE.DirectionalLight(0xffffff,0.38);
sun.position.set(10,20,8);sun.castShadow=true;
sun.shadow.mapSize.set(2048,2048);sun.shadow.radius=4;
Object.assign(sun.shadow.camera,{left:-30,right:30,top:24,bottom:-24});
scene.add(sun);

var world=new THREE.Group();scene.add(world);   // the office; rebuilt when the set of Boxes changes
function mat(c){return new THREE.MeshLambertMaterial({color:c});}
function box(w,h,d,c,x,y,z,parent){
  var m=new THREE.Mesh(new THREE.BoxGeometry(w,h,d),mat(c));
  m.position.set(x,y,z);m.castShadow=true;m.receiveShadow=true;(parent||world).add(m);return m;
}
function cyl(r,h,c,x,y,z){var m=new THREE.Mesh(new THREE.CylinderGeometry(r,r,h,20),mat(c));m.position.set(x,y,z);m.castShadow=true;m.receiveShadow=true;world.add(m);return m;}
var WHITE=0xf4f5f8,SHADE=0xe2e6ee,DARK=0xc3cad8;
function desk(x,z){
  box(1.6,0.09,0.8,WHITE,x,0.74,z);
  box(0.08,0.7,0.7,SHADE,x-0.7,0.36,z);box(0.08,0.7,0.7,SHADE,x+0.7,0.36,z);
  box(0.75,0.48,0.07,DARK,x,1.12,z-0.2);box(0.1,0.12,0.1,DARK,x,0.84,z-0.2);
  box(0.55,0.04,0.2,SHADE,x,0.81,z+0.12);
  cyl(0.07,0.14,SHADE,x+0.55,0.86,z+0.1);
}
function plant(x,z){
  cyl(0.25,0.45,SHADE,x,0.22,z);
  var l=new THREE.Mesh(new THREE.IcosahedronGeometry(0.5,1),mat(WHITE));
  l.position.set(x,0.9,z);l.castShadow=true;world.add(l);
}
function shelf(x,z){
  box(2.4,1.7,0.5,WHITE,x,0.85,z);
  for(var r=0;r<3;r++)for(var i=0;i<8;i++)box(0.17,0.32+((i+r)%3)*0.04,0.12,i%3?SHADE:DARK,x-0.9+i*0.25,0.38+r*0.5,z+0.22);
}

// ---- the office: a room per Box, shared work areas, a lounge, and a room for you ----
var W=8,D=7,PITCHX=9,PITCHZ=8.6,DESKS=6,COLS=5;
var rooms={},labels=[],FX=14,FZ=9,builtSig='',claims={};
var DESK_AT=[[-2.4,-1.2],[0,-1.2],[2.4,-1.2],[-2.4,1.4],[0,1.4],[2.4,1.4]];
var TINT={box:0xeef1f7,research:0xe3ecfd,writing:0xefe7fb,review:0xe0f4ec,lounge:0xfdefdd,you:0xeef1f7};
function clearOffice(){
  scene.remove(world);
  world.traverse(function(o){if(o.geometry)o.geometry.dispose();if(o.material)o.material.dispose();});
  world=new THREE.Group();scene.add(world);
  labels.forEach(function(l){l.el.remove();});labels=[];
}
function buildLounge(r,x,z){
  var SOFA=0xd7deef,SOFA2=0xc4cee6,sx=x-1.8;
  box(3.4,0.45,1.0,SOFA,sx,0.22,z-0.2);box(3.4,0.85,0.28,SOFA2,sx,0.62,z+0.2);
  box(0.25,0.7,1.0,SOFA2,sx-1.78,0.35,z-0.2);box(0.25,0.7,1.0,SOFA2,sx+1.78,0.35,z-0.2);
  box(2.6,0.5,0.5,WHITE,sx,0.25,z-3.2);box(2.4,1.3,0.12,0x2b3345,sx,1.45,z-3.3);   // TV on a stand
  box(1.5,0.34,0.7,SHADE,sx,0.17,z-1.3);                                           // coffee table
  box(2.0,0.9,0.7,WHITE,x+1.5,0.45,z-3.1);box(0.6,0.35,0.4,DARK,x+1.3,1.07,z-3.1);  // counter, microwave
  box(0.95,1.9,0.85,0xe9eef8,x+3.2,0.95,z-3.0);box(0.06,0.6,0.06,DARK,x+2.68,1.15,z-2.55); // fridge
  cyl(0.6,0.7,WHITE,x-2.6,0.38,z+1.5);cyl(0.22,0.4,SHADE,x-3.4,0.2,z+1.5);cyl(0.22,0.4,SHADE,x-1.8,0.2,z+1.5); // break table, stools
  [-1.1,0,1.1].forEach(function(dx){r.work.push({x:sx+dx,z:z-0.2,sit:true});});
  [-1.6,-0.4,0.8].forEach(function(dz){[-0.2,0.9,2.0,3.1].forEach(function(dx,j){r.work.push({x:x+dx,z:z+dz,face:j%2?-Math.PI/2:Math.PI/2});});});   // pairs face each other
  for(var k=0;k<6;k++)r.work.push({x:x-3+k*1.2,z:z+2.5,face:k%2?-Math.PI/2:Math.PI/2});
}
function buildOffice(list){
  clearOffice();rooms={};claims={};
  var n=list.length,cols=Math.min(COLS,n),rows=Math.ceil(n/cols);
  FX=cols*PITCHX/2+0.6;FZ=rows*PITCHZ/2+0.5;
  box(FX*2,0.3,FZ*2,0xfbfcfd,0,-0.17,0);
  [[FX*2+0.3,0.18,0,-FZ-0.1],[FX*2+0.3,0.18,0,FZ+0.1],[0.18,FZ*2+0.3,-FX-0.1,0],[0.18,FZ*2+0.3,FX+0.1,0]].forEach(function(e){box(e[0],0.12,e[1],0x2f6fed,e[2],0.02,e[3]);});
  list.forEach(function(item,i){
    var kind=item.kind,x=((i%cols)-(cols-1)/2)*PITCHX,z=(Math.floor(i/cols)-(rows-1)/2)*PITCHZ;
    var r={key:item.key,kind:kind,x:x,z:z,desks:[],stand:[],work:[],aisleX:x+1.2,doorZ:z+D/2-0.3,outZ:z+D/2+0.75,gapX:x-PITCHX/2};
    rooms[item.key]=r;
    box(W,0.05,D,TINT[kind]||TINT.box,x,0.01,z);
    [[W,0.08,0,-D/2],[W,0.08,0,D/2],[0.08,D,-W/2,0],[0.08,D,W/2,0]].forEach(function(e){box(e[0],0.07,e[1],0xb9c8ec,x+e[2],0.04,z+e[3]);});
    var el=document.createElement('div');el.className='tag room';el.textContent=item.name;stage.appendChild(el);
    labels.push({el:el,pos:new THREE.Vector3(x,0.1,z-D/2+0.25)});
    if(kind==='you'){
      box(3,0.12,1.3,WHITE,x,0.8,z-2.2);box(0.2,0.75,1.1,SHADE,x-1.3,0.4,z-2.2);box(0.2,0.75,1.1,SHADE,x+1.3,0.4,z-2.2);
      box(1,0.6,0.08,DARK,x,1.17,z-2.5);plant(x+3.4,z-2.9);
      [0.2,1.4,2.6].forEach(function(dz){for(var k=0;k<6;k++)r.stand.push({x:x-3+k*1.2,z:z+dz});});
      r.work=r.stand;
    }else if(kind==='lounge'){
      buildLounge(r,x,z);
    }else{
      var count=kind==='box'?Math.min(item.count||DESKS,DESKS):DESKS;
      DESK_AT.forEach(function(p,k){
        r.desks.push({x:x+p[0],z:z+p[1]+0.75});
        if(k<Math.max(count,2))desk(x+p[0],z+p[1]);
      });
      shelf(x,z-3.25);plant(x+3.5,z-2.9);
      [2.95,-2.4].forEach(function(dz){for(var k=0;k<6;k++)r.stand.push({x:x-3+k*1.2,z:z+dz});});
      r.work=r.desks.concat(r.stand);
    }
  });
  frameCam();
}

// ---- movement between desks, standing spots and rooms ----
function claim(c,key){
  var r=rooms[key],cl=claims[key]||(claims[key]={}),i=0;
  if(c.claim&&c.claim.key===key&&cl[c.claim.i]===c)return r.work[c.claim.i];
  releaseClaim(c);
  while(i<r.work.length-1&&cl[i])i++;
  cl[i]=c;c.claim={key:key,i:i};return r.work[i];
}
function releaseClaim(c){
  if(c.claim){var cl=claims[c.claim.key];if(cl&&cl[c.claim.i]===c)delete cl[c.claim.i];c.claim=null;}
}
function route(c,roomKey,spot){
  var A=rooms[c.room],B=rooms[roomKey],from=c.g.position,p=[];
  if(A===B){p.push({x:A.aisleX,z:from.z},{x:A.aisleX,z:spot.z});}
  else if(A){
    p.push({x:A.aisleX,z:from.z},{x:A.aisleX,z:A.doorZ},{x:A.aisleX,z:A.outZ});
    if(A.outZ===B.outZ){p.push({x:B.aisleX,z:A.outZ});}
    else{p.push({x:B.gapX,z:A.outZ},{x:B.gapX,z:B.outZ},{x:B.aisleX,z:B.outZ});}
    p.push({x:B.aisleX,z:B.doorZ},{x:B.aisleX,z:spot.z});
  }
  p.push(spot);return p;
}
function place(c,roomKey,spot,instant){
  if(instant||!rooms[c.room]){c.g.position.set(spot.x,0,spot.z);c.path=[];}
  else c.path=route(c,roomKey,spot);
  c.room=roomKey;c.spot=spot;
}

// ---- people ----
function ball(r,sx,sy,sz,m,x,y,z,parent){
  var b=new THREE.Mesh(new THREE.SphereGeometry(r,20,16),m);b.scale.set(sx,sy,sz);b.position.set(x,y,z);b.castShadow=true;parent.add(b);return b;
}
var SKIN=[0xf3d0b5,0xe0ac86,0xc68a63,0x9c6644,0x6f4630];
var HAIR=[0x2b1f1a,0x5a3a22,0x8a5a2b,0xc9a15a,0x1c1c22,0x9a9a9a];
function limb(top,bottom,h,m,x,y,parent){
  var q=new THREE.Group();q.position.set(x,y,0);parent.add(q);
  var c=new THREE.Mesh(new THREE.CylinderGeometry(top,bottom,h,12),m);c.position.y=-h/2;c.castShadow=true;q.add(c);return q;
}
var chars={},made=0;
function makePerson(id,color){
  var n=made++;
  var g=new THREE.Group(),body=new THREE.Group();g.add(body);g.scale.setScalar(1.32);
  var shirt=mat(new THREE.Color(color)),skin=mat(SKIN[(n*3+1)%5]),hair=mat(HAIR[(n*5+2)%6]),pants=mat(0x39435a),dark=mat(0x1c2433);
  var l1=limb(0.1,0.075,0.58,pants,-0.11,0.64,body),l2=limb(0.1,0.075,0.58,pants,0.11,0.64,body);
  ball(0.1,0.95,0.6,1.5,dark,0,-0.6,0.04,l1);ball(0.1,0.95,0.6,1.5,dark,0,-0.6,0.04,l2);
  var torso=new THREE.Mesh(new THREE.CylinderGeometry(0.23,0.18,0.55,16),shirt);torso.position.y=0.9;torso.scale.z=0.72;torso.castShadow=true;body.add(torso);
  ball(0.23,1,0.45,0.72,shirt,0,1.17,0,body);
  [-1,1].forEach(function(side){
    var arm=limb(0.07,0.055,0.46,shirt,side*0.27,1.18,body);arm.rotation.z=side*0.16;
    ball(0.062,1,1,1,skin,0,-0.51,0,arm);
  });
  var neck=new THREE.Mesh(new THREE.CylinderGeometry(0.065,0.065,0.1,10),skin);neck.position.y=1.31;body.add(neck);
  ball(0.19,1,1.08,0.98,skin,0,1.51,0,body);
  var cap=new THREE.Mesh(new THREE.SphereGeometry(0.205,20,14,0,Math.PI*2,0,Math.PI*0.52),hair);
  cap.position.set(0,1.54,-0.012);cap.rotation.x=-0.32;cap.castShadow=true;body.add(cap);
  if(n%3===1){ball(0.19,1.05,1.15,0.55,hair,0,1.43,-0.11,body);}
  else if(n%3===2){ball(0.09,1,1,1,hair,0,1.72,-0.1,body);}
  ball(0.024,1,1,1,dark,-0.065,1.52,0.18,body);ball(0.024,1,1,1,dark,0.065,1.52,0.18,body);
  var ring=new THREE.Mesh(new THREE.RingGeometry(0.46,0.6,32),new THREE.MeshBasicMaterial({color:0x2f6fed,side:THREE.DoubleSide}));
  ring.rotation.x=-Math.PI/2;ring.position.y=0.04;ring.visible=false;g.add(ring);
  scene.add(g);
  var el=document.createElement('div');el.className='tag who';el.style.borderLeftColor=color;stage.appendChild(el);
  var c={id:id,color:color,name:'',g:g,body:body,legs:[l1,l2],ring:ring,el:el,path:[],room:null,spot:null,
         state:'idle',doing:'',hover:false,phase:Math.random()*6};
  chars[id]=c;return c;
}
function removePerson(id){var c=chars[id];releaseClaim(c);scene.remove(c.g);c.el.remove();delete chars[id];}

// ---- kinds of work, guessed from the coworker's name (Rerun doesn't report a role) ----
var FAMILIES=[
  {k:'writing',name:'Writing',color:'#8e5bd9',re:/writ|draft|edit|produc|pitch|copy|script/i},
  {k:'research',name:'Research',color:'#2f6fed',re:/scout|research|find|build|prospect|lookup|list/i},
  {k:'ops',name:'Operations',color:'#f2751a',re:/track|manag|coordinat|assist|campaign|pipeline|ops/i},
  {k:'scoring',name:'Scoring and checks',color:'#0fa58a',re:/qualif|scor|review|check|complian|audit/i},
  {k:'other',name:'Other',color:'#64748b',re:/$^/}
];
function familyOf(name){
  for(var i=0;i<FAMILIES.length-1;i++)if(FAMILIES[i].re.test(name))return FAMILIES[i];
  return FAMILIES[FAMILIES.length-1];
}
function paintLegend(used){
  var el=document.getElementById('legend');el.innerHTML='';
  FAMILIES.forEach(function(f){
    if(!used[f.k])return;
    var s=document.createElement('span');
    var dot=document.createElement('i');dot.style.background=f.color;
    s.appendChild(dot);s.appendChild(document.createTextNode(f.name));el.appendChild(s);
  });
  el.style.display=el.children.length?'flex':'none';
}

// ---- turning a Rerun snapshot into places and states ----
var POSSIBLY_STEPS=50,STUCK_STEPS=100,POSSIBLY_MINUTES=20;
function describe(tool){
  if(!tool)return 'thinking and writing';
  var t=tool.replace(/^mcp__[^_]+(?:-[^_]+)*__/,'').replace(/_/g,' ');
  return 'using '+t;
}
function view(a,now){
  var run=a.running&&a.running[0];
  var waiting=a.status==='waiting_human'||(a.waiting&&a.waiting.length>0);
  if(run){
    var mins=run.startedAt?(now-Date.parse(run.startedAt))/60000:0;
    var size=run.steps+' steps'+(run.toolCalls?', '+run.toolCalls+(run.toolCalls===1?' tool call':' tool calls'):'')+(mins>=1?', '+Math.round(mins)+' min':'');
    if(run.steps>STUCK_STEPS)return {state:'stuck',doing:'stuck: '+size,size:size};
    if(run.steps>=POSSIBLY_STEPS||mins>=POSSIBLY_MINUTES)return {state:'slow',doing:'possibly stuck: '+size,size:size};
    if(!waiting)return {state:'working',doing:describe(run.tool),size:size};
  }
  if(waiting)return {state:'waiting',doing:'waiting for you'};
  if(a.status==='working')return {state:'working',doing:'working',size:''};
  if(a.status==='error')return {state:'error',doing:'last run failed'};
  if(a.status==='switched_off'||a.status==='offline'||a.status==='unconfigured')
    return {state:'off',doing:a.status.replace('_',' ')};
  return {state:'idle',doing:''};
}

function isWorking(st){return st==='working'||st==='slow'||st==='stuck';}
var snapshot={boxes:[],agents:[]},boxNames={};
function apply(data){
  snapshot=data;
  var now=Date.parse(data.checkedAt)||Date.now(),seen={},counts={},used={};
  boxNames={};data.boxes.forEach(function(b){boxNames[b.id]=b.name;});
  data.agents.forEach(function(a){a._box=a.box||'none';a._i=counts[a._box]=(counts[a._box]||0);counts[a._box]++;});
  var list=[{key:'research',kind:'research',name:'Research'},{key:'writing',kind:'writing',name:'Writing'},{key:'review',kind:'review',name:'Review'},{key:'lounge',kind:'lounge',name:'Lounge'},{key:'you',kind:'you',name:'Your desk'}];
  data.boxes.forEach(function(b){if(counts[b.id])list.push({key:b.id,kind:'box',name:b.name,count:counts[b.id]});});
  Object.keys(counts).forEach(function(k){if(!boxNames[k]&&!list.some(function(l){return l.key===k;}))list.push({key:k,kind:'box',name:k==='none'?'No Box':'Box',count:counts[k]});});
  var sig=list.map(function(l){return l.key+':'+Math.min(l.count||0,DESKS);}).join('|'),rebuilt=sig!==builtSig;
  if(rebuilt){buildOffice(list);builtSig=sig;Object.keys(chars).forEach(function(k){chars[k].claim=null;});}
  data.agents.forEach(function(a){
    seen[a.id]=1;
    var fam=familyOf(a.name||'');used[fam.k]=1;
    var c=chars[a.id]||makePerson(a.id,fam.color);
    var v=view(a,now);
    var wasWorking=isWorking(c.state),nowMs=Date.now();
    c.name=a.name;c.boxId=a._box;c.boxName=boxNames[a._box]||'';c.fam=fam;c.color=fam.color;
    c.state=v.state;c.doing=v.doing;c.size=v.size||'';
    var shared=fam.k==='research'||fam.k==='writing'||fam.k==='scoring';
    if(wasWorking&&v.state==='idle'&&shared)c.returnUntil=nowMs+12000;   // a visual cue: carry the result back to the project
    var home=rooms[a._box],hi=Math.min(a._i,home.stand.length-1),key,spot;
    if(v.state==='waiting')key='you';
    else if(isWorking(v.state)){key=fam.k==='scoring'?'review':shared?fam.k:a._box;}
    else if(v.state==='error'||(c.returnUntil&&nowMs<c.returnUntil))key=a._box;
    else key='lounge';
    if(rooms[key].work.length&&key!==a._box)spot=claim(c,key);
    else{releaseClaim(c);spot=isWorking(v.state)&&home.desks[a._i]?home.desks[a._i]:home.stand[hi];}
    if(c.room!==key||c.spot!==spot||rebuilt)place(c,key,spot,rebuilt||!c.room);
  });
  Object.keys(chars).forEach(function(id){if(!seen[id])removePerson(id);});
  document.getElementById('count').textContent=data.agents.length;
  paintLegend(used);paintFilter();paintBoard();paintNeed();
}

function card(col,who,what,color,bad){
  var d=document.createElement('div');d.className='card'+(bad?' bad':'');if(color&&!bad)d.style.borderLeftColor=color;
  d.textContent=who;var s=document.createElement('small');s.textContent=what;d.appendChild(s);col.appendChild(d);
}
function ago(iso){
  var m=Math.max(0,Math.round((Date.now()-Date.parse(iso))/60000));
  if(m<60)return m+' min ago';
  if(m<2880)return Math.round(m/60)+' hours ago';
  return Math.round(m/1440)+' days ago';
}
var filter=document.getElementById('boxFilter');
function paintFilter(){
  var keep=filter.value||'all',ids=Object.keys(boxNames).filter(function(id){return snapshot.agents.some(function(a){return a._box===id;});});
  if(filter.options.length===ids.length+1&&ids.every(function(id,i){return filter.options[i+1].value===id;}))return;
  filter.innerHTML='';
  var all=document.createElement('option');all.value='all';all.textContent='All Boxes';filter.appendChild(all);
  ids.forEach(function(id){var o=document.createElement('option');o.value=id;o.textContent=boxNames[id];filter.appendChild(o);});
  filter.value=ids.indexOf(keep)>=0||keep==='all'?keep:'all';
}
filter.addEventListener('change',function(){paintBoard();});
function paintBoard(){
  var only=filter.value||'all',cols=[0,1,2].map(function(i){var e=document.getElementById('c'+i);e.innerHTML='';return e;});
  var agents=snapshot.agents.filter(function(a){return only==='all'||a._box===only;});
  function about(c,t){return (only==='all'&&c.boxName?c.boxName+' · ':'')+t;}
  agents.forEach(function(a){
    var c=chars[a.id];if(!c)return;
    if(c.state==='waiting')card(cols[0],c.name,about(c,'Waiting for you'),c.color);
    else if(c.state==='error')card(cols[0],c.name,about(c,'Last run failed'),c.color,true);
    else if(c.state==='stuck'||c.state==='slow')card(cols[0],c.name,about(c,c.doing),c.color,c.state==='stuck');
    else if(c.state==='working')card(cols[1],c.name,about(c,c.doing+(c.size?' · '+c.size:'')),c.color);
  });
  agents.filter(function(a){return a.last&&a.last.status==='done'&&a.last.finishedAt;})
    .sort(function(x,y){return Date.parse(y.last.finishedAt)-Date.parse(x.last.finishedAt);})
    .slice(0,8).forEach(function(a){card(cols[2],a.name,about(chars[a.id],'Finished '+ago(a.last.finishedAt)),chars[a.id].color);});
  cols.forEach(function(e){if(!e.children.length){var p=document.createElement('div');p.className='empty';p.textContent='Empty';e.appendChild(p);}});
}
function paintNeed(){
  var need=document.getElementById('need'),body=document.getElementById('needBody');
  var lines=[];
  Object.keys(chars).forEach(function(k){
    var c=chars[k],where=c.boxName?' ('+c.boxName+')':'';
    if(c.state==='waiting')lines.push(c.name+where+' is waiting for you.');
    if(c.state==='stuck')lines.push(c.name+where+' looks stuck ('+c.size+'). Stop it in Rerun.');
  });
  need.classList.toggle('on',lines.length>0);
  body.innerHTML='';
  lines.forEach(function(t){var p=document.createElement('p');p.textContent=t;body.appendChild(p);});
  if(lines.length){var l=document.createElement('a');l.href='https://app.rerun.build';l.target='_blank';l.rel='noopener';l.textContent='Open Rerun';body.appendChild(l);}
}

// ---- sample data, used until a Rerun key is set (or with ?sample) ----
var tickNo=0;
function sample(){
  var boxes=[{id:'a',name:'Sample team A'},{id:'b',name:'Sample team B'},{id:'c',name:'Sample team C'},{id:'d',name:'Sample team D'}];
  var names=['Sample Scout','Sample Writer','Sample Reviewer','Sample Tracker','Sample Editor','Sample Researcher','Sample Drafter','Sample Analyst','Sample Finder','Sample Coordinator'];
  var started=new Date(Date.now()-120000).toISOString(),phase=tickNo++%4;
  var agents=names.map(function(n,i){
    return {id:'s'+i,name:n,box:boxes[i%4].id,status:'idle',waiting:[],running:[],
            last:i%2?{status:'done',finishedAt:new Date(Date.now()-(i+1)*3600000).toISOString()}:null};
  });
  function run(i,tool,steps){agents[i].status='working';agents[i].running=[{runId:'r'+i,startedAt:started,steps:steps,tool:tool,toolCalls:tool?steps*2:0}];}
  run(0,'web_search',3+phase);
  if(phase>0)run(1,null,1);
  if(phase>1)run(2,'review_notes',2);
  run(3,'web_fetch',120+phase*5);
  agents[4].status='waiting_human';agents[4].waiting=['awaiting_approval'];
  agents[5].status='error';
  agents[6].status='switched_off';
  return {checkedAt:new Date().toISOString(),boxes:boxes,agents:agents};
}

// ---- polling ----
var flag=document.getElementById('flag'),timer=null,useSample=/[?&]sample/.test(location.search),busy=false;
function setFlag(text,bad){flag.textContent=text;flag.style.color=bad?'var(--red)':'';}
function schedule(ms){clearTimeout(timer);timer=setTimeout(poll,ms);}
function poll(){
  if(document.hidden||busy)return;   // only ask while the page is on screen
  if(useSample){apply(sample());setFlag('Sample data: not connected to Rerun');schedule(6000);return;}
  busy=true;
  fetch('/api/rooms',{headers:{accept:'application/json'}}).then(function(res){
    if(res.status===401){location.href='/login.html';return null;}
    return res.json().then(function(data){return {status:res.status,data:data};});
  }).then(function(r){
    busy=false;
    if(!r)return;
    if(r.status===200){apply(r.data);setFlag('Live from Rerun, updated '+new Date().toLocaleTimeString());schedule(5000);}
    else if(r.data.error==='no_key'){useSample=true;poll();}
    else{setFlag((r.data.error||'Something went wrong')+'. Retrying.',true);schedule(30000);}
  }).catch(function(){busy=false;setFlag('Could not reach the dashboard. Retrying.',true);schedule(30000);});
}
document.addEventListener('visibilitychange',function(){if(document.hidden)clearTimeout(timer);else poll();});

var yaw=0.34,zoom=1.07,dragX=null;
stage.addEventListener('pointerdown',function(e){dragX=e.clientX;stage.classList.add('drag');stage.setPointerCapture(e.pointerId);});
stage.addEventListener('pointerup',function(){dragX=null;stage.classList.remove('drag');});
stage.addEventListener('pointermove',function(e){
  if(dragX!==null){yaw=Math.max(-1.2,Math.min(1.2,yaw-(e.clientX-dragX)*0.005));dragX=e.clientX;frameCam();}
  var rect=stage.getBoundingClientRect(),mx=e.clientX-rect.left,my=e.clientY-rect.top;
  Object.keys(chars).forEach(function(k){var c=chars[k];c.hover=c.sx!==undefined&&Math.abs(c.sx-mx)<18&&Math.abs(c.sy+22-my)<28;});
});
stage.addEventListener('wheel',function(e){e.preventDefault();zoom=Math.max(0.6,Math.min(2.4,zoom*(e.deltaY<0?1.1:0.9)));frameCam();},{passive:false});

var vw=1,vh=1;
function frameCam(){
  var el=0.66,d=60,i,x,y,z,max,q=new THREE.Vector3();
  cam.aspect=vw/vh;
  for(var n=0;n<4;n++){
    cam.position.set(Math.sin(yaw)*Math.cos(el)*d,Math.sin(el)*d,Math.cos(yaw)*Math.cos(el)*d);
    cam.lookAt(0,0,0);cam.updateProjectionMatrix();cam.updateMatrixWorld();
    max=0;
    for(i=0;i<8;i++){x=i&1?FX+0.2:-FX-0.2;y=i&2?1.8:0;z=i&4?FZ+0.2:-FZ-0.2;q.set(x,y,z).project(cam);max=Math.max(max,Math.abs(q.x),Math.abs(q.y));}
    d*=max/0.95;
  }
  d/=zoom;
  cam.position.set(Math.sin(yaw)*Math.cos(el)*d,Math.sin(el)*d,Math.cos(yaw)*Math.cos(el)*d);
  cam.lookAt(0,0,0);cam.updateMatrixWorld();
}
function resize(){vw=stage.clientWidth||1;vh=stage.clientHeight||1;renderer.setSize(vw,vh);frameCam();}
new ResizeObserver(resize).observe(stage);resize();

var v=new THREE.Vector3();
function project(p){v.copy(p).project(cam);return {x:(v.x+1)/2*vw,y:(1-v.y)/2*vh};}

var RING={working:0x2f6fed,waiting:0xe8a200,slow:0xe8a200,stuck:0xd63a3a,error:0xd63a3a};
var last=performance.now(),clock=0;
function tick(now){
  var dt=Math.max(0,Math.min(0.05,(now-last)/1000));last=now;clock+=dt;
  Object.keys(chars).forEach(function(k){
    var c=chars[k],p=c.g.position,moving=c.path.length>0;
    if(moving){
      var t=c.path[0],dx=t.x-p.x,dz=t.z-p.z,d=Math.hypot(dx,dz),step=(reduce?40:5)*dt;
      if(d<=step){p.x=t.x;p.z=t.z;c.path.shift();if(!c.path.length)c.body.rotation.y=0;}
      else{p.x+=dx/d*step;p.z+=dz/d*step;c.body.rotation.y=Math.atan2(dx,dz);}
    }
    var atDesk=!moving&&(c.state==='working'||c.state==='slow'||c.state==='stuck');
    var sitting=!moving&&c.spot&&c.spot.sit;
    var chatting=!moving&&c.spot&&c.spot.face!==undefined&&!atDesk;
    if(atDesk||sitting||(!moving&&c.state==='waiting'))c.body.rotation.y=Math.PI;
    else if(chatting)c.body.rotation.y=c.spot.face+(reduce?0:Math.sin(clock*1.3+c.phase)*0.14);
    var swing=moving&&!reduce?Math.sin(clock*14+c.phase)*0.5:0;
    c.legs[0].rotation.x=sitting?-1.4:swing;c.legs[1].rotation.x=sitting?-1.4:-swing;
    c.body.position.y=sitting?-0.22:chatting&&!reduce?Math.abs(Math.sin(clock*2.4+c.phase))*0.025:reduce?0:moving?Math.abs(Math.sin(clock*14+c.phase))*0.08:atDesk?Math.abs(Math.sin(clock*7+c.phase))*0.04:0;
    c.ring.visible=!moving&&RING[c.state]!==undefined;
    if(c.ring.visible)c.ring.material.color.set(RING[c.state]);
    c.ring.scale.setScalar(c.state==='waiting'||c.state==='stuck'?1+Math.sin(clock*6)*0.18:1);
    var s=project(v.set(p.x,2.45,p.z).clone());
    c.sx=s.x;c.sy=s.y;
    var show=(c.state!=='idle'&&c.state!=='off')||c.hover;
    c.el.style.display=show?'':'none';
    if(show){
      var key=c.name+'|'+c.doing+'|'+c.state;
      if(c.key!==key){
        c.key=key;c.el.textContent=c.name;
        var sm=document.createElement('small');sm.textContent=c.doing||c.boxName;c.el.appendChild(sm);
        c.el.className='tag who'+(c.state==='waiting'||c.state==='slow'?' wait':c.state==='stuck'||c.state==='error'?' bad':c.state==='off'?' off':'');
      }
      c.el.style.left=s.x+'px';c.el.style.top=s.y+'px';
    }
  });
  labels.forEach(function(l){var s=project(l.pos);l.el.style.left=s.x+'px';l.el.style.top=s.y+'px';});
  renderer.render(scene,cam);
  requestAnimationFrame(tick);
}
poll();
requestAnimationFrame(tick);
})();
