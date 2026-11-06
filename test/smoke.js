// Smoke test for gsf_emulator.js bus/CPU changes, run under jsc.
var window = this;
window.GsfTools = {
  GBA_ROM_BASE: 0x08000000,
  GBA_ROM_LIMIT: 32 * 1024 * 1024,
  hex: function (v, w) { return '0x' + (v >>> 0).toString(16).padStart(w || 8, '0'); },
  gbaRegionFor: function () { return { id: 'rom' }; },
  isZip: function () { return false; },
  isSevenZip: function () { return false; },
  isValid: function () { return false; },
  tagSummary: function () { return ''; },
};
var console = { warn: function (m) { print('WARN: ' + m); }, log: function (m) { print(m); } };

load('psg_dmg.js');
load('gsf_emulator.js'); // run from the repo root: npm test
load('z80_emulator.js');
load('gbs.js');
load('dmg_emulator.js');

var E = window.GsfEmulator;
var failures = 0;
function check(cond, msg) {
  if (cond) print('ok: ' + msg);
  else { print('FAIL: ' + msg); failures++; }
}

function freshBus(romBytes) {
  var memory = E.createMemoryImage();
  if (romBytes) memory.rom.set(romBytes, 0);
  return new E.GbaMemoryBus(memory);
}

// --- 0. existing selfTest still passes ---
var st = E.selfTest();
check(st.r0 === 42 && st.r1 === 1, 'selfTest ARM basics (r0=42, r1=1)');

// --- 0b. loaded engines report playable ---
(function () {
  var eng = new E.StandardGsfEngine();
  eng.state = 'loaded';
  eng.memory = E.createMemoryImage();
  eng.entries = [{ name: 'smoke' }];
  eng._initCpu();
  check(eng.canPlay() === true, 'loaded GSF LLE engine reports playable');
  check(eng.summary().indexOf('PSG mix') >= 0, 'GSF LLE summary mentions PSG mix');
})();

// --- 1. ROM mirrors ---
(function () {
  var bus = freshBus([0x11, 0x22, 0x33, 0x44]);
  check(bus.read8(0x08000001) === 0x22, 'ROM read at 0x08000001');
  check(bus.read8(0x0a000001) === 0x22, 'ROM mirror read at 0x0A000001');
  check(bus.read8(0x0c000003) === 0x44, 'ROM mirror read at 0x0C000003');
  check(bus.canonicalAddr(0x0a000002) === 0x08000002, 'ROM mirror canonicalizes to 0x08');
})();

// --- 2. immediate DMA with fixed destination ---
(function () {
  var bus = freshBus();
  // source data in EWRAM
  bus.write32(0x02000000, 0xaabbccdd);
  bus.write32(0x02000004, 0x11223344);
  // DMA3: src 0x02000000, dst 0x02010000 FIXED, 2 words, 32-bit, immediate, enable
  bus.write32(0x040000d4, 0x02000000);
  bus.write32(0x040000d8, 0x02010000);
  bus.write16(0x040000dc, 2);
  // control: enable(15) | 32bit(10) | dstCtl=2 fixed (bits5-6) | srcCtl=0
  bus.write16(0x040000de, 0x8000 | 0x0400 | (2 << 5));
  check(bus.read32(0x02010000) === 0x11223344, 'fixed-dest DMA leaves last word at fixed addr');
  check(bus.read32(0x02010004) === 0, 'fixed-dest DMA did not spray past dest');
  check((bus.read16(0x040000de) & 0x8000) === 0, 'non-repeat DMA cleared enable');
  check(bus.stallCycles > 0, 'DMA charged stall cycles');
})();

// --- 3. VBlank-timed repeat DMA fires each frame and advances src latch ---
(function () {
  var bus = freshBus();
  for (var i = 0; i < 16; i++) bus.write8(0x02000000 + i, 0x50 + i);
  bus.write32(0x040000b0, 0x02000000);       // DMA0 SAD
  bus.write32(0x040000b4, 0x02020000);       // DAD
  bus.write16(0x040000b8, 2);                // 2 units
  // enable | repeat(9) | timing=1 VBlank (bits12-13) | 16-bit
  bus.write16(0x040000ba, 0x8000 | 0x0200 | (1 << 12));
  check(bus.read16(0x02020000) === 0, 'VBlank DMA does not fire on enable');
  bus.stepCycles(197200);                    // cross VBlank
  check(bus.read16(0x02020000) === 0x5150 && bus.read16(0x02020002) === 0x5352, 'VBlank DMA fired at VBlank');
  bus.stepCycles(280896);                    // next frame (wraps; VBlank flag rearms)
  bus.stepCycles(4);                         // next step crosses the rearmed VBlank threshold
  check(bus.read16(0x02020004) === 0x5554, 'repeat VBlank DMA continued from advanced src+dst latches');
  check((bus.read16(0x040000ba) & 0x8000) !== 0, 'repeat DMA stays enabled');
})();

// --- 4. HBlank DMA with dest reload (ctl 3) only on visible lines ---
(function () {
  var bus = freshBus();
  for (var i = 0; i < 400; i++) bus.write8(0x02000000 + i, (i + 1) & 0xff);
  bus.write32(0x040000b0, 0x02000000);
  bus.write32(0x040000b4, 0x02030000);
  bus.write16(0x040000b8, 1);
  // enable | repeat | timing=2 HBlank | dstCtl=3 inc+reload | 16-bit
  bus.write16(0x040000ba, 0x8000 | 0x0200 | (2 << 12) | (3 << 5));
  bus.stepCycles(1232 * 3);  // 3 scanlines -> 3 HBlanks
  check(bus.read16(0x02030000) === 0x0605, 'HBlank DMA ran 3x with dest reload (last transfer visible at DAD)');
  // advance into VBlank region; HBlank DMA must stop firing
  var before = bus.read16(0x02030000);
  bus.stepCycles(1232 * 165); // now inside VBlank lines
  var srcLatch = bus.dmaSourceLatch[0] >>> 0;
  bus.stepCycles(1232 * 10);  // 10 more VBlank lines
  check((bus.dmaSourceLatch[0] >>> 0) === srcLatch, 'HBlank DMA does not fire during VBlank lines');
})();

// --- 5. HBlank IRQ + VCount IRQ request flags ---
(function () {
  var bus = freshBus();
  bus.write16(0x04000004, 0x10 | 0x20 | (3 << 8)); // hblank irq + vcount irq at line 3
  bus.stepCycles(1100); // past hblank point of line 0
  check((bus.read16(0x04000202) & 0x0002) !== 0, 'HBlank IRQ flag raised');
  bus.write16(0x04000202, 0xffff); // ack
  bus.stepCycles(1232 * 3); // reach line 3
  check((bus.read16(0x04000202) & 0x0004) !== 0, 'VCount IRQ flag raised at match line');
})();

// --- 6. level-triggered FIFO DMA refills after a missed request ---
(function () {
  var bus = freshBus();
  for (var i = 0; i < 64; i++) bus.write8(0x03001000 + i, i);
  bus.write16(0x04000084, 0x80);   // master enable
  bus.write16(0x04000082, 0x0b0e); // enable A, timer0 for A
  bus.write32(0x040000bc, 0x03001000); // DMA1 SAD
  bus.write32(0x040000c0, 0x040000a0); // DAD = FIFO A
  bus.write16(0x040000c6, 0x8000 | 0x0200 | (3 << 12) | 0x0400); // enable, repeat, special, 32-bit
  // timer 0: reload so it overflows every 64 cycles
  bus.write16(0x04000100, 0x10000 - 64);
  bus.write16(0x04000102, 0x0080);
  // FIFO starts empty; first overflow should request + get 16 bytes
  bus.stepCycles(64 * 20);
  check(bus.fifoSamplesA.length >= 19, 'FIFO consumed samples (' + bus.fifoSamplesA.length + ')');
  check(bus.fifoDmaRunTally >= 2, 'FIFO DMA refired repeatedly (' + bus.fifoDmaRunTally + ' runs)');
  var nonZero = bus.fifoSamplesA.filter(function (s) { return s !== 0; }).length;
  check(nonZero > 10, 'FIFO samples carry real data (' + nonZero + ' nonzero)');
})();

// --- 7. unaligned LDR rotation ---
(function () {
  var memory = E.createMemoryImage();
  var view = new DataView(memory.rom.buffer);
  // ldr r1, [r0]  with r0 = 0x02000001 -> expect ror8 of word
  view.setUint32(0, 0xe5901000, true); // ldr r1, [r0]
  view.setUint32(4, 0xe1d020b0, true); // ldrh r2, [r0]  (offset 0 -> odd addr)
  var bus = new E.GbaMemoryBus(memory);
  var cpu = new E.Arm7Cpu(bus, 0x08000000);
  bus.write32(0x02000000, 0x44332211);
  cpu.regs[0] = 0x02000001;
  cpu.step(); // ldr
  check((cpu.regs[1] >>> 0) === 0x11443322, 'unaligned LDR rotates (got ' + (cpu.regs[1] >>> 0).toString(16) + ')');
  cpu.step(); // ldrh at odd address: halfword at 0x2000000 = 0x2211 ror 8 = 0x11000022
  check((cpu.regs[2] >>> 0) === 0x11000022, 'odd LDRH rotates (got ' + (cpu.regs[2] >>> 0).toString(16) + ')');
})();

// --- 7a. KEYINPUT idles released (active-low), is read-only, and reflects pressed keys ---
(function () {
  var bus = freshBus();
  check(bus.read16(0x04000130) === 0x03ff, 'KEYINPUT idles at 0x03FF (got ' + bus.read16(0x04000130).toString(16) + ')');
  bus.write16(0x04000130, 0);
  check(bus.read16(0x04000130) === 0x03ff, 'KEYINPUT ignores writes');
  bus.keysPressed = (1 << 0) | (1 << 8); // A + R
  check(bus.read16(0x04000130) === 0x02fe, 'KEYINPUT clears bits for pressed keys');
})();

// --- 7a2. ulcplayer-gba SoundFiles playlist detection ---
(function () {
  var eng = new E.StandardGsfEngine();
  var rom = new Uint8Array(0x400), view = new DataView(rom.buffer), base = 0x08000000;
  function ulc(off, blocks) { rom.set([0x55, 0x4c, 0x43, 0x32], off); view.setUint16(off + 4, 2048, true); view.setUint32(off + 8, blocks, true); view.setUint32(off + 12, 32768, true); }
  function str(off, s) { for (var i = 0; i < s.length; i++) rom[off + i] = s.charCodeAt(i); }
  ulc(0x200, 16); ulc(0x280, 32); str(0x300, 'First'); str(0x320, 'Second');
  view.setUint32(0x100, 2, true);
  view.setUint32(0x104, base + 0x200, true); view.setUint32(0x108, base + 0x300, true);
  view.setUint32(0x10c, base + 0x280, true); view.setUint32(0x110, base + 0x320, true);
  var list = eng._detectUlcPlaylist(rom, rom.length);
  check(list && list.tracks.length === 2 && list.tracks[1].name === 'Second' && list.tracks[0].seconds === 1,
    'ulcplayer SoundFiles table detected with names and lengths');
  check(eng._detectUlcPlaylist(new Uint8Array(0x400), 0x400) === null, 'no playlist in a blank ROM');
})();

