// Copy already encoded HEVC on loopback. The synthetic 90 Hz timestamps on
// the wire identify frames but cannot pace a movie during speech or stalls.
import {movieCamera} from './mac-camera.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {WebSocketServer} from 'ws';
import {createStereoWriter} from './mac-mkv.mjs';
import {cameraOffset} from './mac-clock.mjs';
import {finishMovie} from './mac-audio.mjs';

export function hostPage(tabs, origin, port) {
  const pages = tabs.filter(t => t.type === 'page' && typeof t.url === 'string' && t.url.startsWith(origin + '/') &&
    new URL(t.url).pathname === '/');
  if (pages.length !== 1) throw Error('Expected exactly one local clinical renderer');
  const url = new URL(pages[0].webSocketDebuggerUrl);
  if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || url.port !== String(port) ||
      !url.pathname.startsWith('/devtools/page/')) throw Error('Unexpected renderer debugger');
  return url.href;
}

// Executed only in the local Mac renderer. Never hold up the transport
// waiting for the recorder. A slow consumer fails the movie, not the XR run.
function install(url, origin, camera) {
  if (location.origin !== origin || !window.__ocxrMovieKeyframe || window.__ocxrMovieTap)
    throw Error('Renderer unavailable, already recording or missing the movie tap');
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => { socket.close(); reject(Error('Movie socket timeout')); }, 4000);
    const detach = () => {
      if (window.__ocxrMovieTap !== tap) return;
      delete window.__ocxrMovieTap;
      if (window.__ocxrMovieCamera === camera) delete window.__ocxrMovieCamera;
      delete window.__clinicMovieSpeech;
      delete window.__clinicStopMovie;
    };
    function tap(buf, ms) {
      if (socket.bufferedAmount > 8 * 1024 * 1024) {
        detach();
        socket.close(4001, 'overflow');
        return;
      }
      // Replace only the recorder copy's artificial presentation timestamp.
      const copy = buf.slice(0);
      new DataView(copy).setFloat64(16, ms, true);
      socket.send(copy);
    }
    socket.onclose = detach;
    socket.onerror = () => { clearTimeout(timer); reject(Error('Movie socket failed')); };
    socket.onopen = () => {
      clearTimeout(timer);
      window.__ocxrMovieCamera = camera;
      window.__ocxrMovieTap = tap;
      window.__clinicStopMovie = () => { detach(); socket.close(1000); return true; };
      window.__ocxrMovieKeyframe();
      resolve(true);
    };
  });
}

