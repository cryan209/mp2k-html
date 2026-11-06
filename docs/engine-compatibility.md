# GBA driver compatibility

The shared `mp2k-soundinfo-v1` adapter recognizes the live SoundInfo pointer,
locking magic, note-on signature, bounded PCM/PSG pools and song-player structures.
Games sharing those structures use the same voice inspector, event recorder,
filters, selected-voice details and exports. Recognition does not depend on a
retail ROM title: stripped GSF libraries often omit the cartridge header.

## Local runtime validation

These are bounded checks against locally available GSF sets, not a claim that
every song, rip or ROM hack is compatible. No game assets are bundled here.

| Game | Checked track | PCM slots | Source Hz | Recorded note-ons |
|---|---|---:|---:|---:|
| Golden Sun: The Lost Age | Main Theme | 10 | 31,536 | 12 |
| Pokémon Emerald | Match Call Registration | 5 | 13,379 | 27 |
| Pokémon Sapphire | Littleroot Town | 5 | 13,379 | 20 |
| Pokémon LeafGreen | Pallet Town Theme | 5 | 13,379 | 17 |

All four comparisons produced identical PCM hashes, CPU instruction counts and
emulated cycle counts with and without recording. GS1 additionally has the
three-song/72-mixer-frame integration test documented in [the layout notes](gs1-driver.md).

Sapphire and LeafGreen change their PCM capacity during initialization. The
recorder stops on that change to avoid reading a stale layout. The compatibility
probe restarts capture after detecting the new valid pool; interactive recording
remains explicitly controlled by the user.

## Camelot mixer differences

GS2 shares the SoundInfo/voice layout but its running mixer does not store the
PCM coefficient bytes used by stock Sappy. A bounded IWRAM code-pattern check
recognizes its enhanced mixer. The inspector derives the native coefficients as
`(baseVolume * (envelope + (envelope >> 3))) >> 9` and labels them as derived.
This formula was checked against live r10/r11 values across 30 GS2 voice passes.
The original raw bytes remain available in voice detail and exported snapshots.

For this variant, recording watches envelope/base-volume writes rather than
unused coefficient bytes. Mixer-model changes stop an existing recording so it
cannot silently continue with the wrong field interpretation.

Add `--verify-gains` to the probe to execute 200,000 additional instructions and
check that the detected enhanced-mixer code actually runs and that its native
coefficients agree with the inspector. `--compare` includes this extra execution
in both runs.

## Interpretation differences

- PCM and PSG envelope fields are decoded separately. PSG stereo coefficients are
  derived from its base volumes and envelope, rather than misreading its counters.
- Instrument matching follows key-split and rhythm tables using the voice's saved
  original note. All matching aliases are retained; a track's current program is
  separate from a still-releasing voice.
- Encoded sample data retains its raw pointer and length fields, but is not
  displayed as a fabricated signed-PCM waveform.
- Game names from a cartridge header or tags are display hints, not validation.
- This is driver-state inspection, not an assertion of perfect audio emulation or
  an isolated per-instrument audio stream.

The standard layout and PSG differences were cross-checked against the primary
[Pokémon Emerald structures](https://github.com/pret/pokeemerald/blob/master/include/gba/m4a_internal.h)
and [driver assembly](https://github.com/pret/pokeemerald/blob/master/src/m4a_1.s).

## Test another set

```sh
npm run test:gsf -- "/absolute/path/to/set.zip" 2000000 0 --compare
```

Arguments are the GSF/ZIP path, instruction budget (up to ten million), and
zero-based entry index in the sorted set. `--compare` also runs without recording
and compares PCM and execution. The instruction budget includes instructions run
inside interrupts and can overshoot to finish a single interrupt dispatch. Use
`GSF_DIAGNOSTICS=1` for additional state/entry information. ZIP and standalone GSF
are the portable Node paths; 7z extraction is intended for the browser.

## Adding a distinct engine

`window.GsfDriver.listAdapters()` lists installed adapters;
`window.gs1Debug.gsfDriverAdapters()` exposes that list through the debug API.
A local module can register another reader:

```js
window.GsfDriver.registerAdapter({
  id: 'my-driver-v1',
  label: 'My driver',
  capabilities: ['voices', 'tracks'],
  read(bus, context) {
    // Validate this engine's signature and bounds first.
    // Return {supported:false, reason} when it does not match.
    // Otherwise return the common snapshot schema (voices, groups, etc.).
  },
  // Optional createTrace(bus, snapshot, options) for engine-specific events.
});
```

Registration requires a unique ID and a reader. New adapters run before the
built-in reader. A reader without its own trace factory cannot accidentally use
the MP2K recorder against a different memory layout. Each distinct driver needs
its own verified decoder and tests; changing the game label is insufficient.
