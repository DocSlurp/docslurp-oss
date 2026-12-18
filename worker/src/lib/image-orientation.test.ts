import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {mkdtemp,writeFile,access,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {imageOrientationEnabled,normalizeImageOrientation,normalizeImageOrientationOrKeep,withOrientationAdmission,reserveOrientationAttempt,chooseOrientedVisionImage,useOrientedImage} from './image-orientation.js';
import {registerExtractorPlugin,resetExtractorPluginsForTest,type OrientationResult} from '../extractors/plugins.js';
import {SandboxRunError} from '../sandbox/types.js';

const orient=vi.fn<(input:string,output:string,signal?:AbortSignal)=>Promise<{result:OrientationResult;usage?:any}>>();
const valid=(over:Partial<OrientationResult>={}):OrientationResult=>({model:'test-orientation',modelSha256:'a'.repeat(64),status:'corrected',inputClockwiseDegrees:90,correctionClockwiseDegrees:270,confidence:0.9,margin:0.5,width:20,height:10,sourceWidth:10,sourceHeight:20,exifOrientation:1,exifApplied:false,mimeType:'image/png',...over});
const register=()=>registerExtractorPlugin({apiVersion:1,name:'test-orientation',imageOrientation:{id:'test-orientation',maxCostCents:1,orient}});
beforeEach(()=>{resetExtractorPluginsForTest();register();});
afterEach(()=>{vi.unstubAllEnvs();vi.resetAllMocks();resetExtractorPluginsForTest();});
it('defaults on with a provider, accepts explicit booleans and legacy digits, and refuses invalid flags',()=>{
 vi.stubEnv('DOCSLURP_IMAGE_ORIENTATION',undefined);expect(imageOrientationEnabled()).toBe(true);
 vi.stubEnv('DOCSLURP_IMAGE_ORIENTATION','true');expect(imageOrientationEnabled()).toBe(true);
 vi.stubEnv('DOCSLURP_IMAGE_ORIENTATION','false');expect(imageOrientationEnabled()).toBe(false);
 vi.stubEnv('DOCSLURP_IMAGE_ORIENTATION','0');expect(imageOrientationEnabled()).toBe(false);
 vi.stubEnv('DOCSLURP_IMAGE_ORIENTATION','1');expect(imageOrientationEnabled()).toBe(true);
 vi.stubEnv('DOCSLURP_IMAGE_ORIENTATION','yes');expect(()=>imageOrientationEnabled()).toThrow();
});
it('is off without a provider and refuses to run instead of decoding on the host',async()=>{
 resetExtractorPluginsForTest();
 vi.stubEnv('DOCSLURP_IMAGE_ORIENTATION','true');expect(imageOrientationEnabled()).toBe(false);
 await expect(normalizeImageOrientation('/unused/source',vi.fn())).rejects.toThrow('refusing local fallback');
 const gate={admit:vi.fn(),unbilled:vi.fn()};
 await expect(withOrientationAdmission(gate as never,vi.fn())).rejects.toThrow('refusing local fallback');expect(gate.admit).not.toHaveBeenCalled();
});
it('uses a distinct derivative, accounts for provider cost and cleans it without changing original',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'orientation-helper-'));const input=path.join(dir,'source');await writeFile(input,'original');
 const usage={provider:'modal',model:'vm',metric:'sandbox_compute',amount:1,unit:'cent',costCents:1};
 orient.mockImplementation(async(_input,output)=>{await writeFile(output,'derivative');return {result:valid(),usage};});
 try {const record=vi.fn();const result=await normalizeImageOrientation(input,record);expect(record).toHaveBeenCalledExactlyOnceWith(usage);expect(result.metadata.status).toBe('corrected');expect(result.path).not.toBe(input);await result.release();await expect(access(result.path)).rejects.toThrow();await expect(access(input)).resolves.toBeUndefined();}finally{await rm(dir,{recursive:true,force:true});}
});
it('records failed provider spend and never falls back to an unconfined decoder',async()=>{
 const usage={provider:'modal',model:'vm',metric:'sandbox_compute',amount:1,unit:'cent',costCents:1};
 orient.mockRejectedValue(new SandboxRunError('confinement unavailable',usage as any));const record=vi.fn();
 await expect(normalizeImageOrientation('/unused/source',record)).rejects.toThrow('confinement unavailable');expect(record).toHaveBeenCalledExactlyOnceWith(usage);
});