// --- 7b. long multiply signedness: bit 22 set = SMULL, clear = UMULL ---
// MP2K's MidiKeyToFreq relies on UMULL by fineAdjust<<24; treating it as signed dropped
// pitch by a semitone whenever fine pitch >= 128 (Golden Sun vibrato warble).
(function () {
  var memory = E.createMemoryImage();
  var view = new DataView(memory.rom.buffer);
  view.setUint32(0, 0xe0832190, true); // umull r2, r3, r0, r1
  view.setUint32(4, 0xe0c32190, true); // smull r2, r3, r0, r1
  view.setUint32(8, 0xe0d32190, true); // smulls r2, r3, r0, r1
  var bus = new E.GbaMemoryBus(memory);
  var cpu = new E.Arm7Cpu(bus, 0x08000000);
  cpu.regs[0] = 0x00010000; cpu.regs[1] = 0xd0000000;
  cpu.step();
  check((cpu.regs[3] >>> 0) === 0x0000d000 && (cpu.regs[2] >>> 0) === 0, 'UMULL is unsigned (hi ' + (cpu.regs[3] >>> 0).toString(16) + ')');
  cpu.regs[0] = 0x00010000; cpu.regs[1] = 0xd0000000;
  cpu.step();
  check((cpu.regs[3] >>> 0) === 0xffffd000 && (cpu.regs[2] >>> 0) === 0, 'SMULL is signed (hi ' + (cpu.regs[3] >>> 0).toString(16) + ')');
  cpu.regs[0] = 0xffffffff; cpu.regs[1] = 1;
  cpu.step();
  check((cpu.regs[3] >>> 0) === 0xffffffff && (cpu.regs[2] >>> 0) === 0xffffffff && (cpu.cpsr & 0x80000000) !== 0 && (cpu.cpsr & 0x40000000) === 0,
    'SMULLS -1*1 sets N, clears Z');
})();

// --- 7c. long multiply matches a BigInt reference for random and edge operands ---
(function () {
  var ops = [0xe0832190, 0xe0a32190, 0xe0c32190, 0xe0e32190]; // umull, umlal, smull, smlal
  var edges = [0, 1, 2, 0xffff, 0x10000, 0x7fffffff, 0x80000000, 0x80000001, 0xfffffffe, 0xffffffff];
  var count = 4000, seed = 0x1234567;
  function rnd() { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; var x = seed; seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return ((x & 0xffff0000) | (seed >>> 16)) >>> 0; }
  function operand(i) { return (i % 3 === 0) ? edges[(i >>> 2) % edges.length] : rnd(); }
  var memory = E.createMemoryImage();
  var view = new DataView(memory.rom.buffer);
  for (var i = 0; i < count; i++) view.setUint32(i * 4, ops[i & 3], true);
  var bus = new E.GbaMemoryBus(memory);
  var cpu = new E.Arm7Cpu(bus, 0x08000000);
  var M64 = (BigInt(1) << BigInt(64)) - BigInt(1), bad = 0, firstBad = '';
  for (var j = 0; j < count; j++) {
    var a = operand(j), b = operand(j + 7), lo0 = rnd(), hi0 = rnd(), op = ops[j & 3];
    cpu.regs[0] = a | 0; cpu.regs[1] = b | 0; cpu.regs[2] = lo0 | 0; cpu.regs[3] = hi0 | 0;
    cpu.step();
    var signed = !!(op & 0x00400000), acc = !!(op & 0x00200000);
    var A = signed ? BigInt(a | 0) : BigInt(a), B = signed ? BigInt(b | 0) : BigInt(b);
    var r = A * B;
    if (acc) r += (BigInt(hi0) << BigInt(32)) + BigInt(lo0);
    r &= M64;
    var gotLo = cpu.regs[2] >>> 0, gotHi = cpu.regs[3] >>> 0;
    if (BigInt(gotLo) !== (r & BigInt(0xffffffff)) || BigInt(gotHi) !== (r >> BigInt(32))) {
      if (!bad++) firstBad = 'op ' + op.toString(16) + ' a=' + a.toString(16) + ' b=' + b.toString(16);
    }
  }
  check(bad === 0, 'long multiply matches BigInt reference (' + bad + ' mismatches' + (bad ? ', first ' + firstBad : '') + ')');
})();

// --- 8. Halt wakes on the exact cycle of a mid-frame timer IRQ ---
(function () {
  var memory = E.createMemoryImage();
  var view = new DataView(memory.rom.buffer);
  view.setUint32(0, 0xef020000, true); // swi 0x02 (Halt)
  var bus = new E.GbaMemoryBus(memory);
  var cpu = new E.Arm7Cpu(bus, 0x08000000);
  bus.write16(0x04000200, 0x0008); // IE: timer0
  bus.write16(0x04000208, 0);      // IME off: halt still wakes on IE&IF
  // timer0 overflow after ~5000 cycles (well before VBlank at 197120)
  bus.write16(0x04000100, 0x10000 - 5000);
  bus.write16(0x04000102, 0x00c0); // enable + irq
  cpu.step(); // executes SWI Halt
  check(bus.cycles >= 5000 && bus.cycles < 5000 + 16, 'Halt woke on the timer IRQ cycle, not the scanline end (cycles=' + bus.cycles + ')');
  check((bus.read16(0x04000202) & 0x0008) !== 0, 'timer0 IF bit set');
})();

// --- 8b. Cascaded timer IRQ wakes Halt on time, without halted-DMA stall in the ISR ---
// ulcplayer-gba's Timer1 (cascade from the 512-cycle FIFO timer) IRQ re-arms its sound
// DMAs; it must run within one sample period or the FIFO fetches a burst too many/few.
// FIFO refills during the halt used to be billed to the ISR's first instruction.
(function () {
  var memory = E.createMemoryImage();
  var view = new DataView(memory.rom.buffer);
  view.setUint32(0, 0xef020000, true); // swi 0x02 (Halt)
  view.setUint32(4, 0xeafffffe, true); // b . (after the halt)
  var bus = new E.GbaMemoryBus(memory);
  var cpu = new E.Arm7Cpu(bus, 0x08000000);
  bus.fastMode = cpu.fastMode = true;
  bus.write32(0x03001000, 0xe3a01001);  // ISR: mov r1, #1
  bus.write32(0x03001004, 0xe12fff1e);  //      bx lr
  bus.write32(0x03007ffc, 0x03001000);
  bus.write16(0x04000200, 0x0010);      // IE: timer1
  bus.write16(0x04000208, 0x0001);      // IME
  bus.write16(0x04000100, 0x10000 - 512);
  bus.write16(0x04000104, 0x10000 - 64); // overflows on timer0's 64th overflow
  bus.write16(0x04000106, 0x00c4);       // enable + irq + cascade
  // FIFO A on timer0, fed by DMA1 in sound-FIFO mode, so refill bursts run during the halt.
  bus.write16(0x04000084, 0x0080);
  bus.write16(0x04000082, 0x0b04);
  bus.write32(0x040000bc, 0x02000000);
  bus.write32(0x040000c0, 0x040000a0);
  bus.write16(0x040000c6, 0xb640);
  bus.write16(0x04000102, 0x0080);       // timer0 enable (CPU clocked)
  var start = bus.cycles, isrAt = -1, origStep = cpu._stepFast;
  cpu._stepFast = function () {
    if (isrAt < 0 && (this.regs[15] >>> 0) === 0x03001004) isrAt = bus.cycles - start;
    return origStep.call(this);
  };
  for (var i = 0; i < 8 && isrAt < 0; i++) cpu._stepFast();
  check((bus.fifoDmaRunTally || 0) > 2, 'FIFO DMA refilled during the halt (' + (bus.fifoDmaRunTally || 0) + ' bursts)');
  check(isrAt >= 64 * 512 && isrAt < 64 * 512 + 24,
    'cascaded timer1 ISR runs on the overflow cycle, no halted-DMA stall billed (' + isrAt + ' cycles, expected ~' + 64 * 512 + ')');
})();

// --- 8c. First FIFO sample is stamped on its exact cycle (warmup rate estimate) ---
// A batch-boundary stamp landed after a long IntrWait halt and inflated ulcplayer's
// 32768 Hz stream to an "observed" 39-57 kHz, which then won over the timer rate.
(function () {
  var bus = freshBus();
  bus.write16(0x04000084, 0x0080);
  bus.write16(0x04000082, 0x1304);
  bus.cycles = 123456;
  bus._fifoPush('A', 5);
  bus._consumeSoundFifo(0);
  check(bus.firstFifoSampleCycles === 123456, 'first FIFO sample stamped at its cycle (' + bus.firstFifoSampleCycles + ')');
  bus.cycles = 200000;
  bus._consumeSoundFifo(0);
  check(bus.firstFifoSampleCycles === 123456, 'later samples keep the first-sample stamp');
})();

// --- 9. SWI decompression + MidiKey2Freq ---
(function () {
  var memory = E.createMemoryImage();
  var view = new DataView(memory.rom.buffer);
  view.setUint32(0, 0xef110000, true);  // swi 0x11 LZ77UnCompWram
  view.setUint32(4, 0xef140000, true);  // swi 0x14 RLUnCompWram
  view.setUint32(8, 0xef1f0000, true);  // swi 0x1f MidiKey2Freq
  // LZ77 data at ROM 0x100: header size=8, then literals "ABCD" + backref len3 disp4 + literal 'E'
  var lz = 0x100;
  view.setUint32(lz, 0x10 | (8 << 8), true);
  var bytes = [0x08, 0x41, 0x42, 0x43, 0x44, 0x00, 0x03, 0x45];
  // flag byte 0x08: 5th block (bit 3 counting from MSB... bit7=first) -> blocks: flags=0x08 => block4 (0-indexed) compressed
  for (var i = 0; i < bytes.length; i++) view.setUint8(lz + 4 + i, bytes[i]);
  // RL data at ROM 0x140: size=6; run flag 0x83 -> 6 copies of 0x7f
  view.setUint32(0x140, 0x30 | (6 << 8), true);
  view.setUint8(0x144, 0x83);
  view.setUint8(0x145, 0x7f);
  // WaveData at ROM 0x180: freq field (offset 4) = 0x00100000
  view.setUint32(0x184, 0x00100000, true);
  var bus = new E.GbaMemoryBus(memory);
  var cpu = new E.Arm7Cpu(bus, 0x08000000);
  cpu.regs[0] = 0x08000100; cpu.regs[1] = 0x02000000;
  cpu.step();
  var out = [];
  for (var i = 0; i < 8; i++) out.push(bus.read8(0x02000000 + i));
  // Expect: A B C D then backref disp4 len3 => A B C, then E
  check(out[0] === 0x41 && out[4] === 0x41 && out[5] === 0x42 && out[6] === 0x43 && out[7] === 0x45,
    'LZ77 decompressed correctly [' + out.join(',') + ']');
  cpu.regs[0] = 0x08000140; cpu.regs[1] = 0x02000100;
  cpu.step();
  check(bus.read8(0x02000100) === 0x7f && bus.read8(0x02000105) === 0x7f, 'RL run decoded');
  cpu.regs[0] = 0x08000180; cpu.regs[1] = 180; cpu.regs[2] = 0;
  cpu.step();
  check((cpu.regs[0] >>> 0) === 0x00100000, 'MidiKey2Freq at key 180 returns base freq (got ' + (cpu.regs[0] >>> 0).toString(16) + ')');
})();

