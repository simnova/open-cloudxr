import{Matrix4 as lr,Vector3 as cr}from"three";import{BufferAttribute as De,BufferGeometry as ln,ClampToEdgeWrapping as Te,Color as cn,CubeReflectionMapping as mn,CubeUVReflectionMapping as dn,Data3DTexture as ct,DataTexture as hn,DataUtils as bn,DoubleSide as pn,EquirectangularReflectionMapping as fn,FloatType as gn,GLSL3 as vn,Group as yn,InstancedBufferAttribute as Le,InstancedBufferGeometry as Sn,LinearFilter as mt,Matrix3 as xn,Matrix4 as Mn,Mesh as St,MeshDepthMaterial as wn,MeshDistanceMaterial as An,MeshStandardMaterial as Cn,HalfFloatType as Pn,NearestFilter as dt,Quaternion as kn,RGBADepthPacking as Ln,RGBAFormat as ht,ShaderMaterial as In,Sphere as Hn,UniformsLib as bt,UniformsUtils as Tn,Vector2 as xt,Vector3 as Me,Vector4 as Mt}from"three";function Xe(t,e,n,s){if(e.length===0)return 0;let o=s?.out??1.1,r=s?.in??.9,i=s?.presenting?s.presentingMinTier??0:0,a=e.length,u=c=>Math.min(Math.max(c,i),a);if(!(n>=0)){let c=a;for(let m=0;m<e.length;m++)if(t<=e[m]){c=m;break}return u(c)}let l=Math.min(Math.max(Math.trunc(n),0),a);for(;l<a&&t>e[l]*o;)l++;for(;l>0&&t<e[l-1]*r;)l--;return u(l)}function Ke(t,e,n,s){if(!(n>0&&n<Math.PI))throw new Error("select-lod-tier: vertical fov must be in (0, pi)");if(!(s>0))throw new Error("select-lod-tier: viewport height must be positive");if(!(t>0))return 0;if(!(e>0))return 1/0;let o=e*n/(2*s);return o<Math.PI/2?t/Math.tan(o):0}var Gt="CXRH";function Y(t){throw new Error(`strand-hair: ${t}`)}function Rt(t){return String.fromCharCode(t.getUint8(0),t.getUint8(1),t.getUint8(2),t.getUint8(3))}function Je(t){t.byteLength<64&&Y(`too short (${t.byteLength} B)`);let e=new DataView(t);Rt(e)!==Gt&&Y("bad magic"),e.getUint32(4,!0)!==1&&Y(`unsupported version ${e.getUint32(4,!0)}`);let n=e.getUint32(8,!0),s=e.getUint32(12,!0),o=e.getUint32(16,!0),r=e.getUint32(20,!0);(n===0||n>65535)&&Y(`guide count ${n} out of range`),(s<2||s>1024)&&Y(`points per guide ${s} out of range`),(r===0||r>16||o>16777216)&&Y("LOD or child count out of range");let i=e.getFloat32(24,!0),a=e.getFloat32(28,!0),u=e.getFloat32(32,!0),l=e.getFloat32(36,!0),c=[e.getFloat32(40,!0),e.getFloat32(44,!0),e.getFloat32(48,!0)],m=[e.getFloat32(52,!0),e.getFloat32(56,!0),e.getFloat32(60,!0)];for(let M of[i,a,u,l,...c,...m])Number.isFinite(M)||Y("non-finite header value");let d=64,h=n*s*4,f=h*4;t.byteLength<d+f&&Y("truncated guides");let g=new Float32Array(t,d,h);for(let M=0;M<n;M++){let A=0;for(let p=0;p<s;p++){let H=(M*s+p)*4,j=g[H],R=g[H+1],G=g[H+2],D=g[H+3];(!Number.isFinite(j)||!Number.isFinite(R)||!Number.isFinite(G))&&Y(`guide ${M} point ${p} has non-finite position`),(!Number.isFinite(D)||D<0||D>1)&&Y(`guide ${M} point ${p} has w ${D} outside [0,1]`),p===0&&D!==0&&Y(`guide ${M} root has w ${D} (must be 0)`),D<A&&Y(`guide ${M} w decreases at point ${p}`),A=D}}d+=f,t.byteLength<d+o*24&&Y("truncated children");let b=new Uint16Array(o),w=new Uint16Array(o),v=new Uint16Array(o),y=new Float32Array(o),x=new Float32Array(o),k=new Uint32Array(o),P=new Float32Array(o),J=new Float32Array(o);for(let M=0;M<o;M++){let A=d+M*24,p=e.getUint16(A,!0),H=e.getUint16(A+2,!0),j=e.getUint16(A+4,!0),R=e.getFloat32(A+8,!0),G=e.getFloat32(A+12,!0),D=e.getUint32(A+16,!0),Z=e.getFloat32(A+20,!0),N=e.getUint16(A+6,!0);(p>=n||H>=n||j>=n)&&Y(`child ${M} references guide out of range`),(!Number.isFinite(R)||!Number.isFinite(G)||!Number.isFinite(Z))&&Y(`child ${M} has non-finite weights`),(R<-1e-6||G<-1e-6||R+G>1+1e-6)&&Y(`child ${M} has invalid weights`),b[M]=p,w[M]=H,v[M]=j,y[M]=R,x[M]=G,k[M]=D,P[M]=Z,J[M]=N===0?1:N/32768}d+=o*24,t.byteLength<d+r*24&&Y("truncated LODs");let V=[];for(let M=0;M<r;M++){let A=d+M*24,p=e.getUint32(A,!0),H=e.getUint32(A+4,!0),j=e.getUint32(A+8,!0),R=e.getFloat32(A+12,!0),G=e.getFloat32(A+16,!0),D=e.getFloat32(A+20,!0),Z=!1,N=!1;D===0||D===4?(Z=!0,N=!0):D===2?Z=!0:D!==1&&Y(`lod ${M} invalid dynamics ${D}`),p!==0&&p!==1&&Y(`lod ${M} unknown source ${p}`),p===0&&(H===0||H>o)&&Y(`lod ${M} strand count ${H} out of range`),p===1&&H!==n&&Y(`lod ${M} guide count mismatch`),(j===0||!(R>0))&&Y(`lod ${M} invalid segments/width`),!Number.isFinite(G)&&G!==1/0&&Y(`lod ${M} bad max distance`),M>0&&G<V[M-1].maxDistance&&Y(`lod ${M} distances not ascending`),V.push({source:p,strands:H,segments:j,widthScale:R,maxDistance:G,physics:Z,gravity:N})}d+=r*24,V[V.length-1].maxDistance!==1/0&&Y("last lod must have +Inf max distance");let q=Et(e,t,d);return{guideCount:n,pointsPerGuide:s,childCount:o,baseWidth:i,tipWidth:a,clump:u,frizz:l,boundsMin:c,boundsMax:m,guides:g,childG0:b,childG1:w,childG2:v,childW0:y,childW1:x,childSeed:k,childLengthScale:P,childWidthScale:J,lods:V,skull:q}}function Et(t,e,n){if(n===e.byteLength)return null;e.byteLength<n+96&&Y("truncated skull chunk"),et(t,n)!=="SKUL"&&Y("unknown trailing data");let s=l=>t.getFloat32(n+4+l*4,!0),o=[s(0),s(1),s(2)],r=[s(3),s(4),s(5)],i=new Float32Array(16);for(let l=0;l<16;l++)i[l]=s(6+l);let a=t.getFloat32(n+92,!0);for(let l of[...o,...r,...i,a])Number.isFinite(l)||Y("non-finite skull value");for(let l of r)l>.01&&l<1||Y(`skull radius ${l} out of range`);a>=0&&a<=1||Y(`scalp tint ${a} out of range`),n+=96;let u=Ot(t,e,n);return{centre:o,radii:r,hairline:i,tint:a,shell:u.shell}}function Ot(t,e,n){if(n===e.byteLength)return{shell:null,end:n};e.byteLength<n+12&&Y("truncated shell chunk"),et(t,n)!=="SHEL"&&Y("unknown trailing data after skull chunk");let s=t.getUint32(n+4,!0),o=t.getUint32(n+8,!0);(s<4||s>64||o<8||o>128)&&Y(`shell size ${s}x${o} out of range`),e.byteLength<n+12+s*o*4&&Y("truncated shell chunk");let r=new Float32Array(s*o);for(let a=0;a<s*o;a++){let u=t.getFloat32(n+12+a*4,!0);u>=.3&&u<=2||Y(`shell k ${u} out of range`),r[a]=u}let i=n+12+s*o*4;return i!==e.byteLength&&Y("unknown trailing data after shell chunk"),{shell:{nEl:s,nAz:o,k:r},end:i}}function et(t,e){return String.fromCharCode(t.getUint8(e),t.getUint8(e+1),t.getUint8(e+2),t.getUint8(e+3))}function Ut(t){t=Math.imul(t,747796405)+2891336453>>>0;let e=Math.imul((t>>>(t>>>28)+4^t)>>>0,277803737)>>>0;return(e>>>22^e)>>>0}function He(t,e){return Ut((t^Math.imul(e,2654435769))>>>0)/4294967296}function Ee(t,e,n){let s=t.pointsPerGuide,o=Math.min(Math.max(n,0),1)*(s-1),r=Math.min(Math.floor(o),s-2),i=o-r,a=(e*s+r)*4,u=t.guides;return[u[a]*(1-i)+u[a+4]*i,u[a+1]*(1-i)+u[a+5]*i,u[a+2]*(1-i)+u[a+6]*i]}function Ze(t,e,n){(!Number.isInteger(e)||e<0||e>=t.childCount)&&Y(`child ${e} out of range`);let s=t.childW0[e],o=t.childW1[e],r=1-s-o,i=n*t.childLengthScale[e],a=[t.childG0[e],t.childG1[e],t.childG2[e]],u=[s,o,r],l=Ee(t,a[0],i),c=Ee(t,a[1],i),m=Ee(t,a[2],i),d=[l,c,m],h=[0,0,0];for(let g=0;g<3;g++){let b=d[g],w=u[g];h[0]+=w*b[0],h[1]+=w*b[1],h[2]+=w*b[2]}let f=t.clump*n;if(h[0]+=(l[0]-h[0])*f,h[1]+=(l[1]-h[1])*f,h[2]+=(l[2]-h[2])*f,t.frizz>0){let g=t.childSeed[e],b=2+3*He(g,8),w=Math.sin(2*Math.PI*(b*n+He(g,0))),v=Math.cos(2*Math.PI*(b*n+He(g,1))),y=t.frizz*n;for(let x=0;x<3;x++){let k=He(g,2+x)*2-1,P=He(g,5+x)*2-1;h[x]=h[x]+y*(w*k+v*P)}}return h}function tt(t,e,n){let s=[[0,0,0,0,0],[0,0,0,0,0],[0,0,0,0,0],[0,0,0,0,0]];for(let u=0;u<e;u++){let l=u*n*4,c=t[l],m=t[l+1],d=t[l+2],h=[2*c,2*m,2*d,1],f=c*c+m*m+d*d;for(let g=0;g<4;g++){for(let b=0;b<4;b++)s[g][b]=s[g][b]+h[g]*h[b];s[g][4]=s[g][4]+h[g]*f}}for(let u=0;u<4;u++){let l=u;for(let d=u+1;d<4;d++)Math.abs(s[d][u])>Math.abs(s[l][u])&&(l=d);let c=s[u];s[u]=s[l],s[l]=c;let m=s[u][u];for(let d=0;d<4;d++){if(d===u)continue;let h=s[d][u]/m;for(let f=u;f<5;f++)s[d][f]=s[d][f]-h*s[u][f]}}let o=s[0][4]/s[0][0],r=s[1][4]/s[1][1],i=s[2][4]/s[2][2],a=s[3][4]/s[3][3];return{centre:[o,r,i],radius:Math.sqrt(Math.max(a+o*o+r*r+i*i,1e-8))}}var Wt=1,Nt=.007,Vt=160,Qe=12e3,Ye=64,$t=14e-5,jt=3;function qt(t,e,n,s){let o=(u,l,c)=>(c*n+l)*e+u,r=t,i=new Float64Array(t.length),a=()=>{let u=r;r=i,i=u};for(let u=0;u<jt;u++){for(let l=0;l<s;l++)for(let c=0;c<n;c++)for(let m=0;m<e;m++)i[o(m,c,l)]=(r[o(Math.max(0,m-1),c,l)]+2*r[o(m,c,l)]+r[o(Math.min(e-1,m+1),c,l)])*.25;a();for(let l=0;l<s;l++)for(let c=0;c<n;c++)for(let m=0;m<e;m++)i[o(m,c,l)]=(r[o(m,Math.max(0,c-1),l)]+2*r[o(m,c,l)]+r[o(m,Math.min(n-1,c+1),l)])*.25;a();for(let l=0;l<s;l++)for(let c=0;c<n;c++)for(let m=0;m<e;m++)i[o(m,c,l)]=(r[o(m,c,Math.max(0,l-1))]+2*r[o(m,c,l)]+r[o(m,c,Math.min(s-1,l+1))])*.25;a()}return r}function nt(t){let e=[t.boundsMin[0],t.boundsMin[1],t.boundsMin[2]],n=[0,1,2].map(y=>Math.max(1e-6,t.boundsMax[y]-e[y])),s=Math.max(n[0],n[1],n[2]),o=Math.max(Nt,s/Vt),r=Math.max(1,Math.ceil(n[0]/o)),i=Math.max(1,Math.ceil(n[1]/o)),a=Math.max(1,Math.ceil(n[2]/o)),u=new Float64Array(r*i*a),l=o*o*o,c=(y,x,k)=>(k*i+x)*r+y,m=(y,x,k,P,J,V,q)=>{let M=Math.hypot(P-y,J-x,V-k);if(!(M>0))return;let A=(y+P)/2,p=(x+J)/2,H=(k+V)/2,j=(A-e[0])/o-.5,R=(p-e[1])/o-.5,G=(H-e[2])/o-.5,D=Math.floor(j),Z=Math.floor(R),N=Math.floor(G),ae=j-D,re=R-Z,L=G-N,X=M*q/l;for(let z=0;z<8;z++){let E=z&1,T=z>>1&1,_=z>>2&1,U=(E?ae:1-ae)*(T?re:1-re)*(_?L:1-L),O=Math.min(r-1,Math.max(0,D+E)),oe=Math.min(i-1,Math.max(0,Z+T)),ne=Math.min(a-1,Math.max(0,N+_));u[c(O,oe,ne)]=u[c(O,oe,ne)]+X*U}},d=t.lods[0],h=Math.min(t.baseWidth*(d?d.widthScale:1),$t);if(!d||d.source===1){let y=t.guideCount,x=Math.min(y,Qe),k=y/Math.max(x,1),P=Math.max(1,Math.floor(t.pointsPerGuide/32));for(let J=0;J<x;J++){let V=Math.min(y-1,Math.floor(J*y/x)),q=0,M=0,A=0,p=!0;for(let j=0;j<t.pointsPerGuide;j+=P){let R=(V*t.pointsPerGuide+j)*4,G=t.guides[R],D=t.guides[R+1],Z=t.guides[R+2];p||m(q,M,A,G,D,Z,h*k),q=G,M=D,A=Z,p=!1}let H=(V*t.pointsPerGuide+t.pointsPerGuide-1)*4;m(q,M,A,t.guides[H],t.guides[H+1],t.guides[H+2],h*k)}}else{let y=d.strands,x=Math.min(t.childCount,Qe),k=y/Math.max(x,1);for(let P=0;P<x;P++){let J=Math.min(t.childCount-1,Math.floor(P*t.childCount/x)),V=Ze(t,J,0);for(let q=1;q<=Ye;q++){let M=Ze(t,J,q/Ye);m(V[0],V[1],V[2],M[0],M[1],M[2],h*k*(t.childWidthScale?.[J]??1)),V=M}}}let f=qt(u,r,i,a),g=r*i*a,b=new Float32Array(g*4),w=new Float32Array(g*4),v=y=>Math.min(1,Math.exp(-Wt*y));for(let y=0;y<g;y++)b[y*4+3]=1,w[y*4+3]=1;for(let y=0;y<a;y++)for(let x=0;x<i;x++){let k=0;for(let P=r-1;P>=0;P--)k+=f[c(P,x,y)]*o,b[c(P,x,y)*4]=v(k);k=0;for(let P=0;P<r;P++)k+=f[c(P,x,y)]*o,w[c(P,x,y)*4]=v(k)}for(let y=0;y<a;y++)for(let x=0;x<r;x++){let k=0;for(let P=i-1;P>=0;P--)k+=f[c(x,P,y)]*o,b[c(x,P,y)*4+1]=v(k);k=0;for(let P=0;P<i;P++)k+=f[c(x,P,y)]*o,w[c(x,P,y)*4+1]=v(k)}for(let y=0;y<i;y++)for(let x=0;x<r;x++){let k=0;for(let P=a-1;P>=0;P--)k+=f[c(x,y,P)]*o,b[c(x,y,P)*4+2]=v(k);k=0;for(let P=0;P<a;P++)k+=f[c(x,y,P)]*o,w[c(x,y,P)*4+2]=v(k)}return{nx:r,ny:i,nz:a,min:e,cell:o,plus:b,minus:w}}var rt=[20,18];function Xt(t,e){let n=0,s=t.pointsPerGuide*4;for(let o=1;o<t.pointsPerGuide;o++){let r=e*s+(o-1)*4,i=r+4;n+=Math.hypot(t.guides[i]-t.guides[r],t.guides[i+1]-t.guides[r+1],t.guides[i+2]-t.guides[r+2])}return n}function st(t){let e=[0,1,2].map(u=>(t.boundsMin[u]+t.boundsMax[u])/2),n=.1+t.frizz;for(let u=0;u<t.guideCount;u++)for(let l=0;l<t.pointsPerGuide;l++){let c=(u*t.pointsPerGuide+l)*4;n=Math.max(n,Math.hypot(t.guides[c]-e[0],t.guides[c+1]-e[1],t.guides[c+2]-e[2]))}for(let u of[t.boundsMin[0],t.boundsMax[0]])for(let l of[t.boundsMin[1],t.boundsMax[1]])for(let c of[t.boundsMin[2],t.boundsMax[2]])n=Math.max(n,Math.hypot(u-e[0],l-e[1],c-e[2]));let s=0;for(let u=0;u<t.guideCount;u++)s+=Xt(t,u);let o=s/t.guideCount,r=2*n,i=[],a=[];for(let u=0;u<t.lods.length-1;u++){let l=t.lods[u],c=o/l.segments,m=2.5*r/Math.max(c,1e-9),d=1*r/Math.max(t.baseWidth*l.widthScale,1e-9),h=2*Math.sqrt(l.strands/(Math.PI*1)),f=rt[Math.min(u,rt.length-1)],g=Math.min(m,d,h,f),b=a[u-1],w=b===void 0?g:Math.min(g,b*.9);i.push({segmentDiameterPx:m,widthDiameterPx:d,densityDiameterPx:h}),a.push(w)}return{boundingRadius:n,averageGuideLength:o,switchDiameterPx:a,constraints:i}}import{Matrix4 as Fe}from"three";var Ae=1/180,Kt=.985,Oe=.9,Zt=9.81,ot=.2,Qt=.005,Yt=1.7,Jt=.25,en=1,tn=4,nn=250,it=270,rn=12,Pe=.05,sn=2,on=3,Ue=.12;function at(t,e){if(t===1)return Uint16Array.of(0);let n=Math.min(t,Math.max(2,Math.floor(e??t))),s=new Uint16Array(n);for(let o=0;o<n;o++)s[o]=Math.round(o*(t-1)/(n-1));return s}function an(t,e){let n=at(t.guideCount,e?.maxSimGuides),s=at(t.pointsPerGuide,e?.maxSimPoints),o=n.length,r=s.length,i=new Float32Array(o*r*4);for(let b=0;b<o;b++){let w=n[b];for(let v=0;v<r;v++){let y=(w*t.pointsPerGuide+s[v])*4;i.set(t.guides.subarray(y,y+4),(b*r+v)*4)}}let a=new Uint16Array(t.guideCount),u=Math.ceil(t.pointsPerGuide/4);for(let b=0;b<t.guideCount;b++){let w=b*t.pointsPerGuide*4,v=0,y=1/0;for(let x=0;x<o;x++){let P=n[x]*t.pointsPerGuide*4,J=t.guides[w]-t.guides[P],V=t.guides[w+1]-t.guides[P+1],q=t.guides[w+2]-t.guides[P+2],M=J*J+V*V+q*q;if(M>=y)continue;let A=0;for(let H=0;H<t.pointsPerGuide;H+=4){let j=w+H*4,R=P+H*4,G=t.guides[j]-t.guides[R],D=t.guides[j+1]-t.guides[R+1],Z=t.guides[j+2]-t.guides[R+2];A+=G*G+D*D+Z*Z}let p=M+.0625*(A/u);p<y&&(y=p,v=x)}a[b]=v}for(let b=0;b<o;b++)a[n[b]]=b;let l=new Uint16Array(t.pointsPerGuide),c=new Uint16Array(t.pointsPerGuide),m=new Float32Array(t.pointsPerGuide),d=0;for(let b=0;b<t.pointsPerGuide;b++){for(;d+1<r-1&&s[d+1]<b;)d++;let w=Math.min(d+1,r-1),v=s[d],y=s[w];l[b]=d,c[b]=w,m[b]=y>v?(b-v)/(y-v):0}let h=new Uint16Array(t.childCount),f=new Uint16Array(t.childCount),g=new Uint16Array(t.childCount);for(let b=0;b<t.childCount;b++)h[b]=a[t.childG0[b]],f[b]=a[t.childG1[b]],g[b]=a[t.childG2[b]];return{data:{...t,guideCount:o,pointsPerGuide:r,guides:i,childG0:h,childG1:f,childG2:g},fullToSimGuide:a,pointLower:l,pointUpper:c,pointMix:m}}var ke=class{guideCount;pointsPerGuide;headCentre;headRadii;boundRadius;restHeadLocal;gravity;wind;pos;prev;target;pred;xold;corr;contact;pin;reach;preload;rest;base;data;sourceGuides;simGuideCount;simPointsPerGuide;fullToSimGuide;pointLower;pointUpper;pointMix;simHeadLocal;reduced;settledHeadLocal=null;settledStart;shellK;shellEl;shellAz;headPrev=new Fe;headCurr=new Fe;headInv=new Fe;mixM=new Fe;preloadMode;ready=!1;constructor(e,n){let s=an(e,n);this.data=s.data;let o=this.data.guideCount,r=this.data.pointsPerGuide;this.guideCount=e.guideCount,this.pointsPerGuide=e.pointsPerGuide,this.simGuideCount=o,this.simPointsPerGuide=r,this.sourceGuides=e.guides,this.fullToSimGuide=s.fullToSimGuide,this.pointLower=s.pointLower,this.pointUpper=s.pointUpper,this.pointMix=s.pointMix,this.simHeadLocal=new Float32Array(o*r*3),this.reduced=o!==e.guideCount||r!==e.pointsPerGuide,this.settledStart=n?.settledStart!==!1,this.gravity=n?.gravity??!0,this.wind=n?.wind??.5,this.preloadMode=n?.preload??"root-preserving",this.pos=new Float64Array(o*r*3),this.prev=new Float64Array(o*r*3),this.target=new Float64Array(o*r*3),this.pred=new Float64Array(o*r*3),this.xold=new Float64Array(o*r*3),this.corr=new Float64Array(o*(r+1)*3),this.contact=new Uint8Array(o*r),this.pin=new Uint8Array(o*r),this.reach=new Float64Array(o*r);for(let a=0;a<o;a++){for(let u=0;u<r;u++){let l=this.data.guides[(a*r+u)*4+3];this.pin[a*r+u]=l<=0||u===0?1:0}for(let u=1;u<r;u++){let l=(a*r+u)*4,c=Math.hypot(this.data.guides[l]-this.data.guides[l-4],this.data.guides[l+1]-this.data.guides[l-3],this.data.guides[l+2]-this.data.guides[l-2]);this.reach[a*r+u]=this.reach[a*r+u-1]+c*Jt}}if(e.skull){let a=e.skull.centre,u=e.skull.radii;this.headCentre=[a[0],a[1],a[2]],this.headRadii=[u[0]+.001,u[1]+.001,u[2]+.001],this.shellK=e.skull.shell?e.skull.shell.k:null,this.shellEl=e.skull.shell?e.skull.shell.nEl:0,this.shellAz=e.skull.shell?e.skull.shell.nAz:0}else{let a=tt(e.guides,e.guideCount,e.pointsPerGuide);this.headCentre=a.centre;let u=a.radius*.98;this.headRadii=[u,u,u],this.shellK=null,this.shellEl=0,this.shellAz=0}let i=0;for(let a=0;a<e.guideCount;a++)for(let u=0;u<e.pointsPerGuide;u++){let l=(a*e.pointsPerGuide+u)*4,c=e.guides[l]-this.headCentre[0],m=e.guides[l+1]-this.headCentre[1],d=e.guides[l+2]-this.headCentre[2],h=Math.sqrt(c*c+m*m+d*d);h>i&&(i=h)}this.boundRadius=i+e.frizz+.02,this.rest=new Float32Array(this.data.guides),this.restHeadLocal=new Float32Array(e.guides),this.base=new Float32Array(this.rest),this.preload=new Float64Array(o*r*3),this.gravity&&this.preloadMode==="root-preserving"&&(this.captureLiftedMainShape(),this.smoothLiftedBase()),this.gravity&&this.preloadMode==="straightened"&&this.straightenBase(!1),this.gravity&&this.preloadMode!=="none"&&(this.calibratePreload(),this.smoothPreload(),this.preloadMode==="root-preserving"&&this.coherePreload(),this.settledStart&&this.captureSettledEquilibrium())}captureSettledEquilibrium(){let e=[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1],n=this.wind;this.wind=0,this.pose(e,!0);for(let s=0;s<it;s++){let o=s/90;this.substep(e,e,o,Ae),this.substep(e,e,o+Ae,Ae)}this.settledHeadLocal=new Float32Array(this.pos),this.wind=n}straightenBase(e){let n=this.simGuideCount,s=this.simPointsPerGuide;for(let o=0;o<sn;o++){let r=this.base;for(let i=0;i<n;i++){let a=this.preloadMode==="root-preserving"?2:1;for(let u=a;u<s-1;u++){if(this.pin[i*s+u]===1||e&&u===1)continue;let l=(i*s+u)*4;for(let c=0;c<3;c++){let m=r[l-4+c],d=r[l+c],h=r[l+4+c];this.base[l+c]=d*.5+(m+h)/2*.5}}}}}captureLiftedMainShape(){let e=this.simGuideCount,n=this.simPointsPerGuide,s=this.wind;this.wind=0;let o=[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];this.pose(o,!0);for(let i=0;i<it;i++){let a=i/90;this.substep(o,o,a,Ae),this.substep(o,o,a+Ae,Ae)}let r=this.rest;for(let i=0;i<e;i++){let a=(i*n+n-1)*3,u=(i*n+n-1)*4,l=r[u]-this.pos[a],c=r[u+1]-this.pos[a+1],m=r[u+2]-this.pos[a+2];for(let d=0;d<n;d++){let h=d/(n-1),f=(i*n+d)*3,g=(i*n+d)*4;d===1?(this.base[g]=(this.pos[f]+l*h)*.75+r[g]*.25,this.base[g+1]=(this.pos[f+1]+c*h)*.75+r[g+1]*.25,this.base[g+2]=(this.pos[f+2]+m*h)*.75+r[g+2]*.25):(this.base[g]=this.pos[f]+l*h,this.base[g+1]=this.pos[f+1]+c*h,this.base[g+2]=this.pos[f+2]+m*h)}}this.wind=s}smoothLiftedBase(){let e=this.simGuideCount,n=this.simPointsPerGuide,s=new Float32Array(this.base);for(let o=0;o<e;o++)for(let r=2;r<n-1;r++){if(this.pin[o*n+r]===1)continue;let i=(o*n+r)*4;for(let a=0;a<3;a++){let u=(s[i-4+a]+s[i+4+a])/2;this.base[i+a]=s[i+a]*.75+u*.25}}}smoothPreload(){let e=this.simGuideCount,n=this.simPointsPerGuide,s=this.preloadMode==="root-preserving"?on:1;for(let o=0;o<s;o++){let r=this.preloadMode==="root-preserving"?new Float64Array(this.preload):this.preload;for(let i=0;i<e;i++){let a=this.preload[(i*n+n-1)*3],u=this.preload[(i*n+n-1)*3+1],l=this.preload[(i*n+n-1)*3+2];for(let c=1;c<n-1;c++){if(this.pin[i*n+c]===1)continue;let m=(i*n+c)*3,d=r[m-3],h=r[m-2],f=r[m-1],g=r[m],b=r[m+1],w=r[m+2],v=r[m+3],y=r[m+4],x=r[m+5];this.preload[m]=(d+g*2+v)/4,this.preload[m+1]=(h+b*2+y)/4,this.preload[m+2]=(f+w*2+x)/4}this.preload[(i*n+n-1)*3]=a,this.preload[(i*n+n-1)*3+1]=u,this.preload[(i*n+n-1)*3+2]=l}}}coherePreload(){let e=this.simGuideCount,n=this.simPointsPerGuide,s=Array.from({length:e},()=>new Set);for(let r=0;r<this.data.childCount;r++){let i=[this.data.childG0[r],this.data.childG1[r],this.data.childG2[r]];for(let a=0;a<3;a++)for(let u=a+1;u<3;u++)i[a]!==i[u]&&(s[i[a]].add(i[u]),s[i[u]].add(i[a]))}let o=new Float64Array(this.preload);for(let r=0;r<e;r++){let i=s[r];if(i.size!==0)for(let a=2;a<n-1;a++){if(this.pin[r*n+a]===1)continue;let u=(r*n+a)*3;for(let l=0;l<3;l++){let c=0;for(let d of i)c+=o[(d*n+a)*3+l];let m=c/i.size;this.preload[u+l]=o[u+l]*.65+m*.35}}}}calibratePreload(){let e=this.simGuideCount,n=this.simPointsPerGuide,s=this.base,o=this.wind;this.wind=0;let r=[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];for(let i=0;i<tn;i++){for(let u=0;u<e;u++)for(let l=0;l<n;l++){let c=(u*n+l)*4,m=(u*n+l)*3,d=s[c],h=s[c+1],f=s[c+2];this.pos[m]=d,this.pos[m+1]=h,this.pos[m+2]=f,this.prev[m]=d,this.prev[m+1]=h,this.prev[m+2]=f}for(let u=0;u<nn;u++){let l=u/90;this.substep(r,r,l,Ae),this.substep(r,r,l+Ae,Ae)}let a=0;for(let u=0;u<e;u++)for(let l=0;l<n;l++){let c=u*n+l,m=c*3;if(this.pin[c]===1){this.preload[m]=0,this.preload[m+1]=0,this.preload[m+2]=0;continue}let d=c*4,h=this.pos[m]-s[d],f=this.pos[m+1]-s[d+1],g=this.pos[m+2]-s[d+2],b=Math.max(-Pe,Math.min(Pe,this.preload[m]-h)),w=Math.max(-Pe,Math.min(Pe,this.preload[m+1]-f)),v=Math.max(-Pe,Math.min(Pe,this.preload[m+2]-g));this.preload[m]=b,this.preload[m+1]=w,this.preload[m+2]=v;let y=Math.sqrt(h*h+f*f+g*g);y>a&&(a=y)}if(a<2e-4)break}this.wind=o}reset(){this.pose(this.headCurr.elements)}step(e,n,s,o,r=180){this.ready||(this.headCurr.copy(e),this.headPrev.copy(e),this.pose(this.headCurr.elements),this.ready=!0);let i=1/Math.max(1,r),a=n>0?Math.min(Math.round(n/i),4):0;this.headPrev.copy(this.headCurr),this.headCurr.copy(e);let u=this.headPrev.elements,l=this.headCurr.elements,c=n>0?1-a*i/n:0,m=1-en*a*i/this.headTravel(u,l),d=Math.max(c,m);d>.1&&this.carry(Math.min(d,1));for(let h=0;h<a;h++){let f=(h+1)/a,g=this.mixM.elements;for(let b=0;b<16;b++)g[b]=u[b]+(l[b]-u[b])*f;this.mixMToInv(),this.substep(this.mixM.elements,this.headInv.elements,s-n+n*(h+1)/a,i,o)}this.headInv.copy(this.headCurr).invert()}writeHeadLocal(e){let n=this.headInv.elements,s=this.simGuideCount,o=this.simPointsPerGuide;if(!this.reduced){for(let i=0;i<s;i++)for(let a=0;a<o;a++){let u=(i*o+a)*3,l=this.pos[u],c=this.pos[u+1],m=this.pos[u+2],d=(i*o+a)*4;e[d]=n[0]*l+n[4]*c+n[8]*m+n[12],e[d+1]=n[1]*l+n[5]*c+n[9]*m+n[13],e[d+2]=n[2]*l+n[6]*c+n[10]*m+n[14],e[d+3]=1}return}for(let i=0;i<s*o;i++){let a=i*3,u=this.pos[a],l=this.pos[a+1],c=this.pos[a+2];this.simHeadLocal[a]=n[0]*u+n[4]*l+n[8]*c+n[12],this.simHeadLocal[a+1]=n[1]*u+n[5]*l+n[9]*c+n[13],this.simHeadLocal[a+2]=n[2]*u+n[6]*l+n[10]*c+n[14]}let r=this.pointsPerGuide;for(let i=0;i<this.guideCount;i++){let a=this.fullToSimGuide[i];for(let u=0;u<r;u++){let l=this.pointLower[u],c=this.pointUpper[u],m=this.pointMix[u],d=(a*o+l)*3,h=(a*o+c)*3,f=(a*o+l)*4,g=(a*o+c)*4,b=(i*r+u)*4;for(let w=0;w<3;w++){let v=this.simHeadLocal[d+w]-this.rest[f+w],y=this.simHeadLocal[h+w]-this.rest[g+w];e[b+w]=this.sourceGuides[b+w]+v+(y-v)*m}e[b+3]=1}}}headTravel(e,n){let[s,o,r]=this.headCentre,i=1e-9;for(let a of[0,.25]){let u=0;for(let l=0;l<3;l++){let c=(n[l]-e[l])*s+(n[l+4]-e[l+4])*(o-a)+(n[l+8]-e[l+8])*r+n[l+12]-e[l+12];u+=c*c}i=Math.max(i,Math.sqrt(u))}return i}carry(e){let n=this.headPrev.elements,s=this.headCurr.elements,o=this.mixM.elements;for(let i=0;i<16;i++)o[i]=n[i]+(s[i]-n[i])*e;let r=this.headInv.copy(this.headPrev).invert().premultiply(this.mixM).elements;for(let i of[this.pos,this.prev])for(let a=0;a<i.length;a+=3){let u=i[a],l=i[a+1],c=i[a+2];i[a]=r[0]*u+r[4]*l+r[8]*c+r[12],i[a+1]=r[1]*u+r[5]*l+r[9]*c+r[13],i[a+2]=r[2]*u+r[6]*l+r[10]*c+r[14]}this.headPrev.copy(this.mixM)}mixMToInv(){this.headInv.copy(this.mixM).invert()}pose(e,n=!1){let s=this.simGuideCount,o=this.simPointsPerGuide,r=this.rest,i=n?null:this.settledHeadLocal;for(let a=0;a<s;a++)for(let u=0;u<o;u++){let l=(a*o+u)*4,c=(a*o+u)*3,m=i?i[c]:r[l],d=i?i[c+1]:r[l+1],h=i?i[c+2]:r[l+2],f=e[0]*m+e[4]*d+e[8]*h+e[12],g=e[1]*m+e[5]*d+e[9]*h+e[13],b=e[2]*m+e[6]*d+e[10]*h+e[14];this.pos[c]=f,this.pos[c+1]=g,this.pos[c+2]=b,this.prev[c]=f,this.prev[c+1]=g,this.prev[c+2]=b}}substep(e,n,s,o,r){let i=this.simGuideCount,a=this.simPointsPerGuide,u=this.rest,l=this.gravity&&this.preloadMode!=="none"?this.base:u,c=this.gravity?-Zt:0,m=.8*this.wind,d=.35*this.wind,h=o/Ae,f=Kt**h,g=e[5];g>1?g=1:g<0&&(g=0);let b=!this.gravity||this.preloadMode==="none"||g<=0?0:g>=1?1:g**rn;for(let w=0;w<i;w++){let v=w*a;for(let A=0;A<a;A++){let p=(v+A)*4,H=(v+A)*3,j=l[p]+this.preload[H]*b,R=l[p+1]+this.preload[H+1]*b,G=l[p+2]+this.preload[H+2]*b;this.target[H]=e[0]*j+e[4]*R+e[8]*G+e[12],this.target[H+1]=e[1]*j+e[5]*R+e[9]*G+e[13],this.target[H+2]=e[2]*j+e[6]*R+e[10]*G+e[14]}let y=v*3;this.pred[y]=this.target[y],this.pred[y+1]=this.target[y+1],this.pred[y+2]=this.target[y+2],this.xold[y]=this.target[y],this.xold[y+1]=this.target[y+1],this.xold[y+2]=this.target[y+2];for(let A=1;A<a;A++){let p=(v+A)*3;this.contact[v+A]=0,this.xold[p]=this.pos[p],this.xold[p+1]=this.pos[p+1],this.xold[p+2]=this.pos[p+2];let H=u[(v+A)*4+3];if(this.pin[v+A]===1){this.pred[p]=this.target[p],this.pred[p+1]=this.target[p+1],this.pred[p+2]=this.target[p+2],this.xold[p]=this.target[p],this.xold[p+1]=this.target[p+1],this.xold[p+2]=this.target[p+2];continue}let j=.55+.45*Math.sin(s*Yt+w*.37+H*2.1),R=m*(j*H),G=d*(j*H),D=this.pos[p],Z=this.pos[p+1],N=this.pos[p+2],ae=D+(D-this.prev[p])*f+R*o*o,re=Z+(Z-this.prev[p+1])*f+c*o*o,L=N+(N-this.prev[p+2])*f+G*o*o,X=ot+(Qt-ot)*H,z=Math.min(1,X*h*h);ae+=(this.target[p]-ae)*z,re+=(this.target[p+1]-re)*z,L+=(this.target[p+2]-L)*z;let E=ae-this.target[p],T=re-this.target[p+1],_=L-this.target[p+2],U=Math.sqrt(E*E+T*T+_*_),O=U>this.reach[v+A]?this.reach[v+A]/U:1;this.pred[p]=this.target[p]+E*O,this.pred[p+1]=this.target[p+1]+T*O,this.pred[p+2]=this.target[p+2]+_*O}let x=this.headCentre[0],k=this.headCentre[1],P=this.headCentre[2],J=this.headRadii[0],V=this.headRadii[1],q=this.headRadii[2],M=w*(a+1)*3;this.corr.fill(0,M,M+(a+1)*3);for(let A=1;A<a;A++){if(this.pin[v+A]===1)continue;let p=(v+A)*3,H=(v+A-1)*3,j=(v+A)*4,R=(v+A-1)*4,G=l[j]-l[R],D=l[j+1]-l[R+1],Z=l[j+2]-l[R+2],N=Math.sqrt(G*G+D*D+Z*Z),ae=this.pred[p]-this.pred[H],re=this.pred[p+1]-this.pred[H+1],L=this.pred[p+2]-this.pred[H+2],X=Math.sqrt(ae*ae+re*re+L*L);if(X>1e-7)ae/=X,re/=X,L/=X;else{let F=Math.sqrt(G*G+1e-12+Z*Z)||1;ae=G/F,re=-1e-6/F,L=Z/F}let z=this.pred[H]+ae*N,E=this.pred[H+1]+re*N,T=this.pred[H+2]+L*N,_=n[0]*z+n[4]*E+n[8]*T+n[12],U=n[1]*z+n[5]*E+n[9]*T+n[13],O=n[2]*z+n[6]*E+n[10]*T+n[14],oe=(_-x)/J,ne=(U-k)/V,ge=(O-P)/q,ue=Math.sqrt(oe*oe+ne*ne+ge*ge),pe=ue>1e-6&&this.shellK?this.shellAt(oe/ue,ne/ue,ge/ue):1;if(ue<pe&&ue>1e-6){let F=pe/ue;_=x+(_-x)*F,U=k+(U-k)*F,O=P+(O-P)*F,z=e[0]*_+e[4]*U+e[8]*O+e[12],E=e[1]*_+e[5]*U+e[9]*O+e[13],T=e[2]*_+e[6]*U+e[10]*O+e[14];let I=z-this.pred[H],$=E-this.pred[H+1],S=T-this.pred[H+2],W=Math.sqrt(I*I+$*$+S*S),Q=W>1e-7?N/W:0;I*=Q,$*=Q,S*=Q,z=this.pred[H]+I,E=this.pred[H+1]+$,T=this.pred[H+2]+S,_=n[0]*z+n[4]*E+n[8]*T+n[12],U=n[1]*z+n[5]*E+n[9]*T+n[13],O=n[2]*z+n[6]*E+n[10]*T+n[14]}let C=!1;if(r)for(let F=0;F+6<r.length;F+=7){let I=r[F],$=r[F+1],S=r[F+2],W=r[F+3],Q=r[F+4],K=r[F+5],te=r[F+6];if(_<Math.min(I,W)-te||_>Math.max(I,W)+te||U<Math.min($,Q)-te||U>Math.max($,Q)+te||O<Math.min(S,K)-te||O>Math.max(S,K)+te)continue;let me=W-I,ie=Q-$,de=K-S,le=me*me+ie*ie+de*de,fe=le>1e-12?Math.max(0,Math.min(1,((_-I)*me+(U-$)*ie+(O-S)*de)/le)):0,ee=I+me*fe,he=$+ie*fe,se=S+de*fe,ce=_-ee,ve=U-he,be=O-se,xe=Math.sqrt(ce*ce+ve*ve+be*be);if(!(xe<te))continue;xe<1e-8&&(Math.abs(me)<Math.abs(ie)?(ce=0,ve=-de,be=ie):(ce=-de,ve=0,be=me),xe=Math.sqrt(ce*ce+ve*ve+be*be)||1);let we=te/xe;_=ee+ce*we,U=he+ve*we,O=se+be*we,C=!0}C&&(z=e[0]*_+e[4]*U+e[8]*O+e[12],E=e[1]*_+e[5]*U+e[9]*O+e[13],T=e[2]*_+e[6]*U+e[10]*O+e[14],this.contact[v+A]=1);let B=M+A*3;this.corr[B]=z-this.pred[p],this.corr[B+1]=E-this.pred[p+1],this.corr[B+2]=T-this.pred[p+2],this.pred[p]=z,this.pred[p+1]=E,this.pred[p+2]=T}for(let A=0;A<a;A++){let p=(v+A)*3;if(this.pos[p]=this.pred[p],this.pos[p+1]=this.pred[p+1],this.pos[p+2]=this.pred[p+2],this.pin[v+A]===1)this.prev[p]=this.pred[p],this.prev[p+1]=this.pred[p+1],this.prev[p+2]=this.pred[p+2];else if(this.contact[v+A]===1)this.prev[p]=this.pred[p]-(this.pred[p]-this.xold[p])*Ue,this.prev[p+1]=this.pred[p+1]-(this.pred[p+1]-this.xold[p+1])*Ue,this.prev[p+2]=this.pred[p+2]-(this.pred[p+2]-this.xold[p+2])*Ue;else{let H=M+(A+1)*3;this.prev[p]=this.xold[p]+Oe*this.corr[H],this.prev[p+1]=this.xold[p+1]+Oe*this.corr[H+1],this.prev[p+2]=this.xold[p+2]+Oe*this.corr[H+2]}}}}shellAt(e,n,s){let o=this.shellK,r=this.shellEl,i=this.shellAz,a=Math.atan2(e,s),u=Math.asin(Math.min(Math.max(n,-1),1)),l=(a+Math.PI)/(2*Math.PI)*i-.5,c=Math.min(Math.max((u+Math.PI/2)/Math.PI*r-.5,0),r-1),m=Math.floor(l),d=l-m,h=((m%i+i)%i+i)%i,f=(h+1)%i,g=Math.min(Math.floor(c),r-2),b=c-g,w=o[g*i+h],v=o[g*i+f],y=o[(g+1)*i+h],x=o[(g+1)*i+f];return(w*(1-d)+v*d)*(1-b)+(y*(1-d)+x*d)*b}};var ut={maxSimGuides:256,maxSimPoints:20};function ze(t){return{maxSimGuides:Math.min(t.guideCount,ut.maxSimGuides),maxSimPoints:ut.maxSimPoints}}function We(t,e){return t<=0?{substepHz:90,cadence:1}:t===1?{substepHz:180,cadence:e&&e.guideCount*e.pointsPerGuide>1e5?7:5}:null}function un(t,e,n){e.fromArray(n.matrix),t.gravity=n.gravity,n.reset&&(t.step(e,0,n.time),t.reset()),t.step(e,n.dt,n.time,n.capsules,n.substepHz),t.writeHeadLocal(n.out)}function lt(t,e){let n=typeof globalThis.location<"u"&&new URLSearchParams(globalThis.location.search).get("openclinxrDeterministicCapture")==="1";if(typeof Worker>"u"||n){let u=new ke(t,{wind:0,...ze(t)}),l=new Float32Array(t.guideCount*t.pointsPerGuide*4);return{step(c,m,d,h,f,g,b){let w={matrix:new Float64Array(c.elements),dt:m,time:d,gravity:h,reset:f,substepHz:g,out:l};b&&(w.capsules=b),un(u,c.clone(),w),e(l)},dispose(){}}}let s=new Worker(new URL("./strand-hair-worker.js",import.meta.url),{type:"module"});s.postMessage({data:t});let o=new Float32Array(t.guideCount*t.pointsPerGuide*4),r=0,i=!1,a=!1;return s.onmessage=u=>{o=u.data,a||e(o),a=!1},{step(u,l,c,m,d,h,f){if(r+=l,d&&(i=!0,a=o===null),!o)return;let g={matrix:new Float64Array(u.elements),dt:r,time:c,gravity:m,reset:i,substepHz:h,out:o};f&&(g.capsules=f),s.postMessage({step:g},[o.buffer]),o=null,r=0,i=!1},dispose(){s.terminate()}}}function Se(t){let e=String(t);return e.includes(".")||e.includes("e")?e:`${e}.0`}var pt=.0035,ft=1.3,_n=.38,Bn=.7,Fn=.5,zn=.04,Dn=.05;function Gn(t){let e=t.pointsPerGuide,n=t.guides,s=0;for(let o=0;o<t.guideCount;o++){let r=o*e*4,i=0;for(let a=1;a<e;a++){let u=r+a*4,l=n[u]-n[u-4],c=n[u+1]-n[u-3],m=n[u+2]-n[u-2];i+=Math.hypot(l,c,m)}i>s&&(s=i)}return s}function Rn(t){return t.lods.length===0||!t.lods.every(e=>!e.physics)?!1:Gn(t)<=Dn+1e-9}var wt=`
uniform sampler2D uGuideTex;
uniform int uPoints;
uniform float uSource;
uniform float uSegments;
uniform float uClump;
uniform float uFrizz;
uniform int uBodyCapsuleCount;
uniform vec4 uBodyCapsuleA[6];
uniform vec3 uBodyCapsuleB[6];
uniform float uBodyProjection;

in vec3 aGuide;
in vec2 aWeight;
in uint aSeed;
in float aLen;
in float aWidthScale;
in vec3 aRoot;

uint hairPcg(uint v) {
  v = v * 747796405u + 2891336453u;
  uint word = ((v >> ((v >> 28u) + 4u)) ^ v) * 277803737u;
  return (word >> 22u) ^ word;
}

float hairRand(uint seed, uint k) {
  return float(hairPcg(seed ^ (k * 0x9E3779B9u))) * (1.0 / 4294967296.0);
}

vec3 hairGuideAt(float g, float s) {
  float x = clamp(s, 0.0, 1.0) * float(uPoints - 1);
  float fi = floor(x);
  uint i0 = uint(min(fi, float(uPoints - 2)));
  float f = x - fi;
  vec3 a = texelFetch(uGuideTex, ivec2(int(i0), int(g + 0.5)), 0).xyz;
  vec3 b = texelFetch(uGuideTex, ivec2(int(i0) + 1, int(g + 0.5)), 0).xyz;
  return mix(a, b, f);
}

vec3 hairProjectBody(vec3 p) {
  if (uBodyProjection < 0.5) return p;
  for (int pass = 0; pass < 2; pass++) {
    for (int i = 0; i < 6; i++) {
      if (i >= uBodyCapsuleCount) break;
      vec3 a = uBodyCapsuleA[i].xyz;
      vec3 b = uBodyCapsuleB[i];
      float radius = uBodyCapsuleA[i].w;
      vec3 ab = b - a;
      float ab2 = dot(ab, ab);
      float u = ab2 > 1e-12 ? clamp(dot(p - a, ab) / ab2, 0.0, 1.0) : 0.0;
      vec3 q = a + ab * u;
      vec3 d = p - q;
      float dl = length(d);
      if (dl < radius) {
        if (dl < 1e-8) {
          d = abs(ab.x) < abs(ab.y) ? vec3(0.0, -ab.z, ab.y) : vec3(-ab.z, 0.0, ab.x);
          dl = max(length(d), 1.0);
        }
        p = q + d * (radius / dl);
      }
    }
  }
  return p;
}

vec3 hairStrandPoint(float t) {
  if (uSource > 0.5) {
    return hairProjectBody(hairGuideAt(aGuide.x, t));
  }
  float w0 = aWeight.x;
  float w1 = aWeight.y;
  float w2 = 1.0 - w0 - w1;
  float s = t * aLen;
  vec3 p0 = hairGuideAt(aGuide.x, s);
  vec3 p1 = hairGuideAt(aGuide.y, s);
  vec3 p2 = hairGuideAt(aGuide.z, s);
  vec3 p = w0 * p0 + w1 * p1 + w2 * p2;
  p += (p0 - p) * (uClump * t);
  if (uFrizz > 0.0) {
    uint sd = aSeed;
    vec3 av = vec3(hairRand(sd, 2u), hairRand(sd, 3u), hairRand(sd, 4u)) * 2.0 - 1.0;
    vec3 bv = vec3(hairRand(sd, 5u), hairRand(sd, 6u), hairRand(sd, 7u)) * 2.0 - 1.0;
    float freq = 2.0 + 3.0 * hairRand(sd, 8u);
    float sa = sin(6.28318530718 * (freq * t + hairRand(sd, 0u)));
    float cb = cos(6.28318530718 * (freq * t + hairRand(sd, 1u)));
    p += uFrizz * t * (sa * av + cb * bv);
  }
  return hairProjectBody(p);
}
`,At=`
uniform vec2 uDrawSize;
uniform float uWidthRoot;
uniform float uWidthTip;

vec4 hairRibbonClip(vec3 p, vec3 pA, vec3 pB, float t, out float coverage) {
  vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
  vec4 clipC = projectionMatrix * mvPosition;
  vec4 clipA = projectionMatrix * (modelViewMatrix * vec4(pA, 1.0));
  vec4 clipB = projectionMatrix * (modelViewMatrix * vec4(pB, 1.0));
  vec2 sA = clipA.xy / max(clipA.w, 1e-4) * uDrawSize;
  vec2 sB = clipB.xy / max(clipB.w, 1e-4) * uDrawSize;
  vec2 dir = sB - sA;
  float dl = length(dir);
  dir = dl > 1e-6 ? dir / dl : vec2(0.0, 1.0);
  vec2 perp = vec2(-dir.y, dir.x);
  float focalPx = projectionMatrix[1][1] * 0.5 * uDrawSize.y;
  float worldW = uWidthRoot * aWidthScale * mix(1.0, uWidthTip, t);
  // Orthographic projections (shadow cameras) have projectionMatrix[3][3] == 1,
  // so pixels per metre stay constant with no perspective distance division.
  float denom = projectionMatrix[3][3] == 1.0 ? 1.0 : max(-mvPosition.z, 1e-4);
  float px = worldW * focalPx / denom;
  // Keep every strand: no stochastic whole-strand culling in the vertex
  // pass. Ribbons draw at least one pixel wide so fragments exist for
  // subpixel strands, and coverage is the true projected width boosted 3x
  // (capped at 1): with opaque nearest-strand compositing a pixel is covered
  // when ANY strand crossing it passes its stable per-strand threshold, so
  // the per-strand pass probability must exceed the single-strand area
  // fraction or the outer layer leaks occlusion-darkened inner strands at
  // most pixels. The boost saturates coverage at 1 where strands project
  // a third of a pixel or more, so near strands draw at full width.
  float drawPx = max(px, 1.0);
  coverage = min(px * 3.0 / drawPx, 1.0);
  clipC.xy += perp * (position.x * (drawPx / uDrawSize)) * clipC.w;
  // Roots lie on the skin: pull depth 4 mm toward the eye so the scalp never covers them.
  vec4 nearer = projectionMatrix * vec4(mvPosition.xy, mvPosition.z + 0.004, 1.0);
  clipC.z = nearer.z / nearer.w * clipC.w;
  return clipC;
}
`,En=`${wt}${At}
uniform vec3 uSkullC;
uniform vec3 uSkullR;
uniform sampler3D uOccPlus;
uniform sampler3D uOccMinus;
uniform vec3 uOccMin;
uniform vec3 uOccSize;

out vec3 vViewPos;
out vec3 vTangentV;
out vec3 vNormalV;
out vec3 vSkullQ;
out vec3 vHeadPos;
out vec3 vOccP;
out vec3 vOccM;
out float vT;
out float vCoverage;
out float vTint;
out float vCoverageThreshold;

#include <fog_pars_vertex>

void main() {
  float t = position.y / uSegments;
  vec3 p = hairStrandPoint(t);
  vec3 pA = hairStrandPoint(max(position.y - 1.0, 0.0) / uSegments);
  vec3 pB = hairStrandPoint(min(position.y + 1.0, uSegments) / uSegments);
  vec3 T = pB - pA;
  float tl = length(T);
  T = tl > 1e-8 ? T / tl : vec3(0.0, -1.0, 0.0);
  vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
  vViewPos = mvPosition.xyz;
  vTangentV = normalize(mat3(modelViewMatrix) * T);
  vec3 radial = p - uSkullC + vec3(0.0, 1e-7, 0.0);
  vNormalV = normalize(mat3(modelViewMatrix) * normalize(radial));
  vSkullQ = radial / uSkullR;
  vHeadPos = p;
  vec3 uvw = clamp((p - uOccMin) / uOccSize, 0.0, 1.0);
  vOccP = texture(uOccPlus, uvw).rgb;
  vOccM = texture(uOccMinus, uvw).rgb;
  vT = t;
  vTint = hairRand(uint(gl_InstanceID) * 2654435761u + 17u, 9u);
  // The child seed keeps the stochastic decision aligned across prefix LODs;
  // instance identity also covers source-guide grooms whose seed attribute is zero.
  uint coverageSeed = aSeed ^ (uint(gl_InstanceID) * 747796405u) ^ 0xA511E9B3u;
  vCoverageThreshold = hairRand(coverageSeed, 19u);
  float coverage;
  vec4 clipC = hairRibbonClip(p, pA, pB, t, coverage);
  vCoverage = coverage;
  gl_Position = clipC;
  #include <fog_vertex>
}
`,On=`
layout(location = 0) out highp vec4 pc_fragColor;
#define gl_FragColor pc_fragColor

uniform vec3 uAlbedo;
uniform float uSpecular;
uniform mat3 uViewToHead;
uniform sampler2D uEnvMap;
uniform samplerCube uEnvCube;
uniform int uEnvMode;
uniform float uEnvIntensity;
uniform vec3 uSkullR;
uniform int uBodyCapsuleCount;
uniform vec4 uBodyCapsuleA[6];
uniform vec3 uBodyCapsuleB[6];

in vec3 vViewPos;
in vec3 vTangentV;
in vec3 vNormalV;
in vec3 vSkullQ;
in vec3 vHeadPos;
in vec3 vOccP;
in vec3 vOccM;
in float vT;
in float vCoverage;
in float vTint;
in float vCoverageThreshold;

#include <common>
#include <lights_pars_begin>
#include <cube_uv_reflection_fragment>
#include <fog_pars_fragment>

// Six-axis baked transmittance: pick each axis by the sign Lh points along,
// weighted by Lh^2 so the weights sum to one for a unit direction.
float hairTransmit(vec3 Lh, vec3 occP, vec3 occM) {
  vec3 pick = mix(occM, occP, step(vec3(0.0), Lh));
  vec3 w = Lh * Lh;
  return dot(w, pick);
}

// Soft ray/ellipsoid visibility. In ellipsoid-normalised space a ray hits when
// its closest approach lies inside the unit sphere; clearance is converted back
// to metres with the conservative shortest radius before applying the penumbra.
float hairSkullVisibility(vec3 q, vec3 Lh) {
  vec3 d = Lh / uSkullR;
  float a = dot(d, d);
  float b = dot(q, d);
  if (a <= 1e-12 || b >= 0.0) return 1.0;
  vec3 closest = q + d * (-b / a);
  float clearance = (length(closest) - 1.0) * min(uSkullR.x, min(uSkullR.y, uSkullR.z));
  return smoothstep(-${Se(pt)}, ${Se(pt)}, clearance);
}

// Cosine-weighted full-sky visibility of the normalised ellipsoid. The skull
// blocks half the weighted sky at its surface and smoothly vanishes with distance.
float hairSkullSky(vec3 q) {
  float distance2 = max(dot(q, q), 1.0);
  float sky = ${Se(ft)} * (1.0 - 0.5 / distance2);
  // Hair hanging below the skull centre is lit by body and ground bounce, so its
  // ambient compensation stays at the on-skull value instead of rising toward unoccluded sky.
  return q.y < 0.0 ? min(sky, ${Se(ft)} * 0.5) : sky;
}

// Escape transmittance accepted from the baked grid falls with normalised distance
// from the skull: at the surface one visual layer still transmits, but at sparse
// hanging tips the grid saturates toward 1 while clump neighbours still occlude.
float hairTransmittanceCap() {
  float d2 = max(dot(vSkullQ, vSkullQ), 1.0);
  return ${Se(_n)} / pow(d2, 0.75);
}

// Ambient and volume scatter next to the neck and shoulders is blocked by the body;
// capsules are the same head-local segments the vertex pass projects strands out of.
float hairBodyOcclusion(vec3 p) {
  float nearest = 1e9;
  for (int i = 0; i < 6; i++) {
    if (i >= uBodyCapsuleCount) break;
    vec3 a = uBodyCapsuleA[i].xyz;
    vec3 ab = uBodyCapsuleB[i] - a;
    float ab2 = dot(ab, ab);
    float u = ab2 > 1e-12 ? clamp(dot(p - a, ab) / ab2, 0.0, 1.0) : 0.0;
    nearest = min(nearest, length(p - (a + ab * u)) - uBodyCapsuleA[i].w);
  }
  if (nearest > 1e8) return 1.0;
  float body = mix(${Se(Fn)}, 1.0, smoothstep(0.0, ${Se(zn)}, nearest));
  // Only lengths hanging well below the skull centre rest against the body; short
  // hair near the neck keeps its full ambient.
  float hanging = 1.0 - smoothstep(-1.4, 0.3, vSkullQ.y);
  return mix(1.0, body, hanging);
}

float hairKk(vec3 T, vec3 H, float exponent) {
  float th = dot(T, H);
  float sinTH = sqrt(max(1.0 - th * th, 0.0));
  return smoothstep(-1.0, 0.0, th) * pow(sinTH, exponent);
}

vec3 hairEnv(vec3 dir) {
  if (uEnvMode == 1) {
    return texture(uEnvCube, dir).rgb;
  }
  if (uEnvMode == 2) {
    vec2 euv = vec2(atan(dir.z, dir.x) * 0.15915494309 + 0.5, asin(clamp(dir.y, -1.0, 1.0)) * 0.31830988618 + 0.5);
    return texture(uEnvMap, euv).rgb;
  }
  return textureCubeUV(uEnvMap, dir, 1.0).rgb;
}

void addHairLight(
  vec3 lightColor, vec3 L, vec3 T1, vec3 T2, vec3 N, vec3 V, float tint,
  vec3 occP, vec3 occM,
  inout vec3 diffIrrad, inout vec3 spec1, inout vec3 spec2, inout vec3 multi) {
  vec3 H = normalize(L + V);
  float diff = mix(0.25, 1.0, saturate(dot(N, L)));
  vec3 Lh = normalize(uViewToHead * L);
  float self = min(hairTransmit(Lh, occP, occM) * hairSkullVisibility(vSkullQ, Lh), hairTransmittanceCap());
  diffIrrad += lightColor * (self * diff);
  spec1 += lightColor * (self * hairKk(T1, H, 120.0));
  spec2 += lightColor * (self * hairKk(T2, H, 24.0) * (0.6 + 0.4 * tint));
  multi += lightColor * (0.35 + 0.65 * sqrt(self));
}

void main() {
  // A2C maps equal alpha values to the same fixed sample mask, so overlapping
  // translucent ribbons never build density. Turn fractional area into an
  // independent, stable per-strand keep/drop decision and let geometric MSAA
  // antialias the opaque kept ribbon edges.
  if (vCoverageThreshold >= vCoverage) discard;
  vec3 T = normalize(vTangentV);
  vec3 N = normalize(vNormalV) * (gl_FrontFacing ? 1.0 : -1.0);
  vec3 V = isOrthographic ? vec3(0.0, 0.0, 1.0) : normalize(-vViewPos);
  vec3 albedo = uAlbedo * (0.88 + 0.24 * vTint);
  float rootAO = mix(${Se(Bn)}, 1.0, smoothstep(0.0, 0.35, vT));
  vec3 T1 = normalize(T + N * (0.10 + 0.06 * vTint));
  vec3 T2 = normalize(T - N * 0.12);
  vec3 diffIrrad = vec3(0.0);
  vec3 spec1 = vec3(0.0);
  vec3 spec2 = vec3(0.0);
  vec3 multi = vec3(0.0);
#if NUM_DIR_LIGHTS > 0
  for (int i = 0; i < NUM_DIR_LIGHTS; i++) {
    IncidentLight irr;
    getDirectionalLightInfo(directionalLights[i], irr);
    addHairLight(irr.color, irr.direction, T1, T2, N, V, vTint, vOccP, vOccM,
      diffIrrad, spec1, spec2, multi);
  }
#endif
#if NUM_POINT_LIGHTS > 0
  for (int i = 0; i < NUM_POINT_LIGHTS; i++) {
    IncidentLight irr;
    getPointLightInfo(pointLights[i], vViewPos, irr);
    if (irr.visible) {
      addHairLight(irr.color, irr.direction, T1, T2, N, V, vTint, vOccP, vOccM,
        diffIrrad, spec1, spec2, multi);
    }
  }
#endif
#if NUM_SPOT_LIGHTS > 0
  for (int i = 0; i < NUM_SPOT_LIGHTS; i++) {
    IncidentLight irr;
    getSpotLightInfo(spotLights[i], vViewPos, irr);
    if (irr.visible) {
      addHairLight(irr.color, irr.direction, T1, T2, N, V, vTint, vOccP, vOccM,
        diffIrrad, spec1, spec2, multi);
    }
  }
#endif
  vec3 indirectIrrad = vec3(0.0);
#if NUM_HEMI_LIGHTS > 0
  for (int i = 0; i < NUM_HEMI_LIGHTS; i++) {
    indirectIrrad += getHemisphereLightIrradiance(hemisphereLights[i], N);
  }
#endif
  indirectIrrad += getAmbientLightIrradiance(ambientLightColor);
  if (uEnvMode > 0) {
    vec3 worldN = inverseTransformDirection(N, viewMatrix);
    indirectIrrad += hairEnv(worldN) * uEnvIntensity * PI;
  }
  float occMean = (vOccP.x + vOccP.y + vOccP.z + vOccM.x + vOccM.y + vOccM.z) / 6.0;
  indirectIrrad *= min(occMean, hairTransmittanceCap()) * hairSkullSky(vSkullQ);
  // Every lobe carries the diffuse 1/PI: white hair then matches a white
  // Lambert surface plus the specular lobes. Three pre-multiplies environment
  // irradiance by PI, hence the PI above before our shared division.
  vec3 directCol = albedo * diffIrrad * RECIPROCAL_PI
    + uSpecular * (spec1 * 0.10 + spec2 * 1.2 * albedo) * RECIPROCAL_PI;
  vec3 rgb = (directCol + albedo * (multi * 0.30 + indirectIrrad) * hairBodyOcclusion(vHeadPos) * RECIPROCAL_PI) * rootAO;
  gl_FragColor = vec4(rgb, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}
`;function Ne(t,e){let n=t.childW0[e],s=t.childW1[e],o=(r,i)=>t.guides[r*t.pointsPerGuide*4+i];return[0,1,2].map(r=>n*o(t.childG0[e],r)+s*o(t.childG1[e],r)+(1-n-s)*o(t.childG2[e],r))}var Un=-1.5;function Wn(t,e){let s=new Map,o=Math.max(1,Math.floor(t.childCount/2e4)),r=(c,m,d)=>`${c},${m},${d}`,i=c=>Math.floor(c/.004);for(let c=0;c<t.childCount;c+=o){let m=Ne(t,c),d=r(i(m[0]),i(m[1]),i(m[2])),h=s.get(d);h?h.push(...m):s.set(d,[...m])}let a=new Float32Array(e.length/3);for(let c=0;c<a.length;c++){let[m,d,h]=[e[c*3],e[c*3+1],e[c*3+2]];for(let f=-1;f<=1;f++)for(let g=-1;g<=1;g++)for(let b=-1;b<=1;b++){let w=s.get(r(i(m)+f,i(d)+g,i(h)+b))??[];for(let v=0;v<w.length;v+=3)Math.hypot(w[v]-m,w[v+1]-d,w[v+2]-h)<.004&&(a[c]=a[c]+1)}}let u=[...a].filter(c=>c>0).sort((c,m)=>c-m),l=u[Math.floor(u.length/2)]??1;return a.map(c=>Math.min(c/l,1))}function Nn(t){let e=[];for(let n=0;n<t.length;n+=9){let s=[0,3,6].map(u=>t.slice(n+u,n+u+3)),o=(u,l)=>u.map((c,m)=>(c+l[m])/2),[r,i,a]=[o(s[0],s[1]),o(s[1],s[2]),o(s[2],s[0])];e.push(...s[0],...r,...a,...r,...s[1],...i,...a,...i,...s[2],...r,...i,...a)}return e}function Vn(t,e,n){let s=t.skull;if(!s||s.tint<=0)return null;let[o,r,i]=s.centre,[a,u,l]=s.radii,c=v=>{let y=(n[v+1]-r)/u;return y/(Math.hypot((n[v]-o)/a,y,(n[v+2]-i)/l)||1)},m=Math.min(...s.hairline)-.05,d=[];for(let v=0;v+8<n.length;v+=9)if(!(Math.max(c(v),c(v+3),c(v+6))<m))for(let y=0;y<9;y++)d.push(n[v+y]);if(d.length===0)return null;let h=Math.max(...s.hairline)<Un,f=h?Nn(d):d,g=new ln;g.setAttribute("position",new De(new Float32Array(f),3)),h&&g.setAttribute("rootCoverage",new De(Wn(t,f),1)),g.computeBoundingSphere();let b=new Cn({color:e.clone().multiplyScalar(.3),roughness:.9,metalness:0,alphaToCoverage:!0});b.onBeforeCompile=v=>{v.uniforms.uSkullCentre={value:new Me(o,r,i)},v.uniforms.uSkullRadii={value:new Me(a,u,l)},v.uniforms.uHairline={value:s.hairline};let y=`uniform vec3 uSkullCentre;
uniform vec3 uSkullRadii;
varying vec3 vSkullDir;
`;v.vertexShader=y+v.vertexShader.replace("#include <beginnormal_vertex>","vec3 objectNormal = normalize((position - uSkullCentre) / (uSkullRadii * uSkullRadii));").replace("#include <begin_vertex>",`#include <begin_vertex>
vSkullDir = (position - uSkullCentre) / uSkullRadii;`).replace("#include <project_vertex>",`#include <project_vertex>
vec4 nearer = projectionMatrix * vec4(mvPosition.xy, mvPosition.z + 0.002, 1.0);
gl_Position.z = nearer.z / nearer.w * gl_Position.w;`),v.fragmentShader=`${y}uniform float uHairline[16];
${v.fragmentShader.replace("#include <alphamap_fragment>",`
vec3 skullDir = normalize(vSkullDir);
float hairBin = (atan(skullDir.x, skullDir.z) + 3.14159265) / 6.2831853 * 16.0 - 0.5;
int hairBin0 = int(floor(hairBin));
float hairline = mix(uHairline[(hairBin0 + 16) % 16], uHairline[(hairBin0 + 17) % 16], fract(hairBin));
diffuseColor.a = smoothstep(hairline, hairline + 0.12, skullDir.y);`)}`,h&&(v.vertexShader=`attribute float rootCoverage;
varying float vRootCoverage;
${v.vertexShader.replace("#include <begin_vertex>",`#include <begin_vertex>
vRootCoverage = rootCoverage;`)}`,v.fragmentShader=`varying float vRootCoverage;
${v.fragmentShader.replace("smoothstep(hairline, hairline + 0.12, skullDir.y)","0.75 * smoothstep(0.1, 0.9, vRootCoverage)")}`)},b.customProgramCacheKey=()=>`strand-hair-scalp${h?"-roots":""}`;let w=new St(g,b);return w.name="strand_hair_scalp",w.receiveShadow=!0,w}function $n(t,e){let n=t.skull;if(!n)return 1;let o=Ne(t,e).map((d,h)=>(d-n.centre[h])/n.radii[h]),[r,i,a]=o;if(a<=0)return 1;let u=(Math.atan2(r,a)+Math.PI)/(2*Math.PI)*16-.5,l=Math.floor(u),c=n.hairline[(l+16)%16]*(1-u+l)+n.hairline[(l+17)%16]*(u-l),m=(i/(Math.hypot(r,i,a)||1)-c-.02)/.16;return Math.min(Math.max(m,.1),1)}var jn=Pn;function gt(t){let e=new Uint16Array(t.length);for(let n=0;n<t.length;n++)e[n]=bn.toHalfFloat(t[n]);return e}function Ct(t,e){let n=new yn,s=e.physics!==!1,o=new ke(t,{gravity:!1,wind:0,...ze(t)}),r=new Float32Array(t.guideCount*t.pointsPerGuide*4);r.set(o.restHeadLocal);let i=new hn(r,t.pointsPerGuide,t.guideCount,ht,gn);i.minFilter=dt,i.magFilter=dt,i.wrapS=Te,i.wrapT=Te,i.needsUpdate=!0;let a=new cn(e.color),u=t.skull?[t.skull.centre[0],t.skull.centre[1],t.skull.centre[2]]:[o.headCentre[0],o.headCentre[1],o.headCentre[2]],l=t.skull?[t.skull.radii[0],t.skull.radii[1],t.skull.radii[2]]:[o.headRadii[0],o.headRadii[1],o.headRadii[2]],c=nt(t),m=new ct(gt(c.plus),c.nx,c.ny,c.nz),d=new ct(gt(c.minus),c.nx,c.ny,c.nz);for(let L of[m,d])L.format=ht,L.type=jn,L.minFilter=mt,L.magFilter=mt,L.wrapS=Te,L.wrapT=Te,L.wrapR=Te,L.needsUpdate=!0;let h=Rn(t),f=h?e.createSkinBinding?.(n)??void 0:void 0;f&&(n.userData.skinBindingStats=f.stats);let g={uBodyProjection:{value:h?0:1},uGuideTex:{value:i},uDrawSize:{value:new xt(2,2)},uViewToHead:{value:new xn},uSkullC:{value:new Me(...u)},uSkullR:{value:new Me(...l)},uOccPlus:{value:m},uOccMinus:{value:d},uOccMin:{value:new Me(...c.min)},uOccSize:{value:new Me(c.nx*c.cell,c.ny*c.cell,c.nz*c.cell)},uEnvMap:{value:null},uEnvCube:{value:null},uEnvMode:{value:0},uEnvIntensity:{value:1},uBodyCapsuleCount:{value:0},uBodyCapsuleA:{value:Array.from({length:6},()=>new Mt)},uBodyCapsuleB:{value:Array.from({length:6},()=>new Me)}},b=new Me((t.boundsMin[0]+t.boundsMax[0])/2,(t.boundsMin[1]+t.boundsMax[1])/2,(t.boundsMin[2]+t.boundsMax[2])/2),w=st(t),v=w.boundingRadius,y=t.lods.map(L=>{let X=L.strands,z=L.segments+1,E=new Sn,T=new Float32Array(z*2*3);for(let S=0;S<z;S++)T[S*6]=-1,T[S*6+1]=S,T[S*6+2]=0,T[S*6+3]=1,T[S*6+4]=S,T[S*6+5]=0;E.setAttribute("position",new De(T,3));let _=new Float32Array(X*3),U=new Float32Array(X*2),O=new Uint32Array(X),oe=new Float32Array(X),ne=new Float32Array(X).fill(1),ge=new Float32Array(X*3);if(L.source===1)for(let S=0;S<X;S++){_[S*3]=S,oe[S]=1;let W=S*t.pointsPerGuide*4;ge[S*3]=t.guides[W],ge[S*3+1]=t.guides[W+1],ge[S*3+2]=t.guides[W+2]}else for(let S=0;S<X;S++){_[S*3]=t.childG0[S],_[S*3+1]=t.childG1[S],_[S*3+2]=t.childG2[S],U[S*2]=t.childW0[S],U[S*2+1]=t.childW1[S],O[S]=t.childSeed[S],oe[S]=O[S]/2**32<$n(t,S)?t.childLengthScale[S]:.06,ne[S]=t.childWidthScale?.[S]??1;let W=Ne(t,S);ge[S*3]=W[0],ge[S*3+1]=W[1],ge[S*3+2]=W[2]}E.setAttribute("aGuide",new Le(_,3)),E.setAttribute("aWeight",new Le(U,2)),E.setAttribute("aSeed",new Le(O,1)),E.setAttribute("aLen",new Le(oe,1)),E.setAttribute("aWidthScale",new Le(ne,1)),E.setAttribute("aRoot",new Le(ge,3));let ue=new Uint16Array(L.segments*6),pe=0;for(let S=0;S<L.segments;S++){let W=S*2,Q=W+1,K=W+2,te=W+3;ue[pe++]=W,ue[pe++]=Q,ue[pe++]=K,ue[pe++]=K,ue[pe++]=Q,ue[pe++]=te}E.setIndex(new De(ue,1)),E.instanceCount=X,E.boundingSphere=new Hn(b.clone(),v);let C=Object.assign(Tn.merge([bt.lights,bt.fog]),g,{uPoints:{value:t.pointsPerGuide},uSource:{value:L.source},uSegments:{value:L.segments},uClump:{value:t.clump},uFrizz:{value:t.frizz},uWidthRoot:{value:t.baseWidth*L.widthScale},uWidthTip:{value:t.tipWidth},uAlbedo:{value:a},uSpecular:{value:e.specular??1}}),B=new In({uniforms:C,vertexShader:En,fragmentShader:On,glslVersion:vn,lights:!0,fog:!0,alphaToCoverage:!0,side:pn,defines:{ENVMAP_TYPE_CUBE_UV:"",CUBEUV_TEXEL_WIDTH:Se(1/336),CUBEUV_TEXEL_HEIGHT:Se(1/256),CUBEUV_MAX_MIP:"6.0"}}),F=new St(E,B);F.castShadow=!0,F.receiveShadow=!1,F.frustumCulled=!0,F.onBeforeRender=(S,W,Q)=>{let K=S.getCurrentViewport(qn);(C.uDrawSize?.value).set(Math.max(K.z,1),Math.max(K.w,1)),Q&&(H.copy(n.matrixWorld).invert().multiply(Q.matrixWorld),(C.uViewToHead?.value).setFromMatrix4(H))},F.onBeforeShadow=S=>{let W=S.getRenderTarget(),Q=C.uDrawSize?.value;W&&Q.set(Math.max(W.width,1),Math.max(W.height,1))};let I=new wn({depthPacking:Ln});yt(I,C),F.customDepthMaterial=I;let $=new An;return yt($,C),F.customDistanceMaterial=$,F.visible=!1,n.add(F),{mesh:F,material:B,uniforms:C,segments:L.segments,physics:L.physics,gravity:L.gravity}}),x=null;e.headTriangles&&(x=Vn(t,a,e.headTriangles),x&&n.add(x));let k=-1,P=null,J=!1,V=!0,q=lt(t,L=>{M||k>=0&&!y[k].physics||(r.set(L),i.needsUpdate=!0,V=!1)}),M=!1,A=new Me,p=new Me,H=new Mn,j=new kn,R=new Me,G=0,D=0,Z=-1;function N(L){k=L;for(let X=0;X<y.length;X++)y[X].mesh.visible=X===L}function ae(L,X){let z=n;for(;z&&!z.isScene;)z=z.parent;let E=z,T=E?.environment??null,_=X.uEnvMode,U=X.uEnvMap,O=X.uEnvCube,oe=X.uEnvIntensity;if(!T?.isTexture){_.value!==0&&(_.value=0,U.value=null,O.value=null);return}let ne=T.mapping===mn?1:T.mapping===fn?2:T.mapping===dn?3:0;if(ne===1)_.value=1,O.value=T,U.value=null;else if(ne===2)_.value=2,U.value=T,O.value=null;else if(ne===3){_.value=3,U.value=T,O.value=null;let ue=T.image?.height??256,pe=L.defines,C=Se(Math.log2(ue)-2),B=Se(1/ue),F=Se(1/(3*Math.max(2**(Math.log2(ue)-2),112)));(pe.CUBEUV_MAX_MIP!==C||pe.CUBEUV_TEXEL_HEIGHT!==B||pe.CUBEUV_TEXEL_WIDTH!==F)&&(pe.CUBEUV_MAX_MIP=C,pe.CUBEUV_TEXEL_HEIGHT=B,pe.CUBEUV_TEXEL_WIDTH=F,L.needsUpdate=!0)}else _.value!==0&&(_.value=0,U.value=null,O.value=null);oe.value=E?.environmentIntensity??1}let re={object:n,update(L,X,z,E){n.updateWorldMatrix(!0,!1),p.setFromMatrixPosition(L.matrixWorld),n.matrixWorld.decompose(A,j,R);let T=(R.x+R.y+R.z)/3||1,_=P??k;if(P===null){A.copy(b).applyMatrix4(n.matrixWorld);let C=p.distanceTo(A),B=L.projectionMatrix.elements[5],F=B>0?2*Math.atan(1/B):Math.PI/3;X.getDrawingBufferSize(vt);let I=Math.max(vt.y,1),$=w.switchDiameterPx.map(S=>Ke(v*T,S,F,I));_=Xe(C,$,k)}_<0&&(_=0),_>=y.length&&(_=y.length-1);let U=y[_];_!==k&&N(_);let O=We(_,t),oe=s&&U.physics&&O!==null,ne=e.bodyCapsules?.(),ge=Math.min(Math.floor((ne?.length??0)/7),6);g.uBodyCapsuleCount.value=ge;let ue=g.uBodyCapsuleA.value,pe=g.uBodyCapsuleB.value;for(let C=0;C<ge;C++){let B=C*7;ue[C].set(ne?.[B],ne?.[B+1],ne?.[B+2],ne?.[B+6]),pe[C].set(ne?.[B+3],ne?.[B+4],ne?.[B+5])}if(oe){let C=Z!==_,B=Z;C&&(D=0,Z=_),G+=z;let F=O.cadence;if(C||F===1||e.deterministicCapture||++D>=F){let I=C&&B>=0?We(B,t)??O:O;q.step(n.matrixWorld,G,E,U.gravity,!J,I.substepHz,ne),G=0,D=0,J=!0}}else G=0,D=0,Z=-1,J=!1,f?(f.apply(r,o.restHeadLocal)&&(i.needsUpdate=!0),V=!1):V||(r.set(o.restHeadLocal),i.needsUpdate=!0,V=!0);ae(U.material,U.uniforms)},setLod(L){if(L==="auto"){P=null;return}if(!Number.isInteger(L)||L<0||L>=y.length)throw new Error(`strand-hair: lod ${L} out of range`);P=L,N(L)},dispose(){M=!0,q.dispose();for(let L of y)L.mesh.customDepthMaterial?.dispose(),L.mesh.customDistanceMaterial?.dispose(),L.mesh.geometry.dispose(),L.material.dispose();x?.geometry.dispose(),x&&x.material.dispose(),i.dispose(),m.dispose(),d.dispose(),n.clear()}};return N(0),re}var qn=new Mt,vt=new xt;function yt(t,e){t.onBeforeCompile=n=>{Object.assign(n.uniforms,e),n.vertexShader=`${wt}
${At}
varying float vStrandCoverage;
varying float vStrandCoverageThreshold;
${n.vertexShader.replace("#include <begin_vertex>","vec3 transformed = hairStrandPoint(position.y / uSegments);").replace("#include <project_vertex>",`
vec3 strandP = transformed;
vec3 strandPA = hairStrandPoint(max(position.y - 1.0, 0.0) / uSegments);
vec3 strandPB = hairStrandPoint(min(position.y + 1.0, uSegments) / uSegments);
float strandCoverage;
vec4 strandClip = hairRibbonClip(strandP, strandPA, strandPB, position.y / uSegments, strandCoverage);
uint strandCoverageSeed = aSeed ^ (uint(gl_InstanceID) * 747796405u) ^ 0xA511E9B3u;
vStrandCoverage = strandCoverage;
vStrandCoverageThreshold = hairRand(strandCoverageSeed, 19u);
vec4 mvPosition = modelViewMatrix * vec4(strandP, 1.0);
gl_Position = strandClip;
`)}`,n.fragmentShader=`varying float vStrandCoverage;
varying float vStrandCoverageThreshold;
${n.fragmentShader.replace("#include <alphatest_fragment>",`#include <alphatest_fragment>
if (vStrandCoverageThreshold >= vStrandCoverage) discard;`)}`},t.customProgramCacheKey=()=>"strand-hair-depth"}import{Matrix4 as Lt,Quaternion as Xn,Vector3 as ye}from"three";var Pt=7,_e=t=>t.toLowerCase().replace(/[^a-z0-9]/gu,"");function Kn(t,e){let n=_e(t).match(new RegExp(`^${e}0*([0-9]+)$`,"u"));return n?.[1]?Number(n[1]):null}function Be(t,e){let n=new Set(e.map(_e));return t.find(s=>n.has(_e(s.name)))}function Zn(t,e){return t.map(n=>({bone:n,number:Kn(n.name,e)})).filter(n=>n.number!==null).sort((n,s)=>n.number-s.number).map(n=>n.bone)}function Ce(t,e,n=[]){let s=e.toLowerCase();return(n.length===0?[t]:n.flatMap(r=>[`${t}${r}`,`${t}${String(r).padStart(2,"0")}`])).flatMap(r=>[`${r}.${e}`,`${r}_${e}`,`${r}${s}`])}function Ve(t,e){let n=new Set([t.name]),s=e.parent;for(;s&&s!==t;)s.isBone&&n.add(s.name),s=s.parent;return n}function Qn(t){let e=_e(t);return/^(?:mixamorig)?spine0*[0-9]+$/u.test(e)?!0:e==="spine"||e==="chest"||e==="upperchest"||e==="mixamorigspine"}function It(t){return Zn(t,"neck")[0]??Be(t,["neck","mixamorigNeck"])}function $e(t,e){return Be(t,[...Ce("clavicle",e),...Ce("collar",e),...Ce("shoulder",e,[1]),`mixamorig${e==="L"?"Left":"Right"}Shoulder`])}function Yn(t,e){return Be(t,[...Ce("upperarm",e,[1]),...Ce("upper_arm",e,[1]),`mixamorig${e==="L"?"Left":"Right"}Arm`])}function Jn(t,e){return Be(t,[...Ce("lowerarm",e,[1]),...Ce("forearm",e,[1]),...Ce("lower_arm",e,[1]),`mixamorig${e==="L"?"Left":"Right"}ForeArm`])}function kt(t){let e=[],n=t.parent;for(;n;)n.isBone&&e.push(n),n=n.parent;return e}function er(t){let e=new Set,n=t.parent;for(;n;){if(n.isBone){if(e.add(n.name),Qn(n.name))return{anchor:n,chain:e};let s=_e(n.name);if(s==="root"||s==="hips"||s.endsWith("pelvis"))return null}n=n.parent}return null}function tr(t){let e=[],n=Be(t,["head","head.x","mixamorigHead"]),s=It(t);s&&n&&e.push({start:s.name,end:n.name,chain:Ve(s,n)});for(let o of["L","R"]){let r=$e(t,o),i=Yn(t,o),a=Jn(t,o);r&&i&&e.push({start:r.name,end:i.name,chain:Ve(r,i)}),i&&a&&e.push({start:i.name,end:a.name,chain:Ve(i,a)})}return e}function nr(t,e,n){let s=n.x-e.x,o=n.y-e.y,r=n.z-e.z,i=s*s+o*o+r*r,a=i>1e-12?((t.x-e.x)*s+(t.y-e.y)*o+(t.z-e.z)*r)/i:0;return Math.hypot(t.x-e.x-s*a,t.y-e.y-o*a,t.z-e.z-r*a)}function Ie(t,e){let n=[...t].sort((s,o)=>s-o);return n[Math.min(n.length-1,Math.max(0,Math.ceil(n.length*e)-1))]}function rr(t,e){let n=t.skeleton.bones,s=It(n),o=$e(n,"L"),r=$e(n,"R");if(!s||!o||!r)return null;let i=er(s);if(!i)return null;let{anchor:a,chain:u}=i;if(!kt(o).includes(a)||!kt(r).includes(a))return null;let l=new ye,c=new ye,m=new ye,d=new ye;a.getWorldPosition(l),s.getWorldPosition(c),o.getWorldPosition(m),r.getWorldPosition(d);let h=c.clone().sub(l);if(h.lengthSq()<1e-12)return null;h.normalize();let f=d.clone().sub(m),g=f.clone().sub(h.clone().multiplyScalar(f.dot(h)));if(g.lengthSq()<.04*f.lengthSq()||g.lengthSq()<1e-12)return null;g.normalize();let b=new ye().crossVectors(g,h);m.clone().add(d).multiplyScalar(.5).clone().sub(l).dot(b)>0&&b.multiplyScalar(-1);let v=[],y=[],x=[],k=new ye,P=new ye;for(let N of e){let ae=N.geometry.getAttribute("skinIndex"),re=N.geometry.getAttribute("skinWeight"),L=N.geometry.getAttribute("position");if(!ae||!re||!L)continue;let X=new Set;for(let z=0;z<N.skeleton.bones.length;z++)u.has(N.skeleton.bones[z].name)&&X.add(z);if(X.size!==0)for(let z=0;z<L.count;z++){let E=0;for(let T=0;T<4;T++)X.has(ae.getComponent(z,T))&&(E+=re.getComponent(z,T));E<.5||(N.getVertexPosition(z,k).applyMatrix4(N.matrixWorld),P.copy(k).sub(l),v.push(P.dot(g)),y.push(P.dot(h)),x.push(P.dot(b)))}}if(v.length<16)return null;let J=Ie(v,.05),V=Ie(v,.95),q=Ie(x,.99),M=-Ie(x,.01);if(!(V>J)||!(q>0)||!(M>0)||!Number.isFinite(q)||!Number.isFinite(M))return null;let A=(q+M)/2,p=(q-M)/2,H=y.filter((N,ae)=>x[ae]>0),j=H.length>=16?Ie(H,.5):Ie(y,.5),R=N=>l.clone().add(g.clone().multiplyScalar(N)).add(h.clone().multiplyScalar(j)).add(b.clone().multiplyScalar(p)),G=new Lt().copy(a.matrixWorld).invert(),D=R(J).applyMatrix4(G),Z=R(V).applyMatrix4(G);return{start:a,end:a,radius:A,names:[`${a.name}:upperBackL`,`${a.name}:upperBackR`],anchor:a,startOffset:D,endOffset:Z}}function Ht(t){let e=t.find(u=>u.skeleton.bones.length>0);if(!e)return[];for(let u of t)u.updateWorldMatrix(!0,!1),u.skeleton.update();let n=tr(e.skeleton.bones),s=new ye,o=new ye,r=new ye,i=[],a=rr(e,t);a&&i.push(a);for(let u of n){let l=e.skeleton.bones.find(h=>h.name===u.start),c=e.skeleton.bones.find(h=>h.name===u.end);if(!l||!c)continue;l.getWorldPosition(s),c.getWorldPosition(o);let m=[];for(let h of t){let f=h.geometry.getAttribute("skinIndex"),g=h.geometry.getAttribute("skinWeight"),b=h.geometry.getAttribute("position");if(!f||!g||!b)continue;let w=new Set;for(let v=0;v<h.skeleton.bones.length;v++)u.chain.has(h.skeleton.bones[v].name)&&w.add(v);if(w.size!==0)for(let v=0;v<b.count;v++){let y=0;for(let x=0;x<4;x++)w.has(f.getComponent(v,x))&&(y+=g.getComponent(v,x));y<.5||(h.getVertexPosition(v,r).applyMatrix4(h.matrixWorld),m.push(nr(r,s,o)))}}if(m.length<4)continue;m.sort((h,f)=>h-f);let d=m[Math.min(m.length-1,Math.ceil(m.length*.95)-1)];!(d>0)||!Number.isFinite(d)||i.push({start:l,end:c,radius:d,names:[u.start,u.end]})}return i.slice(0,6)}function Tt(t,e,n=0){let s=new Float32Array(t.length*Pt),o=new Lt,r=new ye,i=new ye,a=new ye,u=new Xn,l=new ye;return()=>{e.updateWorldMatrix(!0,!1),o.copy(e.matrixWorld).invert(),e.matrixWorld.decompose(l,u,a);let c=(Math.abs(a.x)+Math.abs(a.y)+Math.abs(a.z))/3||1;for(let m=0;m<t.length;m++){let d=t[m];d.anchor&&d.startOffset&&d.endOffset?(d.anchor.updateWorldMatrix(!0,!1),r.copy(d.startOffset).applyMatrix4(d.anchor.matrixWorld).applyMatrix4(o),i.copy(d.endOffset).applyMatrix4(d.anchor.matrixWorld).applyMatrix4(o)):(d.start.getWorldPosition(r).applyMatrix4(o),d.end.getWorldPosition(i).applyMatrix4(o));let h=m*Pt;s[h]=r.x,s[h+1]=r.y,s[h+2]=r.z,s[h+3]=i.x,s[h+4]=i.y,s[h+5]=i.z,s[h+6]=d.radius/c+n}return s}}import{Matrix4 as Ge,Vector3 as sr}from"three";var je=.01,or=.99;function ir(t,e,n,s,o,r,i,a,u,l,c,m){let d=i-s,h=a-o,f=u-r,g=l-s,b=c-o,w=m-r,v=t-s,y=e-o,x=n-r,k=d*v+h*y+f*x,P=g*v+b*y+w*x;if(k<=0&&P<=0)return[1,0,0,v*v+y*y+x*x];let J=t-i,V=e-a,q=n-u,M=d*J+h*V+f*q,A=g*J+b*V+w*q;if(M>=0&&A<=M)return[0,1,0,J*J+V*V+q*q];let p=k*A-M*P;if(p<=0&&k>=0&&M<=0){let T=k/(k-M),_=v-d*T,U=y-h*T,O=x-f*T;return[1-T,T,0,_*_+U*U+O*O]}let H=t-l,j=e-c,R=n-m,G=d*H+h*j+f*R,D=g*H+b*j+w*R;if(D>=0&&G<=D)return[0,0,1,H*H+j*j+R*R];let Z=G*P-k*D;if(Z<=0&&P>=0&&D<=0){let T=P/(P-D),_=v-g*T,U=y-b*T,O=x-w*T;return[1-T,0,T,_*_+U*U+O*O]}let N=M*D-G*A;if(N<=0&&A-M>=0&&G-D>=0){let T=(A-M)/(A-M+(G-D)),_=J+(l-i)*T,U=V+(c-a)*T,O=q+(m-u)*T;return[0,1-T,T,_*_+U*U+O*O]}let ae=1/(N+Z+p),re=Z*ae,L=p*ae,X=v-(d*re+g*L),z=y-(h*re+b*L),E=x-(f*re+w*L);return[1-re-L,re,L,X*X+z*z+E*E]}function ar(t){if(t.length===0)return 0;let e=[...t].sort((n,s)=>n-s);return e[Math.floor(e.length/2)]}function ur(t,e){if(t.length===0)return 0;let n=[...t].sort((s,o)=>s-o);return n[Math.min(n.length-1,Math.max(0,Math.ceil(e*n.length)-1))]}function _t(t){let e=typeof performance<"u"?performance.now():0,{data:n,meshes:s,headBoneName:o,boneToGroom:r,groomObject:i}=t;if(s.length===0||n.guideCount===0)return null;let a=new Map,u=[],l=[],c=[],m=[],d=[],h=[],f=[],g=[],b=new Map,w=[],v=new sr,y=(C,B,F)=>{let I=`${C}:${B}`,$=b.get(I);if($===void 0){let S=F.skeleton.bones[B],W=F.skeleton.boneInverses[B];if(!S||!W)return-1;$=g.length,b.set(I,$),g.push({meshIndex:C,bone:S,boneInverse:W,matrix:new Ge})}return $};s.forEach((C,B)=>{let F=C.skeleton;if(!F)return;let I=F.bones.findIndex(ee=>ee.name===o),$=F.boneInverses[I],S=C.geometry.getAttribute("position"),W=C.geometry.getAttribute("skinIndex"),Q=C.geometry.getAttribute("skinWeight"),K=C.geometry.getIndex();if(I<0||!$||!S||!W||!Q)return;let te=new Set;F.bones.forEach((ee,he)=>{ee.name.toLowerCase().startsWith("neck")&&te.add(he)});let me=r.clone().multiply($).multiply(C.bindMatrix),ie=new Float32Array(S.count),de=new Float32Array(S.count);for(let ee=0;ee<S.count;ee++){let he=0,se=0;for(let ce=0;ce<4;ce++){let ve=W.getComponent(ee,ce),be=Q.getComponent(ee,ce);ve===I?he+=be:te.has(ve)&&(se+=be)}ie[ee]=he,de[ee]=se}let le=ee=>{let he=`${B}:${ee}`,se=a.get(he);if(se!==void 0)return se;se=u.length,a.set(he,se),u.push(B),l.push(ee),c.push(ie[ee]),v.fromBufferAttribute(S,ee).applyMatrix4(C.bindMatrix),m.push(v.x,v.y,v.z),v.fromBufferAttribute(S,ee).applyMatrix4(me),d.push(v.x,v.y,v.z);let ce=[],ve=[];for(let be=0;be<4;be++){let xe=Q.getComponent(ee,be);if(xe===0)continue;let we=y(B,W.getComponent(ee,be),C);we>=0&&(ce.push(we),ve.push(xe))}return h.push(ce),f.push(ve),se},fe=K?K.count:S.count;for(let ee=0;ee+2<fe;ee+=3){let he=K?K.getX(ee):ee,se=K?K.getX(ee+1):ee+1,ce=K?K.getX(ee+2):ee+2;ie[he]+de[he]>.5&&ie[se]+de[se]>.5&&ie[ce]+de[ce]>.5&&w.push(le(he),le(se),le(ce))}});let x=w.length/3;if(x===0)return null;let k=Float32Array.from(d),P=Float32Array.from(m),J=Float32Array.from(c),V=Int32Array.from(w),q=je,M=new Map;for(let C=0;C<x;C++){let B=1/0,F=1/0,I=1/0,$=-1/0,S=-1/0,W=-1/0;for(let Q=0;Q<3;Q++){let K=V[C*3+Q]*3;B=Math.min(B,k[K]),$=Math.max($,k[K]),F=Math.min(F,k[K+1]),S=Math.max(S,k[K+1]),I=Math.min(I,k[K+2]),W=Math.max(W,k[K+2])}for(let Q=Math.floor(B/q);Q<=Math.floor($/q);Q++)for(let K=Math.floor(F/q);K<=Math.floor(S/q);K++)for(let te=Math.floor(I/q);te<=Math.floor(W/q);te++){let me=`${Q},${K},${te}`,ie=M.get(me);ie?ie.push(C):M.set(me,[C])}}let A=n.pointsPerGuide,p=je*je,H=new Int32Array(x).fill(-1),j=0,R=[],G=[],D=n.guides;for(let C=0;C<n.guideCount;C++){let B=C*A*4,F=D[B],I=D[B+1],$=D[B+2];if(!Number.isFinite(F)||!Number.isFinite(I)||!Number.isFinite($))continue;let S=Math.floor(F/q),W=Math.floor(I/q),Q=Math.floor($/q);j++;let K=p,te=-1,me=[0,0,0];for(let he=S-1;he<=S+1;he++)for(let se=W-1;se<=W+1;se++)for(let ce=Q-1;ce<=Q+1;ce++){let ve=M.get(`${he},${se},${ce}`);if(ve)for(let be of ve){if(H[be]===j)continue;H[be]=j;let xe=V[be*3]*3,we=V[be*3+1]*3,Re=V[be*3+2]*3,[Ft,zt,Dt,qe]=ir(F,I,$,k[xe],k[xe+1],k[xe+2],k[we],k[we+1],k[we+2],k[Re],k[Re+1],k[Re+2]);qe<=K&&(K=qe,te=be,me=[Ft,zt,Dt])}}if(te<0)continue;let ie=[V[te*3],V[te*3+1],V[te*3+2]],[de,le,fe]=me;de*J[ie[0]]+le*J[ie[1]]+fe*J[ie[2]]>=or||(R.push({guide:C,corners:ie,bary:me,rootRest:[F,I,$]}),G.push(Math.sqrt(K)))}if(R.length===0)return null;let Z=new Map,N=[];for(let C of R)for(let B of C.corners)Z.has(B)||(Z.set(B,N.length),N.push(B));let ae=new Map,re=[],L=[],X=[];for(let C of N){let B=[],F=[];h[C].forEach((I,$)=>{let S=ae.get(I);S===void 0&&(S=re.length,ae.set(I,S),re.push(g[I])),B.push(S),F.push(f[C][$])}),L.push(B),X.push(F)}let z=R.map(C=>({guide:C.guide,corners:C.corners.map(B=>Z.get(B)),bary:C.bary,rootRest:C.rootRest})),E=new Float32Array(N.length*3);N.forEach((C,B)=>{E[B*3]=P[C*3],E[B*3+1]=P[C*3+1],E[B*3+2]=P[C*3+2]});let T=[...new Set(N.map(C=>u[C]))],_=new Map;for(let C of T)_.set(C,new Ge);let U=new Ge,O=new Ge,oe=new Float32Array(N.length*3),ne=new Float64Array(z.length*3).fill(Number.NaN),ge=(C,B)=>{i.updateWorldMatrix(!0,!1);for(let I of re)I.bone.updateWorldMatrix(!0,!1);for(let I of T)s[I].updateMatrixWorld(!0);i.updateWorldMatrix(!0,!1),U.copy(i.matrixWorld).invert();for(let I of T){let $=s[I];_.get(I).multiplyMatrices(U,$.matrixWorld).multiply($.bindMatrixInverse)}for(let I of re)O.multiplyMatrices(I.bone.matrixWorld,I.boneInverse),I.matrix.multiplyMatrices(_.get(I.meshIndex),O);for(let I=0;I<N.length;I++){let $=E[I*3],S=E[I*3+1],W=E[I*3+2],Q=0,K=0,te=0,me=L[I],ie=X[I];for(let de=0;de<me.length;de++){let le=re[me[de]].matrix.elements,fe=ie[de];Q+=fe*(le[0]*$+le[4]*S+le[8]*W+le[12]),K+=fe*(le[1]*$+le[5]*S+le[9]*W+le[13]),te+=fe*(le[2]*$+le[6]*S+le[10]*W+le[14])}oe[I*3]=Q,oe[I*3+1]=K,oe[I*3+2]=te}let F=!1;return z.forEach((I,$)=>{let[S,W,Q]=I.bary,K=I.corners[0]*3,te=I.corners[1]*3,me=I.corners[2]*3,ie=S*oe[K]+W*oe[te]+Q*oe[me]-I.rootRest[0],de=S*oe[K+1]+W*oe[te+1]+Q*oe[me+1]-I.rootRest[1],le=S*oe[K+2]+W*oe[te+2]+Q*oe[me+2]-I.rootRest[2],fe=$*3;(ne[fe]!==ie||ne[fe+1]!==de||ne[fe+2]!==le)&&(F=!0,ne[fe]=ie,ne[fe+1]=de,ne[fe+2]=le);let ee=I.guide*A*4;for(let he=0;he<A;he++){let se=ee+he*4;C[se]=B[se]+ie,C[se+1]=B[se+1]+de,C[se+2]=B[se+2]+le,C[se+3]=B[se+3]}}),F},ue=new Array(s.length).fill(0);for(let C of R){let B=u[C.corners[0]];ue[B]=ue[B]+1}let pe={boundGuideCount:z.length,boundGuides:z.map(C=>C.guide),uniqueSkinVertexCount:N.length,surfaceTriangleCount:x,meshCount:s.length,initializationMs:typeof performance<"u"?Math.max(0,performance.now()-e):0,anchorGuideCountsByMesh:ue,anchorDistanceMedianM:ar(G),anchorDistanceP95M:ur(G,.95)};return{apply:ge,stats:pe}}var Bt=t=>(Array.isArray(t.material)?t.material:[t.material]).map(e=>e.name).join(" ");function mr(t,e,n){let s=[],o=new cr;for(let r of t){let i=r.skeleton.bones.findIndex(f=>f.name===e),a=r.skeleton.boneInverses[i],u=r.geometry.getAttribute("position"),l=r.geometry.getAttribute("skinIndex"),c=r.geometry.getAttribute("skinWeight"),m=r.geometry.getIndex();if(!a||!m)continue;let d=n.clone().multiply(a).multiply(r.bindMatrix),h=f=>{let g=0;for(let b=0;b<4;b++)l.getComponent(f,b)===i&&(g+=c.getComponent(f,b));return g>.5};for(let f=0;f<m.count;f+=3){let g=[m.getX(f),m.getX(f+1),m.getX(f+2)];if(g.every(h))for(let b of g)o.fromBufferAttribute(u,b).applyMatrix4(d),s.push(o.x,o.y,o.z)}}return new Float32Array(s)}function Ur(t,e,n){let s=[];t.traverse(f=>{f.isSkinnedMesh&&s.push(f)});let o=s.filter(f=>/fitted_hair/.test(Bt(f))),r=s.filter(f=>/mpfb_skin/.test(Bt(f))),i=r[0]?.skeleton.bones.find(f=>f.name===n.headBone);if(!i||o.length===0)throw new Error("strand hair: actor has no head bone or no card hair");if(n.headLocalToBone.length!==16)throw new Error("strand hair: headLocalToBone needs 16 numbers");let a=new lr().fromArray(n.headLocalToBone).transpose(),u=Ht(r),l=()=>new Float32Array(0),c=Je(e),m=typeof globalThis.location<"u"&&new URLSearchParams(globalThis.location.search).get("openclinxrDeterministicCapture")==="1",d=Ct(c,{color:n.color,headTriangles:mr(r,n.headBone,a.clone().invert()),bodyCapsules:()=>l(),createSkinBinding:f=>_t({data:c,meshes:r,headBoneName:n.headBone,boneToGroom:a.clone().invert(),groomObject:f}),deterministicCapture:m});d.object.name="strand_hair",d.object.matrixAutoUpdate=!1,d.object.matrix.copy(a),i.add(d.object);let h=c.frizz*2*Math.sqrt(3)+c.baseWidth;l=Tt(u,d.object,h);for(let f of o)f.visible=!1;return hr(d,i),d}function dr(t,e){let n=Math.min(t/1e3,.1);if(e){let s=Math.round(t*60/1e3);n=Math.min(Math.max(s,0),6)/60}return n}function hr(t,e){let n=()=>{let s=e;for(;s.parent;)s=s.parent;if(!s.isScene){requestAnimationFrame(n);return}let o=s,r=o.onBeforeRender,i=typeof globalThis.location<"u"&&new URLSearchParams(globalThis.location.search).get("openclinxrDeterministicCapture")==="1",a=performance.now();o.onBeforeRender=function(l,c,m,...d){let h=performance.now(),f=dr(h-a,i);t.update(m,l,f,h/1e3),a=h,r.call(this,l,c,m,...d)}};n()}export{Ur as attachStrandHair,dr as strandHairDtSeconds};