// Without a keyframe request callback every missing eye is fatal.
export function collectStereo(writer, recoverCb) {
  const pending = new Map();
  let start, last, epoch, count = 0, lastWrittenMs;
  let recoveries = 0, maxLossGapMs = 0, recovering = false, recoveryStartMs = 0, recoveryDeadline = 0, recoveryError;
  const dropOlder = (ms) => { for (const [key, entry] of pending) if (entry.ms < ms) pending.delete(key); };
  return {
    get start() { return start; },
    get duration() { return last; },
    get frames() { return count; },
    get recoveries() { return recoveries; },
    get maxLossGapMs() { return maxLossGapMs; },
    get recovering() { return recovering; },
    assertFinished() {
      if (recoveryError) throw recoveryError;
      if (recovering) throw Error('Unresolved movie recovery at stop');
      if (recoveries > 2) throw Error('Too many movie recovery incidents');
    },
    push(b) {
      if (b.length < 29 || b[0] !== 2 || b[1] > 1) throw Error('Invalid movie packet');
      const id = b.readBigUInt64LE(8), ms = b.readDoubleLE(16), end = 28 + b.readUInt16LE(4), pktEpoch = b.readUInt32LE(24);
      if (end >= b.length || !Number.isFinite(ms) || ms < 0) throw Error('Invalid movie payload');
      const eye = b[1], frame = { key: !!(b[2]&1), hvcc:b.subarray(28,end), au:b.subarray(end) };
      const pair = pending.get(id) ?? {ms, epoch:pktEpoch};
      if (pair[eye] || pair.ms !== ms || pair.epoch !== pktEpoch)
        throw Error('Inconsistent movie pair');
      if (epoch != null && pktEpoch !== epoch)
        throw Error(recoverCb ? 'Movie epoch changed' : 'Missing or reordered movie frame');
      if (recoveryError) throw recoveryError;
      if (recovering && (ms - recoveryStartMs > 500 || performance.now() > recoveryDeadline))
        throw Error('Movie recovery timeout: no synchronized keyframe within 500ms');
      pair[eye] = frame;
      pending.set(id,pair);
      if (pending.size > 16) throw Error('Movie eyes fell out of sync');
      if (!pair[0] || !pair[1]) return;
      pending.delete(id);
      if (start == null) {
        if (!pair[0].key || !pair[1].key) return;
        start = ms;
        epoch = pair.epoch;
        // The faster encoder may already have delivered the next eye.
        dropOlder(ms);
        lastWrittenMs = ms;
        last = 0;
        writer.pair(0,pair[0],pair[1]);
        count++;
        return;
      }
      if (ms <= lastWrittenMs) throw Error('Missing or reordered movie frame');
      let orphanMs = Infinity;
      for (const entry of pending.values()) {
        if (entry.ms < ms) orphanMs = Math.min(orphanMs, entry.ms);
      }
      if (orphanMs !== Infinity && !recovering) {
        if (!recoverCb) throw Error('Missing or reordered movie frame');
        if (recoveries >= 2) throw Error('Too many movie recovery incidents');
        if (ms - orphanMs > 500)
          throw Error('Movie recovery timeout: no synchronized keyframe within 500ms');
        // The orphan eye's HEVC chain is broken: drop it and every following
        // delta until a both-eye IDR resyncs both encoders. Timestamps stay
        // relative to the original zero, so the loss is a gap, never a shift.
        recoveries++; recovering = true; recoveryStartMs = orphanMs; recoveryDeadline = performance.now() + 500;
        dropOlder(ms);
        // Fire-and-forget: request the keyframe without blocking the tap.
        try {
          const requested = recoverCb({atMs: ms, orphanMs, recoveries});
          if (requested?.catch) requested.catch(err => { recoveryError ??= err; });
        } catch (err) { recoveryError ??= err; }
      } else if (orphanMs !== Infinity) dropOlder(ms);
      if (recovering && !(pair[0].key && pair[1].key)) return;
      if (recovering) {
        recovering = false;
        maxLossGapMs = Math.max(maxLossGapMs, Math.round(ms - lastWrittenMs));
      }
      lastWrittenMs = ms;
      last = Math.round(ms - start);
      writer.pair(last,pair[0],pair[1]);
      count++;
    }
  };
}

export function hostPort() {
  const value = process.env.HOST_CDP || fs.readFileSync(new URL('../.evidence/host-cdp-port',import.meta.url),'utf8').trim();
  if (!/^\d+$/.test(value) || +value < 1024 || +value > 65535) throw Error('Invalid HOST_CDP');
  return Number(value);
}