// --- 10. SOUNDCNT_X master enable gates output ---
(function () {
  var bus = freshBus();
  bus.write16(0x04000084, 0x0000); // master off
  var v = bus._mixPsgInto('A', 100);
  check(v === 0, 'master-disable silences mix');
  bus.write16(0x04000084, 0x0080);
  bus.write16(0x04000082, 0x0104); // DMA A 100%, routed right
  var v2 = bus._mixPsgInto('A', 100);
  check(v2 === 400, 'master-enable passes DS at full scale (got ' + v2 + ')');
  // SOUNDCNT_H routing: stream A is the right speaker, stream B the left.
  bus.write16(0x04000082, 0x000c); // no FIFO routed anywhere
  check(bus._mixPsgInto('A', 100) === 0 && bus._mixPsgInto('B', 100) === 0, 'unrouted Direct Sound is silent');
  bus.write16(0x04000082, 0x120c); // ulcplayer-gba: A left, B right
  bus.fifoLastA = 20; bus.fifoLastB = -30;
  var right = bus._mixPsgInto('A', 20), left = bus._mixPsgInto('B', -30);
  check(right === -120 && left === 80, 'A-left/B-right routing is not mirrored (right ' + right + ', left ' + left + ')');
  bus.write16(0x04000082, 0x0304); // A to both speakers (Castlevania HoD)
  bus.fifoLastA = 25; bus.fifoLastB = 99;
  check(bus._mixPsgInto('A', 25) === 100 && bus._mixPsgInto('B', 99) === 100, 'A routed to both speakers plays on both');
  bus.fifoLastA = 0; bus.fifoLastB = 0;
  // Same-timer FIFOs: the right speaker (stream A) must take the B byte popped on this
  // same overflow, not the previous one, or that side lags by a sample.
  bus.write16(0x04000082, 0x120c);
  bus._fifoPush('A', 10); bus._fifoPush('B', 33);
  bus._consumeSoundFifo(0);
  var lastRight = bus.fifoSamplesA[bus.fifoSamplesA.length - 1], lastLeft = bus.fifoSamplesB[bus.fifoSamplesB.length - 1];
  check(lastRight === 132 && lastLeft === 40, 'same-tick B byte reaches the right speaker without a 1-sample lag (right ' + lastRight + ', left ' + lastLeft + ')');
  bus.fifoLastA = 0; bus.fifoLastB = 0;

  bus.write8(0x04000084, 0x8f);
  check(bus.read8(0x04000084) === 0x80, 'SOUNDCNT_X low status bits are read-only when channels are off');
  bus.psg[0].enabled = true;
  bus.psg[1].enabled = true;
  bus.psgWave.enabled = true;
  bus.psgNoise.enabled = true;
  check(bus.read8(0x04000084) === 0x8f, 'SOUNDCNT_X reports live PSG channel status flags');
  bus.write8(0x04000084, 0x00);
  check(bus.read8(0x04000084) === 0 && !bus.psg[0].enabled && !bus.psgWave.enabled && !bus.psgNoise.enabled,
    'master-disable clears PSG channel status');
  check(bus.read16(0x04000062) === 0 && bus.read16(0x04000080) === 0,
    'master-disable clears PSG control registers');

  bus.write8(0x04000084, 0x80);
  bus.psg[0].enabled = true;
  bus.psg[0].lengthEnabled = true;
  bus.psg[0].lengthCounter = 1;
  bus.cycles = 32768;
  check(bus.read8(0x04000084) === 0x80, 'SOUNDCNT_X polling clocks expired length status');
})();

// --- 10b. PSG hardware-ish scaling/cache/noise ---
(function () {
  function armSquare(bus, duty, lastCycles) {
    bus.psg[0].enabled = true;
    bus.psg[0].triggerCycles = 0;
    bus.psg[0].lastSampleCycles = lastCycles == null ? bus.cycles : lastCycles;
    bus.psg[0].freqRaw = 1024;
    bus.psg[0].freqCur = 1024;
    bus.psg[0].dutyFraction = duty == null ? 0.5 : duty;
    bus.psg[0].dutyStep = Math.round((duty == null ? 0.5 : duty) * 8);
    bus.psg[0].volume = 15;
    bus.psg[0].lengthEnabled = false;
    bus.psg[0].phase = 0;
    bus.psgSampleCacheCycles = -1;
  }

  var bus = freshBus();
  bus.write16(0x04000084, 0x0080);
  bus.write16(0x04000080, 0x0107); // ch0 right, right master 7/7
  bus.write16(0x04000082, 0x0000); // PSG ratio 25%
  armSquare(bus);
  var quarter = bus._mixPsgInto('A', 0);
  bus.write16(0x04000082, 0x0002); // PSG ratio 100%
  var full = bus._mixPsgInto('A', 0);
  check(quarter === 32 && full === 128, 'PSG SOUNDCNT_H ratio scales 25%/100% (' + quarter + '/' + full + ')');

  bus = freshBus();
  bus.cycles = 65536;
  bus.write16(0x04000084, 0x0080);
  bus.write16(0x04000080, 0x1177); // ch0 right+left, both master 7/7
  bus.write16(0x04000082, 0x0002);
  armSquare(bus, 0.25, 0);
  var right = bus._mixPsgInto('A', 0);
  var left = bus._mixPsgInto('B', 0);
  check(right === left, 'same-cycle PSG sample is reused for left/right (' + right + '/' + left + ')');

  bus = freshBus();
  armSquare(bus, 0.5, 0);
  bus.psg[0].enabled = true;
  bus._psgAdvance(0, 16384); // 16777216 / (1048576 / (2048 - 1024))
  check(Math.floor(bus.psg[0].phase) === 1, 'square PSG advances at 1048576-derived duty-step rate (phase ' + bus.psg[0].phase + ')');

  bus = freshBus();
  armSquare(bus, 0.5, 0);
  bus.psg[0].lengthEnabled = true;
  bus.psg[0].lengthCounter = 1;
  bus._psgOutputsAt(32768); // one 512Hz frame-sequencer tick
  check(bus.psg[0].enabled === false, 'frame sequencer clocks square length counter');

  bus = freshBus();
  armSquare(bus, 0.5, 0);
  bus.psg[0].volume = 5;
  bus.psg[0].envDir = 1;
  bus.psg[0].envStep = 1;
  bus.psg[0].envTimer = 1;
  bus.psg[0].envActive = true;
  bus._psgOutputsAt(262144); // eight 512Hz ticks => one 64Hz envelope clock
  check(bus.psg[0].volume === 6, 'frame sequencer clocks envelope at 64Hz (vol ' + bus.psg[0].volume + ')');

  bus = freshBus();
  armSquare(bus, 0.5, 0);
  bus.psg[0].freqCur = 1000;
  bus.psg[0].freqRaw = 1000;
  bus.psg[0].sweepShadow = 1000;
  bus.psg[0].sweepShift = 1;
  bus.psg[0].sweepDir = 0;
  bus.psg[0].sweepPeriod = 1;
  bus.psg[0].sweepTimer = 1;
  bus.psg[0].sweepEnabled = true;
  bus._psgOutputsAt(98304); // step 2: first 128Hz sweep clock, next overflow check disables
  check(bus.psg[0].freqCur === 1500 && bus.psg[0].enabled === false, 'sweep updates frequency then disables on overflow check');

  bus = freshBus();
  bus.write16(0x04000062, 0x0000);
  bus.write16(0x04000064, 0x8000);
  check(bus.psg[0].enabled === false && (bus.read8(0x04000084) & 1) === 0, 'zero-volume square trigger does not set channel status');

  bus = freshBus();
  bus.write16(0x04000062, 0xf03f); // vol 15, length data 63 => one length tick
  bus.write16(0x04000064, 0x8000); // trigger, length disabled
  check(bus.psg[0].enabled === true && bus.psg[0].lengthEnabled === false, 'square trigger starts with length disabled');
  bus.write16(0x04000064, 0x4000); // no trigger, live-enable length
  check(bus.psg[0].lengthEnabled === true, 'square length enable updates without retrigger');
  bus._psgOutputsAt(32768);
  check(bus.psg[0].enabled === false, 'live-enabled square length expires on frame sequencer');

  bus = freshBus();
  bus.write8(0x04000070, 0x80);
  bus.write16(0x04000072, 0x2000 | 0x00ff); // 100% volume, length data 255 => one tick
  bus.write16(0x04000074, 0x8000); // trigger, length disabled
  check(bus.psgWave.enabled === true && bus.psgWave.lengthEnabled === false, 'wave trigger starts with length disabled');
  bus.write16(0x04000074, 0x4000); // live-enable length
  check(bus.psgWave.lengthEnabled === true, 'wave length enable updates without retrigger');
  bus._psgOutputsAt(32768);
  check(bus.psgWave.enabled === false, 'live-enabled wave length expires on frame sequencer');

  bus = freshBus();
  bus.write8(0x04000070, 0x80);
  bus.write16(0x04000072, 0x2000);
  bus.write16(0x04000074, 0x8000);
  check(bus.psgWave.enabled === true, 'wave DAC-on trigger enables channel');
  bus.write8(0x04000070, 0x00);
  check(bus.psgWave.enabled === false && (bus.read8(0x04000084) & 4) === 0, 'wave DAC-off clears channel status');

  bus = freshBus();
  bus.write16(0x04000078, 0xf000);
  bus.write16(0x0400007c, 0x0000);
  bus._noiseTrigger();
  check(bus.psgNoise.lfsr === 0x7fff, 'noise trigger seeds all-one LFSR');
  bus._noiseAdvance(32);
  check(bus.psgNoise.lfsr === 0x3fff, 'noise LFSR uses xor feedback after one shift (got 0x' + bus.psgNoise.lfsr.toString(16) + ')');
  bus.psgNoise.lfsr = 0x7fff;
  bus.psgNoise.phaseCycles = 0;
  bus.psgNoise.lastSampleCycles = 0;
  var avgNoise = bus._noiseAdvance(64);
  check(avgNoise === -15 && bus.psgNoise.lfsr === 0x1fff, 'noise output averages interval while clocking exact shifts');
  check(bus.psgNoise.periodCycles === 32, 'noise r=0 s=0 clocks every 32 CPU cycles');
  bus.write8(0x0400007c, 0x01); // r=1, s=0 => 64 cycles
  check(bus.psgNoise.periodCycles === 64, 'noise NR43 live update retimes r=1 to 64 cycles');
  bus.psgNoise.lfsr = 0x7fff;
  bus.psgNoise.phaseCycles = 0;
  bus.psgNoise.lastSampleCycles = 0;
  bus._noiseAdvance(63);
  check(bus.psgNoise.lfsr === 0x7fff, 'noise does not shift before live-updated period');
  bus._noiseAdvance(64);
  check(bus.psgNoise.lfsr === 0x3fff, 'noise shifts at live-updated 64-cycle period');
  bus.write8(0x0400007c, 0x21); // r=1, s=2 => 256 cycles
  check(bus.psgNoise.periodCycles === 256, 'noise shift clock applies shift field (period ' + bus.psgNoise.periodCycles + ')');

  bus = freshBus();
  bus.write16(0x04000078, 0x0000);
  bus.write16(0x0400007c, 0x8000);
  check(bus.psgNoise.enabled === false && (bus.read8(0x04000084) & 8) === 0, 'zero-volume noise trigger does not set channel status');
})();

// --- 10c. GBA wave-channel bank/digit-rate behavior ---
(function () {
  var bus = freshBus();
  bus.write8(0x04000070, 0x00); // play bank 0, CPU accesses bank 1
  bus.write8(0x04000090, 0x12);
  check(bus.waveRam[16] === 0x12 && bus._waveSample(0) === -8, 'wave RAM write targets non-playback bank');
  bus.write8(0x04000084, 0x80);
  bus.write8(0x04000084, 0x00);
  check(bus.waveRam[16] === 0x12, 'master-disable preserves wave RAM');
  bus.write8(0x04000070, 0x40); // play bank 1, CPU accesses bank 0
  check(bus.read8(0x04000090) === 0 && bus._waveSample(0) === -7, 'wave bank select swaps playback/access banks');

  bus.waveRam[0] = 0x10;
  bus.waveRam[16] = 0xf0;
  bus.write8(0x04000070, 0x20); // 64-digit mode, start on bank 0
  check(bus._waveSample(0) === -7 && bus._waveSample(32) === 7, '64-digit wave mode plays selected bank then other bank');

  bus = freshBus();
  bus.waveRam[0] = 0x12;
  bus.write8(0x04000070, 0x80); // playback on, bank 0, 32-digit mode
  bus.psgWave.enabled = true;
  bus.psgWave.triggerCycles = 0;
  bus.psgWave.lastSampleCycles = 0;
  bus.psgWave.freqCur = 1024;
  bus.psgWave.outputLevel = 1;
  var oneDigitCycles = 8192; // 16777216 / (2097152 / (2048 - 1024))
  var sample = bus._waveAdvance(oneDigitCycles);
  check(sample === -7 && Math.floor(bus.psgWave.phase) === 1, 'wave channel averages at GBA digit rate (sample ' + sample + ', phase ' + bus.psgWave.phase + ')');
})();

