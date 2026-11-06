const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const zlib = require('node:zlib');

function environment() {
  const context = vm.createContext({ TextDecoder, TextEncoder, DecompressionStream, performance, setTimeout, clearTimeout });
  context.window = context;
  for (const file of ['gsf.js', 'player_tasks.js']) vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  return context;
}
function buffer(bytes) { return Uint8Array.from(bytes).buffer; }
function gsf(tags = '', payload = Buffer.alloc(12)) {
  const compressed = zlib.deflateSync(payload);
  const header = Buffer.alloc(16);
  header.set([80, 83, 70, 34]);
  header.writeUInt32LE(compressed.length, 8);
  return buffer(Buffer.concat([header, compressed, Buffer.from('[TAG]\n' + tags)]));
}
function zip(entries) {
  const locals = [], directories = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const filename = Buffer.from(name), data = Buffer.from(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(filename.length, 26);
    locals.push(local, filename, data);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50);
    directory.writeUInt32LE(data.length, 20);
    directory.writeUInt32LE(data.length, 24);
    directory.writeUInt16LE(filename.length, 28);
    directory.writeUInt32LE(offset, 42);
    directories.push(directory, filename);
    offset += local.length + filename.length + data.length;
  }
  const cd = Buffer.concat(directories), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return buffer(Buffer.concat([...locals, cd, end]));
}

test('imports and exports serialize, and a failed operation does not block later loads', async () => {
  const queue = environment().PlayerTasks.createQueue();
  const events = [];
  let release;
  const first = queue.run(async () => { events.push('read A'); await new Promise(r => release = r); events.push('commit A'); });
  const second = queue.run(() => { events.push('export'); throw Error('render failed'); });
  const failed = assert.rejects(second, /render failed/);
  const third = queue.run(() => events.push('commit B'));
  await Promise.resolve();
  assert.equal(queue.busy, true);
  assert.deepEqual(events, ['read A']);
  release();
  await Promise.all([first, failed, third]);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(events, ['read A', 'commit A', 'export', 'commit B']);
  assert.equal(queue.busy, false);
});

test('shortcuts leave editing, native controls, modifiers and repeat keys alone', () => {
  const shortcut = environment().PlayerTasks.shortcut;
  assert.equal(shortcut({ key: 'ArrowRight' }), 'btnNext');
  for (const event of [
    { key: ' ', repeat: true }, { key: 's', ctrlKey: true },
    { key: 'ArrowLeft', isComposing: true }, { key: ' ', defaultPrevented: true },
    { key: 's', target: { isContentEditable: true } },
    { key: 'ArrowRight', target: { closest: () => ({}) } },
  ]) assert.equal(shortcut(event), null);
});

test('ZIP extraction preserves duplicate basenames and prototype-like filenames', async () => {
  const files = await environment().GsfTools.zipFiles(zip([
    ['a/song.minigsf', 'first'], ['b/song.minigsf', 'second'], ['__proto__', 'safe'],
  ]));
  assert.equal(new TextDecoder().decode(files['a/song.minigsf']), 'first');
  assert.equal(new TextDecoder().decode(files['b/song.minigsf']), 'second');
  assert.equal(new TextDecoder().decode(files.__proto__), 'safe');
});

test('malformed ZIP entries fail explicitly', async () => {
  const tools = environment().GsfTools;
  await assert.rejects(tools.zipFiles(zip([['a', '1'], ['a', '2']])), /Duplicate archive path/);
  const truncated = zip([['a', '1']]);
  new DataView(truncated).setUint32(truncated.byteLength - 6, 0xfffffff0, true);
  await assert.rejects(tools.zipFiles(truncated), /Invalid ZIP directory/);
});

test('GSF library selection checks relative dependencies and rejects ambiguous sets', () => {
  const tools = environment().GsfTools;
  const files = { 'set/music.gsflib': gsf(), 'set/tracks/one.minigsf': gsf('_lib=../music.gsflib') };
  assert.equal(tools.archiveLibrary(files), 'set/music.gsflib');
  assert.throws(() => tools.archiveLibrary({ ...files, 'other.gsflib': gsf() }), /multiple GSF libraries/);
  assert.throws(() => tools.archiveLibrary({ ...files, 'set/bad.minigsf': gsf('_lib=missing.gsflib') }), /missing GSF library/);
});

