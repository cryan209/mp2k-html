# GBA MP2k Music Player

Standalone HTML MP2k music player for inspecting and playing music from compatible GBA ROMs and GSF dumps. It auto-detects MP2k song tables in full ROMs and can also load `.gsf`, `.gsflib`, `.minigsf`, ZIP, and 7z archives containing GSF dumps.

## Run

From this directory:

```sh
npm start
```

Then open:

```text
http://localhost:8000/
```

You can drag and drop a `.gba`, `.bin`, `.gsf`, `.gsflib`, `.minigsf`, `.zip`, or `.7z` file onto the page.

No install step is required; the npm script only wraps Python's built-in static file server.

## GSF Decoder

`gsf.js` includes a minimum viable GSF decoder. It parses the PSF/GSF container header, decompresses the executable payload, decodes the GBA entry/load/data header, maps loads to GBA memory regions, and extracts ZIP/7z archive contents.

`gsf_emulator.js` owns the LLE emulator boundary. It materializes ROM-backed payloads, applies minigsf patches from ZIP/7z/gsflib sets into a memory image, and runs the ARM7TDMI CPU/memory path for IO hooks, hot patches, timers, DMA, Direct Sound FIFO, and PSG square/wave/noise mixing.

Playback through the standard GSF LLE path can stream in-browser or export a WAV.

