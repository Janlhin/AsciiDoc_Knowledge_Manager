/**
 * Issue #458: Component.load() must await async children (and descendants) so
 * loadComponentAsync neither resolves early nor swallows child failures.
 */
import { describe, expect, it } from "vitest";
import { Component, loadComponentAsync } from "@compat/obsidian/component";

function deferred() {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  for (let i = 0; i < 4; i++) await Promise.resolve();
}

describe("Component async child load", () => {
  it("awaits an async child added after an await inside onload", async () => {
    const parentGate = deferred();
    const childGate = deferred();
    const events: string[] = [];

    class AsyncChild extends Component {
      async onload() {
        await childGate.promise;
        events.push("child");
      }
    }
    class Parent extends Component {
      async onload() {
        await parentGate.promise;
        this.addChild(new AsyncChild());
        events.push("parent");
      }
    }

    let settled = false;
    const loading = loadComponentAsync(new Parent()).then(() => {
      settled = true;
    });
    parentGate.resolve();
    await flushMicrotasks();
    expect(events).toEqual(["parent"]);
    expect(settled).toBe(false);

    childGate.resolve();
    await loading;
    expect(events).toEqual(["parent", "child"]);
    expect(settled).toBe(true);
  });

  it("awaits descendants when children are registered before load()", async () => {
    const gate = deferred();
    const events: string[] = [];

    class GrandChild extends Component {
      async onload() {
        await gate.promise;
        events.push("grandchild");
      }
    }
    class Child extends Component {
      async onload() {
        this.addChild(new GrandChild());
        events.push("child");
      }
    }
    class Parent extends Component {
      onload() {
        events.push("parent");
      }
    }

    const parent = new Parent();
    parent.addChild(new Child());
    let settled = false;
    const loading = loadComponentAsync(parent).then(() => {
      settled = true;
    });
    await flushMicrotasks();
    expect(events).toEqual(["parent", "child"]);
    expect(settled).toBe(false);

    gate.resolve();
    await loading;
    expect(events).toEqual(["parent", "child", "grandchild"]);
  });

  it("propagates an async child's onload failure to loadComponentAsync", async () => {
    const failure = new Error("child init failed");
    const gate = deferred();

    class FailingChild extends Component {
      async onload() {
        await gate.promise;
        throw failure;
      }
    }
    class Parent extends Component {
      async onload() {
        this.addChild(new FailingChild());
      }
    }

    const loading = loadComponentAsync(new Parent());
    gate.resolve();
    await expect(loading).rejects.toBe(failure);
  });
});
