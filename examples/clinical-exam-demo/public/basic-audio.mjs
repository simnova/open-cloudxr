// Audio ownership and playback time, independent of rendering and wall clocks.
export function createPlaybackClock(audio) {
  let seen;
  let encounter;
  let current = null;
  let line;
  const silence = () => {
    current = null;
    audio.pause();
    audio.removeAttribute('src');
  };
  return {
    sync(state) {
      const version = state.ttsVersion || 0;
      if (encounter !== undefined && encounter !== state.encounterId) {
        silence();
        seen = version;
      }
      encounter = state.encounterId;
      if (line !== state.activeLine) {
        silence();
        line = state.activeLine;
      }
      if (seen === undefined) { seen = version; return null; }
      if (seen === version) return null;
      seen = version;
      silence();
      if (version <= 0) return null;
      current = version;
      try {
        audio.currentTime = 0;
        audio.src = `/tts/current.wav?v=${version}`;
        audio.play().catch(() => {});
      } catch { current = null; }
      return version;
    },
    isCurrent(version) { return current !== null && current === version; },
    time(state) {
      if (current !== null && current === state.ttsVersion && !audio.paused && !audio.ended)
        return audio.currentTime;
      // Only a room that has never produced audio uses scripted mouth motion.
      return !state.ttsVersion && !state.lipAmps?.length ? 0 : null;
    },
    leave() { silence(); seen = undefined; encounter = undefined; line = undefined; },
  };
}
