// Hardware-level GSF metering stays separate from HLE sequencer diagnostics.
(function () {
  const panel = document.getElementById('gsfMixPanel');
  const grid = document.getElementById('gsfMixGrid');
  const names = ['Stereo output', 'Direct Sound A', 'Direct Sound B', 'Square 1', 'Square 2', 'Wave', 'Noise'];
  grid.innerHTML = names.map((name, i) => `<div class="mix-card ${i === 0 ? 'output' : ''}"><h3>${name}</h3>
    <div class="mix-meter">L <meter id="mixL${i}" min="0" max="1" value="0" aria-label="${name} left level"></meter></div>
    <div class="mix-meter">R <meter id="mixR${i}" min="0" max="1" value="0" aria-label="${name} right level"></meter></div>
    <div class="mix-level" id="mixValue${i}">−∞ dBFS</div></div>`).join('');
  const db = value => value > 0.00001 ? `${(20 * Math.log10(value)).toFixed(1)} dBFS` : '−∞ dBFS';
  function refresh() {
    const engine = document.getElementById('engineSelect').value;
    const gsf = engine === 'gsf-lle';
    document.getElementById('btnAllTracks').hidden = engine !== 'mp2k-hle';
    document.getElementById('btnExportWav').disabled = !gsf;
    panel.hidden = !gsf;
    document.getElementById('hleAudioSettings').hidden = engine !== 'mp2k-hle';
    document.getElementById('instrumentSettings').hidden = engine !== 'mp2k-hle';
    const keyboard = document.querySelector('.live-keyboard');
    if (keyboard) keyboard.hidden = gsf;
    if (!gsf) return;
    const info = window.gs1Debug.gsfMixingInfo();
    document.getElementById('gsfMixState').textContent = info?.playing ? 'Streaming · stereo' : 'Stopped';
    for (let i = 0; i < names.length; i++) {
      const channel = i === 0 ? info?.output : info?.channels[i - 1];
      const rms = info?.playing ? channel?.rms || [0, 0] : [0, 0];
      document.getElementById(`mixL${i}`).value = Math.min(1, rms[0]);
      document.getElementById(`mixR${i}`).value = Math.min(1, rms[1]);
      document.getElementById(`mixValue${i}`).textContent = `${db(Math.max(...rms))} RMS\nPeak ${db(info?.playing ? Math.max(...(channel?.peak || [0, 0])) : 0)}`;
    }
    document.getElementById('gsfMixFacts').textContent = info
      ? `${info.sourceRate ? Math.round(info.sourceRate).toLocaleString() : '—'} Hz source → ${info.outputRate || '—'} Hz output · ${info.bufferedSeconds.toFixed(2)}s buffered · ${info.streamUnderruns} playback gaps · FIFO underruns A/B: ${info.fifoUnderruns.a}/${info.fifoUnderruns.b} · ${info.clipped} source samples clipped this window`
      : 'Load a GSF file or library set to inspect its live mix.';
  }
  document.getElementById('engineSelect').addEventListener('change', refresh);
  setInterval(refresh, 100);
  refresh();
})();
