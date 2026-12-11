// @vitest-environment jsdom
import { it, expect } from "vitest";
import { renderAsciiDocPreview } from "@core/asciidoctorPreview";
import { parseAdocChecklist, hydrateAdocChecklists, toggleAdocChecklistLine } from "@core/adocChecklist";
it("maps an interactive checklist after a plain list to its own DOM item", async () => {
 const source = "* [ ] Plain\n\n[%interactive]\n* [ ] Action";
 const {html, checklistMarkers} = await renderAsciiDocPreview(source, {forceInPage:true,skipCache:true});
 
 const root=document.createElement("div");root.innerHTML=html;
 hydrateAdocChecklists(root,parseAdocChecklist(source),checklistMarkers);
 const inputs=Array.from(root.querySelectorAll("input.task-checkbox"));
 expect(inputs).toHaveLength(1);
 expect(inputs[0].closest("li")?.textContent).toContain("Action");
});
it("does not bind a root checklist action to an included item", async () => {
 const source="include::part.adoc[]\n\n[%interactive]\n* [ ] Root action";
 const {html, checklistMarkers}=await renderAsciiDocPreview(source,{path:"root.adoc",files:["root.adoc","part.adoc"],read:async()=>"[%interactive]\n* [ ] Included item",forceInPage:true,skipCache:true});
 
 const root=document.createElement("div");root.innerHTML=html;
 hydrateAdocChecklists(root,parseAdocChecklist(source),checklistMarkers);
 const inputs=Array.from(root.querySelectorAll("input.task-checkbox"));
 expect(inputs).toHaveLength(1);
 expect(inputs[0].closest("li")?.textContent).toContain("Root action");
});

 it("toggles only the mapped root line and refuses a stale snapshot", async () => {
  const source = "* [ ] Plain\n\n[%interactive]\n* [ ] Action";
  const result = await renderAsciiDocPreview(source, {forceInPage:true,skipCache:true,restrict:true});
  const root = document.createElement("div"); root.innerHTML=result.html;
  hydrateAdocChecklists(root,parseAdocChecklist(source),result.checklistMarkers);
  const input=root.querySelector<HTMLInputElement>("input.task-checkbox")!;
  const line=Number(input.dataset.line);
  expect(line).toBe(3);
  expect(toggleAdocChecklistLine(source,line,input.dataset.sourceText)).toBe(source.replace("[ ] Action","[x] Action"));
  expect(toggleAdocChecklistLine("new heading\n"+source,line,input.dataset.sourceText)).toBeNull();
  expect(root.querySelectorAll("input")).toHaveLength(1);
 });
