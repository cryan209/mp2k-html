// Reverb kernel shared by the audio worklet and compatibility fallback.
(function () {
  function createGsReverb(sampleRate, type, numDmaBuffers) {
    const sr = sampleRate;
    const frameLen = Math.max(1, Math.round(sr / (16777216 / 280896)));
    const mainLen = Math.max(frameLen * numDmaBuffers, frameLen * 2);
    const bufL = new Float32Array(mainLen);
    const bufR = new Float32Array(mainLen);
    const auxLen = Math.max(2, frameLen);
    const auxL = new Float32Array(auxLen);
    const auxR = new Float32Array(auxLen);
    let pos = 0;
    let pos2 = type === 'gs1' ? 0 : mainLen - Math.floor(auxLen / 3);
    let auxPos = 0;
    const rPrimFac = type === 'mgat' ? 0.25 : 0.4140625;
    const rSecFac = type === 'mgat' ? -0.046875 : -0.0625;

    return (inL, inR, outL, outR) => {
      for (let i = 0; i < outL.length; i++) {
        const wetL = auxL[auxPos];
        const wetR = auxR[auxPos];
        const mixL = inL[i] + wetL;
        const mixR = inR[i] + wetR;
        const lA = bufL[pos];
        const rA = bufR[pos];
        bufL[pos] = mixL;
        bufR[pos] = mixR;
        if (type === 'gs1') {
          auxL[auxPos] = 0.25 * mixL + 0.25 * rA;
          auxR[auxPos] = 0.25 * mixR + 0.25 * lA;
        } else {
          const lRMix = lA * rPrimFac + rA * rSecFac;
          const rRMix = rA * rPrimFac + lA * rSecFac;
          const lB = bufR[pos2] * 0.25;
          const rB = mixR * 0.25;
          auxL[auxPos] = lRMix + lB;
          auxR[auxPos] = rRMix + rB;
          pos2 = (pos2 + 1) % mainLen;
        }
        outL[i] = wetL;
        outR[i] = wetR;
        pos = (pos + 1) % mainLen;
        auxPos++;
        if (type === 'gs1') {
          if (auxPos >= auxLen) auxPos = 0;
        } else if (auxPos >= Math.max(1, Math.floor(auxLen / 2))) {
          auxPos = 0;
        }
      }
    };
  }
  globalThis.GsAudioDSP = { createGsReverb };
})();