test('real GSF decoder decompresses and maps a synthetic ROM program', async () => {
  const tools = environment().GsfTools;
  const payload = Buffer.alloc(16);
  payload.writeUInt32LE(0x08000000, 0);
  payload.writeUInt32LE(0x08000004, 4);
  payload.writeUInt32LE(4, 8);
  payload.set([1, 2, 3, 4], 12);
  const file = gsf('title=Regression', payload);
  assert.equal(tools.tags(file).title, 'Regression');
  assert.deepEqual(Array.from(new Uint8Array(await tools.romImage(file))), [0, 0, 0, 0, 1, 2, 3, 4]);
  assert.equal((await tools.programInfo(file)).loadAddr, 0x08000004);
  assert.equal(tools.isValid(buffer([80])), false);
});

test('real app imports serialize even when the first file read is delayed', async () => {
  const app = require('./app-harness')();
  const gbs = title => {
    const bytes = Buffer.alloc(0x72);
    bytes.set([71, 66, 83, 1, 2, 1]);
    bytes.writeUInt16LE(0x400, 6);
    bytes.writeUInt16LE(0x400, 8);
    bytes.writeUInt16LE(0x401, 10);
    bytes.writeUInt16LE(0xfffe, 12);
    bytes.write(title, 16);
    bytes.set([0xc9, 0xc9], 0x70);
    return buffer(bytes);
  };
  let release;
  const first = app.context.openFile({ name: 'first.gbs', arrayBuffer: () => new Promise(r => release = () => r(gbs('First'))) });
  const second = app.context.openFile({ name: 'second.gbs', arrayBuffer: async () => gbs('Second') });
  await Promise.resolve();
  release();
  await Promise.all([first, second]);
  assert.equal(app.evaluate('standardGbsEngine.header.title'), 'Second');
  assert.match(app.document.getElementById('status').textContent, /Second/);
  assert.equal(app.document.getElementById('engineSelect').value, 'gbs-lle');
});

test('reverb tail remains finite and independent of callback block size', () => {
  const context = environment();
  vm.runInContext(fs.readFileSync('audio_dsp.js', 'utf8'), context);
  for (const type of ['gs1', 'gs2', 'mgat']) {
    const render = blockSize => {
      const process = context.GsAudioDSP.createGsReverb(48000, type, 4);
      const left = [], right = [];
      for (let offset = 0; offset < 8192; offset += blockSize) {
        const input = new Float32Array(blockSize), outL = new Float32Array(blockSize), outR = new Float32Array(blockSize);
        if (!offset) input[0] = 1;
        process(input, input, outL, outR);
        left.push(...outL); right.push(...outR);
      }
      return [left, right];
    };
    const output = render(128);
    assert.deepEqual(output, render(512));
    assert.ok(output.flat().every(Number.isFinite));
    assert.ok(output.flat().some(value => value !== 0));
  }
});

test('Stop cancels GSF warmup before it can start a stream', async () => {
  const app = require('./app-harness')();
  const payload = Buffer.alloc(16);
  payload.writeUInt32LE(0x08000000, 0);
  payload.writeUInt32LE(0x08000000, 4);
  payload.writeUInt32LE(4, 8);
  payload.writeUInt32LE(0xeafffffe, 12);
  await app.context.initWithBuffer(gsf('', payload), { name: 'cancel.gsf' });
  const playback = app.evaluate('standardGsfEngine.play()');
  app.document.getElementById('btnStop').click();
  assert.equal(await playback, false);
  assert.equal(app.evaluate('!!standardGsfEngine._stream'), false);
  assert.equal(app.document.getElementById('status').textContent, 'Stopped');
});