A plain `.gba` with no MP2K song table falls back to LLE too: the whole cartridge runs
as a single track, so ROMs with their own audio code play as they would on hardware.
For example, [ulcplayer-gba](https://github.com/Aikku93/ulcplayer-gba) decodes
[ULC](https://github.com/Aikku93/ulc-codec) audio on the ARM and streams 32,768 Hz
stereo through the Direct Sound FIFOs. It runs at about 3.4× realtime headless, slower
than MP2K sets because the decoder keeps the CPU busy (about half a million `SMULL`/
`UMULL` per second). Only the audio is emulated; nothing is drawn on screen.

The streaming pump keeps about 1.2 s of audio scheduled ahead. It produces back to
back whenever it is under that target, yielding through a `MessageChannel` rather
than a 4 ms-clamped `setTimeout`. After an underrun it rebuffers three chunks
(0.45 s) before resuming, so a slow host gets one short gap rather than a stutter.
In a simulated browser loop, ULC plays without gaps down to a host running about
1.3× realtime.

Checked against the reference `ulcdecodetool` built from ulc-codec, the emulated
decode matches to within the GBA's 8-bit output. With noise fill disabled in both
decoders, the correlation is 0.999 and the difference is 29.5 dB below the signal,
against 32.7 dB for an ideal 8-bit rounding. As shipped, every band's level matches
within 0.1 dB. High-band waveforms differ only where the codec synthesizes noise:
the GBA player seeds its generator from the bitstream position, the desktop tool from
a constant. The player's output is polarity-inverted relative to the desktop tool,
which is inaudible.

Three emulator fixes came out of that comparison:
- Direct Sound now follows SOUNDCNT_H routing per speaker. ulcplayer sends FIFO A
  left and FIFO B right, so it used to play mirrored. Castlevania: Harmony of
  Dissonance routes A to both speakers.
- A halted CPU wakes on the exact cycle a timer IRQ fires instead of at the end of
  the scanline.
- DMA that runs during a halt no longer stalls the first instruction after waking.

Together, the last two kept ulcplayer's Timer1 IRQ, which re-arms the FIFO DMAs,
from running late. When it ran late, the FIFO fetched one 16-byte burst too many
or too few, and a 4,096-sample segment played 16 samples out of place: a faint
click every few seconds.

Streaming plays at the exact timer-derived rate (32,768 Hz here). It falls back to
the rate measured during warmup only when the two disagree by more than 10%. That
measurement now uses the exact cycle of the first FIFO sample. Before, the sample
was timestamped only between instruction batches, and a batch can contain a long
`IntrWait` halt. The measured rate came out at 39–57 kHz, so ulcplayer tracks
played 20–75% fast.

For ulcplayer-gba ROMs the app reads the player's `SoundFiles` table (track count, then
data/name pointers to `ULC2` streams), so every track is listed with its name and
length. Selecting one boots the ROM and presses its own buttons: A for the first track,
R once per later track. Audio from that boot phase is discarded. The emulated keypad
(`KEYINPUT`, 0x04000130) idles at 0x03FF with no buttons held; set
`gs1Debug.gsf().bus.keysPressed` to a bitmask (bit 0 = A … bit 9 = L) to press keys.

The decoder and emulator state are exposed for inspection with:

```js
window.gs1Debug.gsfReport()
window.gs1Debug.gsfDiagnostics()
```

## Tests

`npm test` requires Node.js 22 or newer and runs the emulator smoke tests plus loading,
archive, decoder, and keyboard regression tests. It works on macOS, Linux, and Windows.
The smoke tests cover the memory map, DMA timing modes, timer/FIFO behavior,
unaligned loads, BIOS HLE calls, and Game Boy playback. Tests run before Pages deployment.

Imports and WAV exports are serialized to protect active emulator memory. ZIP/7z
folder paths are preserved. Open one GSF library set per archive; ambiguous sets or
missing library dependencies report an error instead of selecting arbitrary data.

## Files

- `index.html` - the player UI.
- `mp2k.js` - the MP2K HLE player and Web Audio/software mixer paths.
- `gsf.js` - the standard GSF decoder and archive utilities.
- `gsf_emulator.js` - the GSF LLE emulator boundary and diagnostics scaffold.
- `player_loading.js` - file imports, archive routing, metadata, and loading UI.
- `audio_dsp.js` / `audio_worklet.js` - reverb DSP and audio-thread adapter.
- `player_tasks.js` - import/export coordination and keyboard shortcuts.
- `package.json` - convenience scripts for serving the project locally.

For real-browser checks, start the server and open `http://localhost:8000/test/browser.html`,
then click **Run checks**. This exercises GBS import, keyboard isolation, engine switching,
and all three reverb variants through an actual AudioWorklet.

Reverb uses AudioWorklet when available, with a ScriptProcessor fallback. Live APU
synthesis and the experimental software mixer still use ScriptProcessor; moving their
voice state and scheduled automation to the audio thread remains future work.

## Live GSF mixing

GSF playback exposes `window.gs1Debug.gsfMixingInfo()` without stepping the CPU or
turning on instruction tracing. The Live mix panel shows stereo RMS levels for the
output and contributions from Direct Sound A/B, square 1/2, wave, and noise. It also
reports sample rates, buffered audio, playback gaps, FIFO underruns, and clipping.
Output levels follow scheduled playback; hardware source levels follow emulation,
which can be ahead of what is audible. Levels use 1.0 as digital full scale.

Direct Sound buffers already contain the game's mixed PCM instruments. The Driver
voices inspector below reads individual voice and track structures for verified
GS1/MP2K layouts; the hardware meters themselves remain combined audio levels.

## GS1 driver voices

The **Driver voices** section reads verified MP2K/GS1 driver structures from live
emulated RAM. It provides PCM/PSG slots, note and track ownership, ADSR/envelope,
stereo gain coefficients, source frequency, sample position/loop information,
controller state and instrument candidates. Select a voice for raw sample preview
and detailed fields. Filter by player, include inactive slots, freeze the view or
save a JSON snapshot. These controls do not modify the emulated driver.

Live track cards above the voice table show what each running player's tracks are
doing: notes sounding or releasing, program, volume/pan, the pitch offset the driver
applies (bend + tune + LFO, with a ±2 semitone marker that moves with vibrato), LFO
depth/speed/delay and gate time. Each player line gives BPM (`tempoI`) and the bar/beat
position from the driver's tick clock (24 ticks per beat). Idle players are hidden
unless inactive slots are included.

Each PCM voice also gets a pitch check against MP2K's `MidiKeyToFreq`: the stored
playback rate should match `sampleRate · 2^((key + pitchOffset/256 − 60)/12)` within
half a cent. A voice that stays more than 25 cents off for three snapshots in a row
is flagged in red with a warning — that pattern points at CPU arithmetic bugs (an
inverted `UMULL` sign once put vibrato a semitone flat).

Use `window.gs1Debug.gsfDriver()` for the structured snapshot. See
[the driver layout and verification notes](docs/gs1-driver.md) for field offsets,
detection checks, interpretation limits and the optional real-ROM integration test.

The inspector also has opt-in **Event recording**: a bounded voice-status trace,
voice timeline, selected-voice envelope/gain history and JSON export. It catches
short notes and active-slot reuse between UI snapshots. The optional GS1 test
verifies that recording leaves PCM output and emulated execution unchanged.

## Other GBA drivers

The inspector and recorder use a shared MP2K/Sappy adapter, not a GS1-only engine
name. Local GSF-set checks cover Golden Sun: The Lost Age, Pokémon Emerald,
Pokémon Sapphire and Pokémon LeafGreen. Key-split/drum programs are resolved, PSG
fields use their own envelope semantics, and encoded samples do not get a false
PCM preview. Unrecognized layouts remain explicitly unsupported.

See [engine compatibility and adapter notes](docs/engine-compatibility.md).
