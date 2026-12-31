import * as Tone from "tone";

const STEAL_FADE = 0.004; // Fast enough to free the voice at once, slow enough not to click.
const HARMONICS = 512;
const PULSE_WIDTH = 0.35;
const FAT_VOICES = 3;
const FAT_SPREAD_CENTS = 18;
// Balances the waveforms so presets sound about equally loud. Triangle has few harmonics, so phone speakers barely play it.
const WAVE_GAIN = { fatsawtooth: 0.5, pulse: 1.75, triangle: 1.9 };

// Time constant for an exponential segment that settles within `seconds` (the same curve Tone.js uses).
export const settle = (seconds) => Math.log(seconds + 1) / Math.log(200);

const sawHarmonic = (n) => (2 / (Math.PI * n)) * (n % 2 ? 1 : -1);

/**
 * A lightweight polyphonic synth: one oscillator and one gain per note, created when it starts and freed when it ends.
 *
 * Tone.PolySynth builds each voice from about a dozen always-running nodes. On phones that overloads the audio
 * thread, which is heard as crackling. It also ignores new notes once every voice is busy. This is far cheaper,
 * and when it is full the voice closest to finishing makes way for the new note.
 */
export default class VoicePool {
  constructor({ size, volume = 0 }) {
    this.size = size;
    this.context = Tone.getContext();
    this.output = new Tone.Volume(volume);
    this.voices = []; // Sounding or scheduled notes.
    this.waves = {};
    this.set({ waveform: "sawtooth", attack: 0.02, decay: 0.4, sustain: 0.6, release: 0.8 });
  }

  connect(destination) {
    this.output.connect(destination);
    return this;
  }

  /** Applies from the next note on. */
  set({ waveform, attack, decay, sustain, release }) {
    this.waveform = waveform;
    this.envelope = { attack, decay, sustain, release };
  }

  wave(name, coefficients) {
    if (!this.waves[name]) {
      const real = new Float32Array(HARMONICS);
      const imag = new Float32Array(HARMONICS);
      for (let n = 1; n < HARMONICS; n++) [real[n], imag[n]] = coefficients(n);
      this.waves[name] = this.context.createPeriodicWave(real, imag);
    }
    return this.waves[name];
  }

  createOscillators(frequency) {
    const create = (detune = 0) => {
      const oscillator = this.context.createOscillator();
      oscillator.frequency.value = frequency;
      oscillator.detune.value = detune;
      return oscillator;
    };

    if (this.waveform === "fatsawtooth") {
      return Array.from({ length: FAT_VOICES }, (_, i) => {
        const oscillator = create((i / (FAT_VOICES - 1) - 0.5) * FAT_SPREAD_CENTS);
        // Spread the starting phases, otherwise every note begins with a loud spike.
        const phase = (2 * Math.PI * i) / FAT_VOICES;
        oscillator.setPeriodicWave(this.wave(`saw${i}`, (n) => [sawHarmonic(n) * Math.sin(n * phase), sawHarmonic(n) * Math.cos(n * phase)]));
        return oscillator;
      });
    }

    const oscillator = create();
    if (this.waveform === "pulse") oscillator.setPeriodicWave(this.wave("pulse", (n) => [(2 / (Math.PI * n)) * Math.sin(Math.PI * n * PULSE_WIDTH), 0]));
    else oscillator.type = this.waveform;
    return [oscillator];
  }

  play(midis, duration, time, velocity) {
    midis.forEach((midi) => {
      this.makeRoom(time);
      this.startVoice(midi, duration, time, velocity);
    });
  }

  makeRoom(time) {
    const active = this.voices.filter((v) => v.endsAt > time);
    if (active.length < this.size) return;
    this.endVoice(active.reduce((oldest, v) => (v.releaseAt < oldest.releaseAt ? v : oldest)), time, STEAL_FADE);
  }

  startVoice(midi, duration, time, velocity) {
    const { decay, sustain, release } = this.envelope;
    // A slow attack would never reach full level on a short note, leaving pad sounds very quiet in arpeggios.
    const attack = Math.min(this.envelope.attack, duration / 2);
    const oscillators = this.createOscillators(440 * 2 ** ((midi - 69) / 12));
    const gain = this.context.createGain();
    const peak = velocity * (WAVE_GAIN[this.waveform] ?? 1);
    const voice = { oscillators, gain, startedAt: time, attack, decay: settle(decay), peak, held: peak * sustain, releaseAt: Infinity, endsAt: Infinity };

    gain.gain.setValueAtTime(0, 0);
    gain.gain.setValueAtTime(0, time);
    gain.gain.linearRampToValueAtTime(peak, time + attack);
    gain.gain.setTargetAtTime(voice.held, time + attack, voice.decay);
    Tone.connect(gain, this.output);
    oscillators.forEach((oscillator) => {
      oscillator.connect(gain);
      oscillator.start(time);
    });
    oscillators[0].onended = () => {
      gain.disconnect();
      this.voices = this.voices.filter((v) => v !== voice);
    };

    this.voices.push(voice);
    this.endVoice(voice, time + duration, settle(release));
  }

  levelAt(voice, time) {
    const elapsed = time - voice.startedAt;
    if (elapsed <= 0) return 0;
    if (elapsed < voice.attack) return (voice.peak * elapsed) / voice.attack;
    return voice.held + (voice.peak - voice.held) * Math.exp(-(elapsed - voice.attack) / voice.decay);
  }

  /** Fade a voice out from `time`, replacing any later release already scheduled for it. */
  endVoice(voice, time, timeConstant) {
    const { gain } = voice.gain;
    const alreadyReleasing = time > voice.releaseAt;
    const level = alreadyReleasing ? this.levelAt(voice, voice.releaseAt) * Math.exp(-(time - voice.releaseAt) / voice.fade) : this.levelAt(voice, time);

    gain.cancelScheduledValues(time);
    // Cancelling drops an attack still in progress, so draw it again up to this point.
    if (!alreadyReleasing && time > voice.startedAt && time < voice.startedAt + voice.attack) gain.linearRampToValueAtTime(level, time);
    else gain.setValueAtTime(level, time);
    gain.setTargetAtTime(0, time, timeConstant);

    voice.releaseAt = time;
    voice.fade = timeConstant;
    voice.endsAt = time + timeConstant * 8; // About -70 dB.
    voice.oscillators.forEach((oscillator) => oscillator.stop(voice.endsAt));
  }

  releaseAll(time) {
    this.voices.forEach((voice) => {
      if (voice.releaseAt > time) this.endVoice(voice, time, settle(this.envelope.release));
    });
  }
}