test('WAV export writes stereo PCM, clamps samples, and sanitizes filenames', async () => {
  const app = require('./app-harness')();
  const engine = app.evaluate('standardGsfEngine');
  engine.entries = [{ name: 'track/bad:name', tags: {} }];
  engine._initCpu = () => {};
  engine.selectEntry = () => {
    engine.activeEntryIndex = 0;
    engine.bus = { cycles: 0, fifoSamplesA: [], fifoSamplesB: [] };
    engine.cpu = { _stepFast() {
      engine.bus.cycles += 16777216;
      engine.bus.fifoSamplesA.push(10000);
      engine.bus.fifoSamplesB.push(-10000);
    } };
  };
  engine._directSoundSampleRate = () => 13379;
  const result = await engine.exportWav(0.01, 0);
  const bytes = Buffer.from(await result.blob.arrayBuffer());
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  assert.equal(bytes.readUInt16LE(22), 2);
  assert.equal(bytes.readUInt32LE(24), 13379);
  assert.equal(bytes.readInt16LE(44), -32768);
  assert.equal(bytes.readInt16LE(46), 32767);
  assert.equal(bytes.readUInt32LE(40), bytes.length - 44);
  assert.equal(result.name, 'track_bad_name.wav');
});

test('Stop cancels HLE playback while audio initialization is pending', async () => {
  const app = require('./app-harness')();
  let resume;
  app.context.audioReady = new Promise(resolve => resume = resolve);
  app.evaluate(`
    player.songs = [{ idx: 0 }];
    player.setVoiceGroupForSong = () => {};
    player.audioEng.ensure = () => audioReady;
    player.audioEng.loadSamples = () => { throw Error('Cancelled playback loaded samples'); };
  `);
  const playback = app.evaluate('player.playSong(0)');
  app.document.getElementById('btnStop').click();
  resume();
  await playback;
  assert.equal(app.evaluate('player.seq'), null);
  assert.equal(app.document.getElementById('status').textContent, 'Stopped');
});

test('Stop cancels GBS playback while AudioContext resume is pending', async () => {
  const app = require('./app-harness')();
  let resume;
  const audioReady = new Promise(resolve => resume = resolve);
  app.context.AudioContext = class {
    state = 'suspended';
    sampleRate = 48000;
    resume() { return audioReady; }
  };
  const engine = app.evaluate('standardGbsEngine');
  engine._initCpu = () => {};
  const playback = engine.play(0);
  engine.stop();
  resume();
  assert.equal(await playback, false);
  assert.ok(!engine.playTimer);
});

test('switching engines stops HLE, GSF and GBS playback', () => {
  const app = require('./app-harness')();
  app.evaluate(`
    window.stopped = [];
    player.stop = () => stopped.push('hle');
    standardGsfEngine.stop = () => stopped.push('gsf');
    standardGbsEngine.stop = () => stopped.push('gbs');
  `);
  const selector = app.document.getElementById('engineSelect');
  selector.value = 'gbs-lle';
  selector.dispatch('change');
  assert.deepEqual(Array.from(app.context.stopped), ['hle', 'gsf', 'gbs']);
  assert.match(app.document.getElementById('status').textContent, /GBS LLE/);
});

test('software mixer honors future pitch events at the sample clock', () => {
  const app = require('./app-harness')();
  const engine = app.evaluate('new SoftwareMixerAudioEngine()');
  engine.ctx = { currentTime: 0 };
  engine._advanceSoftEnvelopeTo = () => {};
  engine._softEnvelopeGain = () => 1;
  const rate = engine._makeSoftParam(1);
  rate.setValueAtTime(2, 0.2);
  const key = {};
  engine.softwareVoices = [{ softwareRouteKey: key, sampleData: Float32Array.from({ length: 10 }, (_, i) => i),
    position: 0, startTime: 0, sourceSampleRate: 10, src: { playbackRate: rate } }];
  const left = new Float32Array(5), right = new Float32Array(5);
  engine._processSoftwareMix({ playbackTime: 0, outputBuffer: { sampleRate: 10, numberOfChannels: 2,
    getChannelData: side => side ? right : left } }, { key });
  assert.deepEqual(Array.from(left, value => Math.round(value * Math.SQRT2)), [0, 1, 2, 4, 6]);
});

