import * as Tone from "tone";
import { settle } from "./voicePool";

const RAMP_SECONDS = 0.05;
const REVERB_PREDELAY = 0.01;

/** Dry/wet effect built straight from Web Audio nodes. The wet side is unplugged at zero, so it costs nothing. */
class Effect {
  constructor() {
    this.context = Tone.getContext();
    this.input = this.context.createGain();
    this.output = this.context.createGain();
    this.dry = this.context.createGain();
    this.send = this.context.createGain();
    this.wet = this.context.createGain();
    this.wet.gain.value = 0;
    this.input.connect(this.dry);
    this.dry.connect(this.output);
    this.wet.connect(this.output);
    this.plugged = false;
    this.unplugTimer = null;
  }

  connect(destination) {
    Tone.connect(this.output, destination);
    return this;
  }

  setMix(mix) {
    const now = this.context.currentTime;
    // Equal-power crossfade.
    this.dry.gain.setTargetAtTime(Math.cos((mix * Math.PI) / 2), now, RAMP_SECONDS / 3);
    this.wet.gain.setTargetAtTime(Math.sin((mix * Math.PI) / 2), now, RAMP_SECONDS / 3);

    clearTimeout(this.unplugTimer);
    if (mix > 0 && !this.plugged) {
      this.input.connect(this.send);
      this.plugged = true;
    } else if (mix === 0 && this.plugged) {
      this.unplugTimer = setTimeout(() => {
        this.input.disconnect(this.send);
        this.plugged = false;
      }, RAMP_SECONDS * 4000);
    }
  }
}

/** Juno-style stereo chorus: one short delay per side, swept in opposite directions by a shared LFO. */
export class Chorus extends Effect {
  constructor() {
    super();
    this.lfo = this.context.createOscillator();
    const merger = this.context.createChannelMerger(2);
    this.sides = [1, -1].map((direction, channel) => {
      const delay = this.context.createDelay(0.05);
      const sweep = this.context.createGain();
      this.lfo.connect(sweep);
      sweep.connect(delay.delayTime);
      this.send.connect(delay);
      delay.connect(merger, 0, channel);
      return { delay, sweep, direction };
    });
    merger.connect(this.wet);
    this.lfo.start();
  }

  /** mode: { frequency (Hz), delayTime (ms), depth (0 to 1) }, or null for off. */
  setMode(mode) {
    this.setMix(mode ? 0.5 : 0);
    if (!mode) return;
    const now = this.context.currentTime;
    const seconds = mode.delayTime / 1000;
    this.lfo.frequency.setTargetAtTime(mode.frequency, now, RAMP_SECONDS / 3);
    this.sides.forEach(({ delay, sweep, direction }) => {
      delay.delayTime.setTargetAtTime(seconds, now, RAMP_SECONDS / 3);
      sweep.gain.setTargetAtTime(direction * seconds * mode.depth, now, RAMP_SECONDS / 3);
    });
  }
}

/** Convolution reverb. Convolution is the most expensive effect, and mono halves it, so phones use mono. */
export class Reverb extends Effect {
  constructor({ mono }) {
    super();
    this.channels = mono ? 1 : 2;
    this.convolver = this.context.createConvolver();
    if (mono) {
      this.send.channelCount = 1;
      this.send.channelCountMode = "explicit";
    }
    this.send.connect(this.convolver);
    this.convolver.connect(this.wet);
  }

  setTime(seconds) {
    const { sampleRate } = this.context;
    const start = Math.floor(REVERB_PREDELAY * sampleRate);
    const length = start + Math.floor(seconds * sampleRate);
    const fall = Math.exp(-1 / (settle(seconds) * sampleRate));
    const impulse = this.context.createBuffer(this.channels, length, sampleRate);
    for (let channel = 0; channel < this.channels; channel++) {
      const data = impulse.getChannelData(channel);
      let level = 1;
      for (let i = start; i < length; i++) {
        data[i] = (Math.random() * 2 - 1) * level;
        level *= fall;
      }
    }
    // A convolver's impulse can only be set once in some browsers, so swap in a new one.
    const convolver = this.context.createConvolver();
    convolver.buffer = impulse;
    this.send.disconnect();
    this.convolver.disconnect();
    this.send.connect(convolver);
    convolver.connect(this.wet);
    this.convolver = convolver;
  }
}