// --- 11. HuffUnComp (8-bit symbols) ---
(function () {
  var memory = E.createMemoryImage();
  var view = new DataView(memory.rom.buffer);
  view.setUint32(0, 0xef130000, true); // swi 0x13 HuffUnComp
  // Stream at ROM 0x100: header dataBits=8, type=2, size=4 bytes
  var s = 0x100;
  view.setUint32(s, 8 | (2 << 4) | (4 << 8), true);
  view.setUint8(s + 4, 1);    // treeSize byte: table is (1+1)*2 = 4 bytes incl. this byte
  // root at s+5: offset 0, both children are data -> children at (s+5 & ~1)+2 = s+6, s+7
  view.setUint8(s + 5, 0xc0);
  view.setUint8(s + 6, 0x41); // node0 -> 'A'
  view.setUint8(s + 7, 0x42); // node1 -> 'B'
  // bitstream at s+8: "ABBA" = bits 0,1,1,0 MSB-first -> 0110... = 0x60000000
  view.setUint32(s + 8, 0x60000000, true);
  var bus = new E.GbaMemoryBus(memory);
  var cpu = new E.Arm7Cpu(bus, 0x08000000);
  cpu.regs[0] = 0x08000100; cpu.regs[1] = 0x02000200;
  cpu.step();
  var word = bus.read32(0x02000200) >>> 0;
  check(word === ((0x41) | (0x42 << 8) | (0x42 << 16) | (0x41 << 24)) >>> 0,
    'HuffUnComp decoded ABBA (got 0x' + word.toString(16) + ')');
})();

// --- 12. ArcTan / ArcTan2 / Stop ---
(function () {
  var memory = E.createMemoryImage();
  var view = new DataView(memory.rom.buffer);
  view.setUint32(0, 0xef090000, true); // ArcTan
  view.setUint32(4, 0xef0a0000, true); // ArcTan2
  view.setUint32(8, 0xef030000, true); // Stop
  var bus = new E.GbaMemoryBus(memory);
  var cpu = new E.Arm7Cpu(bus, 0x08000000);
  cpu.regs[0] = 16384; // tan = 1.0 -> pi/4 -> 0x2000
  cpu.step();
  check((cpu.regs[0] >>> 0) === 0x2000, 'ArcTan(1.0) = 0x2000 (got 0x' + (cpu.regs[0] >>> 0).toString(16) + ')');
  cpu.regs[0] = 0; cpu.regs[1] = 100; // straight up -> pi/2 -> 0x4000
  cpu.step();
  check((cpu.regs[0] >>> 0) === 0x4000, 'ArcTan2(0,100) = 0x4000 (got 0x' + (cpu.regs[0] >>> 0).toString(16) + ')');
  // Stop behaves like Halt: wakes on enabled timer IRQ mid-frame
  bus.write16(0x04000200, 0x0008);
  bus.write16(0x04000100, 0x10000 - 3000);
  bus.write16(0x04000102, 0x00c0);
  var cyclesBefore = bus.cycles;
  cpu.step();
  var slept = bus.cycles - cyclesBefore;
  check(slept > 2000 && slept < 20000, 'Stop waits like Halt and wakes on timer IRQ (slept ' + slept + ')');
})();

// --- 13. DISPSTAT bit3 gates the VBlank IRQ (with never-written fallback) ---
(function () {
  var busA = freshBus();
  busA.write16(0x04000004, 0x0000); // ROM configures DISPSTAT, VBlank IRQ disabled
  busA.stepCycles(197200);
  check((busA.read16(0x04000202) & 1) === 0, 'VBlank IRQ suppressed when DISPSTAT bit3 clear');
  var busB = freshBus();
  busB.write16(0x04000004, 0x0008); // VBlank IRQ enabled
  busB.stepCycles(197200);
  check((busB.read16(0x04000202) & 1) === 1, 'VBlank IRQ fires when DISPSTAT bit3 set');
  var busC = freshBus(); // ROM never touches DISPSTAT -> fallback keeps firing
  busC.stepCycles(197200);
  check((busC.read16(0x04000202) & 1) === 1, 'VBlank IRQ fallback for DISPSTAT-agnostic ROMs');
})();

// --- 14. BIOS IRQ wrapper frame: r0 = IO base, stacked lr, IRQ sp restored ---
(function () {
  var memory = E.createMemoryImage();
  var view = new DataView(memory.rom.buffer);
  // main: r1 = 0x02000000, then spin
  view.setUint32(0, 0xe3a01402, true); // mov r1, #0x02000000
  view.setUint32(4, 0xeafffffe, true); // b .
  // handler at 0x100: store r0 and stacked lr, ack IF, return
  var h = 0x100;
  view.setUint32(h + 0x00, 0xe5810000, true); // str r0, [r1]        (r0 should be 0x04000000)
  view.setUint32(h + 0x04, 0xe59d2014, true); // ldr r2, [sp, #20]   (stacked lr)
  view.setUint32(h + 0x08, 0xe5812004, true); // str r2, [r1, #4]
  view.setUint32(h + 0x0c, 0xe2803c02, true); // add r3, r0, #0x200
  view.setUint32(h + 0x10, 0xe3e02000, true); // mvn r2, #0
  view.setUint32(h + 0x14, 0xe1c320b2, true); // strh r2, [r3, #2]   (ack all IF)
  view.setUint32(h + 0x18, 0xe12fff1e, true); // bx lr
  var bus = new E.GbaMemoryBus(memory);
  var cpu = new E.Arm7Cpu(bus, 0x08000000);
  bus.write32(0x03007ffc, 0x08000100);
  bus.write16(0x04000200, 0x0001); // IE: vblank
  bus.write16(0x04000208, 1);      // IME
  cpu.run(60000); // ROM-ARM instructions cross VBlank at 197120 cycles (cost varies with WAITCNT)
  check((bus.read32(0x02000000) >>> 0) === 0x04000000, 'handler saw r0 = 0x04000000 (IO base)');
  check((bus.read32(0x02000004) >>> 0) === 0x08000008, 'stacked lr = interrupted PC + 4 (got 0x' + (bus.read32(0x02000004) >>> 0).toString(16) + ')');
  check((cpu.r13_irq >>> 0) === 0x03007fa0, 'IRQ sp restored after BIOS frame pop (got 0x' + (cpu.r13_irq >>> 0).toString(16) + ')');
  check((cpu.regs[1] >>> 0) === 0x02000000, 'interrupted registers restored after handler');
})();

// --- 15. CPSR.I gates dispatch; handler clearing I allows nested IRQs ---
(function () {
  var memory = E.createMemoryImage();
  var view = new DataView(memory.rom.buffer);
  view.setUint32(0, 0xeafffffe, true); // main: b .
  // Handler: first (timer) entry marks 0x02000010, acks timer IF, clears CPSR.I and
  // busy-waits until a nested (VBlank) entry marks 0x02000014.
  var h = 0x100;
  view.setUint32(h + 0x00, 0xe59f1064, true); // ldr r1, [pc, #0x64]  ; =0x02000010 (lit at h+0x6c)
  view.setUint32(h + 0x04, 0xe5912000, true); // ldr r2, [r1]
  view.setUint32(h + 0x08, 0xe3520000, true); // cmp r2, #0
  view.setUint32(h + 0x0c, 0x1a00000b, true); // bne nested (h+0x40)
  view.setUint32(h + 0x10, 0xe3a02001, true); // mov r2, #1
  view.setUint32(h + 0x14, 0xe5812000, true); // str r2, [r1]         ; outer-entry flag
  view.setUint32(h + 0x18, 0xe2803c02, true); // add r3, r0, #0x200
  view.setUint32(h + 0x1c, 0xe3a02008, true); // mov r2, #8
  view.setUint32(h + 0x20, 0xe1c320b2, true); // strh r2, [r3, #2]    ; ack timer0 IF
  view.setUint32(h + 0x24, 0xe10f2000, true); // mrs r2, cpsr
  view.setUint32(h + 0x28, 0xe3c22080, true); // bic r2, r2, #0x80
  view.setUint32(h + 0x2c, 0xe121f002, true); // msr cpsr_c, r2       ; clear I -> allow nesting
  view.setUint32(h + 0x30, 0xe5912004, true); // wait: ldr r2, [r1, #4]
  view.setUint32(h + 0x34, 0xe3520000, true); // cmp r2, #0
  view.setUint32(h + 0x38, 0x0afffffc, true); // beq wait
  view.setUint32(h + 0x3c, 0xe12fff1e, true); // bx lr
  view.setUint32(h + 0x40, 0xe3a02001, true); // nested: mov r2, #1
  view.setUint32(h + 0x44, 0xe5812004, true); // str r2, [r1, #4]     ; nested-entry flag
  view.setUint32(h + 0x48, 0xe2803c02, true); // add r3, r0, #0x200
  view.setUint32(h + 0x4c, 0xe3a02001, true); // mov r2, #1
  view.setUint32(h + 0x50, 0xe1c320b2, true); // strh r2, [r3, #2]    ; ack vblank IF
  view.setUint32(h + 0x54, 0xe12fff1e, true); // bx lr
  view.setUint32(h + 0x6c, 0x02000010, true); // literal
  var bus = new E.GbaMemoryBus(memory);
  var cpu = new E.Arm7Cpu(bus, 0x08000000);
  bus.write32(0x03007ffc, 0x08000100);
  bus.write16(0x04000200, 0x0009); // IE: vblank | timer0
  bus.write16(0x04000208, 1);
  bus.write16(0x04000100, 0x10000 - 3000); // timer0 fires early in the frame
  bus.write16(0x04000102, 0x00c0);
  cpu.run(120000);
  check(bus.read32(0x02000010) === 1, 'outer (timer) handler entered');
  check(bus.read32(0x02000014) === 1, 'VBlank IRQ nested into handler after it cleared CPSR.I');
  check(!cpu.halted, 'CPU healthy after nested dispatch (' + cpu.reason + ')');
  // CPSR.I set blocks dispatch entirely
  var memB = E.createMemoryImage();
  new DataView(memB.rom.buffer).setUint32(0, 0xe1a00000, true); // nop (mov r0, r0)
  var busB = new E.GbaMemoryBus(memB);
  var cpuB = new E.Arm7Cpu(busB, 0x08000000);
  busB.write32(0x03007ffc, 0x08000100);
  busB.write16(0x04000200, 1);
  busB.write16(0x04000208, 1);
  busB.write16(0x04000202, 0); busB.requestIrq(1, 'test');
  cpuB.cpsr |= 0x80; // I set
  cpuB.step();
  check(cpuB.irqDispatches.length === 0, 'CPSR.I=1 blocks IRQ dispatch');
  cpuB.cpsr &= ~0x80;
  cpuB.step();
  check(cpuB.irqDispatches.length > 0, 'clearing CPSR.I allows dispatch');
})();

// --- 16. open bus: unmapped and BIOS-region reads return latches, not 0 ---
(function () {
  var memory = E.createMemoryImage();
  var view = new DataView(memory.rom.buffer);
  view.setUint32(0, 0xe1a00000, true); // mov r0, r0 (nop)
  var bus = new E.GbaMemoryBus(memory);
  var cpu = new E.Arm7Cpu(bus, 0x08000000);
  check((bus.read32(0x00000000) >>> 0) === 0xe129f000, 'BIOS region reads startup latch');
  cpu.step(); // fetch loads the prefetch latch
  check((bus.read32(0x01000000) >>> 0) === 0xe1a00000, 'unmapped read returns last fetched opcode');
  check((bus.read8(0x01000002)) === 0xa0, 'open bus is byte-laned');
  // SWI updates the BIOS latch
  var memB = E.createMemoryImage();
  new DataView(memB.rom.buffer).setUint32(0, 0xef060000, true); // swi Div
  var busB = new E.GbaMemoryBus(memB);
  var cpuB = new E.Arm7Cpu(busB, 0x08000000);
  cpuB.regs[0] = 6; cpuB.regs[1] = 2;
  cpuB.step();
  check((busB.read32(0x00000000) >>> 0) === 0xe3a02004, 'BIOS latch reflects post-SWI value');
})();