test('software mixer retains the final sample of a one-shot voice', () => {
  const app = require('./app-harness')();
  const engine = app.evaluate('new SoftwareMixerAudioEngine()');
  engine.ctx = { currentTime: 0 };
  engine._advanceSoftEnvelopeTo = () => {};
  engine._softEnvelopeGain = () => 1;
  const key = {};
  engine.softwareVoices = [{ softwareRouteKey: key, sampleData: new Float32Array([0.25, 0.5]), position: 0,
    startTime: 0, sourceSampleRate: 10, src: { playbackRate: engine._makeSoftParam(1) } }];
  const left = new Float32Array(3), right = new Float32Array(3);
  engine._processSoftwareMix({ playbackTime: 0, outputBuffer: { sampleRate: 10, numberOfChannels: 2,
    getChannelData: side => side ? right : left } }, { key });
  assert.ok(Math.abs(left[1] - 0.5 / Math.SQRT2) < 1e-6);
  assert.equal(left[2], 0);
});

test('GSF mix telemetry runs in fast mode without CPU stepping or changing samples', () => {
  const app = require('./app-harness')();
  app.evaluate('standardGsfEngine.memory = GsfEmulator.createMemoryImage(); standardGsfEngine._initCpu();');
  const engine = app.evaluate('standardGsfEngine');
  const bus = engine.bus;
  bus.fastMode = true;
  bus.write16(0x04000084, 0x80);
  bus.write16(0x04000082, 0x0c);
  const expected = bus._mixPsgInto('A', 100);
  engine.mixingInfo();
  const instructions = engine.cpu.instructions;
  assert.equal(bus._mixPsgInto('A', 100), expected);
  assert.equal(bus._mixPsgInto('B', -50), -200);
  const info = engine.mixingInfo();
  assert.equal(info.channels[0].rms[1], 400 / 512);
  assert.equal(info.channels[1].rms[0], 200 / 512);
  assert.equal(info.channels[0].rms[0], 0);
  assert.equal(info.masterEnabled, true);
  assert.equal(engine.cpu.instructions, instructions);
  assert.equal(bus.diagnosticProbes, false);
  assert.equal(engine.mixingInfo().channels[0].rms[1], 0);
});

test('software mixer schedules volume and pan changes on the audio timeline', () => {
  const app = require('./app-harness')();
  const engine = app.evaluate('new SoftwareMixerAudioEngine()');
  engine.ctx = { currentTime: 0 };
  engine._advanceSoftEnvelopeTo = () => {};
  engine._softEnvelopeGain = () => 1;
  const key = {};
  const voice = { softwareMixed: true, softwareRouteKey: key, sampleData: new Float32Array(10).fill(1),
    position: 0, startTime: 0, sourceSampleRate: 10, src: { playbackRate: engine._makeSoftParam(1) } };
  engine.softwareVoices = [voice];
  engine.withScheduledTime(0.2, () => engine.updateVoiceMix(voice, 0.5, 64));
  const left = new Float32Array(4), right = new Float32Array(4);
  engine._processSoftwareMix({ playbackTime: 0, outputBuffer: { sampleRate: 10, numberOfChannels: 2,
    getChannelData: side => side ? right : left } }, { key });
  assert.ok(Math.abs(left[0] - 1 / Math.SQRT2) < 1e-6);
  assert.ok(Math.abs(right[0] - 1 / Math.SQRT2) < 1e-6);
  assert.ok(left[2] < 1e-6);
  assert.equal(right[2], 0.5);
});

test('driver reader decodes assembly-verified fields and instrument aliases', () => {
  const f=require('./driver-fixture')(), snapshot=f.engine.driverSnapshot();
  assert.equal(snapshot.supported,true);assert.equal(snapshot.activePcm,1);assert.equal(snapshot.sampleRate,21024);
  const voice=snapshot.voices[0];
  assert.equal(voice.note,72);assert.equal(voice.adsr.release,64);assert.equal(voice.envelope,200);
  assert.equal(voice.frequency,44100);assert.equal(voice.state,'decay');assert.equal(voice.trackIndex,0);
  assert.equal(voice.sample.header,f.sample);assert.equal(voice.sample.position,8);assert.equal(voice.sample.remaining,120);
  assert.equal(voice.sample.preview[0],0.5);
  assert.deepEqual(Array.from(voice.instrumentCandidates),[24,25]);
  assert.deepEqual(Array.from(snapshot.groups[0].tracks[0].programCandidates),[24,25]);
  assert.equal(snapshot.groups[0].tracks[0].pan,-32);
});

