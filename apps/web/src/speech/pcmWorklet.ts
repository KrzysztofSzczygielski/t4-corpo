import { PcmResampler } from "./pcmResampler";

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

class PcmCaptureProcessor extends AudioWorkletProcessor {
  private readonly resampler = new PcmResampler(sampleRate);
  // 100 ms at 16 kHz: a shorter chunk reaches the recognizer sooner.
  private chunk = new Float32Array(1_600);
  private monoScratch = new Float32Array(128);
  private length = 0;
  private listening = false;
  // Some microphones, such as one behind a remote desktop, give only zeros while they open.
  private live = false;
  /** Heard before the recording began, which it starts with. Null once it has begun. */
  private early: Float32Array<ArrayBuffer>[] | null = [];
  private stopped = false;
  private levelSamples = 0;
  private levelEnergy = 0;
  private level = 0;
  private readonly meterOnly: boolean;
  private readonly levelInterval = sampleRate / 20;
  private readonly emitChunk = (pcm: Float32Array, count: number) => {
    this.append(pcm, count);
  };

  constructor(options?: { readonly processorOptions?: { readonly meterOnly?: boolean } }) {
    super();
    this.meterOnly = options?.processorOptions?.meterOnly === true;
    this.port.onmessage = ({ data }) => {
      if (data === "listen") this.listening = true;
      if (data === "start") {
        this.listening = true;
        this.live = true;
        const early = this.early ?? [];
        this.early = null;
        for (const pcm of early) this.port.postMessage(pcm, [pcm.buffer]);
      }
      if (data === "stop") {
        if (!this.meterOnly && !this.stopped) {
          const tail = this.resampler.flush();
          if (tail.length > 0) this.append(tail, tail.length);
        }
        this.stopped = true;
        if (this.length) this.publish();
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
        this.port.postMessage("stopped");
      }
    };
  }

  private publish() {
    const pcm = this.chunk.slice(0, this.length);
    this.length = 0;
    if (this.early) this.early.push(pcm);
    else this.port.postMessage(pcm, [pcm.buffer]);
  }

  private append(pcm: Float32Array, count: number) {
    let offset = 0;
    while (offset < count) {
      const space = this.chunk.length - this.length;
      const take = Math.min(space, count - offset);
      this.chunk.set(pcm.subarray(offset, offset + take), this.length);
      this.length += take;
      offset += take;
      if (this.length === this.chunk.length) this.publish();
    }
  }

  process(inputs: Float32Array[][]): boolean {
    if (this.stopped) return false;
    if (!this.listening) return true;
    const channels = inputs[0];
    const firstChannel = channels?.[0];
    if (!firstChannel) return true;
    if (!this.live) {
      if (firstChannel.every((sample) => sample === 0)) return true;
      this.live = true;
      this.port.postMessage("live", []);
    }
    const frames = firstChannel.length;
    let mono: Float32Array;
    if (channels.length === 1) {
      mono = firstChannel;
    } else {
      if (this.monoScratch.length < frames) this.monoScratch = new Float32Array(frames);
      mono = this.monoScratch.subarray(0, frames);
      mono.fill(0);
      const scale = 1 / channels.length;
      for (let ch = 0; ch < channels.length; ch++) {
        const channel = channels[ch]!;
        for (let i = 0; i < frames; i++) mono[i]! += channel[i]! * scale;
      }
    }
    // Metering must not wait for the transcription chunks.
    for (let i = 0; i < frames; i++) {
      const sample = mono[i]!;
      this.levelEnergy += sample * sample;
      this.levelSamples++;
      if (this.levelSamples >= this.levelInterval) {
        const target = Math.min(1, Math.sqrt(this.levelEnergy / this.levelSamples) * 4);
        // Soften brief peaks without delaying meter updates or transcription.
        const timeConstant = target > this.level ? 0.075 : 0.2;
        const decay = Math.exp(-this.levelSamples / sampleRate / timeConstant);
        this.level = target + (this.level - target) * decay;
        if (!this.early) this.port.postMessage(this.level, []);
        this.levelEnergy = 0;
        this.levelSamples = 0;
      }
    }
    if (!this.meterOnly) this.resampler.pushInto(mono, this.emitChunk);
    return true;
  }
}

registerProcessor("t3-pcm-capture", PcmCaptureProcessor);
