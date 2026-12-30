// The URL host taps AudioContext.destination and transports the same samples
// over Q72A. Drive the lips from its playback clock even during frame stalls.
export class ActorVoice {
  context = null;
  keepalive = null;
  version = 0;
  error = "";
  ensureKeepalive() {
    if (this.keepalive || !this.context || !this.output) return;
    if (typeof window === "undefined" || typeof window.__opencloudxrBridgeStats !== "function") return;
    if (typeof this.context.createConstantSource !== "function") return;
    try {
      const src = this.context.createConstantSource();
      src.offset.value = 0;
      src.connect(this.output);
      src.start();
      this.keepalive = src;
    } catch {
      this.keepalive = null;
    }
  }
  async unlock() {
    if (!this.context) {
      this.context = new AudioContext({sampleRate:48000, latencyHint:"interactive"});
      // Establish the host tap before speech, including its asynchronous worklet.
      this.output = this.context.createStereoPanner();
      this.output.connect(this.context.destination);
    }
    this.ensureKeepalive();
    if (this.context.state !== "running") await this.context.resume();
  }
  async play(version, actor, pan) {
    if (this.version === version) return;
    this.version = version;
    this.error = "";
    this.stop();
    try {
      // A viseme-track failure costs lip detail, not the voice: fall back to
      // an empty track (sample() then stays on 'sil'), but warn. A loaded
      // track with a mismatched version is still dropped below.
      const visemes = (async () => {
        try {
          const r = await fetch('/tts/visemes.json?v='+version);
          if (r.ok === false || r.status >= 400) throw Error('No viseme track');
          return {failed:false, track:await r.json()};
        } catch (e) {
          console.warn('Actor viseme track failed', e);
          return {failed:true, track:null};
        }
      })();
      const [audio, vis] = await Promise.all([
        fetch('/tts/current.wav?v='+version).then(r=>{if(!r.ok) throw Error('No speech audio');return r.arrayBuffer()}),
        visemes,
        this.unlock(),
      ]);
      if (version !== this.version) return;
      if (!vis.failed && vis.track?.ttsVersion !== version) return;
      const track = vis.track;
      const buffer = await this.context.decodeAudioData(audio);
      if (version !== this.version) return;
      const source = this.context.createBufferSource();
      source.buffer = buffer;
      this.output.pan.value = pan;
      source.connect(this.output);
      source.onended = () => {
        source.disconnect();
        if (this.source === source) this.source = null;
      };
      this.actor = track?.actor || actor;
      this.track = track?.visemes || [];
      this.frame = 0;
      this.source = source;
      this.start = this.context.currentTime + .025;
      source.start(this.start);
      // Timestamp the original WAV on the same clock as the host frame tap.
      if (typeof window !== "undefined" && window.__ocxrMovieTap) {
        window.__clinicMovieSpeech = {
          version, at: performance.now() + (this.start - this.context.currentTime) * 1000,
        };
      }
    } catch (e) {
      if (version === this.version) this.error = e.message;
      console.error('Actor playback failed', e);
    }
  }
  stop() {
    this.source?.stop();
    this.source = null;
  }
  // Also cancels a play() that is still fetching or decoding.
  reset() {
    this.version = 0;
    this.error = "";
    this.stop();
  }
  sample(state, out, heads, forward) {
    if (this.source && heads[this.actor]) {
      // Project each voice onto the listener's right axis as their head turns.
      const speaker = heads[this.actor], dx = speaker.x - out.head.x, dz = speaker.z - out.head.z;
      const len = Math.hypot(dx,dz) * Math.hypot(forward.x,forward.z);
      const value = len > 1e-5 ? (-forward.z * dx + forward.x * dz)/len : 0;
      if (Math.abs(value - this.output.pan.value) > .012) {
        this.output.pan.setTargetAtTime(Math.max(-1,Math.min(1,value)),this.context.currentTime,.03);
      }
    }
    const t = this.source ? this.context.currentTime - this.start : -1;
    out.speaking = t >= 0 && t < this.source.buffer.duration;
    out.activeActor = out.speaking ? this.actor : state?.activeActor || "patient";
    out.amplitude = 0;
    out.viseme = "sil";
    if (!out.speaking) return;
    while (this.track[this.frame+1]?.t <= t) this.frame++;
    const cue = this.track[this.frame];
    if (cue && cue.t <= t) out.viseme = cue.v;
    out.amplitude = state?.lipAmps?.[Math.floor(t * 30)] ?? cue?.open ?? 0;
  }
}
