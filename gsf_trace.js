// Opt-in status-write recorder: captures short notes between UI snapshots.
(function () {
  const CLOCK=16777216;
  let nextId=1;
  function create(bus,snapshot,options={}) {
    if(!snapshot?.supported)throw Error('A verified driver layout is required before recording.');
    const capacity=Number.isFinite(options.capacity)?Math.max(64,Math.min(8192,Math.floor(options.capacity))):4096;
    const ring=new Array(capacity),slots=new Map(),levels=new Map(),ranges=[];
    let count=0,head=0,total=0,active=true,endCycles=null,reason=null;
    let lastModelCheck=bus.cycles;
    const startCycles=bus.cycles,id=nextId++,totals=Object.create(null);
    const pointer=()=> (bus.iwram[0x7ff0]|bus.iwram[0x7ff1]<<8|bus.iwram[0x7ff2]<<16|bus.iwram[0x7ff3]<<24)>>>0;
    function bytesAt(address) {
      if(address>=0x02000000&&address<0x02040000)return [bus.ewram,address-0x02000000];
      return [bus.iwram,address-0x03000000];
    }
    function describe(slot) {
      const [bytes,offset]=bytesAt(slot.address);
      const word=at=>(bytes[offset+at]|bytes[offset+at+1]<<8|bytes[offset+at+2]<<16|bytes[offset+at+3]<<24)>>>0;
      const psg=slot.pool==='psg',camelot=!psg&&snapshot.mixer?.id==='camelot-enhanced-v1',envelopeRaw=bytes[offset+9],envelope=psg?Math.min(15,envelopeRaw)*17:envelopeRaw;
      return {voiceId:slot.id,pool:slot.pool,slot:slot.slot,address:slot.address,status:bytes[offset],
        note:bytes[offset+0x11],velocity:bytes[offset+0x12],envelope,envelopeRaw,envelopeMax:255,envelopeRawMax:psg?15:255,gainKind:psg?'derived-PSG-coefficient':camelot?'derived-Camelot-coefficient':'driver-coefficient',
        gainA:psg?Math.round(bytes[offset+2]*Math.min(15,envelopeRaw)/15):camelot?(bytes[offset+2]*(envelopeRaw+(envelopeRaw>>>3)))>>>9:bytes[offset+0xa],gainB:psg?Math.round(bytes[offset+3]*Math.min(15,envelopeRaw)/15):camelot?(bytes[offset+3]*(envelopeRaw+(envelopeRaw>>>3)))>>>9:bytes[offset+0xb],frequency:word(0x20),
        sampleHeader:slot.pool==='pcm'?word(0x24):null,ownerAddress:word(0x2c)};
    }
    function push(type,voice,extra={}) {
      const event={sequence:total++,type,cycles:bus.cycles,seconds:(bus.cycles-startCycles)/CLOCK,...voice,...extra};
      ring[(head+count)%capacity]=event;
      if(count<capacity)count++;else head=(head+1)%capacity;
      totals[type]=(totals[type]||0)+1;
    }
    for(const voice of snapshot.voices) {
      const slot={id:voice.id,address:voice.address,pool:voice.pool,slot:voice.slot,status:voice.status,lastCurve:-Infinity};
      slots.set(voice.address,slot);levels.set(voice.address+(voice.pool==='pcm'&&snapshot.mixer?.id!=='camelot-enhanced-v1'?0xb:9),slot);if(voice.pool==='psg'||snapshot.mixer?.id==='camelot-enhanced-v1')levels.set(voice.address+3,slot);slot.current=describe(slot);
      if(voice.active)push('voice-present',slot.current);
    }
    for(const pool of ['pcm','psg']) {
      const poolSlots=snapshot.voices.filter(voice=>voice.pool===pool);
      if(poolSlots.length)ranges.push([poolSlots[0].address,poolSlots[poolSlots.length-1].address+0x40]);
    }
    ranges.push([snapshot.address,snapshot.address+0x50],[0x03007ff0,0x03007ff4]);
    function stop(why='user') { if(active){active=false;endCycles=bus.cycles;reason=why;} }
    return {
      get active(){return active;},
      contains(address){for(let i=0;i<ranges.length;i++)if(address>=ranges[i][0]&&address<ranges[i][1])return true;return false;},
      stop,
      write(address,value) {
        if(!active)return;
        if(address>=0x03007ff0&&address<0x03007ff4) {
          if(pointer()!==snapshot.address)stop('driver-reinitialized');return;
        }
        if(address===snapshot.address&&value!==0x53&&value!==0x54){stop('driver-reset');return;}
        if(address===snapshot.address+6&&value!==snapshot.capacity){stop('voice-pool-changed');return;}
        let slot=slots.get(address),field='status';
        if(!slot){slot=levels.get(address);field='gain';}
        if(!slot)return;
        if(pointer()!==snapshot.address){stop('driver-reinitialized');return;}
        if(snapshot.mixer&&bus.cycles-lastModelCheck>=CLOCK/4) {
          lastModelCheck=bus.cycles;
          if(window.GsfDriver.getMixerModel(bus).id!==snapshot.mixer.id){stop('mixer-model-changed');return;}
        }
        const previous=slot.status;
        if(field==='gain') {
          if(!(previous&0xc7)||bus.cycles-slot.lastCurve<CLOCK/15)return;
          slot.lastCurve=bus.cycles;push('level',describe(slot));return;
        }
        slot.status=value;
        if(value&0x80) {
          const current=describe(slot),wasActive=!!(previous&0xc7);
          if(wasActive) {
            const same=slot.current.note===current.note&&slot.current.sampleHeader===current.sampleHeader&&slot.current.ownerAddress===current.ownerAddress;
            push(same?'retrigger':'slot-reused',slot.current,{newNote:current.note});
          }
          slot.current=current;slot.lastCurve=-Infinity;push('note-on',current);
        } else if((previous&0xc7)&&!(value&0xc7)) {
          push('note-off',slot.current,{status:value});
        } else if(!(previous&0x40)&&(value&0x40)&&(value&0xc7)) {
          push('release',describe(slot));
        } else if((previous&0xc7)&&(value&0xc7)&&((previous^value)&7)) {
          push('phase',describe(slot));
        }
      },
      read(limit=capacity) {
        const take=Number.isFinite(limit)?Math.min(count,Math.max(0,Math.floor(limit))):count,events=[];
        for(let i=count-take;i<count;i++)events.push({...ring[(head+i)%capacity]});
        return {schemaVersion:1,id,active,reason,adapterId:snapshot.adapterId||null,mixerModel:snapshot.mixer?.id||null,driverAddress:snapshot.address,startedCycles:startCycles,
          endedCycles:endCycles,durationSeconds:((endCycles??bus.cycles)-startCycles)/CLOCK,
          capacity,totalEvents:total,droppedEvents:Math.max(0,total-capacity),totals:{...totals},events};
      },
    };
  }
  window.GsfTrace={create};
})();
