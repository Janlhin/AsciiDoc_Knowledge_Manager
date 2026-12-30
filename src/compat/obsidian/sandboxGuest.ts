/**
 * Guest-side read-only Obsidian compatibility runtime for isolated iframes.
 *
 * The generated script is injected as `pluginSource` into `SandboxHost` and
 * runs entirely inside the opaque-origin frame:
 *  - provides CommonJS `require` / `module` / `exports` for `main.js` as an
 *    inline script (no host-realm evaluation, no `eval` / `new Function`);
 *  - exposes a frozen read-only `obsidian` module with a `Plugin` base class,
 *    command / event registration and a string-only vault data facade;
 *  - routes every host interaction through the frozen phase-2 `geode` facade
 *    so the host capability gate sees it;
 *  - rejects every unbridged API (writes, network, DOM/UI, status bar,
 *    timers, data.json, other modules) with a named `SandboxProtocolError`.
 *
 * No function, DOM node or live host object crosses the message boundary.
 */
import { SANDBOX_EVENT_WHITELIST, SANDBOX_MESSAGE_TYPE } from "@core/pluginSandbox";

export interface ObsidianGuestOptions {
  /** Manifest id, used for diagnostics and command namespace derivation. */
  pluginId: string;
  /** Raw `main.js` source, embedded as an inline CommonJS body in the frame. */
  mainJs: string;
  /** Plain manifest data passed to the plugin constructor (no live references). */
  manifest: Readonly<Record<string, unknown>>;
  /** Normalized permissions declared by the manifest (read-only subset). */
  permissions: readonly string[];
  /** Optional plain vault name string for `app.vault.getName()`. */
  vaultName?: string;
  /** Install the composed phase 3 write / network / UI guest APIs. */
  phase3?: boolean;
}