// --- 17. LDM/STM edge cases ---
(function () {
  var memory = E.createMemoryImage();
  var view = new DataView(memory.rom.buffer);
  view.setUint32(0x00, 0xe8b00003, true); // ldmia r0!, {r0, r1}   base in list -> loaded value wins
  view.setUint32(0x04, 0xe8a20004, true); // stmia r2!, {r2}       base first -> stores OLD base
  view.setUint32(0x08, 0xe8a4000c, true); // stmia r4!, {r2, r3}   r4 not in list, normal
  view.setUint32(0x0c, 0xe8a50060, true); // stmia r5!, {r5, r6}   base NOT first -> stores NEW base
  view.setUint32(0x10, 0xe8a70000, true); // stmia r7!, {}         empty rlist: stores PC+12, r7 += 0x40
  var bus = new E.GbaMemoryBus(memory);
  var cpu = new E.Arm7Cpu(bus, 0x08000000);
  bus.write32(0x02000300, 0x11111111);
  bus.write32(0x02000304, 0x22222222);
  cpu.regs[0] = 0x02000300;
  cpu.step(); // ldmia r0!, {r0, r1}
  check((cpu.regs[0] >>> 0) === 0x11111111, 'LDM base-in-list: loaded value wins over writeback');
  check((cpu.regs[1] >>> 0) === 0x22222222, 'LDM second register loaded');
  cpu.regs[2] = 0x02000400;
  cpu.step(); // stmia r2!, {r2}
  check((bus.read32(0x02000400) >>> 0) === 0x02000400, 'STM base-first stores OLD base');
  check((cpu.regs[2] >>> 0) === 0x02000404, 'STM writeback applied');
  cpu.regs[2] = 0xdead0001; cpu.regs[3] = 0xdead0002; cpu.regs[4] = 0x02000410;
  cpu.step(); // stmia r4!, {r2, r3}
  check((bus.read32(0x02000414) >>> 0) === 0xdead0002, 'normal STM stores registers');
  cpu.regs[5] = 0x02000420; cpu.regs[6] = 0x66666666;
  cpu.step(); // stmia r5!, {r5, r6}: r6 is below? no - r5 is first (bit5 < bit6) so OLD base...
  check((bus.read32(0x02000420) >>> 0) === 0x02000420, 'STM base-first-of-two stores OLD base');
  cpu.regs[7] = 0x02000440;
  cpu.step(); // stmia r7!, {}
  check((bus.read32(0x02000440) >>> 0) === 0x08000010 + 12 >>> 0, 'empty-rlist STM stores PC+12 (got 0x' + (bus.read32(0x02000440) >>> 0).toString(16) + ')');
  check((cpu.regs[7] >>> 0) === 0x02000480, 'empty-rlist STM advances base by 0x40');
})();

// --- 18. WAITCNT reprograms ROM fetch costs ---
(function () {
  var bus = freshBus();
  check(bus.romCostThumb[0] === 3 && bus.romCostArm[0] === 5, 'default WS0 costs (s=2)');
  check(bus.romCostThumb[2] === 9, 'default WS2 thumb cost (s=8)');
  bus.write16(0x04000204, 0x4317); // typical game setting: WS0 3,1 + prefetch
  check(bus.romCostThumb[0] === 2 && bus.romCostArm[0] === 3, 'WS0 costs after WAITCNT=0x4317');
})();

// --- 19. timer 2-cycle start delay ---
(function () {
  var bus = freshBus();
  bus.write16(0x04000100, 0x1000); // reload
  bus.write16(0x04000102, 0x0080); // enable, prescaler 1
  bus.stepCycles(2);
  check(bus.read16(0x04000100) === 0x1000, 'timer holds reload during 2-cycle start delay');
  bus.stepCycles(4);
  check(bus.read16(0x04000100) === 0x1004, 'timer ticks after start delay (got 0x' + bus.read16(0x04000100).toString(16) + ')');
})();

// --- 20. windowed-sinc resampler suppresses the imaging linear interp leaks ---
(function () {
  var srcRate = 21024, outRate = 48000, f = 6000; // image lands at 15024Hz, in-band
  var n = 8192;
  var src = [];
  for (var i = 0; i < n; i++) src.push(400 * Math.sin(2 * Math.PI * f * i / srcRate));
  var ratio = srcRate / outRate;
  var TAPS = 24, PHASES = 512, HALF = 12;
  var kernel = E.buildSincKernel(Math.min(1, 1 / ratio) * 0.92, TAPS, PHASES);
  var rowSum = 0;
  for (var k = 0; k < TAPS; k++) rowSum += kernel[100 * TAPS + k];
  check(Math.abs(rowSum - 1) < 1e-5, 'sinc kernel rows are DC-normalized');
  function clampAt(idx) { return src[idx < 0 ? 0 : idx >= src.length ? src.length - 1 : idx]; }
  function goertzel(sig, freq, rate) {
    var w = 2 * Math.PI * freq / rate, c = 2 * Math.cos(w), s0, s1 = 0, s2 = 0;
    for (var i = 0; i < sig.length; i++) { s0 = sig[i] + c * s1 - s2; s2 = s1; s1 = s0; }
    return Math.sqrt(Math.max(1e-12, s1 * s1 + s2 * s2 - c * s1 * s2)) / sig.length;
  }
  var outN = Math.floor((n - TAPS * 2) / ratio);
  var sincOut = [], linOut = [];
  var pos = TAPS;
  for (var i = 0; i < outN; i++) {
    var idxAbs = Math.floor(pos), frac = pos - idxAbs;
    var phase = Math.min(PHASES - 1, (frac * PHASES) | 0), rowOff = phase * TAPS;
    var acc = 0;
    for (var k = 0; k < TAPS; k++) acc += kernel[rowOff + k] * clampAt(idxAbs - (HALF - 1) + k);
    sincOut.push(acc);
    linOut.push(clampAt(idxAbs) + (clampAt(idxAbs + 1) - clampAt(idxAbs)) * frac);
    pos += ratio;
  }
  var imageFreq = srcRate - f;
  var sincDb = 20 * Math.log10(goertzel(sincOut, imageFreq, outRate) / goertzel(sincOut, f, outRate));
  var linDb = 20 * Math.log10(goertzel(linOut, imageFreq, outRate) / goertzel(linOut, f, outRate));
  // Reference is the SOURCE tone's own level: linear interp droops a 6kHz fundamental
  // to ~76% (sinc^2 rolloff), so it is not a valid comparison baseline.
  var srcFund = goertzel(src, f, srcRate);
  var sincRel = goertzel(sincOut, f, outRate) / srcFund;
  var linRel = goertzel(linOut, f, outRate) / srcFund;
  check(Math.abs(sincRel - 1) < 0.1, 'sinc preserves the fundamental (' + (sincRel * 100).toFixed(1) + '% vs linear ' + (linRel * 100).toFixed(1) + '%)');
  check(sincDb < -50, 'sinc image below -50dB (got ' + sincDb.toFixed(1) + 'dB)');
  check(sincDb < linDb - 20, 'sinc beats linear by >=20dB (sinc ' + sincDb.toFixed(1) + 'dB vs linear ' + linDb.toFixed(1) + 'dB)');
})();

