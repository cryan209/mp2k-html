import './audio_dsp.js';

class GsReverbProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { type, numDmaBuffers } = options.processorOptions;
    this.render = GsAudioDSP.createGsReverb(sampleRate, type, numDmaBuffers);
    this.silence = new Float32Array(0);
  }

  process(inputs, outputs) {
    const [outL, outR] = outputs[0];
    if (!outL || !outR) return true;
    // Empty input must still advance the delay lines to preserve the reverb tail.
    if (this.silence.length !== outL.length) this.silence = new Float32Array(outL.length);
    const inL = inputs[0]?.[0] || this.silence;
    const inR = inputs[0]?.[1] || inL;
    this.render(inL, inR, outL, outR);
    return true;
  }
}

registerProcessor('gs-reverb', GsReverbProcessor);