test('driver inspection does not step CPU, mutate RAM, touch IO or enable tracing', () => {
  const f=require('./driver-fixture')();
  const ram=Buffer.from(f.bus.ewram), iwram=Buffer.from(f.bus.iwram),io=Buffer.from(f.bus.io);
  const instructions=f.engine.cpu.instructions,cycles=f.bus.cycles,eventCount=f.bus.events.length;
  for(let i=0;i<20;i++)f.engine.driverSnapshot();
  assert.deepEqual(Buffer.from(f.bus.ewram),ram);assert.deepEqual(Buffer.from(f.bus.iwram),iwram);assert.deepEqual(Buffer.from(f.bus.io),io);
  assert.equal(f.engine.cpu.instructions,instructions);assert.equal(f.bus.cycles,cycles);assert.equal(f.bus.events.length,eventCount);
  assert.equal(f.bus.diagnosticProbes,false);
});

test('driver reader rejects unsupported signatures and corrupt pools safely', () => {
  const f=require('./driver-fixture')();
  f.bus.write32(0x03007ff0,0x04000000);assert.equal(f.engine.driverSnapshot().supported,false);
  f.bus.write32(0x03007ff0,f.base);f.bus.write8(f.base+6,13);assert.equal(f.engine.driverSnapshot().supported,false);
  f.bus.write8(f.base+6,2);f.engine.memory.rom[0x100]=0;assert.equal(f.engine.driverSnapshot().supported,false);
});

test('driver reader bounds cyclic group chains and marks in-progress snapshots', () => {
  const f=require('./driver-fixture')();f.bus.write32(f.group+0x3c,f.group);f.bus.write32(f.base,0x68736d54);
  const snapshot=f.engine.driverSnapshot();assert.equal(snapshot.supported,true);assert.equal(snapshot.updating,true);
  assert.equal(snapshot.groups.length,1);assert.match(snapshot.warnings.join(' '),/cyclic/);
});

test('voice instruments stay separate from the track current program', () => {
  const f=require('./driver-fixture')();
  for(let i=0;i<12;i++)f.bus.write8(f.track+0x24+i,0);
  f.bus.write8(f.voice,0x51);
  const voice=f.engine.driverSnapshot().voices[0];
  assert.equal(voice.state,'release');assert.deepEqual(Array.from(voice.instrumentCandidates),[24,25]);
  assert.ok(!Array.from(voice.trackProgramCandidates).includes(24));
});

test('driver recorder captures short notes and releases between snapshots', () => {
  const f=require('./driver-fixture')();
  f.engine.startDriverTrace();
  f.bus.cycles+=100;f.bus.write8(f.voice,0x80);
  f.bus.cycles+=100;f.bus.write8(f.voice,0x43);
  f.bus.cycles+=100;f.bus.write8(f.voice,0);
  f.bus.write8(f.voice+0x11,65);f.bus.cycles+=100;f.bus.write8(f.voice,0x80);
  f.bus.cycles+=100;f.bus.write8(f.voice,0);
  assert.equal(f.engine.driverSnapshot().activePcm,0);
  const trace=f.engine.driverTrace();
  assert.equal(trace.totals['note-on'],2);assert.equal(trace.totals.release,1);assert.equal(trace.totals.retrigger,1);
  assert.deepEqual(Array.from(trace.events.filter(e=>e.type==='note-on'),e=>e.note),[72,65]);
  assert.equal(trace.events.find(e=>e.type==='release').seconds,200/16777216);
});

test('driver recorder handles fast RAM stores and active slot reuse', () => {
  const f=require('./driver-fixture')();f.engine.startDriverTrace();
  f.bus.write8(f.voice+0x11,67);f.bus.write32FastRam(f.voice,0x00100080);
  const trace=f.engine.driverTrace();assert.equal(trace.totals['slot-reused'],1);
  const reused=trace.events.find(event=>event.type==='slot-reused');assert.equal(reused.note,72);assert.equal(reused.newNote,67);
});