// --- 21. SM83/GB-CPU core (z80_emulator.js) ---
// NOT a standard Z80: no IX/IY, no shadow registers, no block ops, no ED prefix, and a
// different flag layout (only Z/N/H/C at bits 7/6/5/4). See z80_emulator.js header comment.
(function () {
  var Sm83Cpu = window.Z80Emulator.Sm83Cpu;
  var FLAG_C = 0x10, FLAG_H = 0x20, FLAG_N = 0x40, FLAG_Z = 0x80;

  function freshSm83(prog, org) {
    org = org || 0;
    var mem = new Uint8Array(0x10000);
    var bus = {
      read8: function (a) { return mem[a & 0xffff]; },
      write8: function (a, v) { mem[a & 0xffff] = v & 0xff; },
      ie: 0, if_: 0, // real DMG interrupt-controller fields, settable by tests that need them (e.g. HALT bug)
    };
    var cpu = new Sm83Cpu(bus);
    cpu.pc = org;
    if (prog) mem.set(prog, org);
    cpu.mem = mem;
    return cpu;
  }
  function runSm83(cpu, n) { for (var i = 0; i < n; i++) cpu.step(); }

  var st0 = window.Z80Emulator.selfTest();
  check(st0.a === 0x43 && st0.hl === 0x8001 && st0.mem8000 === 0x43 && st0.mem_ff10 === 0x43 && st0.halted,
    'SM83 selfTest basics incl. LD (HL+),A and LDH (n),A (a=0x' + st0.a.toString(16) + ')');

  (function () {
    var cpu = freshSm83([0x3e, 0x10, 0xc6, 0x05]); // LD A,0x10 ; ADD A,5
    runSm83(cpu, 2);
    check(cpu.a === 0x15, 'SM83 ADD A,n basic (got 0x' + cpu.a.toString(16) + ')');
  })();

  (function () {
    var cpu = freshSm83([0x3e, 0x7f, 0x3c]); // LD A,0x7f ; INC A
    runSm83(cpu, 2);
    check(cpu.a === 0x80 && (cpu.f & FLAG_H) && !(cpu.f & FLAG_Z), 'SM83 INC A half-carries at 0x7f->0x80 (f=0x' + cpu.f.toString(16) + ')');
  })();

  (function () {
    var cpu = freshSm83([0x3e, 0x00, 0xd6, 0x01]); // LD A,0 ; SUB 1
    runSm83(cpu, 2);
    check(cpu.a === 0xff && (cpu.f & FLAG_C) && (cpu.f & FLAG_N), 'SM83 SUB underflow sets carry+N, no sign flag exists (a=0x' + cpu.a.toString(16) + ' f=0x' + cpu.f.toString(16) + ')');
  })();

  (function () {
    var cpu = freshSm83([0x3e, 0x09, 0xc6, 0x01, 0x27]); // LD A,9 ; ADD A,1 ; DAA
    runSm83(cpu, 3);
    check(cpu.a === 0x10, 'SM83 DAA after 9+1 -> 0x10 (got 0x' + cpu.a.toString(16) + ')');
  })();

  (function () {
    var cpu = freshSm83([0x21, 0x34, 0x12, 0x01, 0x01, 0x00, 0x09]); // LD HL,0x1234 ; LD BC,1 ; ADD HL,BC
    runSm83(cpu, 3);
    check(cpu.hl === 0x1235, 'SM83 ADD HL,BC basic (got 0x' + cpu.hl.toString(16) + ')');
  })();

  (function () {
    var cpu = freshSm83([
      0x21, 0x00, 0x90, // 0: LD HL,0x9000
      0xf9,             // 3: LD SP,HL
      0xcd, 0x0a, 0x00, // 4: CALL 0x000a
      0x76,             // 7: HALT
      0x00, 0x00,       // 8-9: padding
      0x3e, 0x99,       // 10: LD A,0x99
      0xc9,             // 12: RET
    ]);
    runSm83(cpu, 5);
    check(cpu.a === 0x99, 'SM83 CALL reaches subroutine (a=0x' + cpu.a.toString(16) + ')');
    check(cpu.pc === 7, 'SM83 RET returns to instruction after CALL (pc=0x' + cpu.pc.toString(16) + ')');
  })();

  (function () {
    var cpu = freshSm83([
      0xaf,             // XOR A
      0xca, 0x06, 0x00, // JP Z,0x0006
      0x3e, 0xff,       // (skipped)
      0x3e, 0x55,       // LD A,0x55
    ]);
    runSm83(cpu, 3);
    check(cpu.a === 0x55, 'SM83 JP Z,nn taken when zero flag set (a=0x' + cpu.a.toString(16) + ')');
  })();

  (function () {
    // GB repurposes 0x22/0x2A/0x32/0x3A as LD (HL+/-),A / LD A,(HL+/-) instead of Z80's
    // LD (nn),HL / LD HL,(nn) / LD (nn),A / LD A,(nn).
    var cpu = freshSm83([
      0x21, 0x00, 0x80, // LD HL,0x8000
      0x3e, 0x7a,       // LD A,0x7a
      0x22,             // LD (HL+),A -- writes 0x8000, HL->0x8001
      0x2b,             // DEC HL     -- HL->0x8000
      0x3e, 0x00,       // LD A,0
      0x2a,             // LD A,(HL+) -- reads back 0x8000, HL->0x8001
    ]);
    runSm83(cpu, 6);
    check(cpu.mem[0x8000] === 0x7a && cpu.a === 0x7a && cpu.hl === 0x8001,
      'SM83 LD (HL+),A / LD A,(HL+) auto-increment HL (mem=0x' + cpu.mem[0x8000].toString(16) + ' a=0x' + cpu.a.toString(16) + ' hl=0x' + cpu.hl.toString(16) + ')');
  })();

  (function () {
    // LDH (n),A / LDH A,(n): the fast path real GB driver code uses to hit sound registers.
    var cpu = freshSm83([
      0x3e, 0x77,       // LD A,0x77
      0xe0, 0x12,       // LDH (0x12),A -> writes 0xff12 (NR12)
      0x3e, 0x00,       // LD A,0
      0xf0, 0x12,       // LDH A,(0x12)
    ]);
    runSm83(cpu, 4);
    check(cpu.mem[0xff12] === 0x77 && cpu.a === 0x77, 'SM83 LDH (n),A / LDH A,(n) hit the 0xFF00 page (got 0x' + cpu.a.toString(16) + ')');
  })();

  (function () {
    var cpu = freshSm83([0x3e, 0x81, 0xcb, 0x07]); // LD A,0x81 ; RLC A
    runSm83(cpu, 2);
    check(cpu.a === 0x03 && (cpu.f & FLAG_C), 'SM83 CB RLC A rotates high bit into carry+low bit (a=0x' + cpu.a.toString(16) + ' f=0x' + cpu.f.toString(16) + ')');
  })();

  (function () {
    var cpu = freshSm83([0x3e, 0x10, 0xcb, 0x67]); // LD A,0x10 ; BIT 4,A
    runSm83(cpu, 2);
    check(!(cpu.f & FLAG_Z), 'SM83 BIT 4,A with bit set clears Z (f=0x' + cpu.f.toString(16) + ')');
  })();

  (function () {
    var cpu = freshSm83([0x3e, 0x00, 0xcb, 0xc7]); // LD A,0 ; SET 0,A
    runSm83(cpu, 2);
    check(cpu.a === 0x01, 'SM83 SET 0,A (got 0x' + cpu.a.toString(16) + ')');
  })();

  (function () {
    var cpu = freshSm83([0x3e, 0x12, 0xcb, 0x37]); // LD A,0x12 ; SWAP A
    runSm83(cpu, 2);
    check(cpu.a === 0x21, 'SM83 SWAP A swaps nibbles (got 0x' + cpu.a.toString(16) + ')');
  })();

  (function () {
    var cpu = freshSm83([
      0x31, 0x00, 0x90, // LD SP,0x9000
      0xf3,             // DI
      0xfb,             // EI
      0x00,             // NOP -- real hardware delays EI's effect until after this instruction
      0xc3, 0x00, 0x00, // JP 0x0000 (would loop; we stop before executing it)
    ]);
    runSm83(cpu, 2); // LD SP,nn ; DI
    check(cpu.ime === false, 'SM83 DI clears IME');
    runSm83(cpu, 1); // EI
    check(cpu.ime === false, 'SM83 EI does not take effect until after the following instruction (real hardware delay)');
    runSm83(cpu, 1); // NOP (the delay-slot instruction)
    check(cpu.ime === true, 'SM83 EI takes effect once the instruction after it has executed');
  })();

  (function () {
    // RETI is a single documented byte on GB (0xD9), unlike Z80 where it's ED 4D.
    var cpu = freshSm83([
      0x21, 0x00, 0x90, 0xf9,       // LD HL,0x9000 ; LD SP,HL
      0xcd, 0x08, 0x00,             // CALL 0x0008
      0x76,                         // 7: HALT
      0x3e, 0x42,                   // 8: LD A,0x42
      0xd9,                         // 10: RETI
    ]);
    runSm83(cpu, 4); // LD HL, LD SP,HL, CALL, LD A
    cpu.ime = false;
    runSm83(cpu, 1); // RETI
    check(cpu.a === 0x42 && cpu.pc === 7 && cpu.ime === true, 'SM83 RETI pops PC and sets IME (pc=0x' + cpu.pc.toString(16) + ' ime=' + cpu.ime + ')');
  })();

  (function () {
    // ADD SP,e / LD HL,SP+e: H/C computed from the low-byte addition only.
    var cpu = freshSm83([0x31, 0xff, 0x00, 0xe8, 0x01]); // LD SP,0x00ff ; ADD SP,1
    runSm83(cpu, 2);
    check(cpu.sp === 0x0100 && (cpu.f & FLAG_H) && (cpu.f & FLAG_C), 'SM83 ADD SP,e carries out of low byte (sp=0x' + cpu.sp.toString(16) + ' f=0x' + cpu.f.toString(16) + ')');
  })();

  (function () {
    // Enabled pending interrupts are dispatched before fetching the next opcode, not after
    // executing one extra instruction. That matters for driver routines that arm IME with an
    // interrupt already pending.
    var DmgMemoryBus = window.Z80Emulator.DmgMemoryBus;
    var rom = new Uint8Array(0x8000);
    rom[0x0100] = 0x3c; // INC A -- must not execute before the ISR
    var bus = new DmgMemoryBus(rom);
    var cpu = new Sm83Cpu(bus);
    cpu.pc = 0x0100;
    cpu.sp = 0xfffe;
    cpu.ime = true;
    bus.ie = 0x01;
    bus.if_ = 0x01;
    cpu.step();
    check(cpu.a === 0 && cpu.pc === 0x0040 && cpu.sp === 0xfffc && (bus.if_ & 0x01) === 0,
      'SM83 dispatches pending IME interrupt before next opcode fetch (a=' + cpu.a + ' pc=0x' + cpu.pc.toString(16) + ')');
  })();

  (function () {
    var cpu = freshSm83([0x10, 0x00, 0x3c]); // STOP padding byte, then INC A if execution ever resumes
    runSm83(cpu, 1);
    check(cpu.stopped === true && cpu.pc === 2 && cpu.reason === 'STOP',
      'SM83 STOP consumes its padding byte and reports a stopped reason (pc=0x' + cpu.pc.toString(16) + ')');
  })();

  (function () {
    // Opcodes that don't exist on GB (Z80's DD/ED/FD prefixes) should be treated as an
    // illegal-opcode lockup rather than silently misdecoded.
    var cpu = freshSm83([0xdd, 0x00, 0x00]);
    runSm83(cpu, 1);
    check(cpu.illegal === true && cpu.halted === true && cpu.reason.indexOf('0xdd') >= 0,
      'SM83 treats Z80-only prefix byte 0xDD as illegal/lockup with reason (' + cpu.reason + ')');
  })();

  (function () {
    // HALT bug: if HALT executes with IME=0 while an interrupt is already pending (IE&IF
    // nonzero), real hardware fails to actually halt, and additionally fails to advance PC
    // past the very next fetch -- so the byte right after HALT executes twice. Program:
    // LD A,0 ; HALT ; INC A ; INC A ; HALT(again, so we can stop cleanly). Under the bug,
    // INC A's opcode (0x3c) is fetched and executed twice before PC finally advances past it.
    var cpu = freshSm83([0x3e, 0x00, 0x76, 0x3c, 0x76]);
    cpu.bus.ie = 0x01; cpu.bus.if_ = 0x01; // interrupt already pending, but IME is 0 (default)
    runSm83(cpu, 1); // LD A,0
    runSm83(cpu, 1); // HALT -- bug triggers, does not actually halt
    check(cpu.halted === false, 'SM83 HALT bug: does not actually halt when IME=0 and an interrupt is already pending');
    runSm83(cpu, 1); // first (buggy) fetch of INC A at pc=3, but PC does not advance past it
    check(cpu.a === 1 && cpu.pc === 3, 'SM83 HALT bug: PC does not advance after the first post-HALT fetch (a=' + cpu.a + ' pc=0x' + cpu.pc.toString(16) + ')');
    runSm83(cpu, 1); // INC A fetched again, now PC advances normally
    check(cpu.a === 2 && cpu.pc === 4, 'SM83 HALT bug: the instruction after HALT executes twice (a=' + cpu.a + ' pc=0x' + cpu.pc.toString(16) + ')');
  })();
})();

