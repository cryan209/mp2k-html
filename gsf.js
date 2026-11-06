// Standard GSF container, decoder, and archive utilities.

(function () {
  const GSF_MAGIC = [0x50, 0x53, 0x46, 0x22]; // "PSF", version 0x22
  const SEVEN_ZIP_MAGIC = [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c];
  const SEVEN_ZIP_MODULE_URL = 'https://cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.es6.js';
  const SEVEN_ZIP_WASM_URL = 'https://cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.wasm';
  const GBA_ROM_BASE = 0x08000000;
  const GBA_ROM_LIMIT = 32 * 1024 * 1024;
  const GBA_REGIONS = [
    { id: 'ewram', label: 'EWRAM', start: 0x02000000, size: 256 * 1024 },
    { id: 'iwram', label: 'IWRAM', start: 0x03000000, size: 32 * 1024 },
    { id: 'io', label: 'I/O', start: 0x04000000, size: 1024 },
    { id: 'palette', label: 'Palette RAM', start: 0x05000000, size: 1024 },
    { id: 'vram', label: 'VRAM', start: 0x06000000, size: 96 * 1024 },
    { id: 'oam', label: 'OAM', start: 0x07000000, size: 1024 },
    { id: 'rom', label: 'Game Pak ROM', start: GBA_ROM_BASE, size: GBA_ROM_LIMIT },
    { id: 'sram', label: 'SRAM', start: 0x0e000000, size: 64 * 1024 },
  ];

  function hex(v, width = 8) {
    return `0x${(v >>> 0).toString(16).padStart(width, '0')}`;
  }

  function gbaRegionFor(addr, size = 1) {
    const start = addr >>> 0;
    const end = (start + Math.max(0, size) - 1) >>> 0;
    return GBA_REGIONS.find(region => start >= region.start && end < region.start + region.size) || null;
  }

  function parseContainerHeader(buf) {
    if (!isValid(buf)) return null;
    const view = new DataView(buf);
    return {
      magic: 'PSF\\x22',
      version: 0x22,
      reservedSize: view.getUint32(4, true),
      compressedSize: view.getUint32(8, true),
      crc32: view.getUint32(12, true),
    };
  }

  function isValid(buf) {
    if (!buf || buf.byteLength < 16) return false;
    const u8 = new Uint8Array(buf, 0, 4);
    return GSF_MAGIC.every((v, i) => u8[i] === v);
  }

  function isZip(buf) {
    if (!buf || buf.byteLength < 4) return false;
    const u8 = new Uint8Array(buf, 0, 4);
    return u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04;
  }

  function isSevenZip(buf) {
    if (!buf || buf.byteLength < SEVEN_ZIP_MAGIC.length) return false;
    const u8 = new Uint8Array(buf, 0, SEVEN_ZIP_MAGIC.length);
    return SEVEN_ZIP_MAGIC.every((v, i) => u8[i] === v);
  }

  async function inflate(u8compressed, format = 'deflate') {
    const ds = new DecompressionStream(format);
    const writer = ds.writable.getWriter();
    const reader = ds.readable.getReader();
    writer.write(u8compressed);
    writer.close();
    const chunks = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
    let pos = 0;
    for (const chunk of chunks) {
      out.set(chunk, pos);
      pos += chunk.length;
    }
    return out;
  }

  function tags(buf) {
    if (!isValid(buf)) return {};
    const view = new DataView(buf);
    const reservedLen = view.getUint32(4, true);
    const compressedLen = view.getUint32(8, true);
    const tagOff = 16 + reservedLen + compressedLen;
    if (tagOff + 5 > buf.byteLength) return {};
    const u8 = new Uint8Array(buf);
    const marker = new TextDecoder('ascii').decode(u8.subarray(tagOff, tagOff + 5));
    if (marker !== '[TAG]') return {};
    const tagText = new TextDecoder().decode(u8.subarray(tagOff + 5));
    const out = {};
    for (const line of tagText.split(/\r?\n/)) {
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim().toLowerCase();
      const value = line.slice(eq + 1).trim();
      if (key && value) out[key] = value;
    }
    return out;
  }

  function tagSummary(gsfTags) {
    if (!gsfTags || !Object.keys(gsfTags).length) return '';
    const parts = [];
    if (gsfTags.game) parts.push(`game ${gsfTags.game}`);
    if (gsfTags.title) parts.push(`title ${gsfTags.title}`);
    if (gsfTags.artist) parts.push(`artist ${gsfTags.artist}`);
    if (gsfTags.copyright) parts.push(gsfTags.copyright);
    return parts.join(' | ');
  }

  async function decompress(buf) {
    const view = new DataView(buf);
    const reservedLen = view.getUint32(4, true);
    const compressedLen = view.getUint32(8, true);
    const compressed = new Uint8Array(buf, 16 + reservedLen, compressedLen);
    return inflate(compressed, 'deflate');
  }

  function decodeProgramBytes(executable, source = {}) {
    const u8 = executable instanceof Uint8Array ? executable : new Uint8Array(executable);
    const warnings = [];
    if (u8.byteLength < 12) throw new Error('GSF executable payload is shorter than 12 bytes');
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const entryAddr = dv.getUint32(0, true);
    let loadAddr = dv.getUint32(4, true);
    const dataSize = dv.getUint32(8, true);
    if (dataSize > u8.byteLength - 12) {
      warnings.push(`declared ${dataSize} bytes but only ${u8.byteLength - 12} payload bytes are present`);
    }
    const clippedSize = Math.min(dataSize, Math.max(0, u8.byteLength - 12));
    let region = gbaRegionFor(loadAddr, clippedSize);
    // Some minigsf patches (seen on non-MP2K drivers, e.g. a 1-byte "song index" trigger)
    // encode a bare ROM-file-relative offset instead of a full 0x08000000-based GBA
    // address. No real region starts below EWRAM at 0x02000000, so it's unambiguous to
    // reinterpret an otherwise-unplaceable low address as a ROM offset before giving up.
    if (!region && loadAddr < GBA_ROM_LIMIT) {
      const romAddr = (GBA_ROM_BASE + loadAddr) >>> 0;
      const romRegion = gbaRegionFor(romAddr, clippedSize);
      if (romRegion) { loadAddr = romAddr; region = romRegion; }
    }
    if (!region) warnings.push(`load address ${hex(loadAddr)} +${clippedSize} is outside a single known GBA memory region`);
    return {
      kind: source.kind || 'gsf-program',
      name: source.name || '',
      entryAddr,
      loadAddr,
      dataSize,
      clippedSize,
      endAddr: (loadAddr + clippedSize) >>> 0,
      region,
      data: u8.slice(12, 12 + clippedSize),
      executableSize: u8.byteLength,
      warnings,
    };
  }

  async function decodeProgram(buf, source = {}) {
    if (!isValid(buf)) return null;
    const container = parseContainerHeader(buf);
    const executable = await decompress(buf);
    const program = decodeProgramBytes(executable, source);
    return {
      container,
      executable,
      program,
      tags: tags(buf),
    };
  }

  async function programInfo(buf) {
    if (!isValid(buf)) return null;
    const decoded = await decodeProgram(buf);
    const program = decoded.program;
    return {
      entryAddr: program.entryAddr,
      loadAddr: program.loadAddr,
      dataSize: program.dataSize,
      decodedSize: program.clippedSize,
      region: program.region?.id || 'unknown',
      reservedSize: decoded.container.reservedSize,
      compressedSize: decoded.container.compressedSize,
    };
  }

  async function romImage(buf) {
    if (!isValid(buf)) return null;
    const decoded = await decodeProgram(buf);
    const { loadAddr, clippedSize, region, data } = decoded.program;
    const romOffset = loadAddr - GBA_ROM_BASE;
    if (region?.id !== 'rom' || romOffset < 0 || romOffset > GBA_ROM_LIMIT) {
      throw new Error(`GSF load address out of range: 0x${loadAddr.toString(16)}`);
    }
    const rom = new ArrayBuffer(romOffset + clippedSize);
    new Uint8Array(rom).set(data, romOffset);
    return rom;
  }

  async function miniPatch(buf) {
    if (!isValid(buf)) return null;
    const decoded = await decodeProgram(buf, { kind: 'minigsf' });
    const program = decoded.program;
    return {
      entryAddr: program.entryAddr,
      loadAddr: program.loadAddr,
      size: program.clippedSize,
      region: program.region?.id || 'unknown',
      data: program.data,
      warnings: program.warnings,
    };
  }

  async function zipFiles(buf) {
    const u8 = new Uint8Array(buf);
    const dv = new DataView(buf);
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65558); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) return null;

    const cdCount = dv.getUint16(eocd + 10, true);
    const cdOffset = dv.getUint32(eocd + 16, true);
    const entries = [];
    let pos = cdOffset;
    for (let i = 0; i < cdCount; i++) {
      if (pos + 46 > buf.byteLength || dv.getUint32(pos, true) !== 0x02014b50) throw new Error('Invalid ZIP directory');
      const method = dv.getUint16(pos + 10, true);
      const csize = dv.getUint32(pos + 20, true);
      const usize = dv.getUint32(pos + 24, true);
      const fnLen = dv.getUint16(pos + 28, true);
      const extraLen = dv.getUint16(pos + 30, true);
      const commentLen = dv.getUint16(pos + 32, true);
      const localOff = dv.getUint32(pos + 42, true);
      if (dv.getUint16(pos + 8, true) & 1) throw new Error('Encrypted ZIP files are not supported');
      if (pos + 46 + fnLen + extraLen + commentLen > buf.byteLength) throw new Error('Truncated ZIP directory');
      const name = new TextDecoder().decode(u8.subarray(pos + 46, pos + 46 + fnLen));
      pos += 46 + fnLen + extraLen + commentLen;
      if (!name.endsWith('/')) entries.push({ name, method, csize, usize, localOff });
    }

    const files = Object.create(null);
    for (const entry of entries) {
      if (entry.localOff + 30 > buf.byteLength || dv.getUint32(entry.localOff, true) !== 0x04034b50) throw new Error('Invalid ZIP local header');
      const lhFnLen = dv.getUint16(entry.localOff + 26, true);
      const lhExtraLen = dv.getUint16(entry.localOff + 28, true);
      const dataOff = entry.localOff + 30 + lhFnLen + lhExtraLen;
      if (dataOff + entry.csize > buf.byteLength) throw new Error('Truncated ZIP entry');
      let data;
      if (entry.method === 0) {
        if (entry.csize !== entry.usize) throw new Error(`Invalid stored ZIP entry size: ${entry.name}`);
        data = u8.slice(dataOff, dataOff + entry.usize);
      } else if (entry.method === 8) {
        data = await inflate(u8.subarray(dataOff, dataOff + entry.csize), 'deflate-raw');
      } else {
        throw new Error(`Unsupported ZIP compression method: ${entry.method}`);
      }
      if (data.byteLength !== entry.usize) throw new Error(`Invalid ZIP entry size: ${entry.name}`);
      if (Object.hasOwn(files, entry.name)) throw new Error(`Duplicate archive path: ${entry.name}`);
      files[entry.name] = data.buffer;
    }
    return files;
  }

  async function loadSevenZipModule() {
    const output = [];
    const errors = [];
    const mod = await import(SEVEN_ZIP_MODULE_URL);
    const sevenZip = await mod.default({
      locateFile: name => name === '7zz.wasm' ? SEVEN_ZIP_WASM_URL : name,
      print: str => output.push(str),
      printErr: str => errors.push(str),
    });
    sevenZip.output = output;
    sevenZip.errors = errors;
    return sevenZip;
  }

  function readSevenZipTree(FS, dir = '/out', prefix = '') {
    const files = Object.create(null);
    for (const name of FS.readdir(dir)) {
      if (name === '.' || name === '..') continue;
      const fullPath = `${dir}/${name}`;
      const relPath = prefix ? `${prefix}/${name}` : name;
      const stat = FS.stat(fullPath);
      if (FS.isDir(stat.mode)) {
        Object.assign(files, readSevenZipTree(FS, fullPath, relPath));
      } else if (FS.isFile(stat.mode)) {
        const data = FS.readFile(fullPath, { encoding: 'binary' });
        files[relPath] = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      }
    }
    return files;
  }

  async function sevenZipFiles(buf) {
    if (!isSevenZip(buf)) return null;
    const sevenZip = await loadSevenZipModule();
    const FS = sevenZip.FS;
    try { FS.mkdir('/out'); } catch (_) {}
    FS.writeFile('/input.7z', new Uint8Array(buf));
    let result = 0;
    try {
      result = sevenZip.callMain(['x', '/input.7z', '-o/out', '-y', '-bso0', '-bsp0']);
    } catch (err) {
      if (err?.name === 'ExitStatus' && err.status === 0) {
        result = 0;
      } else {
        const detail = sevenZip.errors?.join('\n') || err?.message || String(err);
        throw new Error(`7z extraction failed: ${detail}`);
      }
    }
    if (typeof result === 'number' && result !== 0) throw new Error(`7z extraction failed with exit code ${result}`);
    const files = readSevenZipTree(FS);
    if (!Object.keys(files).length) throw new Error('7z archive did not contain any supported files');
    return files;
  }

  // A single memory image cannot combine independent library sets safely.
  function archiveLibrary(files) {
    const libraries = Object.keys(files).filter(k => /\.gsflib$/i.test(k));
    if (libraries.length !== 1) throw new Error(libraries.length
      ? 'Archive contains multiple GSF libraries. Open one library set at a time.'
      : 'No .gsflib found in archive');
    const library = libraries[0];
    for (const key of Object.keys(files).filter(k => /\.minigsf$/i.test(k))) {
      const dependencies = Object.entries(tags(files[key])).filter(([tag]) => /^_lib\d*$/.test(tag));
      for (const [, dependency] of dependencies) {
        const parts = (key.slice(0, key.lastIndexOf('/') + 1) + dependency.replace(/\\/g, '/')).split('/');
        const resolved = [];
        for (const part of parts) {
          if (part === '..') resolved.pop();
          else if (part && part !== '.') resolved.push(part);
        }
        if (resolved.join('/').toLowerCase() !== library.toLowerCase()) {
          throw new Error(`Unsupported or missing GSF library dependency: ${key} → ${dependency}`);
        }
      }
    }
    return library;
  }

  async function archiveFiles(buf) {
    if (isZip(buf)) return zipFiles(buf);
    if (isSevenZip(buf)) return sevenZipFiles(buf);
    return null;
  }

  window.GsfTools = {
    GBA_ROM_BASE,
    GBA_ROM_LIMIT,
    GBA_REGIONS,
    hex,
    gbaRegionFor,
    isValid,
    isZip,
    isSevenZip,
    inflate,
    tags,
    tagSummary,
    decompress,
    decodeProgram,
    decodeProgramBytes,
    programInfo,
    romImage,
    miniPatch,
    zipFiles,
    sevenZipFiles,
    archiveFiles,
    archiveLibrary,
  };
})();
