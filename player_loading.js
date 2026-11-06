// ROM loading
function gsfIsValid(buf) {
  return window.GsfTools.isValid(buf);
}

function cleanAscii(bytes) {
  return new TextDecoder('ascii')
    .decode(bytes)
    .replace(/\0/g, ' ')
    .trim();
}

function readGbaHeader(buf) {
  if (!buf || buf.byteLength < 0xb2) return null;
  const u8 = new Uint8Array(buf);
  const title = cleanAscii(u8.subarray(0xa0, 0xac));
  const gameCode = cleanAscii(u8.subarray(0xac, 0xb0));
  const makerCode = cleanAscii(u8.subarray(0xb0, 0xb2));
  if (!title && !gameCode && !makerCode) return null;
  return { title, gameCode, makerCode };
}

function parseGsfTags(buf) { return window.GsfTools.tags(buf); }
function gsfTagSummary(tags) { return window.GsfTools.tagSummary(tags); }
async function parseGsfBuffer(buf) { return window.GsfTools.romImage(buf); }
async function parseGsfProgramInfo(buf) { return window.GsfTools.programInfo(buf); }
async function parseMiniGsfPatch(buf) { return window.GsfTools.miniPatch(buf); }

async function loadGsfArchive(buf, source = {}) {
  const files = source.archiveFiles || await window.GsfTools.archiveFiles(buf);
  if (!files) return false;

  const libKey = window.GsfTools.archiveLibrary(files);
  if (!libKey) throw new Error('No .gsflib found in archive');
  setStatus('Decompressing gsflib…');
  const libTags = parseGsfTags(files[libKey]);
  const baseRom = await parseGsfBuffer(files[libKey]);
  if (!baseRom) throw new Error('Could not parse gsflib');

  const miniKeys = Object.keys(files).filter(k => /\.minigsf$/i.test(k)).sort();
  const archiveKind = window.GsfTools?.isSevenZip?.(buf) ? 'GSF 7z' : 'GSF ZIP';
  await player.loadROM(baseRom, {
    kind: archiveKind,
    name: source.name || `Dropped ${archiveKind}`,
    gsfLibrary: libKey,
    gsfTags: libTags,
    minigsfCount: miniKeys.length,
  });

  setStatus(`Mapping ${miniKeys.length} minigsf song names…`);

  // Collect all patch values upfront
  const patches = [];
  for (const key of miniKeys) patches.push(await parseMiniGsfPatch(files[key]));
  const patchVals = patches.map(p => (p && p.data.length >= 2) ? p.data[0] | (p.data[1] << 8) : -1);

  function assignName(song, key, patch = null) {
    song.name = key.replace(/\.minigsf$/i, '');
    if (patch) song.gsfPatch = { key, loadAddr: patch.loadAddr, size: patch.data.length };
  }
  function scoreTableForPatches(table) {
    const songs = table?.songs || [];
    const idxSet = new Set(songs.map(s => s.idx));
    const valid = patchVals.filter(v => v >= 0);
    const baseCounts = new Map();
    for (const value of valid) {
      for (const song of songs) {
        const base = value - song.idx;
        baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
      }
    }
    let bestBase = 0;
    let bestScore = valid.filter(v => idxSet.has(v)).length;
    for (const [base, score] of baseCounts) {
      if (score > bestScore || (score === bestScore && Math.abs(base) < Math.abs(bestBase))) {
        bestBase = base;
        bestScore = score;
      }
    }
    return { table, base: bestBase, score: bestScore };
  }

  const bestPatchTable = player.songTables
    .map(scoreTableForPatches)
    .sort((a, b) => b.score - a.score || b.table.songs.length - a.table.songs.length || b.table.avgTc - a.table.avgTc)[0];
  if (bestPatchTable && bestPatchTable.score > 0 && bestPatchTable.table.addr !== player.songTableAddr) {
    player.stop();
    player._applySongTable(bestPatchTable.table);
  }

  // Strategy 1: use the best patch base across detected tables. This handles sets
  // like Pokémon Sapphire, where minigsf values 350-467 map to table idx 0-117.
  let matched = 0;
  const patchBase = bestPatchTable?.base || 0;
  miniKeys.forEach((key, i) => {
    if (patchVals[i] < 0) return;
    const song = player.songs.find(s => s.idx === patchVals[i] - patchBase);
    if (song) { assignName(song, key, patches[i]); matched++; }
  });

  // Strategy 2: direct idx match — minigsf patch value == song.idx.
  if (matched < miniKeys.length * 0.5) {
    matched = 0;
    player.songs.forEach(s => { s.name = undefined; });
    miniKeys.forEach((key, i) => {
      if (patchVals[i] < 0) return;
      const song = player.songs.find(s => s.idx === patchVals[i]);
      if (song) { assignName(song, key, patches[i]); matched++; }
    });
  }

  // Strategy 3: positional — minigsf order == song table order (sparse stripped gsflibs)
  if (matched === 0 && miniKeys.length > 0 && miniKeys.length <= player.songs.length * 2) {
    const sorted = [...player.songs].sort((a, b) => a.idx - b.idx);
    miniKeys.forEach((key, i) => { if (i < sorted.length) assignName(sorted[i], key, patches[i]); });
  }

  if (player.loadedInfo) {
    player.loadedInfo.gsfPatchBase = patchBase;
    player.loadedInfo.gsfNameMatches = matched;
  }
  return player.songs.length;
}