// --- 22. DmgMemoryBus (banking, timer, synthetic vblank IRQ, native PSG wiring) ---
(function () {
  var DmgMemoryBus = window.Z80Emulator.DmgMemoryBus;
  var Sm83Cpu = window.Z80Emulator.Sm83Cpu;

  function freshDmgRom(bankCount) {
    var rom = new Uint8Array(0x4000 * bankCount);
    for (var b = 0; b < bankCount; b++) rom[b * 0x4000] = b; // tag each bank's first byte with its index
    return rom;
  }

  (function () {
    var bus = new DmgMemoryBus(freshDmgRom(3));
    check(bus.read8(0x0000) === 0, 'DmgMemoryBus bank 0 fixed at 0x0000 (got ' + bus.read8(0x0000) + ')');
    check(bus.read8(0x4000) === 1, 'DmgMemoryBus defaults to bank 1 at 0x4000 (got ' + bus.read8(0x4000) + ')');
    bus.write8(0x2000, 2);
    check(bus.read8(0x4000) === 2, 'DmgMemoryBus bank-select write switches 0x4000 window (got ' + bus.read8(0x4000) + ')');
    bus.write8(0x2000, 0);
    check(bus.romBank === 1 && bus.read8(0x4000) === 1, 'DmgMemoryBus bank-select write of 0 aliases to bank 1 (MBC1/MBC3-style, got bank ' + bus.romBank + ')');
  })();

  (function () {
    var bus = new DmgMemoryBus(freshDmgRom(2));
    bus.write8(0xc000, 0x42);
    check(bus.read8(0xc000) === 0x42, 'DmgMemoryBus WRAM read/write');
    check(bus.read8(0xe000) === 0x42, 'DmgMemoryBus echo RAM mirrors 0xC000-0xDFFF at 0xE000');
  })();

  (function () {
    var bus = new DmgMemoryBus(freshDmgRom(2));
    bus.write8(0xff06, 0x80); // TMA reload value
    bus.write8(0xff05, 0xfe); // TIMA starts 2 ticks from overflow
    bus.write8(0xff07, 0x05); // TAC: enabled, clock select 01 (16 cycles/tick)
    bus.write8(0xffff, 0x04); // IE: timer only
    bus.tick(16, null); // TIMA: 0xfe -> 0xff
    check(bus.read8(0xff05) === 0xff && (bus.if_ & 0x04) === 0, 'DmgMemoryBus TIMA increments without overflowing yet');
    bus.tick(16, null); // TIMA: 0xff -> overflow -> reload TMA, request timer IRQ
    check(bus.read8(0xff05) === 0x80, 'DmgMemoryBus TIMA reloads from TMA on overflow (got 0x' + bus.read8(0xff05).toString(16) + ')');
    check((bus.if_ & 0x04) !== 0, 'DmgMemoryBus timer overflow requests IF bit2');
  })();

  (function () {
    var bus = new DmgMemoryBus(freshDmgRom(2), { cpuSpeed: 2 });
    bus.write8(0xff05, 0xfe); // TIMA starts 2 ticks from overflow
    bus.write8(0xff07, 0x05); // TAC: enabled, clock select 01 (16 CPU cycles/tick)
    bus.tick(16, null);
    check(bus.cycles === 8, 'DmgMemoryBus CGB 2x CPU cycles consume half wall/APU time (cycles=' + bus.cycles + ')');
    check(bus.read8(0xff05) === 0xff, 'DmgMemoryBus CGB 2x TIMA still ticks from CPU cycles');
    bus.tickPassive(8);
    check(bus.read8(0xff05) === 0x00, 'DmgMemoryBus CGB 2x passive timer advances twice per wall cycle');
  })();

  (function () {
    var bus = new DmgMemoryBus(freshDmgRom(2));
    bus.tick(70223, null);
    check((bus.if_ & 0x01) === 0, 'DmgMemoryBus vblank not yet requested before one frame elapses');
    bus.tick(1, null);
    check((bus.if_ & 0x01) !== 0, 'DmgMemoryBus synthetic vblank requests IF bit0 after ~70224 cycles');
  })();

  (function () {
    // NR12/NR14 written at native DMG addresses (0xFF12/0xFF14) should reach the shared
    // PsgDmg module directly, with no address translation layer (unlike the GBA bus).
    var bus = new DmgMemoryBus(freshDmgRom(2));
    bus.write8(0xff12, 0xf0); // NR12: volume 15, increasing... actually 0xf0 = vol 15, dir 0 (decrease), no period
    bus.write8(0xff13, 0x00); // NR13: freq lo
    bus.write8(0xff14, 0x87); // NR14: freq hi bit + trigger
    check(bus.psg.square[0].enabled === true && bus.psg.square[0].volume === 15,
      'DmgMemoryBus NR12/NR14 writes trigger PsgDmg square1 natively (enabled=' + bus.psg.square[0].enabled + ' vol=' + bus.psg.square[0].volume + ')');
  })();

  (function () {
    var bus = new DmgMemoryBus(freshDmgRom(2));
    bus.write8(0xff26, 0x87); // NR52: low channel-status bits are read-only, even if written as 1s
    check((bus.read8(0xff26) & 0x8f) === 0x80,
      'DmgMemoryBus NR52 ignores written channel status bits (read=0x' + bus.read8(0xff26).toString(16) + ')');
    bus.write8(0xff1a, 0x80); // NR30: wave DAC on
    bus.write8(0xff1c, 0x20); // NR32: 100% volume
    bus.write8(0xff1e, 0x80); // NR34: trigger
    check((bus.read8(0xff26) & 0x04) !== 0,
      'DmgMemoryBus NR52 reports live wave channel status after trigger');
    bus.write8(0xff1a, 0x00); // Oracle waits for this to clear NR52 bit 2 before loading wave RAM
    check((bus.read8(0xff26) & 0x04) === 0,
      'DmgMemoryBus NR52 wave status clears when NR30 DAC is disabled');
  })();

  (function () {
    var bus = new DmgMemoryBus(freshDmgRom(2));
    bus.write8(0xff21, 0x09); // NR42: initial volume 0, envelope increases every 64Hz tick
    bus.write8(0xff23, 0x80); // NR44: trigger
    check(bus.psg.noise.enabled === true && bus.psg.noise.volume === 0,
      'DmgMemoryBus noise trigger honors DAC-on zero-volume increasing envelope');
    bus.psg.outputsAt(65536); // eight 512Hz frame-sequencer ticks => one envelope clock
    check(bus.psg.noise.volume === 1,
      'DmgMemoryBus noise envelope can rise from zero volume after trigger (vol=' + bus.psg.noise.volume + ')');
    bus.write8(0xff21, 0x00); // NR42 bits 3-7 all zero: DAC off, channel off
    check(bus.psg.noise.enabled === false,
      'DmgMemoryBus noise DAC-off write immediately disables channel');
  })();

  (function () {
    var bus = new DmgMemoryBus(freshDmgRom(2));
    bus.write8(0xff30, 0xab);
    check(bus.psg.readWave(0) === 0xab, 'DmgMemoryBus wave RAM (0xFF30+) reaches PsgDmg natively');
  })();

  (function () {
    var bus = new DmgMemoryBus(freshDmgRom(2));
    bus.write8(0xff1a, 0x80); // NR30: wave DAC on
    bus.write8(0xff1c, 0x00); // NR32: muted at trigger time
    bus.write8(0xff1e, 0x80); // NR34: trigger
    check(bus.psg.wave.enabled === true && bus.psg.wave.outputLevel === 0,
      'DmgMemoryBus wave can trigger while NR32 is muted');
    bus.write8(0xff1c, 0x20); // Oracle updates wave volume after the trigger on some songs
    check(bus.psg.wave.outputLevel === 1,
      'DmgMemoryBus wave NR32 output level updates live after trigger');
  })();

  (function () {
    var bus = new DmgMemoryBus(freshDmgRom(2));
    var cpu = new Sm83Cpu(bus);
    cpu.halted = true;
    cpu.ime = true;
    cpu.pc = 0x1234;
    cpu.sp = 0xfffe;
    bus.ie = 0x01;
    bus.if_ = 0x01;
    bus.serviceInterrupts(cpu);
    check(cpu.halted === false && cpu.pc === 0x40 && (bus.if_ & 0x01) === 0,
      'DmgMemoryBus serviceInterrupts wakes CPU and dispatches to VBlank vector 0x0040 (pc=0x' + cpu.pc.toString(16) + ')');
  })();
})();

// --- 23. GBS file loader (gbs.js) ---
(function () {
  var GbsTools = window.GbsTools;

  function buildGbs(fields, romBytes) {
    fields = fields || {};
    romBytes = romBytes || [0xaa, 0xbb, 0xcc];
    var buf = new ArrayBuffer(GbsTools.HEADER_SIZE + romBytes.length);
    var view = new DataView(buf);
    var u8 = new Uint8Array(buf);
    u8[0] = 0x47; u8[1] = 0x42; u8[2] = 0x53; u8[3] = 0x01; // 'GBS' + version 1
    view.setUint8(0x04, fields.songCount != null ? fields.songCount : 1);
    view.setUint8(0x05, fields.firstSong != null ? fields.firstSong : 1);
    view.setUint16(0x06, fields.loadAddr != null ? fields.loadAddr : 0x0400, true);
    view.setUint16(0x08, fields.initAddr != null ? fields.initAddr : 0x0400, true);
    view.setUint16(0x0a, fields.playAddr != null ? fields.playAddr : 0x0410, true);
    view.setUint16(0x0c, fields.stackPointer != null ? fields.stackPointer : 0xdff0, true);
    view.setUint8(0x0e, fields.timerModulo || 0);
    view.setUint8(0x0f, fields.timerControl || 0);
    var title = fields.title || 'Test Song';
    for (var i = 0; i < title.length && i < 32; i++) u8[0x10 + i] = title.charCodeAt(i);
    u8.set(romBytes, GbsTools.HEADER_SIZE);
    return buf;
  }

  (function () {
    var buf = buildGbs();
    check(GbsTools.isValid(buf) === true, 'GbsTools.isValid accepts a well-formed GBS buffer');
    var bad = buildGbs(); new Uint8Array(bad)[3] = 0x02; // wrong version byte
    check(GbsTools.isValid(bad) === false, 'GbsTools.isValid rejects wrong version byte');
  })();

  (function () {
    var buf = buildGbs({ loadAddr: 0x0500, initAddr: 0x0500, playAddr: 0x0520, timerModulo: 0, timerControl: 0, title: 'Foo' });
    var h = GbsTools.decodeHeader(buf);
    check(h.loadAddr === 0x0500 && h.initAddr === 0x0500 && h.playAddr === 0x0520, 'GbsTools.decodeHeader parses load/init/play addresses');
    check(h.title === 'Foo', 'GbsTools.decodeHeader parses null-padded title string (got "' + h.title + '")');
    check(h.usesTimer === false, 'GbsTools.decodeHeader: zero TMA/TAC means vblank-driven (usesTimer=false)');
  })();

  (function () {
    var buf = buildGbs({ timerModulo: 0x80, timerControl: 0x05 });
    var h = GbsTools.decodeHeader(buf);
    check(h.usesTimer === true, 'GbsTools.decodeHeader: TAC bit 2 set means timer-driven (usesTimer=true)');
    // TAC bit 2 is the decider per the GBS spec — a stray nonzero TMA with the timer
    // disabled must still be vblank-driven.
    var bufVbl = buildGbs({ timerModulo: 0x80, timerControl: 0x00 });
    check(GbsTools.decodeHeader(bufVbl).usesTimer === false,
      'GbsTools.decodeHeader: nonzero TMA with TAC bit 2 clear stays vblank-driven');
  })();

  (function () {
    var buf = buildGbs({ loadAddr: 0x0400 }, [0xaa, 0xbb, 0xcc]);
    var h = GbsTools.decodeHeader(buf);
    var image = GbsTools.romImage(buf, h);
    check(image[0x0400] === 0xaa && image[0x0401] === 0xbb && image[0x0402] === 0xcc,
      'GbsTools.romImage places ROM bytes starting at loadAddr');
    check(image[0] === 0, 'GbsTools.romImage zero-fills before loadAddr');
    check(image.length % 0x4000 === 0, 'GbsTools.romImage is bank-boundary sized (got ' + image.length + ')');
  })();
})();