test('driver recordings are bounded and stop cleanly without affecting CPU state', () => {
  const f=require('./driver-fixture')();const before=f.engine.cpu.instructions;
  f.engine.startDriverTrace({capacity:64});
  for(let i=0;i<80;i++){f.bus.cycles++;f.bus.write8(f.voice,0);f.bus.write8(f.voice,0x80);}
  let trace=f.engine.driverTrace();assert.equal(trace.events.length,64);assert.ok(trace.droppedEvents>0);
  f.engine.stopDriverTrace();const total=trace.totalEvents;f.bus.write8(f.voice,0);trace=f.engine.driverTrace();
  assert.equal(trace.active,false);assert.equal(trace.totalEvents,total);assert.equal(f.engine.cpu.instructions,before);
  trace.events[0].note=123;assert.notEqual(f.engine.driverTrace().events[0].note,123);
  f.engine.clearDriverTrace();assert.equal(f.engine.driverTrace(),null);
});

test('recording stops if the verified driver pointer changes', () => {
  const f=require('./driver-fixture')();f.engine.startDriverTrace();f.bus.write32(0x03007ff0,0);
  assert.equal(f.engine.driverTrace().active,false);assert.equal(f.engine.driverTrace().reason,'driver-reinitialized');
});

test('driver level histories are decimated at the emulated clock', () => {
  const f=require('./driver-fixture')();f.engine.startDriverTrace();
  for(let i=0;i<100;i++)f.bus.write8(f.voice+0xb,10);
  assert.equal(f.engine.driverTrace().totals.level,1);
  f.bus.cycles+=Math.ceil(16777216/15);f.bus.write8(f.voice+0xb,20);
  assert.equal(f.engine.driverTrace().totals.level,2);
});

test('MP2K adapter recognizes relocated high-rate state and game hints', () => {
  const f=require('./driver-fixture')();
  f.engine.memory.rom.set(new TextEncoder().encode('AGFE'),0xac);
  f.bus.write32(f.base+0x14,63072);f.bus.write32(f.base+0x18,133);
  const result=f.engine.driverSnapshot();
  assert.equal(result.adapterId,'mp2k-soundinfo-v1');assert.equal(result.gameHint,'Golden Sun: The Lost Age');
  assert.equal(result.sampleRate,63072);assert.ok(result.capabilities.includes('events'));
  f.engine.memory.rom.set(new TextEncoder().encode('BPEE'),0xac);
  assert.equal(f.engine.driverSnapshot().gameHint,'Pokémon Emerald');
});

test('MP2K instrument matching resolves key splits independently of current program', () => {
  const f=require('./driver-fixture')(),rom=f.engine.memory.rom,view=new DataView(rom.buffer);
  const definition=rom.slice(0x200+24*12,0x200+25*12),parent=0x200+24*12;
  rom.set(definition,0x2000+3*12);rom[parent]=0x40;
  view.setUint32(parent+4,0x08002000,true);view.setUint32(parent+8,0x08003000,true);rom[0x3000+72]=3;
  rom.slice(parent,parent+12).forEach((value,i)=>f.bus.write8(f.track+0x24+i,value));
  const voice=f.engine.driverSnapshot().voices[0];
  assert.deepEqual(Array.from(voice.instrumentCandidates),[24,25]);
  const match=voice.resolvedInstrumentCandidates.find(item=>item.program===24);
  assert.equal(match.via,'key-split');assert.equal(match.keyIndex,3);
  assert.deepEqual(Array.from(voice.trackProgramCandidates),[24]);
});

test('MP2K instrument matching resolves rhythm banks', () => {
  const f=require('./driver-fixture')(),rom=f.engine.memory.rom,view=new DataView(rom.buffer),parent=0x200+24*12;
  rom.set(rom.slice(parent,parent+12),0x2000+72*12);rom[parent]=0x80;view.setUint32(parent+4,0x08002000,true);
  const match=f.engine.driverSnapshot().voices[0].resolvedInstrumentCandidates.find(item=>item.program===24);
  assert.equal(match.via,'drum');assert.equal(match.keyIndex,72);
});

