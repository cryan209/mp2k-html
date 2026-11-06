// Minimal DOM host for testing the real loading/control code without audio hardware.
const fs = require('node:fs');
const vm = require('node:vm');

module.exports = function app() {
  const elements = new Map();
  const drawing = new Proxy({}, { get: (_, key) => key === 'measureText' ? () => ({ width: 20 }) : () => {} });
  function element(id = '') {
    const listeners = new Map();
    return {
      id, value: '', style: {}, dataset: {}, disabled: false, textContent: '',
      width: 960, height: 100, clientWidth: 960, options: [], children: [], selectedIndex: 0,
      get innerHTML() { return this.html || ''; },
      set innerHTML(value) { this.html = value; if (!value) { this.options = []; this.children = []; } },
      appendChild(child) { this.children.push(child); this.options.push(child); },
      addEventListener(type, handler) { listeners.set(type, handler); },
      dispatch(type) { return listeners.get(type)?.({ target: this, preventDefault() {} }); },
      getContext: () => drawing,
      querySelectorAll: () => [], querySelector: () => null,
      getBoundingClientRect: () => ({ width: 960, height: 100 }),
      classList: { add() {}, remove() {}, toggle() {} },
      click() { return this.dispatch('click'); }, remove() {},
    };
  }
  const document = {
    getElementById(id) { if (!elements.has(id)) elements.set(id, element(id)); return elements.get(id); },
    createElement: () => element(), querySelectorAll: () => [],
    addEventListener() {}, body: element('body'),
  };
  const context = vm.createContext({
    document, console, btoa: text => Buffer.from(text, 'binary').toString('base64'), TextDecoder, TextEncoder, DecompressionStream, Blob, URL,
    performance, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    fetch: () => Promise.reject(Error('no auto-load fixture')),
    Option: function (text, value) { return { textContent: text, value }; },
  });
  context.window = context;
  for (const file of ['gsf.js', 'gbs.js', 'psg_dmg.js', 'gsf_driver.js', 'gsf_trace.js', 'gsf_emulator.js', 'z80_emulator.js', 'dmg_emulator.js', 'audio_dsp.js', 'player_tasks.js', 'mp2k.js', 'player_loading.js']) {
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  }
  return { context, document, evaluate: code => vm.runInContext(code, context) };
};