function updateInfoText() {
  const info = player.loadedInfo || {};
  const header = info.header || {};
  const sourceParts = [];
  if (info.kind || info.name) sourceParts.push(`Loaded: ${[info.kind, info.name].filter(Boolean).join(' ')}`);
  if (header.title || header.gameCode || header.makerCode) {
    sourceParts.push(`ROM header: ${header.title || 'untitled'} | code ${header.gameCode || '----'} | maker ${header.makerCode || '--'}`);
  } else if (info.gsfTags && Object.keys(info.gsfTags).length) {
    sourceParts.push(`GSF tags: ${gsfTagSummary(info.gsfTags) || 'present'}`);
  }
  if (info.gsfLibrary) sourceParts.push(`GSF library: ${info.gsfLibrary}${info.minigsfCount != null ? ` | minigsf files: ${info.minigsfCount}` : ''}`);
  if (info.gsfPatchBase != null) sourceParts.push(`GSF mapping: patch base ${info.gsfPatchBase} | named ${info.gsfNameMatches || 0}/${info.minigsfCount || 0}`);
  if (info.loadAddr != null && info.dataSize != null) sourceParts.push(`GSF load: ${hex(info.loadAddr, 8)} | ${info.dataSize} bytes`);
  if (info.profile) sourceParts.push(`Engine profile: ${info.profile.label}`);
  if (info.soundModeManualRate) {
    sourceParts.push(`Sound mode: manual override ${info.soundModeManualRate} Hz${info.soundMode?.rate ? ` (detected ${info.soundMode.rate} Hz at ROM ${hex(info.soundMode.pos, 6)})` : ''}`);
  } else if (info.soundMode?.rate) {
    sourceParts.push(`Sound mode: ${info.soundMode.rate} Hz (freq ${info.soundMode.freq}, max ${info.soundMode.maxChannels}, dac ${info.soundMode.dacConfig}) at ROM ${hex(info.soundMode.pos, 6)} via ${info.soundMode.source}`);
  } else {
    sourceParts.push(`Sound mode: not detected, using selected mix rate`);
  }
  const selectedEngine = document.getElementById('engineSelect')?.value || 'mp2k-hle';
  const engine = `MP2k HLE engine | Backend: ${player.audioEng?.backendLabel || 'Web Audio graph'} | Song table: ROM ${hex(player.songTableAddr, 6)} (${player.songs.length} songs) | Mix rate: ${GBA_MIX_RATE} Hz | Tick: ${AGB_EXACT_FPS.toFixed(4)} Hz x tempo`;
  const gsfEngine = standardGsfEngine ? standardGsfEngine.summary() : 'GSF LLE: gsf_emulator.js not loaded';
  const compare = `Compare: selected ${selectedEngine === 'gsf-lle' ? 'GSF LLE' : 'MP2K HLE'} | HLE playable: ${player.songs.length ? 'yes' : 'no'} | LLE playable: ${standardGsfEngine?.canPlay() ? 'yes' : 'no'}`;
  document.getElementById('info').textContent = [...sourceParts, engine, gsfEngine, compare].join('\n');
}

