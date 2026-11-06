// Read-only driver adapters. MP2K layout checked against GS1 assembly and pret/pokeemerald.
(function () {
  const MAGIC = 0x68736d53;
  const bankCaches = new WeakMap(), mixerCaches=new WeakMap();
  // GS2's live Thumb mixer computes coefficients in r10/r11 instead of storing +0a/+0b.
  const CAMELOT_GAIN=[0x65,0x72,0xe8,0x08,0x2d,0x18,0xa0,0x78,0x68,0x43,0x40,0x0a,0x82,0x46,0xe0,0x78,0x68,0x43,0x40,0x0a,0x83,0x46];
  function mixerModel(bus) {
    const previous=mixerCaches.get(bus),bytes=bus.iwram;
    const matches=offset=>CAMELOT_GAIN.every((value,i)=>bytes[offset+i]===value);
    if(previous?.offset!=null&&matches(previous.offset))return {id:'camelot-enhanced-v1',codeAddress:0x03000000+previous.offset};
    if(previous&&bus.cycles-previous.cycles<16777216/4)return {id:'stock-mp2k-v1'};
    for(let offset=0;offset<=bytes.length-CAMELOT_GAIN.length;offset+=2) {
      if(bytes[offset]===CAMELOT_GAIN[0]&&matches(offset)){mixerCaches.set(bus,{offset,cycles:bus.cycles});return {id:'camelot-enhanced-v1',codeAddress:0x03000000+offset};}
    }
    mixerCaches.set(bus,{offset:null,cycles:bus.cycles});return {id:'stock-mp2k-v1'};
  }
  const NOTE_ON_PROLOGUE = [0xf0,0xb5,0x44,0x46,0x4d,0x46,0x56,0x46,0x5f,0x46,0xf0,0xb4];
  function readMp2k(bus,context={}) {
    if (!bus) return { supported: false, reason: 'Load a GSF first.' };
    // Read backing arrays, never bus.read*: inspection must not clock MMIO or alter open bus.
    const maps = [[0x02000000,bus.ewram],[0x03000000,bus.iwram],[0x08000000,bus.memory?.rom]];
    function region(address, size, ramOnly = false) {
      if (!Number.isInteger(address) || address < 0 || size < 0) return false;
      return maps.some(([base,bytes],i) => (!ramOnly||i<2) && bytes && address>=base && address-base+size<=bytes.length);
    }
    function u8(address) {
      for (const [base,bytes] of maps) {
        const offset=address-base;
        if(bytes && offset>=0 && offset<bytes.length) return bytes[offset];
      }
      return null;
    }
    const u32 = address => region(address,4) ? (u8(address)|u8(address+1)<<8|u8(address+2)<<16|u8(address+3)<<24)>>>0 : null;
    const signed = value => value > 127 ? value - 256 : value;
    const validMagic = value => value === MAGIC || value === MAGIC + 1;
    const base = u32(0x03007ff0);
    if (!base || base % 4 || !region(base, 0x50, true) || !validMagic(u32(base))) {
      return { supported: false, reason: 'No initialized MP2K SoundInfo at the driver state pointer.' };
    }
    const noteOn = u32(base + 0x38);
    if (!noteOn || !NOTE_ON_PROLOGUE.every((byte, i) => u8((noteOn & ~1) + i) === byte)) {
      return { supported: false, reason: 'Driver signature differs from the supported MP2K/Sappy voice layout.', address: base };
    }
    const capacity = u8(base + 6);
    if (capacity > 12 || !region(base + 0x50, capacity * 0x40, true)) {
      return { supported: false, reason: 'Driver voice pool is outside the verified layout.', address: base };
    }
    const mixer=mixerModel(bus);
    let bankCache = bankCaches.get(bus);
    if (!bankCache) { bankCache = new Map(); bankCaches.set(bus,bankCache); }
    const warnings = [], groups = [], trackOwners = new Map();
    let groupAddress = u32(base + 0x24);
    const seen = new Set();
    while (groupAddress) {
      if (seen.has(groupAddress) || seen.size >= 16) { warnings.push('Song-player chain is cyclic or exceeds 16 groups.'); break; }
      seen.add(groupAddress);
      if (groupAddress % 4 || !region(groupAddress, 0x40, true) || !validMagic(u32(groupAddress + 0x34))) {
        warnings.push('Song-player chain contains an invalid group pointer.'); break;
      }
      const trackCount = u8(groupAddress + 8), trackPool = u32(groupAddress + 0x2c);
      if (trackCount > 16 || !trackPool || trackPool % 4 || !region(trackPool, trackCount * 0x50, true)) {
        warnings.push('Song-player track pool is invalid.'); break;
      }
      const bank = u32(groupAddress + 0x30);
      const tracks = [];
      for (let index = 0; index < trackCount; index++) {
        const address = trackPool + index * 0x50;
        let programCandidates = [];
        if (bank >= 0x08000000 && region(bank,256*12)) {
          // Banks in ROM are immutable; cache by bank and copied inline definition.
          const key=bank+':'+[0,4,8].map(offset=>u32(address+0x24+offset)).join(':');
          programCandidates=bankCache.get(key);
          if (!programCandidates) {
            programCandidates=[];
            for (let instrument=0; instrument<256; instrument++) {
              let matches=true;
              for(let byte=0;byte<12&&matches;byte++) matches=u8(bank+instrument*12+byte)===u8(address+0x24+byte);
              if(matches)programCandidates.push(instrument);
            }
            if(bankCache.size>=512)bankCache.clear();
            bankCache.set(key,programCandidates);
          }
        }
        const track = {
          index, address, groupAddress, status: u8(address), active: !!(u8(address) & 0x80),
          wait: u8(address+1), note: u8(address+5), velocity: u8(address+6),
          volume: u8(address+0x12), pan: signed(u8(address+0x14)),
          bend: signed(u8(address+0x0e)), bendRange: u8(address+0x0f),
          modulation: signed(u8(address+0x16)), modulationMode: u8(address+0x18),
          // MusicPlayerTrack fields per pret/pokeemerald m4a: keyM/pitM are the pitch offset
          // the driver applies this frame (bend, tune and LFO combined), in 1/256 semitones.
          gateTime: u8(address+4), patternLevel: u8(address+2), keyShift: signed(u8(address+0x0a)),
          tune: signed(u8(address+0x0c)), pitchOffset: signed(u8(address+8))*256+u8(address+9),
          outputVolume: [u8(address+0x11), u8(address+0x10)],
          lfo: { depth: u8(address+0x17), speed: u8(address+0x19), phase: u8(address+0x1a),
            delay: u8(address+0x1b), delayRemaining: u8(address+0x1c),
            target: ['pitch','volume','pan'][u8(address+0x18)] || 'unknown' },
          priority: u8(address+0x1d), echo: { volume: u8(address+0x1e), length: u8(address+0x1f) },
          sequence: u32(address+0x40), voiceHead: u32(address+0x20),
          instrumentBank: bank, programCandidates: [...programCandidates], voiceIds: [],
        };
        tracks.push(track); trackOwners.set(address, track);
      }
      const tempoAt = groupAddress + 0x20, u16 = address => u8(address) | u8(address+1)<<8;
      const playerStatus = u32(groupAddress+4) >>> 0;
      // tempoI = tempoD*tempoU/256 is the effective BPM; the driver ticks 24 per beat.
      groups.push({ address: groupAddress, songHeader: u32(groupAddress), updating: u32(groupAddress+0x34) !== MAGIC,
        trackCapacity: trackCount, instrumentBank: bank, tempoIncrement: u16(tempoAt), tracks,
        status: playerStatus, playing: !!u32(groupAddress) && !(playerStatus & 0x80000000) && !!(playerStatus & 0xffff),
        activeTrackMask: playerStatus & 0xffff, clock: u32(groupAddress+0x0c), bpm: u16(tempoAt),
        tempo: { base: u16(groupAddress+0x1c), scale: u16(groupAddress+0x1e) },
        fade: { interval: u16(groupAddress+0x24), counter: u16(groupAddress+0x26), volume: u16(groupAddress+0x28) } });
      groupAddress = u32(groupAddress + 0x3c);
    }
    // MidiKeyToFreq: sampleRate * 2^((key + offset/256 - 60)/12), linearly interpolated within a
    // semitone (<= 0.5 cent). A mismatch between this and the stored frequency means the CPU's
    // pitch math went wrong (an inverted UMULL sign once cost a semitone here).
    function pitchCheck(address, type, sampleHeader, owner) {
      const actual = u32(address+0x20), key = u8(address+8);
      if (!actual || !sampleHeader || !region(sampleHeader, 8)) return null;
      const sampleRate = u32(sampleHeader+4) / 1024;
      if (!sampleRate) return null;
      // Fixed-rate voices (type bit 3) play at the sample's own rate; drivers disagree on what
      // they store in the frequency field (Emerald keeps a key-scaled value, GS1 the raw rate),
      // and the mixer ignores it, so there is nothing to check.
      if (type & 8) return { expected: null, actual, errorCents: 0, offsetCents: 0, fixed: true };
      const offset = owner ? owner.pitchOffset : 0;
      const expected = sampleRate * 2 ** ((key + offset/256 - 60) / 12);
      const nominal = sampleRate * 2 ** ((key - 60) / 12);
      return { expected, actual, errorCents: 1200 * Math.log2(actual / expected),
        offsetCents: 1200 * Math.log2(actual / nominal), fixed: false };
    }
    function readVoice(address, slot, pool) {
      const status = u8(address), type = u8(address+1), active = !!(status & 0xc7);
      const ownerAddress = u32(address+0x2c), owner = active ? trackOwners.get(ownerAddress) : null;
      const envelope = u8(address+9), sampleHeader = u32(address+0x24);
      const isPcm = pool === 'pcm';
      const envelopeMax=isPcm?255:15;
      const baseVolume=[u8(address+2),u8(address+3)];
      const effective=isPcm?(mixer.id==='camelot-enhanced-v1'?baseVolume.map(value=>(value*(envelope+(envelope>>>3)))>>>9):[u8(address+0x0a),u8(address+0x0b)]):baseVolume.map(value=>Math.round(value*Math.min(15,envelope)/15));
      let sample = null;
      if (isPcm && sampleHeader && region(sampleHeader, 16)) {
        const cursor = u32(address+0x28), dataAddress = sampleHeader+16;
        const loopStart = u32(sampleHeader+8), length = u32(sampleHeader+12);
        sample = { header: sampleHeader, dataAddress, cursor, length, loopStart,
          encoding: (type&0x20)||(u8(sampleHeader)&1)?'encoded':'signed8',
          looped: !!(u8(sampleHeader+3)&0xc0),
          position: !((type&0x20)||(u8(sampleHeader)&1))&&cursor>=dataAddress?cursor-dataAddress:null,
          fractionalPosition: u32(address+0x1c), remaining: u32(address+0x18) };
        // A ROM window for inspection, not a reconstructed isolated voice stream.
        if (sample.encoding==='signed8' && active && length>0 && cursor>=dataAddress && cursor<dataAddress+length && region(cursor,1)) {
          const previewLength=Math.min(64,dataAddress+length-cursor);
          if(region(cursor,previewLength)) {
            sample.previewAddress=cursor;
            sample.preview=Array.from({length:previewLength},(_,i)=>signed(u8(cursor+i))/128);
          }
        }
      }
      const state = !active ? 'inactive' : status & 0x80 ? 'starting' : status & 4 ? 'echo' : status & 0x40 ? 'release'
        : ['hold', 'sustain', 'decay', 'attack'][status & 3];
      const instrumentCandidates = [], resolvedInstrumentCandidates=[];
      if (isPcm && owner?.instrumentBank && region(owner.instrumentBank,256*12)) {
        for (let instrument=0;instrument<256;instrument++) {
          const parent=owner.instrumentBank+instrument*12;
          let entry=parent,via='direct',keyIndex=null;
          const parentType=u8(parent),originalKey=u8(address+0x11);
          if(parentType&0xc0) {
            if(parentType&0x40) {
              const keyTable=u32(parent+8);
              if(!keyTable||!region(keyTable+originalKey,1))continue;
              keyIndex=u8(keyTable+originalKey);via='key-split';
            } else {keyIndex=originalKey;via='drum';}
            const table=u32(parent+4);
            if(!table||!region(table+keyIndex*12,12))continue;
            entry=table+keyIndex*12;
            if(u8(entry)&0xc0)continue;
          }
          if(u8(entry)===type&&u32(entry+4)===sampleHeader&&u32(entry+8)===u32(address+4)) {
            instrumentCandidates.push(instrument);
            resolvedInstrumentCandidates.push({program:instrument,entryAddress:entry,via,keyIndex});
          }
        }
      }
      const voice = { id: `${pool}-${slot}`, pool, slot, address, active, status, state, type,
        note: u8(address+0x11), key: u8(address+8), velocity: u8(address+0x12), priority: u8(address+0x13),
        gate: u8(address+0x10), envelope, envelopeMax, gainKind:isPcm?(mixer.id==='camelot-enhanced-v1'?'derived-Camelot-coefficient':'driver-coefficient'):'derived-PSG-coefficient', adsr: { attack:u8(address+4), decay:u8(address+5), sustain:u8(address+6), release:u8(address+7) },
        baseVolume,storedGainBytes:[u8(address+0xa),u8(address+0xb)],effectiveVolume:effective,
        // These are driver gain coefficients, not audio RMS meters.
        gain: effective.map(value => value / 255), frequency: u32(address+0x20),
        frequencyUnits: isPcm ? 'Hz' : 'hardware pitch value',
        phaseStep: isPcm ? ((type&8) ? 1 : (Math.imul(u32(address+0x20), u32(base+0x18))>>>0)/0x800000) : null,
        pitch: isPcm ? pitchCheck(address, type, sampleHeader, owner) : null,
        sample, ownerAddress, groupAddress: owner?.groupAddress ?? null, trackIndex: owner?.index ?? null,
        previous: u32(address+0x30), next: u32(address+0x34),
        instrumentCandidates, resolvedInstrumentCandidates, trackProgramCandidates: owner?.programCandidates || [],
      };
      if (owner) owner.voiceIds.push(voice.id);
      else if (active && ownerAddress) warnings.push(`Active ${voice.id} has an unrecognized owner track.`);
      return voice;
    }
    const voices = Array.from({ length: capacity }, (_, slot) => readVoice(base+0x50+slot*0x40, slot, 'pcm'));
    const psgBase = u32(base+0x1c);
    if (psgBase && psgBase % 4 === 0 && region(psgBase, 4*0x40, true)) {
      for (let slot=0; slot<4; slot++) voices.push(readVoice(psgBase+slot*0x40, slot, 'psg'));
    }
    function gameHint() {
      const code=String.fromCharCode(...Array.from({length:4},(_,i)=>u8(0x080000ac+i)||0));
      const labels={AGS:'Golden Sun',AGF:'Golden Sun: The Lost Age',BPE:'Pokémon Emerald',AXV:'Pokémon Ruby',AXP:'Pokémon Sapphire',BPR:'Pokémon FireRed',BPG:'Pokémon LeafGreen'};
      return labels[code.slice(0,3)]||context.source?.tags?.game||null;
    }
    return { schemaVersion:1, supported:true, driver:mixer.id==='camelot-enhanced-v1'?'MP2K / Sappy + Camelot mixer':'MP2K / Sappy (SoundInfo v1)', address:base, updating:u32(base)!==MAGIC,
      mixer,gameHint:gameHint(), cycles:bus.cycles, capacity, masterVolume:u8(base+7), reverb:u8(base+5),
      samplesPerFrame:u32(base+0x10), sampleRate:u32(base+0x14), frequencyScale:u32(base+0x18),
      activePcm:voices.filter(voice=>voice.pool==='pcm'&&voice.active).length,
      activePsg:voices.filter(voice=>voice.pool==='psg'&&voice.active).length,
      groups, voices, warnings:[...new Set(warnings)] };
  }
  const adapters=[];
  function registerAdapter(adapter) {
    if(!adapter||typeof adapter.id!=='string'||!adapter.id||typeof adapter.label!=='string'||typeof adapter.read!=='function')throw Error('A driver adapter needs id, label and read(bus).');
    if(adapters.some(item=>item.id===adapter.id))throw Error(`Driver adapter already registered: ${adapter.id}`);
    adapters.unshift(Object.freeze({...adapter,capabilities:Object.freeze([...(adapter.capabilities||[])])}));
  }
  function snapshot(bus,context={}) {
    let failure={supported:false,reason:'No supported driver adapter matched.'};
    for(const adapter of adapters) {
      let result;
      try{result=adapter.read(bus,context);}catch(error){failure={supported:false,reason:`${adapter.label}: ${error.message}`};continue;}
      if(!result?.supported){if(result?.reason)failure=result;continue;}
      if(!Array.isArray(result.voices)||!Array.isArray(result.groups))return {supported:false,reason:`${adapter.label} returned an invalid driver snapshot.`};
      return {schemaVersion:1,...result,driver:result.driver||adapter.label,adapterId:adapter.id,capabilities:[...adapter.capabilities]};
    }
    return failure;
  }
  function createTrace(bus,result,options) {
    const adapter=adapters.find(item=>item.id===result.adapterId);
    if(!adapter?.createTrace)throw Error('Event recording is unavailable for this driver adapter.');
    return adapter.createTrace(bus,result,options);
  }
  function listAdapters(){return adapters.map(({id,label,capabilities})=>({id,label,capabilities:[...capabilities]}));}
  registerAdapter({id:'mp2k-soundinfo-v1',label:'MP2K / Sappy: Nintendo, Pokémon and compatible Camelot variants',
    capabilities:['voices','tracks','instrument-matching','events','sample-preview'],read:readMp2k,
    createTrace:(bus,result,options)=>window.GsfTrace.create(bus,result,options)});
  window.GsfDriver={snapshot,registerAdapter,listAdapters,createTrace,getMixerModel:mixerModel};
})();
