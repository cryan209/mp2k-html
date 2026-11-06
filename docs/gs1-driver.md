# Live MP2K/Sappy driver inspector

The shared adapter covers compatible GS1, GS2 and Pokémon drivers. See
[compatibility results](engine-compatibility.md) for tested sets and limits.

The inspector reads the emulator's **working RAM**, not the load-time GSF memory
image. `window.gs1Debug.gsfDriver()` returns the same snapshot shown in **Driver
voices**. It does not execute instructions, write memory, read MMIO, or enable
instruction tracing. The UI samples at 4 Hz; this is the emulator's current state,
which can be ahead of audible playback because audio is buffered.

## Detection and bounds

The pointer at `0x03007ff0` identifies the live SoundInfo structure. Recognition
requires RAM bounds, alignment, SoundInfo magic `0x68736d53` (or magic+1 while
updating), and the verified GS1 note-on function prologue at `[SoundInfo+0x38]`.
PCM capacity must fit the 12-slot layout. Unrecognized variants return
`{ supported: false, reason }` rather than interpreting arbitrary RAM.

Song players are found through `[SoundInfo+0x24]`, following each player's `+0x3c`
link. The reader validates player magic at `+0x34`, track capacity at `+8`, and track
pool at `+0x2c`. Traversal is limited to 16 players, tracks to 16 per player, PCM
voices to 12, and PSG voices to four. The note-on prologue is shared by the checked GS1 and stock Sappy implementations. Cycles and invalid pointers produce warnings.
Player numbers in the UI are traversal order, not hardcoded GS1 group IDs.

## Verified layouts

These offsets were checked against the local GS1 disassembly, especially
`rom_f9000/src/rom_f95e0.s` and `rom_f9000/src/rom_f9ef8.s`.
Some labels in the earlier `docs/music_engine.md` outside this player repository
are incorrect; the assembly is the reference used by this implementation.

### SoundInfo

| Offset | Field | Assembly evidence |
|---|---|---|
| `+0x06` | PCM slot capacity | `Func_fa6a0`, `Func_f9674`, `Func_f9f6c` |
| `+0x07` | Master gain, 0–15 | `.Lf97cc` |
| `+0x10` | Samples per mixer frame | `Func_fa798` |
| `+0x14` | Source sample rate | `Func_fa798` |
| `+0x18` | Frequency-to-phase scale | `Func_fa798`, `.Lf994c` |
| `+0x1c` | Four PSG voice records | `Func_fa55c` |
| `+0x24` | First song-player structure | `Func_fa9e0` |
| `+0x38` | Note-on callback | `Func_fa6a0` |
| `+0x50` | PCM voice array, stride `0x40` | `.Lf9702`, `.Lf99f4` |

### Voice record, 0x40 bytes

| Offset | Field | Assembly evidence |
|---|---|---|
| `+0x00` | Status: start `0x80`, release `0x40`, echo `4`, envelope phase low two bits | `.Lf972c`–`.Lf97cc` |
| `+0x01` | Instrument type/flags, bit 3 selects unpitched PCM path | `.Lf980c`, `Func_f9f6c` |
| `+0x02/+0x03` | Base stereo coefficients | `Func_f9f3c` |
| `+0x04..+0x07` | Attack, decay, sustain, release | `.Lfa0d2`, `.Lf977c`–`.Lf97be` |
| `+0x08` | Resolved sample key | `.Lfa0d2` |
| `+0x09` | Envelope amplitude | `.Lf9766`, `.Lf97cc` |
| `+0x0a/+0x0b` | Effective coefficients after envelope/master gain | `.Lf97cc`, `.Lf980c` |
| `+0x10` | Gate duration remaining | `.Lf9cfe` |
| `+0x11/+0x12` | Original note and velocity | Copy of track `+4..+7` in `.Lfa0d2` |
| `+0x13` | Priority | `.Lfa0d2` |
| `+0x18` | Sample bytes remaining | `.Lf9736`, `.Lf99e0` |
| `+0x1c` | Fractional sample position | `.Lf994c`, `.Lf99e0` |
| `+0x20` | PCM source frequency; PSG uses hardware pitch value | `.Lfa13a`, `.Lfa144`, `.Lf994c` |
| `+0x24` | Sample-header pointer | `.Lfa0d2`, `.Lf970c` |
| `+0x28` | Current sample-data cursor | `.Lf9736`, `.Lf99e0` |
| `+0x2c` | Owning track pointer | `.Lfa0c0` |
| `+0x30/+0x34` | Previous/next voice links | `.Lfa0ac`, `.Lf9f26` |

