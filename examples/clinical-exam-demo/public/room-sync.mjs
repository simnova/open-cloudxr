// Turns room-state changes into playback. Kept apart from bedside.mjs so it
// can be tested without WebGL.
export class RoomSync {
  liveMotion = null;
  constructor(voice, now) {
    this.voice = voice;
    this.now = now;
  }
  // The encounter id is kept: a rejoin after a network drop resumes the same
  // encounter, unless the operator reset it in the meantime.
  joined() {
    this.ttsVersion = this.motionVersion = undefined;
    this.liveMotion = null;
  }
  update(state) {
    const encounter = state.encounterId;
    if (this.encounter !== undefined && encounter !== this.encounter) {
      // The operator started a new encounter: silence the old one first.
      this.voice.reset();
      this.liveMotion = null;
    }
    this.encounter = encounter;
    const version = state.ttsVersion;
    // Joining a room must not replay a completed conversation.
    if (version > 0 && this.ttsVersion !== undefined && version !== this.ttsVersion) {
      this.voice.play(version, state.activeActor, state.activeActor === "nurse" ? .32 : -.24).catch(() => {});
    }
    this.ttsVersion = version ?? 0;
    const motion = state.motionVersion ?? 0;
    if (motion > 0 && this.motionVersion !== undefined && motion !== this.motionVersion) {
      fetch(`/motion/current.json?v=${motion}`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((clip) => {
          if (clip?.tracks && clip.motionVersion === motion && this.encounter === encounter) {
            this.liveMotion = { ...clip, startedAt: this.now() };
          }
        })
        .catch(() => {});
    }
    this.motionVersion = motion;
  }
}
