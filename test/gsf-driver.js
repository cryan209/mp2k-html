// Bounded compatibility probe for the user's own GSF/ZIP music sets.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const file=process.argv[2];
if(!file)throw Error('Usage: npm run test:gsf -- /absolute/path/to/music.gsf [instruction-budget] [entry-index] [--compare]');
const budget=Number(process.argv[3]||2000000);
if(!Number.isInteger(budget)||budget<1||budget>10000000)throw Error('Instruction budget must be 1..10000000.');
async function run(record){
  const app=require('./app-harness')(),engine=app.evaluate('standardGsfEngine'),bytes=fs.readFileSync(file);
  await engine.loadBuffer(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength),{name:path.basename(file)});
  const entryIndex=Number(process.argv[4]||0);
  if(!Number.isInteger(entryIndex)||entryIndex<0||entryIndex>=engine.entries.length)throw Error('Entry index is outside the loaded song set.');
  if(entryIndex)engine.selectEntry(entryIndex);
  engine.bus.fastMode=engine.cpu.fastMode=true;
  let found=null,recording=false,last=null,traceRestarts=0;
  const initialInstructions=engine.cpu.instructions;
  let nextSnapshot=initialInstructions;
  while(engine.cpu.instructions-initialInstructions<budget&&!engine.cpu.halted){
    engine.cpu._stepFast();
    if(engine.cpu.instructions>=nextSnapshot){
      nextSnapshot=engine.cpu.instructions+8192;
      const before=engine.cpu.instructions;last=engine.driverSnapshot();assert.equal(before,engine.cpu.instructions);
      if(last.supported){
        found=last;
        const previous=recording?engine.driverTrace(0):null;
        if(record&&(!recording||(previous?.mixerModel??null)!==(last.mixer?.id??null)||(!previous?.active&&['driver-reset','driver-reinitialized','voice-pool-changed','mixer-model-changed'].includes(previous?.reason)))){
          if(recording)traceRestarts++;
          engine.startDriverTrace();recording=true;
        }
      }
    }
  }
  if(!found)throw Error(`No supported driver initialized within ${budget} instructions: ${last?.reason||engine.cpu.reason||'unknown'}`);
  let gainRegisterChecks=0;
  if(process.argv.includes('--verify-gains')&&found.mixer?.id==='camelot-enhanced-v1') {
    const target=found.mixer.codeAddress+22,step=engine.cpu._stepFast,until=engine.cpu.instructions+200000;
    engine.cpu._stepFast=function(){
      if(this.regs[15]===target){
        const offset=this.regs[4]-0x02000000,bytes=engine.bus.ewram,env=bytes[offset+9],factor=env+(env>>>3);
        assert.equal(this.regs[10],(bytes[offset+2]*factor)>>>9);assert.equal(this.regs[11],(bytes[offset+3]*factor)>>>9);gainRegisterChecks++;
      }
      return step.call(this);
    };
    try{while(engine.cpu.instructions<until&&!engine.cpu.halted)engine.cpu._stepFast();}finally{engine.cpu._stepFast=step;}
    assert.ok(gainRegisterChecks>0,'The detected Camelot mixer code must execute.');
  }
  const trace=engine.stopDriverTrace();
  if(process.env.GSF_DIAGNOSTICS)console.log(JSON.stringify({pc:engine.cpu.regs[15].toString(16),
    patch:engine.entries[entryIndex]?.patch,groups:found.groups.map(group=>({address:group.address,songHeader:group.songHeader,trackCapacity:group.trackCapacity})),
    samples:[engine.bus.fifoSamplesA.length,engine.bus.fifoSamplesB.length]},(key,value)=>key==='data'?undefined:value,2));
  const report={file:path.basename(file),entry:engine.entries[entryIndex]?.name,adapter:found.adapterId,game:found.gameHint,sourceRate:found.sampleRate,mixer:found.mixer?.id,
    instructions:engine.cpu.instructions-initialInstructions,gainRegisterChecks,pcmCapacity:found.capacity,players:found.groups.length,traceRestarts,traceReason:trace?.reason,observedNoteOns:trace?.totals['note-on']||0,voicesPresentAtCapture:trace?.totals['voice-present']||0,
    emulatedSeconds:engine.bus.cycles/16777216,activePcm:found.activePcm,activePsg:found.activePsg,instrumentMatches:found.voices.filter(voice=>voice.active&&voice.instrumentCandidates.length).length,
    activeTracks:found.groups.reduce((sum,group)=>sum+group.tracks.filter(track=>track.active).length,0),
    halted:engine.cpu.halted,reason:engine.cpu.reason||null};
  const pcmHash=samples=>crypto.createHash('sha256').update(Buffer.from(Int16Array.from(samples).buffer)).digest('hex');
  return {report,execution:{instructions:engine.cpu.instructions,cycles:engine.bus.cycles,
    pcmA:pcmHash(engine.bus.fifoSamplesA),pcmB:pcmHash(engine.bus.fifoSamplesB)}};
}
(async()=>{
  const recorded=await run(true);
  if(process.argv.includes('--compare')){
    const baseline=await run(false);assert.deepEqual(recorded.execution,baseline.execution);
    recorded.report.pcmAndExecutionUnchanged=true;
  }
  console.log(JSON.stringify(recorded.report,null,2));
})().catch(error=>{console.error(error.message);process.exitCode=1;});