/** Build the iframe-side source injected into `buildSandboxDocument`. */
export function buildObsidianGuestSource(options: ObsidianGuestOptions): string {
  const config = {
    pluginId: options.pluginId,
    manifest: options.manifest,
    permissions: [...options.permissions],
    vaultName: options.vaultName ?? "",
    hostEvents: [...SANDBOX_EVENT_WHITELIST],
    messageType: SANDBOX_MESSAGE_TYPE,
    phase3: options.phase3 === true,
  };
  return String.raw`(function () {
  "use strict";
  var CONFIG = ${JSON.stringify(config)};
  var GEODE = globalThis.geode;
  if (!GEODE || typeof GEODE.call !== "function") {
    throw new Error("isolated Obsidian runtime requires the frozen geode facade");
  }
  var HOST_EVENT_SET = Object.create(null);
  CONFIG.hostEvents.forEach(function (name) { HOST_EVENT_SET[name] = true; });
  var VAULT_EVENT_MAP = {
    "create": "file:created",
    "modify": "file:modified",
    "delete": "file:deleted",
    "rename": "file:renamed",
    "changed": "vault:changed"
  };
  var METADATA_EVENT_MAP = {
    "changed": "metadata:updated",
    "resolved": "metadata:updated"
  };
  var WORKSPACE_EVENT_MAP = {
    "file-open": "active-file:changed",
    "active-leaf-change": "active-file:changed",
    "layout-change": "vault:changed"
  };
  var subscriptions = Object.create(null);
  var subSeq = 0;
  var localSeq = 0;
  var themeDark = false;

  function protocolError(message) {
    var err = new Error(message);
    err.name = "SandboxProtocolError";
    return err;
  }
  function deny(api) {
    throw protocolError("unbridged API \"" + api + "\" is not available in the isolated read-only Obsidian runtime");
  }
  function uiDeny(api) {
    var err = new Error("\"" + api + "\" constructs or requires live DOM/host objects and is not bridged across the iframe boundary");
    err.name = "SandboxUiProtocolError";
    err.code = "UNBRIDGED_DOM_API";
    throw err;
  }
  function mapEvent(map, name) {
    if (typeof name !== "string") throw protocolError("event name must be a string");
    if (Object.prototype.hasOwnProperty.call(map, name)) return map[name];
    if (Object.prototype.hasOwnProperty.call(HOST_EVENT_SET, name)) return name;
    throw protocolError("event \"" + name + "\" is not on the read-only event whitelist");
  }
  function subscribe(hostEvent, callback) {
    if (typeof callback !== "function") throw protocolError("event handler must be a function");
    var pending = GEODE.onEvent(hostEvent, function (payload) {
      if (hostEvent === "theme:changed" && payload && typeof payload.theme === "string") {
        themeDark = payload.theme === "dark";
      }
      callback(payload);
    });
    var ref = {
      off: function () {
        return pending.then(function (hostId) {
          var entry = subscriptions[hostId];
          delete subscriptions[hostId];
          return GEODE.offEvent(hostId);
        }).catch(function () { return false; });
      }
    };
    pending.then(function (hostId) {
      subscriptions[hostId] = ref;
    }, function (err) {
      console.error("[obsidian-sandbox] event subscription failed: " + (err && err.message ? err.message : String(err)));
    });
    return ref;
  }
  function readOnlyFacade(target, label) {
    return new Proxy(target, {
      get: function (obj, prop, receiver) {
        if (Object.prototype.hasOwnProperty.call(obj, prop)) return Reflect.get(obj, prop, receiver);
        if (typeof prop !== "string") return undefined;
        deny(label + "." + prop);
      }
    });
  }
  function pathOf(file) {
    if (typeof file === "string") return file;
    if (file && typeof file === "object" && typeof file.path === "string") return file.path;
    throw protocolError("vault path must be a string");
  }

  /* ---- host-backed read-only Events adapter (maps obsidian names to whitelist) ---- */
  function makeHostEvents(map, label) {
    var refs = Object.create(null);
    var facade = {
      on: function (name, callback) {
        if (typeof callback !== "function") throw protocolError("event handler must be a function");
        var ref = subscribe(mapEvent(map, name), callback);
        var close = ref.off;
        var localId = "e:" + (++localSeq);
        ref.event = name;
        ref.callback = callback;
        ref.off = function () {
          delete refs[localId];
          return close();
        };
        refs[localId] = ref;
        return ref;
      },
      off: function (name, callback) {
        Object.keys(refs).forEach(function (key) {
          var ref = refs[key];
          if (ref.event === name && (callback === undefined || ref.callback === callback)) {
            ref.off();
          }
        });
      },
      offref: function (ref) { return ref && typeof ref.off === "function" ? ref.off() : Promise.resolve(); },
      offall: function () {
        Object.keys(refs).forEach(function (key) { refs[key].off(); });
      },
      trigger: function () { deny(label + ".trigger"); }
    };
    return readOnlyFacade(Object.freeze(facade), label);
  }

  function SandboxEvents() {
    var impl = makeHostEvents(VAULT_EVENT_MAP, "Events");
    Object.defineProperty(this, "_impl", { value: impl });
  }
  SandboxEvents.prototype.on = function (name, callback) { return this._impl.on(name, callback); };
  SandboxEvents.prototype.off = function (name, callback) { return this._impl.off(name, callback); };
  SandboxEvents.prototype.offref = function (ref) { return this._impl.offref(ref); };
  SandboxEvents.prototype.offall = function () { return this._impl.offall(); };
  SandboxEvents.prototype.trigger = function () { deny("Events.trigger"); };

  function SandboxComponent() {
    this._disposers = [];
  }
  SandboxComponent.prototype.register = function (disposer) {
    if (typeof disposer !== "function") throw protocolError("register requires a disposer function");
    this._disposers.push(disposer);
    return disposer;
  };
  SandboxComponent.prototype.registerEvent = function (events, name, callback) {
    if (!events || typeof events.on !== "function") throw protocolError("registerEvent requires an Events instance");
    var ref = events.on(name, callback);
    this.register(function () { return ref.off(); });
    return ref;
  };
  SandboxComponent.prototype.load = function () {};
  SandboxComponent.prototype.onload = function () {};
  SandboxComponent.prototype.unload = function () {
    var disposers = this._disposers.splice(0);
    for (var i = 0; i < disposers.length; i++) {
      try { disposers[i](); } catch (err) {
        console.error("[obsidian-sandbox] disposer threw: " + (err && err.message ? err.message : String(err)));
      }
    }
    if (typeof this.onunload === "function") this.onunload();
  };
  SandboxComponent.prototype.onunload = function () {};

  function SandboxPlugin(app, manifest) {
    SandboxComponent.call(this);
    this.app = app;
    this.manifest = manifest;
    this._commandDisposers = Object.create(null);
  }
  SandboxPlugin.prototype = Object.create(SandboxComponent.prototype);
  SandboxPlugin.prototype.constructor = SandboxPlugin;
  SandboxPlugin.prototype.addCommand = function (command) {
    var self = this;
    if (!command || typeof command !== "object" || Array.isArray(command)) {
      throw protocolError("addCommand requires a command object");
    }
    if (typeof command.id !== "string" || command.id === "" ||
        typeof command.name !== "string" || command.name === "") {
      throw protocolError("addCommand requires non-empty string id and name");
    }
    if (Object.prototype.hasOwnProperty.call(command, "hotkeys")) {
      throw protocolError("hotkeys are not allowed in the isolated read-only Obsidian runtime");
    }
    if (Object.prototype.hasOwnProperty.call(command, "editorCallback") ||
        Object.prototype.hasOwnProperty.call(command, "editorCheckCallback")) {
      throw protocolError("editor commands are not bridged in the isolated read-only Obsidian runtime");
    }
    if (typeof command.callback !== "function") {
      throw protocolError("command \"" + command.id + "\" requires a callback function");
    }
    if (Object.prototype.hasOwnProperty.call(self._commandDisposers, command.id)) {
      throw protocolError("command \"" + command.id + "\" is already registered");
    }
    return GEODE.registerCommand(command.id, function (params) {
      return command.callback(params);
    }, { name: command.name }).then(function (reg) {
      var entry = {
        unregister: function () {
          delete self._commandDisposers[command.id];
          return reg.unregister();
        }
      };
      self._commandDisposers[command.id] = entry;
      self.register(function () {
        if (self._commandDisposers[command.id] !== entry) return Promise.resolve();
        delete self._commandDisposers[command.id];
        return reg.unregister();
      });
      return command;
    }, function (err) {
      delete self._commandDisposers[command.id];
      throw err;
    });
  };
  SandboxPlugin.prototype.removeCommand = function (commandId) {
    var entry = this._commandDisposers[commandId];
    if (!entry) return Promise.resolve();
    delete this._commandDisposers[commandId];
    return entry.unregister();
  };
  [
    "addStatusBarItem", "addRibbonIcon", "addSettingTab", "registerView",
    "registerEditorExtension", "registerMarkdownPostProcessor", "registerCodeBlockProcessor",
    "registerEditorSuggest", "registerHoverLinkSource", "registerInterval",
    "registerObsidianProtocolHandler", "registerCustomEditorSource", "registerGlobalCss",
    "createEl", "createDiv", "createSpan", "createFragment", "createSvg"
  ].forEach(function (name) {
    SandboxPlugin.prototype[name] = function () {
      if (CONFIG.phase3) uiDeny("Plugin." + name);
      else deny("Plugin." + name);
    };
  });
  ["loadData", "saveData"].forEach(function (name) {
    SandboxPlugin.prototype[name] = function () { deny("Plugin." + name); };
  });
  if (CONFIG.phase3) {
    SandboxPlugin.prototype.addStatusBarItem = function (text) {
      return GEODE.ui.addStatusBarItem(text ?? "");
    };
    SandboxPlugin.prototype.setStatusBarText = function (id, text) {
      return GEODE.ui.setStatusBarText(id, text);
    };
    SandboxPlugin.prototype.removeStatusBarItem = function (id) {
      return GEODE.ui.removeStatusBarItem(id);
    };
    SandboxPlugin.prototype.registerInterval = function (callback, intervalMs) {
      return GEODE.ui.registerInterval(callback, intervalMs);
    };
  }

  var vaultEvents = makeHostEvents(VAULT_EVENT_MAP, "app.vault");
  var vaultMembers = {
    read: function (file) { return GEODE.call("vault.read", { path: pathOf(file) }); },
    cachedRead: function (file) { return GEODE.call("vault.read", { path: pathOf(file) }); },
    getFiles: function () { return GEODE.call("vault.listFiles"); },
    getMarkdownFiles: function () {
      return GEODE.call("vault.listFiles").then(function (files) {
        return (Array.isArray(files) ? files : []).filter(function (p) { return /\.md$/i.test(p); });
      });
    },
    getName: function () { return CONFIG.vaultName; },
    on: vaultEvents.on,
    off: vaultEvents.off,
    offref: vaultEvents.offref,
    offall: vaultEvents.offall,
    trigger: vaultEvents.trigger
  };
  if (CONFIG.phase3) {
    vaultMembers.getBaseline = function (file) { return GEODE.vault.getBaseline(pathOf(file)); };
    vaultMembers.create = function (file, content) { return GEODE.vault.create(pathOf(file), content); };
    vaultMembers.modify = function (file, content, baseline) {
      return GEODE.vault.modify(pathOf(file), content, baseline);
    };
    vaultMembers.rename = function (file, newPath) { return GEODE.vault.rename(pathOf(file), newPath); };
    vaultMembers.delete = function (file) { return GEODE.vault.delete(pathOf(file)); };
    vaultMembers.createFolder = function (path) { return GEODE.vault.createFolder(path); };
    vaultMembers.readStructured = function (file) { return GEODE.vault.read(pathOf(file)); };
  }
  var vaultFacade = readOnlyFacade(Object.freeze(vaultMembers), "app.vault");

  var workspaceEvents = makeHostEvents(WORKSPACE_EVENT_MAP, "app.workspace");
  var workspaceFacade = readOnlyFacade(Object.freeze({
    on: workspaceEvents.on,
    off: workspaceEvents.off,
    offref: workspaceEvents.offref,
    offall: workspaceEvents.offall,
    trigger: workspaceEvents.trigger
  }), "app.workspace");

  var metadataEvents = makeHostEvents(METADATA_EVENT_MAP, "app.metadataCache");
  var metadataFacade = readOnlyFacade(Object.freeze({
    on: metadataEvents.on,
    off: metadataEvents.off,
    offref: metadataEvents.offref,
    offall: metadataEvents.offall,
    trigger: metadataEvents.trigger
  }), "app.metadataCache");

  var appMembers = {
    vault: vaultFacade,
    workspace: workspaceFacade,
    metadataCache: metadataFacade,
    commands: Object.freeze({}),
    plugins: Object.freeze({ enabledPlugins: new Set(), getPlugin: function () { return null; } }),
    isDarkMode: function () { return themeDark; },
    lastEvent: null
  };
  if (CONFIG.phase3) {
    appMembers.requestUrl = function (request) { return GEODE.network.requestUrl(request); };
  }
  var appFacade = readOnlyFacade(Object.freeze(appMembers), "app");

  var obsidianMembers = {
    Plugin: SandboxPlugin,
    Component: SandboxComponent,
    Events: SandboxEvents,
    normalizePath: function (path) {
      return typeof path === "string" ? path.replace(/\\/g, "/").replace(/^\/+/, "") : "";
    }
  };
  if (CONFIG.phase3) {
    obsidianMembers.requestUrl = function (request) { return GEODE.network.requestUrl(request); };
    obsidianMembers.Notice = function (message) {
      return GEODE.ui.showNotice(String(message));
    };
  }
  var obsidianModule = new Proxy(Object.freeze(obsidianMembers), {
    get: function (obj, prop, receiver) {
      if (typeof prop !== "string") return undefined;
      if (Object.prototype.hasOwnProperty.call(obj, prop)) return Reflect.get(obj, prop, receiver);
      deny("obsidian." + prop);
    }
  });

  globalThis.addEventListener("message", function (event) {
    var data = event.data;
    if (data && data.type === CONFIG.messageType && data.direction === "request" &&
        data.method === "guest.dispose") {
      subscriptions = Object.create(null);
      if (CONFIG.phase3) {
        try { GEODE.vault.dispose(); } catch (_) {}
        try { GEODE.network.dispose(); } catch (_) {}
        try { Promise.resolve(GEODE.ui.disposeAll()).catch(function () {}); } catch (_) {}
      }
    }
  });

  var guestRequire = function (id) {
    if (id === "obsidian") return obsidianModule;
    throw protocolError("module \"" + String(id) + "\" is not available in the isolated read-only Obsidian runtime");
  };
  var moduleObj = { exports: {} };
  (function (require, module, exports) {
${options.mainJs}
  })(guestRequire, moduleObj, moduleObj.exports);

  var exported = moduleObj.exports;
  var candidate = exported && typeof exported === "object" && typeof exported.default === "function"
    ? exported.default : exported;
  if (typeof candidate !== "function") {
    throw protocolError("main.js did not export a plugin constructor (exports.default / module.exports)");
  }
  var instance = new candidate(appFacade, Object.freeze(CONFIG.manifest));
  if (typeof instance.onload !== "function") {
    throw protocolError("exported class does not extend obsidian.Plugin");
  }
  Promise.resolve().then(function () { return instance.onload(); }).then(function () {
    // Plugin registered its commands and event subscriptions inside the frame.
  }, function (err) {
    try { if (typeof instance.unload === "function") instance.unload(); } catch (_) {}
    console.error("[obsidian-sandbox] " + CONFIG.pluginId + " onload failed: " +
      (err && err.message ? err.message : String(err)));
  });
})();`;
}