it('refused vision admission cannot launch a paid orientation job',async()=>{
 const gate={admit:vi.fn().mockRejectedValue(new Error('org budget exhausted')),unbilled:vi.fn()};
 const prepare=vi.fn();await expect(withOrientationAdmission(gate as never,prepare)).rejects.toThrow('org budget exhausted');
 expect(prepare).not.toHaveBeenCalled();expect(orient).not.toHaveBeenCalled();expect(gate.unbilled).not.toHaveBeenCalled();
 expect(gate.admit.mock.calls[0]![0].weightCents).toBeGreaterThanOrEqual(1);
});
it('holds admission during preparation and releases the unsent model request on failure',async()=>{
 const events:string[]=[];const gate={admit:vi.fn(async()=>{events.push('admit');}),unbilled:vi.fn(async()=>{events.push('release');return true;})};
 await expect(withOrientationAdmission(gate as never,async()=>{events.push('prepare');throw new Error('VM failure');})).rejects.toThrow('VM failure');
 expect(events).toEqual(['admit','prepare','release']);expect(gate.unbilled).toHaveBeenCalledWith('cancelled');
});

it('bounds attempts including failures and refuses malformed persisted counters',()=>{
 const state={run:{stats:{} as Record<string,unknown>}};
 for(let i=0;i<64;i++)reserveOrientationAttempt(state);
 expect(reserveOrientationAttempt(state)).toBe(false);
 expect(state.run.stats.imageOrientationAttempts).toBe(64);
 for(const value of [-1,NaN,'0',Infinity]){state.run.stats.imageOrientationAttempts=value;expect(()=>reserveOrientationAttempt(state)).toThrow();}
});

it('refuses provider results that are malformed, unbounded or name a different model, still recording spend',async()=>{
 const usage={provider:'modal',model:'vm',metric:'sandbox_compute',amount:1,unit:'cent',costCents:1};
 const bad:unknown[]=[
  {status:'corrected'},
  valid({model:'other-provider'}),
  valid({modelSha256:'not-hex'}),
  valid({status:'rotated' as never}),
  valid({inputClockwiseDegrees:45 as never}),
  valid({confidence:2}),
  valid({width:1e9}),
  valid({mimeType:'image/jpeg' as never}),
  {...valid(),extra:'field'},
 ];
 for(const result of bad){
  orient.mockImplementationOnce(async()=>({result:result as OrientationResult,usage}));
  const record=vi.fn();
  await expect(normalizeImageOrientation('/unused/source',record)).rejects.toThrow(/invalid result|different model/);
  expect(record).toHaveBeenCalledExactlyOnceWith(usage);
 }
});

it('a failed orientation VM keeps the image as uploaded (recording spend) instead of failing the read',async()=>{
 const usage={provider:'modal',model:'vm',metric:'sandbox_compute',amount:1,unit:'cent',costCents:1};
 orient.mockRejectedValue(new SandboxRunError('Document VM parser failed (1)',usage as any));const record=vi.fn();
 const kept=await normalizeImageOrientationOrKeep('/unused/source',record);
 expect(kept.normalized).toBeNull();expect(kept.error?.message).toBe('Document VM parser failed (1)');
 expect(record).toHaveBeenCalledExactlyOnceWith(usage);
 orient.mockImplementationOnce(async()=>({result:{status:'corrected'} as never,usage}));
 expect((await normalizeImageOrientationOrKeep('/unused/source',vi.fn())).error?.message).toMatch(/invalid result/);
});
it('a cancelled orientation still throws: cancellation is not a failed preparation',async()=>{
 const controller=new AbortController();controller.abort(new Error('cancelled'));
 orient.mockRejectedValue(new Error('aborted'));
 await expect(normalizeImageOrientationOrKeep('/unused/source',vi.fn(),controller.signal)).rejects.toThrow('aborted');
});
it('hung work in the orientation VM still throws, so the page retries on another worker instead of reading unrotated',async()=>{
 const {HungWorkError}=await import('./hung-work.js');
 orient.mockRejectedValue(new HungWorkError('command-timeout','orientation command timed out'));
 await expect(normalizeImageOrientationOrKeep('/unused/source',vi.fn())).rejects.toThrow(/orientation command timed out/);
});