export async function startMacMovie({host, origin, dir, raster, timeout}) {
  const video = path.join(dir,'video.mkv');
  if (fs.existsSync(path.join(dir,'capture.mp4'))) throw Error('Choose a fresh movie directory');
  const writer = createStereoWriter(video,raster,raster);
  const pairs = collectStereo(writer, async () => {
    try { await host.evalJS('window.__ocxrMovieKeyframe()'); }
    catch (err) { fail(err); }
  });
  const route = '/' + randomBytes(24).toString('hex');
  const server = new WebSocketServer({host:'127.0.0.1',port:0,path:route,
    perMessageDeflate:false,maxPayload:8*1024*1024,
    verifyClient:info => info.origin === origin && !client});
  let client, failed, armed = false, done = false, stopping = false;
  const clips = [], pans = [];
  let clock;
  let ready, closed;
  const first = new Promise(r => ready=r), drained = new Promise(r => closed=r);
  function fail(err) { failed ??= err; ready(); closed(); }
  function check() { if (failed) throw failed; }
  server.on('error', fail);
  server.on('connection', ws => {
    client = ws;
    ws.on('message', data => {
      if (failed) return;
      try { pairs.push(data); if (pairs.frames) ready(); }
      catch (err) { fail(err); ws.terminate(); }
    });
    ws.on('error', fail);
    ws.on('close', code => {
      if (code !== 1000 || !stopping) fail(Error('Movie feed disconnected: '+code));
      closed();
    });
  });
  async function cleanup() {
    if (done) return;
    done = true;
    if (armed) await host.evalJS('window.__clinicStopMovie?.()').catch(()=>{});
    client?.terminate();
    server.close();
    host.close();
    writer.abort();
  }
  try {
    await once(server,'listening');
    const url = 'ws://127.0.0.1:'+server.address().port+route;
    await host.evalJS('('+install.toString()+')('+JSON.stringify(url)+','+JSON.stringify(origin)+',('+movieCamera.toString()+')())');
    armed = true;
    await timeout(first,5000,'host stereo keyframe');
    check();
  } catch (err) { await cleanup(); throw err; }
  return {
    cleanup,
    async align(quest) {
      clock = await cameraOffset(host, quest, pairs.start);
    },
    async pan(quest, to, label, ms, runPan) {
      const from = await quest.evalJS('Array.from(window.__iwerHost.state.defaultViews.slice(3,7))');
      const args = JSON.stringify([from,to,ms]);
      // Only the scripted path has advance knowledge of a turn. Give
      // host frames a short head start to cover Wi-Fi and decoder delay.
      const start = await host.evalJS('window.__ocxrMovieCamera.begin(...'+args+')');
      if (!Number.isFinite(start)) throw Error('Missing movie pan timestamp');
      await new Promise(resolve => setTimeout(resolve, 70));
      await runPan(quest,to,label,ms);
      const frames = await host.evalJS('window.__ocxrMovieCamera.frames');
      if (!(frames > 0)) throw Error('Rebuild the host for scripted movie camera support');
      pans.push({label,ms,startMs:Math.round(start-pairs.start),frames});
    },
    async turn(question, startMs, reply, version) {
      check();
      const stamp = await host.evalJS('window.__clinicMovieSpeech');
      if (!reply || !stamp || stamp.version !== version || !Number.isFinite(stamp.at) || !Number.isFinite(startMs))
        throw Error('Missing synchronized movie audio');
      clips.push({ms:startMs+clock.offsetMs,wav:question},{ms:stamp.at-pairs.start,wav:reply});
    },
    async stop(camera) {
      check();
      stopping = true;
      const stoppedAt = await host.evalJS('window.__clinicStopMovie?.() && performance.now()');
      check();
      if (!Number.isFinite(stoppedAt)) throw Error('Host movie already stopped');
      armed = false;
      await timeout(drained,5000,'host movie drain');
      check();
      pairs.assertFinished();
      // Measure the tail on the render clock. The camera is on another device.
      const tailMs = Math.round(stoppedAt - pairs.start - pairs.duration);
      if (pairs.frames < 2 || tailMs < 0 || tailMs > 500) throw Error('Host movie clock mismatch');
      writer.finish();
      done = true;
      server.close();
      host.close();
      const size = await finishMovie(dir,clips,pairs.duration);
      fs.unlinkSync(video);
      return {mode:'mac',file:'capture.mp4',pans,frames:pairs.frames,durationMs:pairs.duration,recoveries:pairs.recoveries,maxLossGapMs:pairs.maxLossGapMs,
        fps:(pairs.frames-1)*1000/pairs.duration,events:camera.events.map(([name,t])=>[name,t+clock.offsetMs]),size,clock,tailMs,
        audioStartsMs:clips.map(c=>Math.round(c.ms)),width:raster,height:raster,eyes:2};
    }
  };
}