// --- 24. StandardGbsEngine (dmg_emulator.js) end-to-end ---
(function () {
  var GbsTools = window.GbsTools;
  var StandardGbsEngine = window.DmgEmulator.StandardGbsEngine;

  function buildGbsWithDriver() {
    // init (at loadAddr=0x0400): LD A,0xAB ; LD (0xC000),A ; RET
    // play (at 0x0408):          LD A,0x01 ; LD (0xC001),A ; RET
    var rom = [
      0x3e, 0xab, 0xea, 0x00, 0xc0, 0xc9, 0x00, 0x00, // 0x0400-0x0407
      0x3e, 0x01, 0xea, 0x01, 0xc0, 0xc9,             // 0x0408-0x040d
    ];
    var buf = new ArrayBuffer(GbsTools.HEADER_SIZE + rom.length);
    var view = new DataView(buf);
    var u8 = new Uint8Array(buf);
    u8[0] = 0x47; u8[1] = 0x42; u8[2] = 0x53; u8[3] = 0x01;
    view.setUint8(0x04, 1); view.setUint8(0x05, 1);
    view.setUint16(0x06, 0x0400, true); // loadAddr
    view.setUint16(0x08, 0x0400, true); // initAddr
    view.setUint16(0x0a, 0x0408, true); // playAddr
    view.setUint16(0x0c, 0xdff0, true); // stack pointer
    view.setUint8(0x0e, 0); view.setUint8(0x0f, 0); // vblank-driven
    var title = 'Smoke Song';
    for (var i = 0; i < title.length; i++) u8[0x10 + i] = title.charCodeAt(i);
    u8.set(rom, GbsTools.HEADER_SIZE);
    return buf;
  }

  var eng = new StandardGbsEngine();
  check(eng.canPlay() === false, 'fresh StandardGbsEngine reports not playable before loadBuffer');

  var h = eng.loadBuffer(buildGbsWithDriver());
  check(eng.state === 'loaded' && h.title === 'Smoke Song', 'StandardGbsEngine.loadBuffer parses header (title="' + h.title + '")');
  check(eng.canPlay() === true, 'loaded StandardGbsEngine reports playable');
  check(eng.summary().indexOf('PSG mix') >= 0, 'StandardGbsEngine summary mentions PSG mix');

  eng._initCpu(0);
  check(eng.bus.wram[0] === 0xab, 'StandardGbsEngine._initCpu runs the init routine (wram[0]=0x' + eng.bus.wram[0].toString(16) + ')');
  check(eng.cpu.ime === true, 'StandardGbsEngine._initCpu leaves interrupts enabled for playback');

  // Advance far enough (via renderSamples, which ticks the bus/timer/vblank every step) for
  // at least one synthetic vblank to fire and dispatch through the bus-owned stub into play().
  eng.renderSamples(4096, 44100);
  check(eng.bus.wram[1] === 0x01, 'StandardGbsEngine dispatches vblank IRQ through the synthetic stub into the play routine');

  var rendered = eng.renderSamples(256, 44100);
  check(rendered.left.length === 256 && rendered.right.length === 256, 'StandardGbsEngine.renderSamples returns requested sample count');
  var finite = true;
  for (var i = 0; i < rendered.left.length; i++) if (!isFinite(rendered.left[i]) || !isFinite(rendered.right[i])) finite = false;
  check(finite, 'StandardGbsEngine.renderSamples output is finite (no NaN/Infinity)');

  // Regression check: Pokemon Trading Card Game uses FF80 as driver scratch. The synthetic
  // CALL play; RETI glue must not occupy real HRAM, or the first play call overwrites the
  // stub and every later vblank jumps into corrupted bytes, leaving the first note held.
  (function () {
    var rom = [
      0xc9,                         // 0x0400 init: RET
      0x3e, 0x99, 0xe0, 0x80,       // 0x0401 play: LD A,0x99 ; LDH (0x80),A
      0xfa, 0x02, 0xc0, 0x3c,       // LD A,(0xC002) ; INC A
      0xea, 0x02, 0xc0, 0xc9,       // LD (0xC002),A ; RET
    ];
    var bufH = new ArrayBuffer(GbsTools.HEADER_SIZE + rom.length);
    var viewH = new DataView(bufH);
    var u8H = new Uint8Array(bufH);
    u8H[0] = 0x47; u8H[1] = 0x42; u8H[2] = 0x53; u8H[3] = 0x01;
    viewH.setUint8(0x04, 1); viewH.setUint8(0x05, 1);
    viewH.setUint16(0x06, 0x0400, true);
    viewH.setUint16(0x08, 0x0400, true);
    viewH.setUint16(0x0a, 0x0401, true);
    viewH.setUint16(0x0c, 0xdff0, true);
    viewH.setUint8(0x0e, 0); viewH.setUint8(0x0f, 0);
    u8H.set(rom, GbsTools.HEADER_SIZE);

    var engH = new StandardGbsEngine();
    engH.loadBuffer(bufH);
    engH._initCpu(0);
    engH.renderSamples(8192, 44100);
    check(engH.bus.hram[0] === 0x99, 'GBS play routine can use FF80 as HRAM scratch');
    check(engH.bus.wram[2] > 1,
      'StandardGbsEngine synthetic ISR survives driver writes to FF80 (play calls=' + engH.bus.wram[2] + ')');
  })();

  // Regression check: a driver that triggers a square channel via LDH writes must actually
  // be audible. This would have caught the bug where NR50/NR51/NR52 were never bootstrapped
  // (matching what the real DMG boot ROM does before handing control to a cartridge), which
  // left NR51 at its power-on-default of 0 — no channel routed to either speaker, so every
  // GBS file played completely silently regardless of what the driver did.
  (function () {
    var rom = [
      0x3e, 0xf0, 0xe0, 0x12, // LD A,0xF0 ; LDH (0x12),A  -- NR12: vol 15, no envelope
      0x3e, 0x00, 0xe0, 0x13, // LD A,0x00 ; LDH (0x13),A  -- NR13: freq lo
      0x3e, 0x87, 0xe0, 0x14, // LD A,0x87 ; LDH (0x14),A  -- NR14: freq hi + trigger
      0xc9,                   // RET
    ];
    var buf2 = new ArrayBuffer(GbsTools.HEADER_SIZE + rom.length);
    var view2 = new DataView(buf2);
    var u82 = new Uint8Array(buf2);
    u82[0] = 0x47; u82[1] = 0x42; u82[2] = 0x53; u82[3] = 0x01;
    view2.setUint8(0x04, 1); view2.setUint8(0x05, 1);
    view2.setUint16(0x06, 0x0400, true);
    view2.setUint16(0x08, 0x0400, true);
    view2.setUint16(0x0a, 0x0400, true); // play == init here; only init's trigger matters for this check
    view2.setUint16(0x0c, 0xdff0, true);
    view2.setUint8(0x0e, 0); view2.setUint8(0x0f, 0);
    u82.set(rom, GbsTools.HEADER_SIZE);

    var eng2 = new StandardGbsEngine();
    eng2.loadBuffer(buf2);
    eng2._initCpu(0);
    check(eng2.bus.io[0x24] === 0x77, '_initCpu bootstraps NR50 to audible volume (got 0x' + eng2.bus.io[0x24].toString(16) + ')');
    check(eng2.bus.io[0x25] === 0xff, '_initCpu bootstraps NR51 to route all channels to both speakers (got 0x' + eng2.bus.io[0x25].toString(16) + ')');
    check(eng2.bus.psg.square[0].enabled === true, 'square1 channel triggered by driver (enabled=' + eng2.bus.psg.square[0].enabled + ')');
    var out = eng2.renderSamples(64, 44100);
    var hasNonzero = false;
    var peak = 0;
    for (var i = 0; i < out.left.length; i++) {
      if (out.left[i] !== 0 || out.right[i] !== 0) hasNonzero = true;
      peak = Math.max(peak, Math.abs(out.left[i]), Math.abs(out.right[i]));
    }
    check(hasNonzero, 'StandardGbsEngine produces audible (nonzero) output for a triggered square channel');
    check(peak > 0.1, 'StandardGbsEngine DMG mix is normalized to audible Web Audio range (peak=' + peak + ')');

    // channelNotes: register-level note snapshot for the piano roll / live keyboard.
    // NR13=0x00 + NR14 freq bits 0x07 => freq 0x700 = 1792 => 131072/256 = 512Hz ~= B4+0.37.
    var notes = eng2.channelNotes();
    check(notes && notes.length === 4, 'channelNotes reports all 4 PSG channels');
    check(notes[0].on === true && Math.abs(notes[0].midi - 71.6) < 0.1,
      'channelNotes square1 is on at the register-derived MIDI pitch (midi=' + (notes[0] && notes[0].midi.toFixed(2)) + ')');
    check(notes[1].on === false && notes[2].on === false && notes[3].on === false,
      'channelNotes reports untriggered channels as off');
    check(typeof notes[0].triggerCycles === 'number' && typeof notes[3].rateHz === 'number',
      'channelNotes exposes trigger timestamps and a noise shift rate');
    check(notes[0].pan === 'LR' && typeof notes[0].duty === 'number' && notes[3].width === 15,
      'channelNotes exposes pan routing, square duty, and noise LFSR width');

    // channelScope: per-channel output rings captured during renderSamples (pre-NR51).
    var scope0 = eng2.channelScope(0);
    var scope1 = eng2.channelScope(1);
    check(scope0 && scope0.length === 1024 && scope0.some(function (v) { return v !== 0; }),
      'channelScope captures the triggered square channel waveform');
    check(scope1 && scope1.every(function (v) { return v === 0; }),
      'channelScope shows silence for untriggered channels');

    // setChannelMask: host mute is mix-only — output silences but the channel keeps
    // running (still enabled, still scoping).
    eng2.setChannelMask(0xe); // mute CH1, the only sounding channel
    var mutedOut = eng2.renderSamples(64, 44100);
    var mutedSilent = true;
    for (var i = 0; i < 64; i++) if (mutedOut.left[i] !== 0 || mutedOut.right[i] !== 0) mutedSilent = false;
    check(mutedSilent, 'setChannelMask mutes a channel at mix time');
    check(eng2.bus.psg.square[0].enabled === true && eng2.channelScope(0).some(function (v) { return v !== 0; }),
      'host-muted channel keeps running and scoping');
    eng2.setChannelMask(0xf);
    var unmutedOut = eng2.renderSamples(64, 44100);
    var loudAgain = false;
    for (var i = 0; i < 64; i++) if (unmutedOut.left[i] !== 0) loudAgain = true;
    check(loudAgain, 'clearing the channel mask restores output');
  })();

  // Regression check: the play routine must be called at EXACTLY the vblank rate (59.7275Hz),
  // even when the routine itself is expensive. Previously the routine's own execution time
  // accumulated in the bus's synthetic vblank counter and, the moment the HRAM stub's RETI
  // re-enabled IME, dispatched a bonus play call — every song ran measurably fast (~4% on
  // Pokemon Blue, proportional to the routine's cycle cost).
  (function () {
    // init: RET. play: increment a WRAM counter, then burn ~33k cycles in a nested loop.
    var rom = new Uint8Array(0x40);
    rom[0] = 0xc9; // init at 0x0400: RET
    var play = [
      0xfa, 0x01, 0xc0, // LD A,(0xC001)
      0x3c,             // INC A
      0xea, 0x01, 0xc0, // LD (0xC001),A
      0x0e, 0x08,       // LD C,8
      0x06, 0xff,       //   outer: LD B,0xFF
      0x05,             //   inner: DEC B
      0x20, 0xfd,       //   JR NZ,inner
      0x0d,             //   DEC C
      0x20, 0xf8,       //   JR NZ,outer
      0xc9,             // RET
    ];
    rom.set(play, 8); // playAddr = 0x0408
    var buf3 = new ArrayBuffer(GbsTools.HEADER_SIZE + rom.length);
    var view3 = new DataView(buf3);
    var u83 = new Uint8Array(buf3);
    u83[0] = 0x47; u83[1] = 0x42; u83[2] = 0x53; u83[3] = 0x01;
    view3.setUint8(0x04, 1); view3.setUint8(0x05, 1);
    view3.setUint16(0x06, 0x0400, true);
    view3.setUint16(0x08, 0x0400, true);
    view3.setUint16(0x0a, 0x0408, true);
    view3.setUint16(0x0c, 0xdff0, true);
    view3.setUint8(0x0e, 0); view3.setUint8(0x0f, 0); // vblank-driven
    u83.set(rom, GbsTools.HEADER_SIZE);

    var eng3 = new StandardGbsEngine();
    eng3.loadBuffer(buf3);
    eng3._initCpu(0);
    // Regression check: the play ISR must execute interleaved with the sample clock, not
    // run to completion at one instant. Previously bus.cycles jumped the routine's whole
    // cost (~2k+ cycles) past renderCycle at each vblank, freezing the output waveform for
    // ~25 samples and producing an audible ~60Hz buzz. Max legal overshoot is one
    // instruction (<= 24 cycles) plus the sub-cycle render fraction.
    var maxOvershoot = 0;
    for (var s = 0; s < 2; s++) { // 2 emulated seconds
      var CHUNK = 250;
      for (var c = 0; c < 8000 / CHUNK; c++) {
        eng3.renderSamples(CHUNK, 8000);
        maxOvershoot = Math.max(maxOvershoot, eng3.bus.cycles - eng3.renderCycle);
      }
    }
    var calls = eng3.bus.wram[1];
    check(calls >= 118 && calls <= 121,
      'expensive play routine is still called at exactly vblank rate over 2s (got ' + calls + ', expected ~119)');
    check(maxOvershoot <= 24,
      'play ISR execution stays interleaved with the sample clock (max overshoot ' + Math.round(maxOvershoot) + ' cycles)');
  })();

  // Timer-driven cadence: the play-call period is TAC_PERIOD * (256 - TMA) cycles (TIMA
  // counts up from TMA and interrupts on overflow), halved again in CGB double-speed
  // (TAC bit 7). Previously the (256 - TMA) factor was missing, so timer-driven rips
  // played their song data up to 256x too fast.
  (function () {
    function timerGbs(tma, tac) {
      var rom = [0xc9]; // init/play: RET
      var buf4 = new ArrayBuffer(GbsTools.HEADER_SIZE + rom.length);
      var view4 = new DataView(buf4);
      var u84 = new Uint8Array(buf4);
      u84[0] = 0x47; u84[1] = 0x42; u84[2] = 0x53; u84[3] = 0x01;
      view4.setUint8(0x04, 1); view4.setUint8(0x05, 1);
      view4.setUint16(0x06, 0x0400, true);
      view4.setUint16(0x08, 0x0400, true);
      view4.setUint16(0x0a, 0x0400, true);
      view4.setUint16(0x0c, 0xdff0, true);
      view4.setUint8(0x0e, tma); view4.setUint8(0x0f, tac);
      u84.set(rom, GbsTools.HEADER_SIZE);
      return buf4;
    }
    var engT = new StandardGbsEngine();
    engT.loadBuffer(timerGbs(0x80, 0x05)); // TAC clock 01 = 16 cycles/tick, 128 ticks to overflow
    engT._initCpu(0);
    check(engT.playPeriodCycles === 16 * 128,
      'timer-driven play period includes the (256 - TMA) overflow factor (got ' + engT.playPeriodCycles + ')');
    engT.loadBuffer(timerGbs(0x80, 0x85)); // same but CGB double-speed bit set
    engT._initCpu(0);
    check(engT.playPeriodCycles === (16 * 128) / 2,
      'CGB double-speed bit (TAC bit 7) halves the timer play period (got ' + engT.playPeriodCycles + ')');
    check(engT.bus.cpuSpeed === 2,
      'CGB double-speed bit (TAC bit 7) also enables 2x CPU timing in the GBS bus');
  })();
})();

print(failures === 0 ? 'ALL PASS' : failures + ' FAILURES');
