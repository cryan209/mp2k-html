// Optional integration test against the user's own GS1 ROM; no game data is bundled.
const fs=require('node:fs'),assert=require('node:assert/strict');
const romPath=process.argv[2]||process.env.GS1_ROM;
if(!romPath)throw Error('Usage: npm run test:gs1 -- /absolute/path/to/goldensun.gba');
const rom=fs.readFileSync(romPath);
function run(record) {
  const app=require('./app-harness')(),engine=app.evaluate('standardGsfEngine');
  engine.memory=app.evaluate('GsfEmulator.createMemoryImage()');engine.memory.rom.set(rom);
  // Reproduce the normal boot copy of the division/math routines needed by audio init.
  engine.memory.iwram.set(engine.memory.rom.subarray(0x770,0x1b70));engine._initCpu();
  const {bus,cpu}=engine;bus.fastMode=cpu.fastMode=true;
  function call(address,args=[]) {
    cpu.halted=false;cpu.reason='';cpu.cpsr=0x3f;cpu.regs[15]=address&~1;cpu.regs[13]=0x03007e00;cpu.regs[14]=0x03006001;
    args.forEach((value,i)=>cpu.regs[i]=value);
    let steps=0;
    while(!cpu.halted&&cpu.regs[15]!==0x03006000&&steps++<1000000)cpu._stepFast();
    assert.ok(!cpu.halted&&steps<1000000,`Driver call ${address.toString(16)} failed: ${cpu.reason}`);
  }
  call(0x080fa2a1);
  if(record)engine.startDriverTrace();
  let noteCount=0;
  for(const song of [0,1,2]) {
    call(0x080fa325,[song]);
    for(let frame=0;frame<24;frame++) {
      call(0x080f95f1);
      const before=cpu.instructions,snapshot=engine.driverSnapshot();
      assert.equal(snapshot.supported,true);assert.equal(snapshot.groups.length,8);assert.equal(snapshot.sampleRate,21024);
      assert.equal(cpu.instructions,before);assert.deepEqual(Array.from(snapshot.warnings),[]);
      for(const voice of snapshot.voices.filter(v=>v.active&&v.pool==='pcm')) {
        assert.ok(voice.note<=127);assert.notEqual(voice.trackIndex,null);assert.ok(voice.sample?.header>=0x08000000);
        assert.equal(voice.frequency,bus.read32(voice.address+0x20));
        assert.equal(voice.envelope,bus.read8(voice.address+9));noteCount++;
      }
    }
  }
  assert.ok(noteCount>0);
  return {engine,bus,cpu,noteCount,trace:record?engine.stopDriverTrace():null};
}
const plain=run(false),recorded=run(true),trace=recorded.trace;
assert.ok(trace.totals['note-on']>0);assert.ok(trace.totals.release>0);
assert.equal(plain.cpu.instructions,recorded.cpu.instructions);assert.equal(plain.bus.cycles,recorded.bus.cycles);
assert.deepEqual(Array.from(plain.bus.fifoSamplesA),Array.from(recorded.bus.fifoSamplesA));
assert.deepEqual(Array.from(plain.bus.fifoSamplesB),Array.from(recorded.bus.fifoSamplesB));
console.log(`GS1 driver integration passed: 3 songs, 72 mixer frames, ${recorded.noteCount} active-voice observations.`);
console.log(`Recorded ${trace.totalEvents} events, ${trace.totals['note-on']} note-ons and ${trace.totals.release} releases; PCM output, CPU instructions and emulated cycles match unrecorded execution exactly.`);