Voice activity uses the driver's `status & 0xc7` test. A live voice is not
necessarily marked `0x80`: that bit means a newly started voice awaiting mixer
initialization. Attack/decay/sustain/release states remain active afterwards.

### Track record, 0x50 bytes

The inspector exposes status, wait, note, velocity, volume (`+0x12`), signed pan
(`+0x14`), bend (`+0x0e`), bend range (`+0x0f`), modulation (`+0x16/+0x18`), voice
list (`+0x20`), copied instrument definition (`+0x24..+0x2f`), and sequence cursor
(`+0x40`). `Func_faa58` and `Func_fac44` establish these offsets.

## Instruments, waveform and gains

A track stores a copied 12-byte definition rather than its program number. The
reader compares it with up to 256 ROM bank entries and returns **all** matches.
ROM definitions are cached by bank pointer and contents, with a bounded cache.

A voice can outlive a program change on its track. Voice instrument candidates
are therefore matched independently using its own sample pointer, type, and ADSR;
the current track program is a separate field. Key-split and drum parents are resolved using the captured original note; nested
parents or inline-modified instruments may still have no bank match. No match is shown as “—”.

The waveform preview shows at most 64 signed PCM bytes near the driver cursor.
Encoded samples retain their raw cursor but do not receive a decoded PCM preview.
It is not an isolated rendered audio stream. Zero-length sample headers need
additional driver-specific synthesis interpretation and do not get a fabricated
waveform. The two gain values are the mixer's coefficient bytes, not per-voice RMS
or promises about final speaker routing. The hardware output panel measures audio
separately.

## Verification

`npm test` includes synthetic layout, alias, corrupt pointer, cycle, release, and
read-only inspection regressions. Browser checks cover selection, filtering,
freeze/resume, sample detail and keyboard-focus retention.

For the exact local GS1 ROM layout, run:

```sh
npm run test:gs1 -- /absolute/path/to/goldensun.gba
```

This executes the original audio initialization, song-start and mixer routines in
the emulator, checks three songs across 72 mixer frames, and verifies snapshots
against live RAM. No game ROM or extracted sample data is bundled with the tests.

## Driver event recording

Open **Event recording** and choose **Record events** after driver initialization.
Unlike the snapshot view, the opt-in recorder observes writes to verified voice
status bytes in both byte/halfword/word and fast RAM-store paths. It captures short
notes between UI snapshots, phase changes, releases and note-offs. Rewriting an
active slot records `retrigger` for the same note/sample/owner or `slot-reused` for
a different identity. A reuse event means the slot was active when rewritten; it
is not a claim about why the game chose that slot.

The view includes a ten-second voice timeline, selected-voice envelope/gain curves,
a recent-event table and full JSON export. Curve samples follow the selected mixer's gain/envelope writes, at note onset
and then capped at 15 Hz per voice using emulated cycle time.
`voice-present` events seed voices that were already active when recording began;
they are not newly observed note-on commands.

The default ring holds 4096 events (configurable from 64 to 8192). It reports the
number of overwritten events and lifetime event totals. Stopping playback or
changing the state pointer stops recording; cleared state magic or a changed PCM
capacity also stops it. Playback/source changes rebuild the bus, so export a
recording before loading another source. The UI's **Freeze view** applies only to
the snapshot inspector; it does not stop event recording.

```js
window.gs1Debug.gsfTraceStart({ capacity: 4096 })
window.gs1Debug.gsfTrace()       // structured recording, no CPU stepping
window.gs1Debug.gsfTraceStop()
window.gs1Debug.gsfTraceClear()
```

Recorded event times are emulator time relative to capture start, not wall-clock
or audible playback time. The real-ROM test compares traced and untraced runs and
requires identical PCM output, CPU instruction counts and emulated cycle counts.
Recording records state; it neither isolates nor remixes individual voice audio.

### PSG-specific interpretation

PSG voice records share the outer stride and ownership fields, but their envelope
range is 0–15. Fields `+0x0a/+0x0b` are goal/counter state, not PCM stereo gains.
Snapshots expose `envelopeMax: 15` and explicitly derived PSG gain coefficients.
Recording watches PSG envelope and base-volume writes instead of its counter.
Trace curves use normalized 0–255 envelope values alongside `envelopeRaw` and
`envelopeRawMax`, preserving the original driver values in exported data.

The stock PCM effective-gain offsets do not apply to the enhanced GS2 mixer.
See [the Camelot variant notes](engine-compatibility.md#camelot-mixer-differences)
for detection, derived coefficient semantics and live-register validation.
