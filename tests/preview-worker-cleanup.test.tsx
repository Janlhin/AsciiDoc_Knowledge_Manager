// @vitest-environment jsdom
import {it,expect,vi} from 'vitest';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
const mocks=vi.hoisted(()=>({read:vi.fn(),submit:vi.fn(),convert:vi.fn(),entered:false,load:Promise.resolve()}));
vi.mock('@app/AppContext',()=>({useApp:()=>({vault:{readBinary:mocks.read}})}));
vi.mock('@core/i18n',()=>({useI18n:()=> (s:string)=>s}));
vi.mock('@core/workers/workerPool',async(importOriginal)=>({...await importOriginal<typeof import('@core/workers/workerPool')>(),workerPool:{submit:mocks.submit}}));
vi.mock('mammoth',async()=>{mocks.entered=true;await mocks.load;return {default:{convertToHtml:mocks.convert}}});
import {DocxPreview} from '../src/features/attachment/DocxPreview';
import {XlsxPreview} from '../src/features/attachment/XlsxPreview';
it.each([DocxPreview,XlsxPreview])('closing preview before read completes does not start a worker task',async(Component)=>{
 mocks.submit.mockClear();
 (globalThis as Record<string,unknown>).IS_REACT_ACT_ENVIRONMENT=true;
 let finish!:(x:Uint8Array)=>void;mocks.read.mockReturnValue(new Promise<Uint8Array>(r=>{finish=r}));
 mocks.submit.mockReturnValue(new Promise(()=>{}));
 const host=document.createElement('div');document.body.appendChild(host);const root=createRoot(host);
 try{await act(async()=>{root.render(React.createElement(Component,{path:'synthetic.docx'}))});await act(async()=>root.unmount());
 await act(async()=>{finish(new Uint8Array([1,2,3]));await Promise.resolve()});expect(mocks.submit).not.toHaveBeenCalled();
 }finally{host.remove()}
});

it.each([DocxPreview,XlsxPreview])('unmount aborts an already submitted preview job',async(Component)=>{
 mocks.read.mockResolvedValue(new Uint8Array([1,2,3]));let signal:AbortSignal|undefined;
 mocks.submit.mockImplementation((options:{signal:AbortSignal})=>{signal=options.signal;return new Promise((_r,reject)=>options.signal.addEventListener('abort',()=>reject(new Error('cancelled'))))});
 const host=document.createElement('div');const root=createRoot(host);
 await act(async()=>root.render(React.createElement(Component,{path:'synthetic.docx'})));
 expect(signal?.aborted).toBe(false);await act(async()=>root.unmount());expect(signal?.aborted).toBe(true);
});
it('intentional pool cancellation does not fall back to either parser',async()=>{
 const {TaskCanceledError}=await import('@core/workers/workerPool');
 const {convertDocx}=await import('../src/features/attachment/DocxPreview');
 const {parseXlsx}=await import('../src/features/attachment/XlsxPreview');
 mocks.submit.mockRejectedValue(new TaskCanceledError());
 await expect(convertDocx(new ArrayBuffer(0))).rejects.toBeInstanceOf(TaskCanceledError);
 await expect(parseXlsx(new Uint8Array())).rejects.toBeInstanceOf(TaskCanceledError);
});

it('cancelling while the fallback module loads does not start parsing',async()=>{
 const {convertDocx}=await import('../src/features/attachment/DocxPreview');
 const {TaskCanceledError}=await import('@core/workers/workerPool');
 let release!:()=>void;mocks.load=new Promise<void>(r=>{release=r});
 mocks.submit.mockRejectedValue(new Error('worker unavailable'));
 const controller=new AbortController();
 const result=convertDocx(new ArrayBuffer(0),{signal:controller.signal});
 const check=expect(result).rejects.toBeInstanceOf(TaskCanceledError);
 await vi.waitFor(()=>expect(mocks.entered).toBe(true));controller.abort();release();await check;
 expect(mocks.convert).not.toHaveBeenCalled();
});
