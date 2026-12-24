import type { Vault } from "./vault";
import type { MetadataIndex } from "./metadata";
import type { Workspace } from "./workspace";
import type { CommandRegistry } from "./commands";
import type { EventBus } from "./events";
import type { DocumentManager } from "./documents";

/**
 * Issue #70 / ADR-0007: typed service registry for the plugin layer.
 *
 * The core services below are the singletons already handed to plugins through
 * `AppHandle` (`vault`, `metadata`, `workspace`, `commands`, `events`,
 * `documents`); the registry is a name → implementation lookup over those same
 * objects — it does NOT copy them or stand up independent services. Plugins
 * declare which services they need through `GeodePlugin.inject`, and the
 * `PluginManager` keeps such a plugin disabled with a recorded `PluginIssue`
 * until every declared service is available.
 *
 * Boundary for this slice:
 *
 * - No lifecycle wiring between services and plugins, no scoped / per-plugin
 *   containers, no plugin-contributed services yet.
 * - `provide` / `withdraw` exist so later batches can layer service registration
 *   by plugins and teardown-on-withdraw on top of this module without reshaping
 * it.
 */
export interface ServiceMap {
  vault: Vault;
  metadata: MetadataIndex;
  workspace: Workspace;
  commands: CommandRegistry;
  events: EventBus;
  documents: DocumentManager;
}

/** A known core service name (keys of `ServiceMap`). */
export type ServiceName = keyof ServiceMap;

/**
 * Minimal name → implementation registry. Lookup is type-safe: `get(name)`
 * returns the `ServiceMap` entry for that name. An unknown name fails at
 * compile time; a registered-but-absent implementation throws at call time.
 */
export class ServiceRegistry {
  private readonly entries = new Map<ServiceName, unknown>();

  /** Register (or replace) the implementation for a service name. */
  provide<K extends ServiceName>(name: K, impl: ServiceMap[K]): void {
    this.entries.set(name, impl);
  }

  /** Whether a service implementation is currently registered. */
  has(name: ServiceName): boolean {
    return this.entries.has(name);
  }

  /** Look up a registered service; throws when the name has no implementation. */
  get<K extends ServiceName>(name: K): ServiceMap[K] {
    const impl = this.entries.get(name);
    if (impl === undefined) {
      throw new Error(`[pluginServices] service not registered: ${String(name)}`);
    }
    return impl as ServiceMap[K];
  }

  /** Remove a service registration. Returns whether one was present. */
  withdraw(name: ServiceName): boolean {
    return this.entries.delete(name);
  }
}
