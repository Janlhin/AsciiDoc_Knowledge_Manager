/**
 * Guest-side bootstrap for the composed phase 3 iframe bridges.
 *
 * The generated fragment is injected into `buildSandboxDocument` before the
 * frozen `geode` facade is sealed. It defines the four guest bridge APIs
 * (`vault`, `network`/`clipboard`, `ui`) as non-enumerable properties so the
 * enumerable `geode` key set stays identical to the phase 2 whitelist while
 * every bridge remains reachable through the frozen facade.
 *
 * All four bridges share one `geode.call("ready")` capability probe, use
 * structured-clone data only, and normalize errors to the same
 * `{ name, message }` / `{ ok: false, code, message }` contract as the host.
 */
import { SANDBOX_UI_HANDLE_CONTRACT, SANDBOX_UI_MESSAGE_TYPE, SANDBOX_UI_METHOD_CAPABILITIES } from "./sandboxUiBridge";
import { SANDBOX_NETWORK_ERROR_CODES } from "./sandboxNetworkBridge";
import { SANDBOX_RESERVED_DOT_DIRS, SANDBOX_WRITE_API_METHOD_MAP } from "./sandboxWriteBridge";

/** Error codes carried by the structured write-bridge results. */
export const SANDBOX_WRITE_GUEST_ERROR_CODES = Object.freeze({
  INVALID_PATH: "INVALID_PATH",
  INVALID_PAYLOAD: "INVALID_PAYLOAD",
  CAPABILITY_DENIED: "CAPABILITY_DENIED",
  UNKNOWN_METHOD: "UNKNOWN_METHOD",
  NOT_FOUND: "NOT_FOUND",
  ALREADY_EXISTS: "ALREADY_EXISTS",
  CONFLICT: "CONFLICT",
  FORMAT_CONTRACT: "FORMAT_CONTRACT",
  IO_ERROR: "IO_ERROR",
} as const);

export interface Phase3GuestBridgeBootstrapOptions {
  /** Channel token used by the framed UI bridge envelopes. */
  uiChannel: string;
  /** Effective permissions reported to the guest by `geode.call("ready")`. */
  effectivePermissions: readonly string[];
  /** Guest callback execution budget in milliseconds. */
  callbackTimeoutMs?: number;
}