function decodeArchiveText(buf) {
  if (!buf) return '';
  try { return new TextDecoder('utf-8').decode(buf); }
  catch (_) {
    const u8 = new Uint8Array(buf);
    let out = '';
    for (let i = 0; i < u8.length; i++) out += String.fromCharCode(u8[i]);
    return out;
  }
}

function splitEscapedCsv(line) {
  const fields = [];
  let cur = '';
  let escaped = false;
  for (const ch of line) {
    if (escaped) { cur += ch; escaped = false; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (ch === ',') { fields.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  fields.push(cur.trim());
  return fields;
}

function parseGbsM3uTrack(text, fallbackName = '') {
  const line = decodeArchiveText(text).split(/\r?\n/).map(s => s.trim()).find(s => s && !s.startsWith('#'));
  if (!line) return null;
  const marker = '::GBS,';
  const markerAt = line.indexOf(marker);
  if (markerAt < 0) return null;
  const fields = splitEscapedCsv(line.slice(markerAt + marker.length));
  const index = parseInt(fields[0], 10);
  if (!Number.isFinite(index) || index < 0) return null;
  let title = fields[1] || fallbackName.replace(/\.m3u$/i, '');
  title = title.replace(/\s+-\s+.*$/, '').trim() || fallbackName.replace(/\.m3u$/i, '');
  const length = fields[2] || '';
  const parts = length.split(':').map(n => parseInt(n, 10));
  const durationSeconds = parts.length === 2 && parts.every(Number.isFinite) ? parts[0] * 60 + parts[1] : 0;
  return { index, title, length, durationSeconds, orderName: fallbackName };
}

function gbsPlaylistTracks(files, gbsKey) {
  const tracks = Object.keys(files || {})
    .filter(k => /\.m3u$/i.test(k))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
    .map(k => parseGbsM3uTrack(files[k], k))
    .filter(Boolean);
  const seen = new Set();
  return tracks.filter(track => {
    const key = `${track.orderName}:${track.index}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Loads a raw GBS buffer into the UI as a fully separate playback mode via
// StandardGbsEngine (GBS files are a standalone Z80/DMG program, not an MP2K ROM — they
// have no song table, voice group, or track data for the tracker pipeline to parse). Shared
// between a bare .gbs drop and a .gbs found inside a ZIP/7z archive.
function loadGbsIntoUi(buf, playlistTracks = []) {
  player.stop();
  gbsPianoRoll.stop();
  if (!standardGbsEngine) throw new Error('GBS support is unavailable (dmg_emulator.js failed to load)');
  const header = standardGbsEngine.loadBuffer(buf);
  if (!standardGbsEngine.canPlay()) throw new Error(standardGbsEngine.error || 'failed to parse GBS file');
  standardGsfEngine?.reset(); // clear out any stale GSF LLE state so its UI bits don't linger
  document.getElementById('engineSelect').value = 'gbs-lle';
  document.getElementById('dropmsg').style.display = 'none';
  document.getElementById('btnPlay').disabled = false;
  const gbsSel = document.getElementById('songSelect');
  gbsSel.innerHTML = '';
  // The m3u playlist is a curated subset — the header's songCount is the real track list.
  // Keep the playlist's order and titles first, then append every untagged header index
  // (often SFX/jingles the ripper skipped, but sometimes real music) so nothing is hidden.
  const tagged = playlistTracks.filter(track => track.index >= 0 && track.index < header.songCount);
  const taggedIdx = new Set(tagged.map(track => track.index));
  const untagged = [];
  for (let i = 0; i < header.songCount; i++) {
    if (!taggedIdx.has(i)) untagged.push({ index: i, title: `Song ${header.firstSong + i}`, untagged: tagged.length > 0 });
  }
  const tracks = [...tagged, ...untagged];
  for (const track of tracks) {
    const opt = document.createElement('option');
    opt.value = track.index; // StandardGbsEngine.play() takes a 0-based song index
    opt.textContent = (track.length ? `${track.title} (${track.length})` : track.title) + (track.untagged ? ' — untagged' : '');
    gbsSel.appendChild(opt);
  }
  const defaultTrack = playlistTracks.length && /^opening\b/i.test(tracks[0]?.title || '')
    ? tracks.findIndex(track => track.durationSeconds >= 20 && !/^opening\b/i.test(track.title || ''))
    : playlistTracks.length && tracks[0]?.durationSeconds > 0 && tracks[0].durationSeconds < 15
      ? tracks.findIndex(track => track.durationSeconds >= 20)
    : -1;
  gbsSel.selectedIndex = defaultTrack >= 0 ? defaultTrack : 0;
  gbsSel.disabled = tracks.length <= 1;
  currentSongListIdx = gbsSel.selectedIndex;
  const trackCount = tracks.length || header.songCount;
  setStatus(`GBS loaded: "${header.title}" by ${header.author} (${trackCount} track${trackCount === 1 ? '' : 's'}) — press ▶`);
  return header;
}

// Given an archive's extracted { filename: ArrayBuffer } map, figures out what kind of
// content it holds so a dropped ZIP/7z isn't assumed to always be a GSF library set —
// it might just as well contain a single .gbs, a bare GBA ROM, or a standalone .gsf.
function classifyArchiveContents(files) {
  const names = Object.keys(files);
  const find = (re) => names.find(n => re.test(n));
  return {
    gsflibKey: find(/\.gsflib$/i),
    gbsKey: find(/\.gbs$/i),
    gsfKey: find(/\.gsf$/i),
    romKey: find(/\.(gba|bin)$/i),
    m3uKeys: names.filter(n => /\.m3u$/i.test(n)),
    names,
  };
}

function stopAllPlayback() {
  player.stop();
  standardGsfEngine?.stop();
  standardGbsEngine?.stop();
  gbsPianoRoll.stop();
}

const fileLoads = window.PlayerTasks.createQueue(busy => {
  document.querySelectorAll('button, select, input:not(#filePicker)').forEach(control => {
    control.inert = busy;
  });
  document.getElementById('status').ariaBusy = String(busy);
});
let userSelectedFile = false;
function initWithBuffer(buf, source = {}) {
  return fileLoads.run(async () => {
    stopAllPlayback();
    setStatus(`Reading ${source.name || 'file'}…`);
    await loadBufferIntoUi(typeof buf === 'function' ? await buf() : buf, source);
  }).catch(err => setStatus('Error: ' + err.message));
}

// Imports and exports share the queue because both mutate emulator memory.
for (const type of ['click', 'change', 'keydown']) {
  document.addEventListener(type, e => {
    if (!fileLoads.busy || e.target.id === 'filePicker' || e.target.id === 'dropmsg') return;
    if (e.target.closest?.('button, select, input') || type === 'keydown') {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
}

async function loadBufferIntoUi(buf, source = {}) {
  try {
    // GBS files are a standalone Z80/DMG program, not an MP2K ROM — they have no song
    // table, voice group, or track data for the tracker pipeline below to parse, so handle
    // them as a fully separate playback mode via StandardGbsEngine instead.
    if (window.GbsTools?.isValid?.(buf)) {
      loadGbsIntoUi(buf);
      return;
    }
    const isZip = window.GsfTools?.isZip?.(buf) || false;
    const isSevenZip = window.GsfTools?.isSevenZip?.(buf) || false;
    const isArchive = isZip || isSevenZip;
    const isGsf = window.GsfTools?.isValid?.(buf) || false;

    // A dropped archive isn't necessarily a GSF library set — peek at its contents first
    // and route .gbs/bare-ROM/single-.gsf archives to the right loader instead of assuming
    // every ZIP/7z has a .gsflib in it.
    if (isArchive && window.GsfTools?.archiveFiles) {
      setStatus(isSevenZip ? 'Reading 7z…' : 'Reading ZIP…');
      const files = await window.GsfTools.archiveFiles(buf);
      source = { ...source, archiveFiles: files };
      const kinds = files ? classifyArchiveContents(files) : { names: [] };
      if (files && !kinds.gsflibKey) {
        if (kinds.gbsKey) {
          loadGbsIntoUi(files[kinds.gbsKey], gbsPlaylistTracks(files, kinds.gbsKey));
          return;
        }
        if (kinds.romKey) {
          standardGsfEngine?.reset();
          setStatus('Parsing ROM from archive…');
          const count = await player.loadROM(files[kinds.romKey], { kind: 'ROM', name: kinds.romKey });
          await finishNonGbsLoad(count);
          return;
        }
        if (kinds.gsfKey) {
          setStatus('GSF found in archive, decompressing…');
          const gsfBytes = files[kinds.gsfKey];
          const gsfTags = parseGsfTags(gsfBytes);
          const gsfProgram = await parseGsfProgramInfo(gsfBytes);
          const gsfRom = await parseGsfBuffer(gsfBytes);
          if (standardGsfEngine) await standardGsfEngine.loadBuffer(gsfBytes, { name: kinds.gsfKey });
          const count = await player.loadROM(gsfRom || gsfBytes, gsfRom
            ? { kind: 'GSF', name: kinds.gsfKey, gsfTags, ...(gsfProgram || {}) }
            : { kind: 'ROM', name: kinds.gsfKey });
          await finishNonGbsLoad(count);
          return;
        }
        throw new Error(`Archive has no recognized .gsflib/.gbs/.gba/.bin/.gsf file (found: ${kinds.names.join(', ') || 'nothing'})`);
      }
    }

    if (standardGsfEngine) {
      if (isArchive || isGsf) {
        await standardGsfEngine.loadBuffer(buf, source);
      } else {
        standardGsfEngine.reset();
      }
    }
    let count;
    if (isArchive) {
      setStatus(isSevenZip ? 'Reading 7z…' : 'Reading ZIP…');
      count = await loadGsfArchive(buf, source);
    } else {
      setStatus('Parsing ROM…');
      const gsfTags = parseGsfTags(buf);
      const gsfProgram = await parseGsfProgramInfo(buf);
      const gsfRom = await parseGsfBuffer(buf);
      if (gsfRom) { buf = gsfRom; setStatus('GSF decompressed, detecting engine…'); }
      count = await player.loadROM(buf, gsfRom
        ? { kind: 'GSF', name: source.name || 'Dropped GSF', gsfTags, ...(gsfProgram || {}) }
        : { kind: 'ROM', name: source.name || 'Dropped ROM' });      // No MP2K data in a plain ROM: let LLE run the cartridge's own sound code instead.
      if (!count && !gsfRom && standardGsfEngine) standardGsfEngine.loadRawRom(buf, source);
    }
    await finishNonGbsLoad(count);
  } catch (err) {
    setStatus('Error: ' + err.message);
    console.error(err);
  }
}

// Shared tail of the MP2K/GSF-ROM loading path: populates the table/voice-pool/song
// selectors from whatever player.loadROM() just parsed. Not used by the GBS path (see
// loadGbsIntoUi), which has no song table/voice group data to populate these from.
async function finishNonGbsLoad(count) {
  gbsPianoRoll.stop();
  standardGbsEngine?.reset(); // clear out any stale GBS LLE state so it can't be played by mistake
  const engineSel = document.getElementById('engineSelect');
  if (engineSel?.value === 'gbs-lle') engineSel.value = 'mp2k-hle';
  const tableRow = document.getElementById('tableRow');
  const tableSel = document.getElementById('tableSelect');
  tableSel.innerHTML = '';
  if (player.songTables.length > 1) {
    player.songTables.forEach((t, i) => {
      const avgTc = (t.avgTc).toFixed(1);
      const label = t.avgTc >= 3
        ? `ROM ${hex(t.addr, 6)} — ${t.songs.length} songs, avg ${avgTc} tracks (music)`
        : `ROM ${hex(t.addr, 6)} — ${t.songs.length} entries, avg ${avgTc} tracks (sfx?)`;
      const opt = new Option(label, i);
      opt.selected = t.addr === player.songTableAddr;
      tableSel.appendChild(opt);
    });
    tableRow.style.display = '';
  } else {
    tableRow.style.display = 'none';
  }

  populateVoicePoolSelect();
  populateSongList(player.songs);
  player._debugEvent({ type: 'load', trackIdx: -1, tick: 0, message: `loaded ${count} songs, ${player.voiceGroup.length} instruments` });

  // Some GSF sets run a custom (non-MP2K) sound driver, so MP2K HLE detection finds no
  // song table at all and there is nothing for it to play. Fall back to the GSF LLE
  // engine, which just executes the real GBA program, and list its minigsf entries by
  // name directly since there's no MP2K song table to map names from.
  if (count === 0 && standardGsfEngine?.canPlay()) {
    engineSel.value = 'gsf-lle';
    populateGsfEntrySongList();
    const playlist = standardGsfEngine.source?.playlist;
    setStatus(playlist
      ? `ulcplayer-gba ROM — ${playlist.count} tracks; GSF LLE runs the ROM's own decoder and selects tracks with its buttons. Press ▶`
      : standardGsfEngine.source?.kind === 'rom'
      ? 'No MP2K song table found — the GSF LLE engine will run this ROM\'s own sound code. Press ▶'
      : `No MP2K song table found — using GSF LLE engine (${standardGsfEngine.entries.length} tracks)`);
  } else if (count === 0) {
    setStatus('No MP2K song table found. Is this an MP2k GBA ROM or valid GSF?');
  } else {
    setStatus(`${count} songs loaded — select one and press ▶`);
  }
  document.getElementById('dropmsg').style.display = 'none';
  updateInfoText();
}

// Fills the song list directly from the GSF LLE engine's minigsf entries — used when a
// GSF set has no MP2K song table (see finishNonGbsLoad), so there's no MP2K song to name
// each entry after.
function populateGsfEntrySongList() {
  const sel = document.getElementById('songSelect');
  sel.innerHTML = '';
  const entries = standardGsfEngine?.entries || [];
  entries.forEach((entry, i) => {
    const opt = document.createElement('option');
    opt.value = i;
    const length = entry.seconds > 0 ? ` (${Math.floor(entry.seconds / 60)}:${String(Math.round(entry.seconds % 60)).padStart(2, '0')})` : '';
    opt.textContent = `${entry.name || entry.key || `Track ${i + 1}`}${length}`;
    sel.appendChild(opt);
  });
  sel.disabled = entries.length <= 1;
  sel.selectedIndex = 0;
  document.getElementById('btnPlay').disabled = false;
  currentSongListIdx = 0;
}

function populateVoicePoolSelect() {
  const sel = document.getElementById('voicePoolSelect');
  const addrs = player.allVoiceGroupAddrs();
  sel.innerHTML = addrs.map(a =>
    `<option value="${a}"${a === player.voiceGroupOff ? ' selected' : ''}>Voice pool ROM ${hex(a, 6)}</option>`
  ).join('');
  sel.style.display = addrs.length > 1 ? '' : 'none';
}

document.getElementById('voicePoolSelect').addEventListener('change', e => {
  const addr = Number(e.target.value);
  player.setVoiceGroup(addr);
  player.audioEng.loadSamples(player.rom, player.voiceGroup);
  updateSynthPanel();
  if (player.seq) {
    player.seq.voiceGroup = player.voiceGroup;
  }
});

document.getElementById('tableSelect').addEventListener('change', e => {
  const t = player.songTables[Number(e.target.value)];
  if (!t) return;
  player.stop();
  player._applySongTable(t);
  populateVoicePoolSelect();
  populateSongList(player.songs);
  updateInfoText();
  setStatus(`${player.songs.length} songs loaded — select one and press ▶`);
});

// Try auto-loading a local baserom when it exists beside the app.
const startupStatus = document.getElementById('status').textContent;
fetch('baserom.gba')
  .then(r => r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`)))
  .then(buf => { if (!userSelectedFile) return initWithBuffer(buf, { name: 'baserom.gba' }); })
  .catch(() => {
    if (!userSelectedFile && document.getElementById('status').textContent === startupStatus) setStatus('Drop a GBA ROM, GSF dump, minigsf, gsflib, ZIP, or 7z to begin');
  });

// Read files inside the queue so slow disk reads cannot reorder user selections.
function openFile(file) {
  if (!file) return;
  userSelectedFile = true;
  return initWithBuffer(() => file.arrayBuffer(), { name: file.name });
}
document.body.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
document.body.addEventListener('drop', e => {
  e.preventDefault();
  openFile(e.dataTransfer.files[0]);
});
const filePicker = document.getElementById('filePicker');
filePicker.addEventListener('change', e => {
  openFile(e.target.files[0]);
  filePicker.value = '';
});
document.getElementById('dropmsg').addEventListener('click', () => filePicker.click());
document.addEventListener('keydown', e => {
  const action = window.PlayerTasks.shortcut(e);
  if (!action) return;
  e.preventDefault();
  document.getElementById(action).click();
});
