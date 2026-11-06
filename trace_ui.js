(function () {
  const byId=id=>document.getElementById(id);
  const note=value=>['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B'][value%12]+(Math.floor(value/12)-1);
  let recordingError=null;
  const hex=value=>'0x'+(value>>>0).toString(16).padStart(8,'0');
  function timeline(trace) {
    const canvas=byId('driverNoteTimeline'),ctx=canvas.getContext('2d'),w=canvas.width,h=canvas.height;
    ctx.clearRect(0,0,w,h);ctx.font='11px monospace';
    const events=trace?.events||[],end=trace?.durationSeconds??10,start=Math.max(0,end-10),span=Math.max(10,end-start);
    const ids=[...new Set(events.map(event=>event.voiceId))].sort((a,b)=>a.split('-')[0].localeCompare(b.split('-')[0])||Number(a.split('-')[1])-Number(b.split('-')[1]));
    const rowHeight=Math.min(22,(h-24)/Math.max(1,ids.length));
    const x=time=>74+(time-start)/span*(w-80);
    for(let i=0;i<=10;i++){const px=74+i*(w-80)/10;ctx.strokeStyle='#202c41';ctx.beginPath();ctx.moveTo(px,18);ctx.lineTo(px,h);ctx.stroke();ctx.fillStyle='#8190a6';ctx.fillText((start+i).toFixed(0)+'s',px,12);}
    ids.forEach((id,index)=>{ctx.fillStyle='#94a5bf';ctx.fillText(id,4,34+index*rowHeight);});
    const live=new Map();
    function draw(event,to) {
      if(to<start||event.seconds>end)return;
      const row=ids.indexOf(event.voiceId),left=x(Math.max(start,event.seconds)),right=x(Math.min(end,to)),y=22+row*rowHeight;
      ctx.fillStyle=`hsl(${(event.note*13)%360} 55% 55%)`;ctx.fillRect(left,y,Math.max(1,right-left),Math.max(3,rowHeight-4));
      if(right-left>28){ctx.fillStyle='#08101c';ctx.fillText(note(event.note),left+3,y+12);}
    }
    for(const event of events) {
      if(event.type==='note-on'||event.type==='voice-present'){if(live.has(event.voiceId))draw(live.get(event.voiceId),event.seconds);live.set(event.voiceId,event);}
      if(['level','release','phase'].includes(event.type)&&!live.has(event.voiceId))live.set(event.voiceId,event);
      if(event.type==='note-off'){if(live.has(event.voiceId))draw(live.get(event.voiceId),event.seconds);live.delete(event.voiceId);}
    }
    for(const event of live.values())draw(event,end);
    if(!events.length){ctx.fillStyle='#8190a6';ctx.fillText('Record driver events to see voice activity.',88,55);}
    const curve=byId('driverEnvelopeTimeline'),c=curve.getContext('2d');c.clearRect(0,0,curve.width,curve.height);
    const selected=byId('driverTracePanel').dataset.voiceId;
    const points=events.filter(event=>event.voiceId===selected&&event.seconds>=start&&event.seconds<=end&&['level','note-on','voice-present','release','note-off'].includes(event.type));
    for(const [field,color]of[['envelope','#e2e8f0'],['gainA','#818cf8'],['gainB','#2dd4bf']]){
      c.strokeStyle=color;c.beginPath();points.forEach((event,i)=>{const px=x(event.seconds),py=90-(event.type==='note-off'?0:event[field]||0)/255*78;if(i)c.lineTo(px,py);else c.moveTo(px,py);});c.stroke();
    }
    if(!selected){c.fillStyle='#8190a6';c.font='12px monospace';c.fillText('Select a driver voice to inspect its envelope and gains.',20,50);}
  }
  function refresh() {
    if(byId('engineSelect').value!=='gsf-lle')return;
    const trace=window.gs1Debug.gsfTrace();
    byId('driverRecord').disabled=!!trace?.active||!window.gs1Debug.gsfDriver()?.capabilities?.includes('events');
    byId('driverRecordStop').disabled=!trace?.active;
    byId('driverTraceExport').disabled=!trace;byId('driverTraceClear').disabled=!trace;
    byId('driverTraceState').textContent=recordingError || (trace
      ? `${trace.active?'Recording':'Stopped'} · ${trace.durationSeconds.toFixed(2)}s · ${trace.totalEvents} events · ${trace.totals['note-on']||0} note-ons · ${trace.totals.retrigger||0} retriggers · ${trace.totals['slot-reused']||0} active slot reuses · ${trace.droppedEvents} oldest events discarded${trace.reason?' · '+trace.reason:''}`
      : 'Recording is off. Enable it after the driver initializes.');
    const body=byId('driverTraceEvents');body.replaceChildren();
    for(const event of (trace?.events||[]).filter(event=>event.type!=='level').slice(-20).reverse()){
      const row=document.createElement('tr');
      for(const value of [event.seconds.toFixed(3)+'s',event.type,event.voiceId,note(event.note),hex(event.ownerAddress)]){const td=document.createElement('td');td.textContent=String(value);row.appendChild(td);}body.appendChild(row);
    }
    timeline(trace);
  }
  byId('driverRecord').onclick=()=>{try{window.gs1Debug.gsfTraceStart();recordingError=null;refresh();}catch(error){recordingError=error.message;refresh();}};
  byId('driverRecordStop').onclick=()=>{window.gs1Debug.gsfTraceStop();refresh();};
  byId('driverTraceClear').onclick=()=>{window.gs1Debug.gsfTraceClear();recordingError=null;refresh();};
  byId('driverTraceExport').onclick=()=>{
    const trace=window.gs1Debug.gsfTrace();if(!trace)return;
    const url=URL.createObjectURL(new Blob([JSON.stringify(trace,null,2)],{type:'application/json'})),link=document.createElement('a');
    link.href=url;link.download='gsf-driver-events.json';document.body.appendChild(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
  };
  setInterval(()=>{if(byId('driverTracePanel').open)refresh();},250);
})();
