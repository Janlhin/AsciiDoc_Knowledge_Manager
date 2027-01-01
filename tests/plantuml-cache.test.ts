/**
 * Issue #644 — PlantUML/Kroki SVG cache, in-flight dedupe and abort handling.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { httpRequestMock } = vi.hoisted(() => ({ httpRequestMock: vi.fn() }));
vi.mock("@core/net", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@core/net")>()),
  httpRequest: httpRequestMock,
}));

import {
  clearPlantUmlCache,
  PLANTUML_CACHE_MAX_ENTRIES,
  renderPlantUmlWithKroki,
} from "@features/editor/plantumlRender";

function svgResponse(label: string, status = 200) {
  return {
    status,
    headers: {},
    bodyBase64: btoa(`<svg xmlns="http://www.w3.org/2000/svg"><text>${label}</text></svg>`),
  };
}

describe("PlantUML/Kroki rendering cache (#644)", () => {
  beforeEach(() => {
    clearPlantUmlCache();
    httpRequestMock.mockReset();
  });

  it("returns cached SVG for an identical normalized source without a new request", async () => {
    httpRequestMock.mockResolvedValue(svgResponse("a"));
    const first = await renderPlantUmlWithKroki("@startuml\nAlice -> Bob\n@enduml");
    const second = await renderPlantUmlWithKroki("@startuml\r\nAlice -> Bob\r\n@enduml  ");
    expect(second).toBe(first);
    expect(httpRequestMock).toHaveBeenCalledTimes(1);
  });

  it("coalesces concurrent requests for the same source", async () => {
    let resolve!: (v: ReturnType<typeof svgResponse>) => void;
    httpRequestMock.mockImplementation(() => new Promise((r) => { resolve = r; }));
    const p1 = renderPlantUmlWithKroki("same");
    const p2 = renderPlantUmlWithKroki("same");
    resolve(svgResponse("same"));
    const [a, b] = await Promise.all([p1, p2]);
    expect(a).toBe(b);
    expect(httpRequestMock).toHaveBeenCalledTimes(1);
  });

  it("caps the SVG cache with LRU eviction", async () => {
    httpRequestMock.mockImplementation(async (params: { bodyText: string }) =>
      svgResponse(params.bodyText));
    for (let i = 0; i < PLANTUML_CACHE_MAX_ENTRIES; i++) {
      await renderPlantUmlWithKroki(`diagram-${i}`);
    }
    expect(httpRequestMock).toHaveBeenCalledTimes(PLANTUML_CACHE_MAX_ENTRIES);
    await renderPlantUmlWithKroki("diagram-0"); // hit, refreshes recency
    expect(httpRequestMock).toHaveBeenCalledTimes(PLANTUML_CACHE_MAX_ENTRIES);
    await renderPlantUmlWithKroki(`diagram-${PLANTUML_CACHE_MAX_ENTRIES}`);
    expect(httpRequestMock).toHaveBeenCalledTimes(PLANTUML_CACHE_MAX_ENTRIES + 1);
    await renderPlantUmlWithKroki("diagram-1"); // evicted oldest
    expect(httpRequestMock).toHaveBeenCalledTimes(PLANTUML_CACHE_MAX_ENTRIES + 2);
  });

  it("rejects pre-aborted signals without issuing a request and does not cache aborted results", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(renderPlantUmlWithKroki("aborted", controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(httpRequestMock).not.toHaveBeenCalled();

    const c2 = new AbortController();
    let resolve!: (v: ReturnType<typeof svgResponse>) => void;
    httpRequestMock.mockImplementation(() => new Promise((r) => { resolve = r; }));
    const pending = renderPlantUmlWithKroki("late", c2.signal);
    c2.abort();
    resolve(svgResponse("late"));
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    httpRequestMock.mockResolvedValue(svgResponse("late-retry"));
    expect(await renderPlantUmlWithKroki("late")).toContain("late-retry");
    expect(httpRequestMock).toHaveBeenCalledTimes(2);
  });
});
