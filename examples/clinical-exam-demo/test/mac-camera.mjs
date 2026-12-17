// Serialized into the Mac tab by the scripted IWSDK recorder only. The
// headset still runs its own pan. Use the same shortest-arc nlerp and
// smoothstep, evaluated on the render clock rather than packet arrivals.
export function movieCamera() {
  let lenses, pan, center;
  function camera(now, left, lp, right, rp) {
    // The streaming overscan shifts and widens to anticipate real turns.
    // Keep the two calibrated starting frusta throughout this scripted take.
    lenses ??= [lp.slice(), rp.slice()];
    center ??= [12,13,14].map(i => (left[i]+right[i])/2);
    lp.set(lenses[0]);
    rp.set(lenses[1]);
    // Give the final sample time to arrive, then hand rotation back to
    // Quest before speech so gaze assertions still use the streamed pose.
    if (!pan || now >= pan.start + pan.ms + 300) return true;
    if (now <= pan.start + pan.ms) camera.frames++;
    const t = Math.max(0, Math.min(1, (now - pan.start) / pan.ms));
    const u = t*t*(3 - 2*t);
    const q = pan.from.map((v,i) => v + u*(pan.to[i]-v));
    const norm = Math.hypot(...q);
    const [x,y,z,w] = q.map(v => v/norm);
    // Column-major C2W. Rotate the 63 mm IWSDK baseline with the head.
    for (const m of [left,right]) {
      m[0]=1-2*(y*y+z*z); m[1]=2*(x*y+w*z); m[2]=2*(x*z-w*y);
      m[4]=2*(x*y-w*z); m[5]=1-2*(x*x+z*z); m[6]=2*(y*z+w*x);
      m[8]=2*(x*z+w*y); m[9]=2*(y*z-w*x); m[10]=1-2*(x*x+y*y);
      const offset = m === left ? -.0315 : .0315;
      for (let i=0; i<3; i++) m[12+i] = center[i] + offset*m[i];
    }
    return true;
  }
  camera.begin = (from,to,ms) => {
    function unit(q) {
      if (!Array.isArray(q) || q.length !== 4 || !q.every(Number.isFinite) || !(Math.hypot(...q)>0))
        throw Error('Invalid camera quaternion');
      const norm = Math.hypot(...q);
      return q.map(v => v/norm);
    }
    if (!Number.isFinite(ms) || ms<=0) throw Error('Invalid pan duration');
    from=unit(from); to=unit(to);
    if (from.reduce((s,v,i)=>s+v*to[i],0)<0) to=to.map(v=>-v);
    camera.frames = 0;
    pan={from,to,ms,start:performance.now()};
    return pan.start;
  };
  return camera;
}
