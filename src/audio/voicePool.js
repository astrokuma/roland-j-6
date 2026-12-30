import * as Tone from "tone";

const MIN_RESTART_GAP = 0.005; // Tone.js needs each start on a voice to be later than its last one.

/**
 * A fixed set of synth voices that always plays a new note.
 *
 * Tone.PolySynth ignores new notes once every voice is busy, and long releases keep voices busy, so fast
 * tapping or arpeggios went silent. This takes over the voice closest to finishing instead, as a hardware
 * polysynth does. It also caps the number of oscillators a phone has to run.
 */
export default class VoicePool {
  constructor({ size, volume = 0 }) {
    this.size = size;
    this.output = new Tone.Volume(volume);
    this.options = {};
    this.voices = []; // { synth, startedAt, releaseAt }, created as they are needed
  }

  connect(destination) {
    this.output.connect(destination);
    return this;
  }

  set(options) {
    this.options = { ...this.options, ...options };
    this.voices.forEach(({ synth }) => synth.set(options));
  }

  takeVoice(time) {
    const release = this.options.envelope?.release ?? 0;
    const idle = this.voices.find((v) => v.releaseAt + release <= time);
    if (idle) return idle;
    if (this.voices.length < this.size) {
      const voice = { synth: new Tone.Synth(this.options).connect(this.output), startedAt: -Infinity, releaseAt: -Infinity };
      this.voices.push(voice);
      return voice;
    }
    return this.voices.reduce((oldest, v) => (v.releaseAt < oldest.releaseAt ? v : oldest));
  }

  play(midis, duration, time, velocity) {
    midis.forEach((midi) => {
      const voice = this.takeVoice(time);
      const start = Math.max(time, voice.startedAt + MIN_RESTART_GAP);
      voice.synth.triggerAttackRelease(Tone.Frequency(midi, "midi").toFrequency(), duration, start, velocity);
      voice.startedAt = start;
      voice.releaseAt = start + duration;
    });
  }

  releaseAll(time) {
    this.voices.forEach((voice) => {
      if (voice.releaseAt <= time) return;
      const at = Math.max(time, voice.startedAt + MIN_RESTART_GAP);
      voice.synth.triggerRelease(at);
      voice.releaseAt = at;
    });
  }
}
