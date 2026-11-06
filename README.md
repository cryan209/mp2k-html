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

Playback through the standard GSF LLE path can stream in-browser or export a WAV. The decoder and emulator state are exposed for inspection with:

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