it('sends the oriented PNG only when it changed the pixels and stays within the byte budget', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'orient-choice-'));
  try {
    const fitted = path.join(dir, 'page-1.jpg'); const oriented = path.join(dir, 'page-1.upright.png');
    await writeFile(fitted, Buffer.alloc(1000)); await writeFile(oriented, Buffer.alloc(5000));
    const budget = 4000;
    // Upright, no EXIF turn: the fitted JPEG is sent as fitted.
    expect(await useOrientedImage({ path: oriented, metadata: { status: 'upright', exifApplied: false } }, fitted, budget)).toBe(false);
    expect(await useOrientedImage({ path: oriented, metadata: { status: 'uncertain', exifApplied: false } }, fitted, budget)).toBe(false);
    // Corrected but over the budget: never re-inflated past what the fit bounded.
    expect(await useOrientedImage({ path: oriented, metadata: { status: 'corrected', exifApplied: false } }, fitted, budget)).toBe(false);
    // Corrected (or EXIF-turned) within the budget, or no larger than the original: the oriented image is sent.
    await writeFile(oriented, Buffer.alloc(3000));
    expect(await useOrientedImage({ path: oriented, metadata: { status: 'corrected', exifApplied: false } }, fitted, budget)).toBe(true);
    expect(await useOrientedImage({ path: oriented, metadata: { status: 'upright', exifApplied: true } }, fitted, budget)).toBe(true);
    await writeFile(fitted, Buffer.alloc(9000)); await writeFile(oriented, Buffer.alloc(8000));
    expect(await useOrientedImage({ path: oriented, metadata: { status: 'corrected', exifApplied: false } }, fitted, budget)).toBe(true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('reads the input when an unchanged image has no output, and refuses a changed image without one', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'orient-unwritten-'));
  try {
    const input = path.join(dir, 'page-1.png'); await writeFile(input, 'original');
    const upright = { inputClockwiseDegrees: 0, correctionClockwiseDegrees: 0, width: 10, height: 20 } as const;
    const usage = { provider: 'modal', model: 'vm', metric: 'sandbox_compute', amount: 1, unit: 'cent', costCents: 1 };
    for (const bytes of [null, '', 'png']) {
      for (const status of ['upright', 'uncertain'] as const) {
        orient.mockImplementationOnce(async (_input, output) => { if (bytes !== null) await writeFile(output, bytes); return { result: valid({ status, ...upright }) }; });
        const result = await normalizeImageOrientation(input, vi.fn());
        expect(result.written).toBe(bytes === 'png');
        await result.release();
      }
      if (bytes === 'png') continue;
      for (const changed of [valid(), valid({ status: 'upright', ...upright, exifOrientation: 3, exifApplied: true })]) {
        orient.mockImplementationOnce(async (_input, output) => { if (bytes !== null) await writeFile(output, bytes); return { result: changed, usage: usage as any }; });
        const record = vi.fn();
        await expect(normalizeImageOrientation(input, record)).rejects.toThrow('wrote no output');
        expect(record).toHaveBeenCalledExactlyOnceWith(usage);
      }
    }
    await expect(access(input)).resolves.toBeUndefined();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('chooses what a vision read sends, allowing a missing image only for an unchanged JPEG or PNG', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'orient-vision-'));
  try {
    const page = path.join(dir, 'page-1'); const oriented = path.join(dir, 'page-1.upright.png');
    await writeFile(page, Buffer.alloc(1000)); await writeFile(oriented, Buffer.alloc(3000));
    const upright = { status: 'upright', exifApplied: false } as const, turned = { status: 'corrected', exifApplied: false } as const;
    const choose = (written: boolean, metadata: typeof upright | typeof turned, mime: string, budget = 4000) =>
      chooseOrientedVisionImage({ path: oriented, written, metadata }, page, mime, budget);
    const none = { useOriented: false, keepRecord: false, budgetSkipped: false, unwrittenRefused: false };
    expect(await chooseOrientedVisionImage(null, page, 'image/webp', 4000)).toEqual(none);
    // No image: an unchanged PNG is sent as uploaded with its decision; a JPEG as fitted; any other type is a failed orientation.
    expect(await choose(false, upright, 'image/png')).toEqual({ ...none, keepRecord: true });
    expect(await choose(false, upright, 'image/jpeg')).toEqual(none);
    for (const mime of ['image/webp', 'image/gif', 'image/tiff', '']) expect(await choose(false, upright, mime)).toEqual({ ...none, unwrittenRefused: true });
    // With an image: unchanged behaviour.
    expect(await choose(true, upright, 'image/webp')).toEqual({ ...none, useOriented: true, keepRecord: true });
    expect(await choose(true, upright, 'image/jpeg')).toEqual(none);
    expect(await choose(true, turned, 'image/jpeg')).toEqual({ ...none, useOriented: true, keepRecord: true });
    expect(await choose(true, turned, 'image/jpeg', 2000)).toEqual({ ...none, budgetSkipped: true });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