/** Build the inline guest bridge bootstrap fragment. */
export function buildPhase3GuestBridgeBootstrap(options: Phase3GuestBridgeBootstrapOptions): string {
  const config = {
    uiType: SANDBOX_UI_MESSAGE_TYPE,
    uiChannel: options.uiChannel,
    effective: [...options.effectivePermissions],
    writeMethods: Object.values(SANDBOX_WRITE_API_METHOD_MAP),
    writeCodes: SANDBOX_WRITE_GUEST_ERROR_CODES,
    reservedDirs: [...SANDBOX_RESERVED_DOT_DIRS],
    netCodes: SANDBOX_NETWORK_ERROR_CODES,
    uiMethods: Object.keys(SANDBOX_UI_METHOD_CAPABILITIES),
    uiCapabilities: SANDBOX_UI_METHOD_CAPABILITIES,
    contract: SANDBOX_UI_HANDLE_CONTRACT,
    callbackTimeoutMs: options.callbackTimeoutMs ?? SANDBOX_UI_HANDLE_CONTRACT.defaultCallbackTimeoutMs,
  };
  return String.raw`  var BRIDGE = ${JSON.stringify(config)};
  var bridgeDisposed = false;
  var bridgeReadyPromise = null;
  var bridgeEffective = null;
  var bridgeTimers = Object.create(null);
  var bridgeSeq = 0;
  var bridgePending = Object.create(null);
  var bridgePendingSeq = 0;

  function bridgeError(name, message) {
    var err = new Error(message);
    err.name = name;
    return err;
  }
  function bridgeCloneable(value) {
    if (typeof globalThis.structuredClone === "function") {
      try {
        globalThis.structuredClone(value);
        return true;
      } catch {
        return false;
      }
    }
    return true;
  }
  function bridgePlain(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    var proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  }
  function bridgeReady() {
    if (bridgeDisposed) return Promise.reject(bridgeError(BRIDGE.netCodes.DISPOSED, "sandbox bridge is disposed"));
    if (bridgeEffective !== null) return Promise.resolve(bridgeEffective);
    if (!bridgeReadyPromise) {
      bridgeReadyPromise = core.call("ready").then(function (result) {
        var effective = result && typeof result === "object" && Array.isArray(result.effective)
          ? new Set(result.effective.filter(function (p) { return typeof p === "string"; }))
          : new Set();
        bridgeEffective = effective;
        return effective;
      }, function (err) {
        bridgeReadyPromise = null;
        throw bridgeError(BRIDGE.netCodes.PROTOCOL, (err && err.message) || "invalid capability response");
      });
    }
    return bridgeReadyPromise;
  }
  function bridgeHasCapability(permission) {
    return bridgeReady().then(function (effective) { return effective.has(permission); });
  }
  function bridgeTrack() {
    var id = ++bridgePendingSeq;
    var entry = { reject: function () {} };
    var disposed = new Promise(function (_, reject) {
      entry.reject = reject;
    });
    bridgePending[id] = entry;
    return {
      id: id,
      disposed: disposed,
      settle: function () { delete bridgePending[id]; }
    };
  }
  function bridgeTrackResult(tracked, promise, disposedError) {
    var guard = tracked.disposed.then(null, function (err) {
      throw disposedError ? disposedError(err) : err;
    });
    return Promise.race([promise, guard]).finally(tracked.settle);
  }
  function bridgeDisposePending() {
    var ids = Object.keys(bridgePending);
    for (var i = 0; i < ids.length; i++) {
      var entry = bridgePending[ids[i]];
      delete bridgePending[ids[i]];
      entry.reject(bridgeError(BRIDGE.netCodes.DISPOSED, "sandbox bridge is disposed"));
    }
  }
  function bridgeWriteFailure(code, message) {
    return { ok: false, code: code, message: message };
  }
  function normalizeReservedSegment(segment) {
    var decoded;
    try { decoded = decodeURIComponent(segment); } catch (e) { decoded = segment; }
    return decoded.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
  }
  var reservedDirs = BRIDGE.reservedDirs.map(normalizeReservedSegment);
  function bridgeWriteRequest(method, params) {
    if (bridgeDisposed) return Promise.resolve(bridgeWriteFailure(BRIDGE.writeCodes.IO_ERROR, "sandbox write api disposed"));
    if (!bridgeCloneable(params)) return Promise.resolve(bridgeWriteFailure(BRIDGE.writeCodes.INVALID_PAYLOAD, "payload is not structured-cloneable"));
    var tracked = bridgeTrack();
    // Capability enforcement stays on the host gate: the ready probe confirms
    // the shared contract, while the host emits an observable denial before
    // any backend call happens.
    return bridgeTrackResult(tracked, bridgeReady().then(function () {
      if (bridgeDisposed) return bridgeWriteFailure(BRIDGE.writeCodes.IO_ERROR, "sandbox write api disposed");
      return core.call(method, params).then(null, function (err) {
        var name = (err && err.name) || "";
        var code = Object.prototype.hasOwnProperty.call(BRIDGE.writeCodes, name)
          ? name
          : name === "CapabilityDeniedError"
            ? BRIDGE.writeCodes.CAPABILITY_DENIED
            : BRIDGE.writeCodes.IO_ERROR;
        return bridgeWriteFailure(code, (err && err.message) || "sandbox write request failed");
      });
    }, function (err) {
      return bridgeWriteFailure(BRIDGE.writeCodes.IO_ERROR, (err && err.message) || "capability probe failed");
    }));
  }
  function bridgeWritePath(path) {
    if (typeof path !== "string" || path === "" || path === "." || path === ".." ||
        path[0] === "/" || path[0] === "\\" || /^[A-Za-z]:[\\/]/.test(path) ||
        path.split(/[\\/]/).indexOf("..") >= 0 || /[\u0000-\u001f\u007f]/.test(path)) {
      return false;
    }
    var segments = path.split(/[\\/]/);
    for (var i = 0; i < segments.length; i++) {
      if (reservedDirs.indexOf(normalizeReservedSegment(segments[i])) >= 0) return false;
    }
    return true;
  }
  var writeApi = Object.freeze({
    read: function (path) {
      return bridgeWritePath(path)
        ? bridgeWriteRequest(BRIDGE.writeMethods[0], { path: path })
        : Promise.resolve(bridgeWriteFailure(BRIDGE.writeCodes.INVALID_PATH, "path must be a relative path inside the vault"));
    },
    getBaseline: function (path) {
      return bridgeWritePath(path)
        ? bridgeWriteRequest(BRIDGE.writeMethods[1], { path: path })
        : Promise.resolve(bridgeWriteFailure(BRIDGE.writeCodes.INVALID_PATH, "path must be a relative path inside the vault"));
    },
    create: function (path, content) {
      if (!bridgeWritePath(path)) return Promise.resolve(bridgeWriteFailure(BRIDGE.writeCodes.INVALID_PATH, "path must be a relative path inside the vault"));
      if (typeof content !== "string") return Promise.resolve(bridgeWriteFailure(BRIDGE.writeCodes.INVALID_PAYLOAD, "content must be a string"));
      return bridgeWriteRequest(BRIDGE.writeMethods[2], { path: path, content: content });
    },
    modify: function (path, content, baseline) {
      if (!bridgeWritePath(path)) return Promise.resolve(bridgeWriteFailure(BRIDGE.writeCodes.INVALID_PATH, "path must be a relative path inside the vault"));
      if (typeof content !== "string") return Promise.resolve(bridgeWriteFailure(BRIDGE.writeCodes.INVALID_PAYLOAD, "content must be a string"));
      return bridgeWriteRequest(BRIDGE.writeMethods[3], { path: path, content: content, baseline: baseline });
    },
    rename: function (oldPath, newPath) {
      if (!bridgeWritePath(oldPath) || !bridgeWritePath(newPath)) return Promise.resolve(bridgeWriteFailure(BRIDGE.writeCodes.INVALID_PATH, "path must be a relative path inside the vault"));
      return bridgeWriteRequest(BRIDGE.writeMethods[4], { oldPath: oldPath, newPath: newPath });
    },
    delete: function (path) {
      return bridgeWritePath(path)
        ? bridgeWriteRequest(BRIDGE.writeMethods[5], { path: path })
        : Promise.resolve(bridgeWriteFailure(BRIDGE.writeCodes.INVALID_PATH, "path must be a relative path inside the vault"));
    },
    createFolder: function (path) {
      return bridgeWritePath(path)
        ? bridgeWriteRequest(BRIDGE.writeMethods[6], { path: path })
        : Promise.resolve(bridgeWriteFailure(BRIDGE.writeCodes.INVALID_PATH, "path must be a relative path inside the vault"));
    },
    dispose: function () {
      bridgeDisposePending();
    }
  });

  function bridgeNetworkError(code, message) {
    return bridgeError(code, message);
  }
  function bridgeHttpUrl(value) {
    if (typeof value !== "string" || value === "" || value.trim() !== value || !/^https?:\/\//i.test(value)) return false;
    try {
      var parsed = new URL(value);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch (_) { return false; }
  }
  function bridgeNetworkParams(request) {
    if (!bridgeCloneable(request)) throw bridgeNetworkError(BRIDGE.netCodes.NON_CLONEABLE, "request must be structured-cloneable data");
    var obj = typeof request === "string" ? { url: request } : request;
    if (!bridgePlain(obj)) throw bridgeNetworkError(BRIDGE.netCodes.INVALID_PARAMS, "requestUrl requires a plain parameter object");
    var allowed = { url: true, method: true, headers: true, contentType: true, bodyText: true, bodyBase64: true };
    var keys = Object.keys(obj);
    for (var i = 0; i < keys.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(allowed, keys[i])) {
        throw bridgeNetworkError(BRIDGE.netCodes.INVALID_PARAMS, "requestUrl rejects unknown parameter \"" + keys[i] + "\"");
      }
    }
    if (!bridgeHttpUrl(obj.url)) throw bridgeNetworkError(BRIDGE.netCodes.INVALID_URL, "requestUrl requires an absolute http/https url");
    return obj;
  }
  function bridgeNetworkRequest(method, params, permission, failureCode) {
    if (bridgeDisposed) return Promise.reject(bridgeNetworkError(BRIDGE.netCodes.DISPOSED, "sandbox network bridge is disposed"));
    var tracked = bridgeTrack();
    return bridgeTrackResult(tracked, bridgeHasCapability(permission).then(function (allowed) {
      if (bridgeDisposed) throw bridgeNetworkError(BRIDGE.netCodes.DISPOSED, "sandbox network bridge is disposed");
      if (!allowed) throw bridgeNetworkError(BRIDGE.netCodes.CAPABILITY_DENIED, "sandbox capability \"" + permission + "\" is not declared");
      return core.call(method, params);
    }).then(function (result) {
      if (!bridgeCloneable(result)) throw bridgeNetworkError(BRIDGE.netCodes.NON_CLONEABLE, "response is not structured-cloneable");
      return result;
    }, function (err) {
      if (err && err.name && Object.keys(BRIDGE.netCodes).some(function (k) { return BRIDGE.netCodes[k] === err.name; })) throw err;
      var name = err && err.name === "CapabilityDeniedError" ? BRIDGE.netCodes.CAPABILITY_DENIED : failureCode;
      throw bridgeNetworkError(name, (err && err.message) || "sandbox network request failed");
    }));
  }
  var clipboardApi = Object.freeze({
    writeText: function (text) {
      if (typeof text !== "string") return Promise.reject(bridgeNetworkError(BRIDGE.netCodes.INVALID_PARAMS, "clipboard.writeText requires a string text"));
      return bridgeNetworkRequest("clipboard.writeText", { text: text }, "clipboard", BRIDGE.netCodes.CLIPBOARD_FAILED).then(function () {});
    }
  });
  var networkApi = Object.freeze({
    requestUrl: function (request) {
      var params;
      try { params = bridgeNetworkParams(request); }
      catch (err) { return Promise.reject(err); }
      return bridgeNetworkRequest("requestUrl", params, "network", BRIDGE.netCodes.TRANSPORT);
    },
    clipboard: clipboardApi,
    dispose: function () { bridgeDisposePending(); }
  });

  function bridgeUiError(code, message) {
    var err = bridgeError("SandboxUiProtocolError", message);
    err.code = code;
    return err;
  }
  function bridgeUiCall(method, params) {
    if (bridgeDisposed) return Promise.reject(bridgeUiError("DISPOSED", "sandbox UI bridge is disposed"));
    if (BRIDGE.uiMethods.indexOf(method) < 0) return Promise.reject(bridgeUiError("UNKNOWN_METHOD", "unknown sandbox UI method \"" + method + "\""));
    if (!bridgeCloneable(params ?? null)) return Promise.reject(bridgeUiError("NON_CLONEABLE_PAYLOAD", "guest UI request must be structured-cloneable data"));
    // Confirm the same ready/capability probe used by the other three bridges.
    var tracked = bridgeTrack();
    return bridgeTrackResult(tracked, bridgeReady().then(function () { return core.call(method, params ?? {}); }).then(function (response) {
      if (!bridgeCloneable(response ?? null)) throw bridgeUiError("NON_CLONEABLE_PAYLOAD", "guest UI response is not structured-cloneable");
      return response;
    }, function (err) {
      if (err && err.name === "SandboxUiProtocolError") throw err;
      var code = err && err.name ? err.name : "TRANSPORT_UNAVAILABLE";
      throw bridgeUiError(code, (err && err.message) || "sandbox UI request failed");
    }), function (err) {
      return bridgeUiError("DISPOSED", (err && err.message) || "sandbox UI bridge is disposed");
    });
  }
  function bridgeUiRejectUnbridged(name) {
    throw bridgeUiError("UNBRIDGED_DOM_API", "\"" + name + "\" constructs or requires live DOM/host objects and is not bridged across the iframe boundary");
  }
  function bridgeUiHandleId(id) {
    if (typeof id !== "string" || id === "" || id.trim() !== id || /[\u0000-\u001f]/.test(id)) {
      throw bridgeUiError("INVALID_HANDLE", "handle id must be a plain non-empty string");
    }
    return id;
  }
  function bridgeUiText(text, label) {
    if (typeof text !== "string") throw bridgeUiError("INVALID_DESCRIPTION", label + " must be a string");
    if (text.length > BRIDGE.contract.maxTextLength) throw bridgeUiError("INVALID_DESCRIPTION", label + " exceeds the length limit");
    return text;
  }
  function bridgeUiDescription(value) {
    var obj = bridgePlain(value) ? value : null;
    if (!obj) throw bridgeUiError("INVALID_DESCRIPTION", "UI description must be a plain object");
    return {
      title: obj.title === undefined ? "" : bridgeUiText(obj.title, "description.title"),
      text: bridgeUiText(obj.text, "description.text")
    };
  }
  function bridgeUiTimerFire(handleId, fireId, payload) {
    var callback = bridgeTimers[handleId];
    if (typeof callback !== "function") {
      return Promise.resolve({
        handleId: handleId, fireId: fireId, ok: false,
        error: { name: "SandboxUiProtocolError", message: "unknown timer handle \"" + handleId + "\"" }
      });
    }
    var timer = null;
    var timedOut = new Promise(function (_, reject) {
      timer = setTimeout(function () {
        reject(bridgeError("SandboxUiTimeoutError", "sandbox UI callback \"ui.timer.fire\" timed out after " + BRIDGE.callbackTimeoutMs + "ms"));
      }, BRIDGE.callbackTimeoutMs);
    });
    return Promise.race([Promise.resolve().then(function () { return callback(payload ?? null); }), timedOut])
      .then(function () { return { handleId: handleId, fireId: fireId, ok: true }; }, function (err) {
        return {
          handleId: handleId, fireId: fireId, ok: false,
          error: { name: (err && err.name) || "Error", message: (err && err.message) || String(err) }
        };
      }).finally(function () { if (timer !== null) clearTimeout(timer); });
  }
  var uiApi = Object.freeze({
    capabilities: Object.freeze(BRIDGE.uiCapabilities),
    handleContract: BRIDGE.contract,
    get pendingTimerCount() { return Object.keys(bridgeTimers).length; },
    addStatusBarItem: function (text) {
      var id = "status:" + (++bridgeSeq);
      return bridgeUiCall("ui.statusBar.setText", { id: id, text: bridgeUiText(text ?? "", "status text") }).then(function () { return id; });
    },
    setStatusBarText: function (id, text) {
      return bridgeUiCall("ui.statusBar.setText", { id: bridgeUiHandleId(id), text: bridgeUiText(text, "status text") });
    },
    removeStatusBarItem: function (id) {
      delete bridgeTimers[bridgeUiHandleId(id)];
      return bridgeUiCall("ui.releaseHandle", { id: id });
    },
    showNotice: function (message, durationMs) {
      return bridgeUiCall("ui.notice.show", {
        description: { text: bridgeUiText(message, "description.text") },
        durationMs: durationMs ?? null
      });
    },
    showPanel: function (id, description) {
      return bridgeUiCall("ui.panel.set", { id: bridgeUiHandleId(id), description: bridgeUiDescription(description) });
    },
    updatePanel: function (id, description) {
      return bridgeUiCall("ui.panel.set", { id: bridgeUiHandleId(id), description: bridgeUiDescription(description) });
    },
    removePanel: function (id) { return bridgeUiCall("ui.releaseHandle", { id: bridgeUiHandleId(id) }); },
    registerView: function (type, description) {
      var id = bridgeUiHandleId(type);
      return bridgeUiCall("ui.view.register", { id: id, description: bridgeUiDescription(description) }).then(function () { return id; });
    },
    addSettingTab: function (id, description) {
      return bridgeUiCall("ui.settingTab.register", { id: bridgeUiHandleId(id), description: bridgeUiDescription(description) }).then(function () { return id; });
    },
    registerInterval: function (callback, intervalMs, payload) {
      if (typeof callback !== "function") return Promise.reject(bridgeUiError("INVALID_DESCRIPTION", "interval callback must be a function"));
      if (typeof intervalMs !== "number" || !Number.isFinite(intervalMs) ||
          intervalMs < BRIDGE.contract.minIntervalMs || intervalMs > BRIDGE.contract.maxIntervalMs) {
        return Promise.reject(bridgeUiError("INVALID_DESCRIPTION", "intervalMs is outside the supported range"));
      }
      var id = "timer:" + (++bridgeSeq);
      bridgeTimers[id] = callback;
      return bridgeUiCall("ui.timer.register", { id: id, intervalMs: intervalMs, payload: payload ?? null }).then(function () { return id; }, function (err) {
        delete bridgeTimers[id];
        throw err;
      });
    },
    unregisterInterval: function (id) {
      delete bridgeTimers[bridgeUiHandleId(id)];
      return bridgeUiCall("ui.releaseHandle", { id: id });
    },
    releaseHandle: function (id) {
      delete bridgeTimers[bridgeUiHandleId(id)];
      return bridgeUiCall("ui.releaseHandle", { id: id });
    },
    disposeAll: function () {
      bridgeTimers = Object.create(null);
      return bridgeUiCall("ui.disposeAll", {});
    },
    handleTimerFire: bridgeUiTimerFire,
    handleMessage: function (envelope) {
      if (!envelope || envelope.type !== BRIDGE.uiType || envelope.channel !== BRIDGE.uiChannel ||
          envelope.direction !== "event" || envelope.method !== "ui.timer.fire") {
        return Promise.resolve(false);
      }
      var params = bridgePlain(envelope.params) ? envelope.params : null;
      if (!params) return Promise.resolve(false);
      return bridgeUiTimerFire(String(params.handleId ?? ""), String(params.fireId ?? ""), params.payload).then(function (outcome) {
        window.parent.postMessage({
          type: BRIDGE.uiType,
          channel: BRIDGE.uiChannel,
          id: outcome.fireId,
          direction: "response",
          method: "ui.timer.result",
          ok: outcome.ok,
          result: outcome.ok ? null : undefined,
          error: outcome.error
        }, "*");
        return true;
      });
    },
    createEl: function () { bridgeUiRejectUnbridged("createEl"); },
    createDiv: function () { bridgeUiRejectUnbridged("createDiv"); },
    createSpan: function () { bridgeUiRejectUnbridged("createSpan"); },
    createFragment: function () { bridgeUiRejectUnbridged("createFragment"); },
    createSvg: function () { bridgeUiRejectUnbridged("createSvg"); },
    addRibbonIcon: function () { bridgeUiRejectUnbridged("addRibbonIcon"); },
    registerEditorSuggest: function () { bridgeUiRejectUnbridged("registerEditorSuggest"); },
    registerMarkdownPostProcessor: function () { bridgeUiRejectUnbridged("registerMarkdownPostProcessor"); }
  });

  var baseResetGuest = resetGuest;
  resetGuest = function () {
    bridgeDisposed = true;
    try { writeApi.dispose(); } catch (_) {}
    try { networkApi.dispose(); } catch (_) {}
    bridgeTimers = Object.create(null);
    bridgeDisposePending();
    baseResetGuest();
  };
  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || typeof data !== "object" || data.type !== BRIDGE.uiType || data.channel !== BRIDGE.uiChannel) return;
    if (data.direction !== "event" || data.method !== "ui.timer.fire") return;
    void uiApi.handleMessage(data);
  });
  Object.defineProperty(geodeFacade, "vault", { value: writeApi, enumerable: false, writable: false, configurable: false });
  Object.defineProperty(geodeFacade, "network", { value: networkApi, enumerable: false, writable: false, configurable: false });
  Object.defineProperty(geodeFacade, "clipboard", { value: clipboardApi, enumerable: false, writable: false, configurable: false });
  Object.defineProperty(geodeFacade, "ui", { value: uiApi, enumerable: false, writable: false, configurable: false });
`;
}
