// @vitest-environment jsdom
import {it,expect} from "vitest";
import {renderAsciiDocPreview,renderAsciiDocForExport} from "@core/asciidoctorPreview";
const source="[%interactive]\n* [ ] Action";
it("reuses identical preview output on unchanged interactive source",async()=>{
 const a=await renderAsciiDocPreview(source,{forceInPage:true});
 const b=await renderAsciiDocPreview(source,{forceInPage:true});
 expect(b.elapsedMs).toBe(0);
 expect(b.html).toBe(a.html);
 expect(b.checklistMarkers).toEqual(a.checklistMarkers);
});
it("exports deterministic output without internal preview mapping IDs",async()=>{
 const a=await renderAsciiDocForExport(source,{forceInPage:true});
 const b=await renderAsciiDocForExport(source,{forceInPage:true});
 expect(a).not.toContain("adkm-task-");
 expect(b).toBe(a);
});

it("export neither evicts preview cache nor leaks its mapping",async()=>{
 const a=await renderAsciiDocPreview(source,{forceInPage:true});
 const exported=await renderAsciiDocForExport(source,{forceInPage:true,restrict:true});
 const b=await renderAsciiDocPreview(source,{forceInPage:true});
 expect(exported).not.toContain("adkm-task-");
 expect(b.elapsedMs).toBe(0);
 expect(b.html).toBe(a.html);
 a.checklistMarkers[0].line=999;
 expect((await renderAsciiDocPreview(source,{forceInPage:true})).checklistMarkers[0].line).toBe(1);
});
it("rereads included content before reusing cached preview HTML",async()=>{
 let child="Child before";
 const root=source+"\n\ninclude::part.adoc[]";
 const options={path:"root.adoc",files:["root.adoc","part.adoc"],read:async()=>child,forceInPage:true};
 const a=await renderAsciiDocPreview(root,options);
 child="Child after";
 const b=await renderAsciiDocPreview(root,options);
 expect(a.html).toContain("Child before");
 expect(b.html).toContain("Child after");
 expect(b.html).not.toContain("Child before");
});
it("changed root text receives a new mapping and a forced render bypasses cache",async()=>{
 const a=await renderAsciiDocPreview(source,{forceInPage:true});
 const b=await renderAsciiDocPreview("Heading\n\n"+source,{forceInPage:true});
 expect(b.checklistMarkers[0].line).toBe(3);
 expect(b.checklistMarkers[0].id).not.toBe(a.checklistMarkers[0].id);
 const forced=await renderAsciiDocPreview(source,{forceInPage:true,skipCache:true});
 expect(forced.html).toContain("Action");
});
