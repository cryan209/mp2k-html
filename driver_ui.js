// Read-only driver view. Freezing the inspector never pauses emulation.
(function () {
  const byId = id => document.getElementById(id);
  const voiceRows = new Map();
  const state = { snapshot:null, frozen:false, selected:null, busAddress:null, groupKey:'', pitchStreak:new Map() };
  // A stored rate that disagrees with the track's pitch for 3+ snapshots in a row is a real
  // mismatch; single-snapshot gaps happen when sampling lands mid driver update.
  const PITCH_TOLERANCE_CENTS=25, PITCH_STREAK=3;
  const cents = value => { const rounded=Math.round(value); return `${rounded>=0?'+':'−'}${Math.abs(rounded)}c`; };
  const pitchFlagged = voice => (state.pitchStreak.get(voice.id)||0)>=PITCH_STREAK;
  const hex = value => value == null ? '—' : '0x'+(value>>>0).toString(16).padStart(8,'0');
  const note = value => value<=127 ? ['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B'][value%12]+(Math.floor(value/12)-1) : String(value);
  const candidates = values => values.length ? values.slice(0,8).join(', ')+(values.length>8?` … (+${values.length-8})`:'') : '—';
  function cell(row, value) { const td=document.createElement('td'); td.textContent=String(value); row.appendChild(td); return td; }
  function groupNumber(snapshot,address) { const index=snapshot.groups.findIndex(group=>group.address===address); return index<0?'?':index+1; }
  function empty(body,text,columns) { body.replaceChildren(); const row=document.createElement('tr'); const td=cell(row,text); td.colSpan=columns; td.className='empty'; body.appendChild(row); }
  function details(snapshot) {
    const voice=snapshot.voices.find(item=>item.id===state.selected);
    const panel=byId('driverVoiceDetail'); panel.hidden=!voice;
    if(!voice)return;
    byId('driverDetailTitle').textContent=`${voice.pool.toUpperCase()} ${voice.slot+1} · ${voice.active?note(voice.note):'inactive'} · ${hex(voice.address)}`;
    const sample=voice.sample;
    const fields=[['Mixer model',snapshot.mixer?.id||'adapter-specific'],['Gain interpretation',voice.gainKind||'driver-coefficient'],['Raw +0A / +0B',(voice.storedGainBytes||[]).join(' / ')],['Status / type',`${hex(voice.status)} / ${hex(voice.type)}`],['Note / sample key',`${voice.note} / ${voice.key}`],
      ['Velocity / priority',`${voice.velocity} / ${voice.priority}`],['ADSR',Object.values(voice.adsr).join(' / ')],
      ['Envelope',`${voice.envelope} / ${voice.envelopeMax||255}`],['Gate remaining',`${voice.gate} driver ticks`],
      ['Base gain A / B',voice.baseVolume.join(' / ')],[voice.gainKind==='derived-PSG-coefficient'?'Derived PSG gain A / B':voice.gainKind==='derived-Camelot-coefficient'?'Derived Camelot gain A / B':'Effective gain A / B',voice.effectiveVolume.join(' / ')],
      ['Source frequency',`${voice.frequency} ${voice.frequencyUnits}`],
      ['Pitch vs track',voice.pitch?(voice.pitch.fixed?'fixed-rate sample':`${cents(voice.pitch.offsetCents)} from note · expected ${Math.round(voice.pitch.expected).toLocaleString()} Hz (${cents(voice.pitch.errorCents)})`):'—'],['Sample phase step',voice.phaseStep==null?'—':voice.phaseStep.toFixed(5)],
      ['Sample header',hex(sample?.header)],['Sample cursor',hex(sample?.cursor)],['Sample offset / length',sample?`${sample.position??'—'} / ${sample.length} samples`:'—'],
      ['Loop start / remaining',sample?`${sample.loopStart} / ${sample.remaining} samples`:'—'],['Fractional position',hex(sample?.fractionalPosition)],
      ['Owner track',hex(voice.ownerAddress)],['Previous / next voice',`${hex(voice.previous)} / ${hex(voice.next)}`],
      ['Track program now',candidates(voice.trackProgramCandidates)]];
    const dl=byId('driverDetailFields'); dl.replaceChildren();
    for(const [label,value] of fields) { const item=document.createElement('div'),dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=label;dd.textContent=String(value);item.append(dt,dd);dl.appendChild(item); }
    const canvas=byId('driverSamplePreview'),ctx=canvas.getContext('2d');
    ctx.clearRect(0,0,canvas.width,canvas.height);
    ctx.strokeStyle='#29354a';ctx.beginPath();ctx.moveTo(0,45);ctx.lineTo(canvas.width,45);ctx.stroke();
    const preview=sample?.preview;
    if(preview?.length) {ctx.strokeStyle='#a5b4fc';ctx.beginPath();preview.forEach((value,i)=>{const x=i*canvas.width/Math.max(1,preview.length-1),y=45-value*38;if(i)ctx.lineTo(x,y);else ctx.moveTo(x,y);});ctx.stroke();}
    byId('driverSampleCaption').textContent=preview?.length
      ? `Raw signed PCM bytes at ${hex(sample.previewAddress)}. This is sample data near the cursor, not the voice's rendered output.`
      : voice.pool==='psg'?'PSG voice uses hardware channel state rather than a PCM sample window.'
      : sample?.encoding==='encoded'?'Encoded sample data: the raw cursor is retained, but encoded bytes are not displayed as PCM.'
      : sample?.length===0?'Sample header has zero length; waveform interpretation is driver-specific.'
      : 'No readable sample window at the current cursor.';
  }
  function trackVoices(snapshot,track) {
    return track.voiceIds.map(id=>snapshot.voices.find(voice=>voice.id===id)).filter(voice=>voice?.active);
  }
  function trackState(track,sounding) {
    if(!track.active)return sounding.length?'ended · tail':'ended';
    if(sounding.some(voice=>voice.state!=='release'))return 'playing';
    return sounding.length?'releasing':'resting';
  }
  function lfoText(track) {
    if(!track.lfo?.depth||!track.lfo.speed)return '—';
    const kind={pitch:'vibrato',volume:'tremolo',pan:'auto-pan'}[track.lfo.target]||track.lfo.target;
    return `${kind} ${track.lfo.depth} @ ${track.lfo.speed}${track.lfo.delayRemaining?` · in ${track.lfo.delayRemaining}`:''}`;
  }
  // Live per-track cards: what each sequencer track is playing right now.
  function renderTrackGrid(snapshot,selectedGroup,showInactive) {
    const grid=byId('driverTrackGrid');grid.replaceChildren();
    for(const [player,group] of snapshot.groups.entries()) {
      if(selectedGroup!=='all'&&String(group.address)!==selectedGroup)continue;
      if(!showInactive&&!group.playing)continue;
      const head=document.createElement('div');head.className='track-player';
      const beats=group.clock/24;
      head.textContent=`Player ${player+1} · ${group.playing?'playing':'idle'} · ${group.bpm} BPM · beat ${Math.floor(beats)+1} (bar ${Math.floor(beats/4)+1}.${Math.floor(beats%4)+1})${group.fade.interval?` · fading ${group.fade.volume}`:''}`;
      grid.appendChild(head);
      const cards=document.createElement('div');cards.className='track-cards';
      for(const track of group.tracks) {
        if(!showInactive&&!track.active&&!track.voiceIds.length)continue;
        const sounding=trackVoices(snapshot,track),status=trackState(track,sounding);
        const card=document.createElement('div');
        card.className=`track-card ${status.split(' ')[0]}${sounding.some(voice=>voice.state==='starting'||voice.state==='attack')?' hit':''}`;
        const title=document.createElement('div');title.className='track-card-title';
        title.textContent=`T${track.index+1}${track.programCandidates.length?` · prog ${track.programCandidates[0]}`:''}`;
        const notes=document.createElement('div');notes.className='track-card-notes';
        if(sounding.length)for(const voice of sounding){const span=document.createElement('span');span.textContent=note(voice.note);if(voice.state==='release')span.className='released';if(pitchFlagged(voice)){span.className+=' pitch-warning';span.title=`Rate is ${cents(voice.pitch.errorCents)} off the track pitch`;}notes.appendChild(span);}
        else notes.textContent=status;
        // Pitch offset (bend + tune + LFO) on a ±2 semitone scale; vibrato shows as a moving marker.
        const offset=track.pitchOffset*100/256;
        const bar=document.createElement('div');bar.className='track-pitch';bar.title=`Pitch offset ${cents(offset)}`;
        const marker=document.createElement('i');marker.style.left=`${50+Math.max(-50,Math.min(50,offset/4))}%`;bar.appendChild(marker);
        const meta=document.createElement('div');meta.className='track-card-meta';
        meta.textContent=[`vol ${track.volume}`,`pan ${track.pan>0?'+':''}${track.pan}`,cents(offset),lfoText(track)!=='—'?lfoText(track):null,track.active?`gate ${track.gateTime}`:null].filter(Boolean).join(' · ');
        card.append(title,notes,bar,meta);cards.appendChild(card);
      }
      grid.appendChild(cards);
    }
    if(!grid.children.length){const p=document.createElement('p');p.className='mix-note';p.textContent='No player is running. Start playback, or include inactive slots.';grid.appendChild(p);}
  }
  function render(snapshot) {
    byId('driverExport').disabled=!snapshot?.supported;
    if(!snapshot?.supported) {
      byId('driverState').textContent=state.frozen?'Frozen':'Driver not detected';
      byId('driverSummary').textContent=snapshot?.reason||'Start GSF playback to discover the driver.';
      empty(byId('driverVoices'),'No verified driver voice layout is available.',8);
      empty(byId('driverTracks'),'No verified sequencer tracks are available.',10);
      byId('driverTrackGrid').replaceChildren();
      byId('driverVoiceDetail').hidden=true;byId('driverWarnings').textContent='';
      byId('driverGroupFilter').replaceChildren(new Option('All players','all'));state.groupKey='';return;
    }
    byId('driverState').textContent=state.frozen?'Frozen snapshot':snapshot.updating?'Live · mixer updating':`Live · ${snapshot.driver}`;
    byId('driverSummary').textContent=`${snapshot.gameHint?snapshot.gameHint+' · ':''}${snapshot.activePcm} / ${snapshot.capacity} PCM voices · ${snapshot.activePsg} PSG voices · ${snapshot.groups.length} players · ${snapshot.sampleRate.toLocaleString()} Hz · master ${snapshot.masterVolume}/15`;
    const groupKey=snapshot.groups.map(group=>group.address).join(',');
    if(groupKey!==state.groupKey) {
      const select=byId('driverGroupFilter'),previous=select.value;
      select.replaceChildren(new Option('All players','all'));
      snapshot.groups.forEach((group,i)=>select.appendChild(new Option(`Player ${i+1} · ${hex(group.address)}`,String(group.address))));
      select.value=snapshot.groups.some(group=>String(group.address)===previous)?previous:'all';state.groupKey=groupKey;
    }
    const selectedGroup=byId('driverGroupFilter').value;
    const showInactive=byId('driverShowInactive').checked;
    const voices=snapshot.voices.filter(voice=>(showInactive||voice.active)&&(selectedGroup==='all'||String(voice.groupAddress)===selectedGroup));
    const body=byId('driverVoices');
    const ids=new Set(voices.map(voice=>voice.id));
    for(const row of [...body.children])if(!ids.has(row.dataset.voiceId))row.remove();
    if(!voices.length)empty(body,'No voices match this filter.',8);
    for(const [index,voice] of voices.entries()) {
      let row=voiceRows.get(voice.id);
      if(!row) {
        row=document.createElement('tr');row.dataset.voiceId=voice.id;
        const td=document.createElement('td'),button=document.createElement('button');
        button.onclick=()=>{state.selected=voice.id;document.getElementById('driverTracePanel').dataset.voiceId=voice.id;render(state.snapshot);};td.appendChild(button);row.appendChild(td);
        for(let column=1;column<8;column++)cell(row,'');
        voiceRows.set(voice.id,row);
      }
      row.className=voice.id===state.selected?'selected':'';
      row.children[0].firstChild.textContent=`${voice.pool.toUpperCase()} ${voice.slot+1}`;
      const values=[voice.trackIndex==null?'—':`P${groupNumber(snapshot,voice.groupAddress)} / T${voice.trackIndex+1}`,
        voice.active?`${note(voice.note)} (${voice.note})`:'—',voice.state,`${voice.envelope}/${voice.envelopeMax||255}`,voice.effectiveVolume.join(' / '),
        candidates(voice.instrumentCandidates),voice.active?`${voice.frequency.toLocaleString()} ${voice.pool==='pcm'?'Hz':'raw'}${voice.pitch&&!voice.pitch.fixed?` (${cents(voice.pitch.offsetCents)})`:''}${pitchFlagged(voice)?` ⚠ ${cents(voice.pitch.errorCents)} vs track`:''}`:'—'];
      values.forEach((value,column)=>row.children[column+1].textContent=String(value));
      row.children[6].title='ROM entries matching this voice’s sample, type and ADSR. Aliases are shown together.';
      row.children[7].title='Playback rate, then its offset from the plain note in cents (bend, tune and vibrato). ⚠ marks a rate that disagrees with the track pitch the driver computed.';
      row.classList.toggle('pitch-warning',pitchFlagged(voice));
      if(body.children[index]!==row)body.insertBefore(row,body.children[index]||null);
    }
    renderTrackGrid(snapshot,selectedGroup,showInactive);
    const tracks=byId('driverTracks');tracks.replaceChildren();
    for(const [player,group] of snapshot.groups.entries()) {
      if(selectedGroup!=='all'&&String(group.address)!==selectedGroup)continue;
      if(!showInactive&&!group.playing&&!group.tracks.some(track=>track.voiceIds.length))continue;
      for(const track of group.tracks) {
        if(!showInactive&&!track.active&&!track.voiceIds.length)continue;
        const sounding=trackVoices(snapshot,track);
        const row=document.createElement('tr');cell(row,`P${player+1} / T${track.index+1}`);cell(row,trackState(track,sounding));
        cell(row,sounding.map(voice=>note(voice.note)+(voice.state==='release'?' (rel)':'')).join(' ')||'—');
        cell(row,candidates(track.programCandidates));cell(row,`${track.volume} / ${track.pan}`);
        cell(row,`${cents(track.pitchOffset*100/256)} · bend ${track.bend}×${track.bendRange}${track.tune?` · tune ${track.tune}`:''}${track.keyShift?` · shift ${track.keyShift}`:''}`);
        cell(row,lfoText(track));cell(row,`${track.gateTime} · ${track.priority}`);
        cell(row,track.voiceIds.join(', ')||'—');cell(row,hex(track.sequence));tracks.appendChild(row);
      }
    }
    if(!tracks.children.length)empty(tracks,'No sequencer tracks match this filter.',10);
    const mismatched=snapshot.voices.filter(pitchFlagged);
    byId('driverWarnings').textContent=[...snapshot.warnings,
      ...(mismatched.length?[`Pitch mismatch on ${mismatched.map(voice=>voice.id).join(', ')}: the stored playback rate disagrees with the track's computed pitch by more than ${PITCH_TOLERANCE_CENTS} cents. This usually means a CPU arithmetic bug.`]:[])].join(' ');
    details(snapshot);
  }
  function refresh() {
    if(byId('engineSelect').value!=='gsf-lle')return;
    if(!state.frozen) {
      const snapshot=window.gs1Debug.gsfDriver();
      if(snapshot?.address!==state.busAddress){state.selected=null;state.busAddress=snapshot?.address;}
      state.snapshot=snapshot;
      const seen=new Set();
      for(const voice of snapshot?.voices||[]) {
        seen.add(voice.id);
        const off=voice.active&&voice.pitch&&Math.abs(voice.pitch.errorCents)>PITCH_TOLERANCE_CENTS;
        state.pitchStreak.set(voice.id,off?(state.pitchStreak.get(voice.id)||0)+1:0);
      }
      for(const id of [...state.pitchStreak.keys()])if(!seen.has(id))state.pitchStreak.delete(id);
    }
    render(state.snapshot);
  }
  byId('driverFreeze').onclick=()=>{state.frozen=!state.frozen;byId('driverFreeze').textContent=state.frozen?'Resume live view':'Freeze view';byId('driverFreeze').setAttribute('aria-pressed',String(state.frozen));refresh();};
  byId('driverShowInactive').onchange=refresh;byId('driverGroupFilter').onchange=refresh;
  byId('driverExport').onclick=()=>{
    if(!state.snapshot?.supported)return;
    const url=URL.createObjectURL(new Blob([JSON.stringify(state.snapshot,null,2)],{type:'application/json'}));
    const link=document.createElement('a');link.href=url;link.download='gsf-driver-snapshot.json';document.body.appendChild(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
  };
  setInterval(refresh,250);
})();