test('encoded Pokémon-style samples do not produce a misleading PCM preview', () => {
  const f=require('./driver-fixture')();f.bus.write8(f.voice+1,0x20);
  const sample=f.engine.driverSnapshot().voices[0].sample;
  assert.equal(sample.encoding,'encoded');assert.equal(sample.preview,undefined);assert.equal(sample.position,null);
});

test('MP2K PSG envelopes and event curves use their own field semantics', () => {
  const f=require('./driver-fixture')(),psg=0x02006000;
  f.bus.write32(f.base+0x1c,psg);f.bus.write8(psg,0x81);f.bus.write8(psg+1,1);
  f.bus.write8(psg+2,255);f.bus.write8(psg+3,128);f.bus.write8(psg+9,8);f.bus.write8(psg+0xa,15);f.bus.write8(psg+0xb,1);
  const voice=f.engine.driverSnapshot().voices.find(item=>item.pool==='psg');
  assert.equal(voice.envelopeMax,15);assert.deepEqual(Array.from(voice.effectiveVolume),[136,68]);
  assert.equal(voice.gainKind,'derived-PSG-coefficient');
  f.engine.startDriverTrace();f.bus.write8(psg+9,4);f.bus.write8(psg+0xb,2);
  const levels=f.engine.driverTrace().events.filter(event=>event.type==='level'&&event.pool==='psg');
  assert.equal(levels.length,1);assert.equal(levels[0].envelopeRaw,4);assert.equal(levels[0].envelope,68);assert.equal(levels[0].envelopeMax,255);assert.equal(levels[0].envelopeRawMax,15);
  assert.equal(levels[0].gainA,68);
});

test('driver adapters can extend detection without reusing incompatible event layouts', () => {
  const f=require('./driver-fixture')(),driver=f.app.context.GsfDriver;
  driver.registerAdapter({id:'test-driver',label:'Test custom driver',capabilities:['voices'],read:()=>({supported:true,driver:'Test custom driver',voices:[],groups:[]})});
  assert.equal(f.engine.driverSnapshot().adapterId,'test-driver');
  assert.throws(()=>f.engine.startDriverTrace(),/unavailable/);
  assert.throws(()=>driver.registerAdapter({id:'test-driver',label:'Duplicate',read:()=>null}),/already registered/);
  assert.ok(Array.from(driver.listAdapters()).some(adapter=>adapter.id==='mp2k-soundinfo-v1'));
});

test('Camelot mixer signature selects native derived coefficients and level hooks', () => {
  const f=require('./driver-fixture')();
  f.bus.iwram.set([0x65,0x72,0xe8,0x08,0x2d,0x18,0xa0,0x78,0x68,0x43,0x40,0x0a,0x82,0x46,0xe0,0x78,0x68,0x43,0x40,0x0a,0x83,0x46],0x200);
  f.bus.write8(f.voice+0xa,0);f.bus.write8(f.voice+0xb,0);
  const snapshot=f.engine.driverSnapshot(),voice=snapshot.voices[0];
  assert.equal(snapshot.mixer.id,'camelot-enhanced-v1');assert.equal(snapshot.mixer.codeAddress,0x03000200);
  assert.equal(voice.gainKind,'derived-Camelot-coefficient');assert.deepEqual(Array.from(voice.effectiveVolume),[79,52]);
  f.engine.startDriverTrace();f.bus.write8(f.voice+9,95);
  const level=f.engine.driverTrace().events.find(event=>event.type==='level');
  assert.equal(level.gainA,37);assert.equal(level.gainB,24);assert.equal(level.gainKind,'derived-Camelot-coefficient');
});

test('recording stops if newly loaded mixer code changes gain semantics', () => {
  const f=require('./driver-fixture')();f.engine.startDriverTrace();
  f.bus.iwram.set([0x65,0x72,0xe8,0x08,0x2d,0x18,0xa0,0x78,0x68,0x43,0x40,0x0a,0x82,0x46,0xe0,0x78,0x68,0x43,0x40,0x0a,0x83,0x46],0x200);
  f.bus.cycles+=16777216/4+1;f.bus.write8(f.voice,0x80);
  assert.equal(f.engine.driverTrace().reason,'mixer-model-changed');
});
