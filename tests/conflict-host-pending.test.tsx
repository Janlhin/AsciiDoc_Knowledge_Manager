// @vitest-environment jsdom
import {act} from "react";
import {createRoot} from "react-dom/client";
import {describe,it,expect,vi} from "vitest";
import {EventBus} from "@core/events";
const mock = vi.hoisted(()=>({app:null as unknown}));
vi.mock("@app/AppContext",()=>({useApp:()=>mock.app}));
vi.mock("@core/i18n",()=>({useI18n:()=> (key:string)=>key}));
import {ConflictHost} from "../src/features/conflict/ConflictHost";

describe("pending conflict actions",()=>{
 it("blocks competing choices and does not clear a newer file dialog",async()=>{
  const events=new EventBus();let finish!:(value:string)=>void;
  const pending=new Promise<string>(r=>{finish=r});
  const resolveConflict=vi.fn(()=>pending);
  let conflicted=true;
  mock.app={events,documents:{getConflict:()=>conflicted?{status:"conflict",current:{mtimeMs:1000,size:4}}:null,resolveConflict}};
  const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
  try {
   await act(async()=>{root.render(<ConflictHost/>)});
   await act(async()=>{events.emit("document:conflict",{path:"a.md"})});
   await act(async()=>{(host.querySelector('[data-testid="conflict-action-keep-mine"]') as HTMLButtonElement).click()});
   expect(resolveConflict).toHaveBeenCalledTimes(1);
   expect((host.querySelector('[data-testid="conflict-action-accept-disk"]') as HTMLButtonElement).disabled).toBe(true);
   await act(async()=>{(host.querySelector('[data-testid="conflict-action-accept-disk"]') as HTMLButtonElement).click()});
   expect(resolveConflict).toHaveBeenCalledTimes(1);
   await act(async()=>{events.emit("document:conflict",{path:"b.md"})});
   await act(async()=>{conflicted=false;finish("a.md");await pending});
   expect(host.querySelector('[data-testid="conflict-modal"]')).not.toBeNull();
  } finally {await act(async()=>root.unmount());host.remove()}
 });
});
