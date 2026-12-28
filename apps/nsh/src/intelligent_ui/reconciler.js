(function (configJson, hostValidateTree) {
  "use strict";

  // Capture all required intrinsics BEFORE stripping dynamic constructors.
  const _Object = Object;
  const _Array = Array;
  const _Map = Map;
  const _Set = Set;
  const _JSON = JSON;
  const _Math = Math;
  const _Number = Number;
  const _String = String;
  const _Boolean = Boolean;
  const _Error = Error;
  const _TypeError = TypeError;
  const _RangeError = RangeError;
  const _SyntaxError = SyntaxError;
  const _ReferenceError = ReferenceError;
  const _EvalError = typeof EvalError === "function" ? EvalError : null;
  const _URIError = typeof URIError === "function" ? URIError : null;
  const _AggregateError = typeof AggregateError === "function" ? AggregateError : null;
  const _WeakMap = typeof WeakMap === "function" ? WeakMap : null;
  const _WeakSet = typeof WeakSet === "function" ? WeakSet : null;
  const _BigInt = typeof BigInt === "function" ? BigInt : null;
  const _Symbol = typeof Symbol === "function" ? Symbol : null;
  const _ObjectIs = _Object.is;
  const _ObjectCreate = _Object.create;
  const _ObjectKeys = _Object.keys;
  const _ObjectFreeze = _Object.freeze;
  const _ObjectIsFrozen = _Object.isFrozen;
  const _ObjectGetProto = _Object.getPrototypeOf;
  const _ObjectDefineProperty = _Object.defineProperty;
  const _HasOwn = _Object.prototype.hasOwnProperty;
  const _ArrIsArray = _Array.isArray;
  const _JSONParse = _JSON.parse;
  const _JSONStringify = _JSON.stringify;
  const _MathMin = _Math.min;
  const _MathMax = _Math.max;
  const _MathRound = _Math.round;
  const _MathAbs = _Math.abs;
  const _MathFloor = _Math.floor;
  const _MathCeil = _Math.ceil;
  const _NumIsFinite = _Number.isFinite;
  const _NumIsSafeInteger = _Number.isSafeInteger;
  const _Global = globalThis;

  // Capture ALL reachable function prototypes via prototype chain BEFORE deleting constructors.
  const _FnProto = _ObjectGetProto(function () {});
  const _GenFn = function* () {};
  const _GenFnProto = _ObjectGetProto(_GenFn);
  const _GenFnCtor = _GenFn.constructor;
  const _GenFnCtorProto = _GenFnCtor ? _GenFnCtor.prototype : null;
  const _GenInstProto = _ObjectGetProto(_GenFn());
  const _GenSharedProto = _GenInstProto ? _ObjectGetProto(_GenInstProto) : null;
  const _AsyncFnProto = _Global.AsyncFunction ? _Global.AsyncFunction.prototype : null;
  const _AsyncGenFnProto = _Global.AsyncGeneratorFunction
    ? _Global.AsyncGeneratorFunction.prototype
    : null;
  // Also catch async prototypes via syntax only if present on globalThis.
  const _AsyncFnOwnProto = _AsyncFnProto || null;
  const _AsyncGenFnOwnProto = _AsyncGenFnProto || null;

  function lockOut(target, prop) {
    if (!target) return;
    try {
      delete target[prop];
    } catch (_e) {}
    try {
      if (target[prop] !== undefined) {
        _ObjectDefineProperty(target, prop, {
          value: undefined,
          writable: false,
          configurable: false,
          enumerable: false,
        });
      }
    } catch (_e) {}
  }

  // Strip dynamic code constructors and ambient globals.
  lockOut(_Global, "eval");
  lockOut(_Global, "Function");
  lockOut(_Global, "AsyncFunction");
  lockOut(_Global, "GeneratorFunction");
  lockOut(_Global, "AsyncGeneratorFunction");
  lockOut(_Global, "Promise");
  lockOut(_Global, "setTimeout");
  lockOut(_Global, "setInterval");
  lockOut(_Global, "console");
  lockOut(_Global, "require");

  // Strip `.constructor` on Function, GeneratorFunction, Async variants, and Generator prototype.
  lockOut(_FnProto, "constructor");
  if (_GenFnProto) lockOut(_GenFnProto, "constructor");
  if (_GenFnCtorProto) lockOut(_GenFnCtorProto, "constructor");
  if (_GenSharedProto) lockOut(_GenSharedProto, "constructor");
  if (_GenInstProto) lockOut(_GenInstProto, "constructor");
  if (_AsyncFnOwnProto) lockOut(_AsyncFnOwnProto, "constructor");
  if (_AsyncGenFnOwnProto) lockOut(_AsyncGenFnOwnProto, "constructor");

  // Also capture iterator prototypes (Array/Map/Set/String + shared %IteratorPrototype%).
  const _SymIter = _Symbol && _Symbol.iterator ? _Symbol.iterator : null;
  const _ArrIterProto = _SymIter ? _ObjectGetProto([][_SymIter]()) : null;
  const _SharedIterProto = _ArrIterProto ? _ObjectGetProto(_ArrIterProto) : null;
  const _MapIterProto = _SymIter ? _ObjectGetProto((new _Map())[_SymIter]()) : null;
  const _SetIterProto = _SymIter ? _ObjectGetProto((new _Set())[_SymIter]()) : null;
  const _StrIterProto = _SymIter ? _ObjectGetProto(""[ _SymIter ] ? ""[_SymIter]() : []) : null;

  // Freeze all reachable built-in prototypes and namespaces (do NOT swallow errors).
  const toFreeze = [
    ["Object.prototype", _Object.prototype],
    ["Array.prototype", _Array.prototype],
    ["Function.prototype", _FnProto],
    ["GeneratorFunction.prototype", _GenFnProto],
    ["GeneratorFunction.ctor.prototype", _GenFnCtorProto],
    ["Generator.prototype", _GenSharedProto],
    ["AsyncFunction.prototype", _AsyncFnOwnProto],
    ["AsyncGeneratorFunction.prototype", _AsyncGenFnOwnProto],
    ["Error.prototype", _Error.prototype],
    ["TypeError.prototype", _TypeError.prototype],
    ["RangeError.prototype", _RangeError.prototype],
    ["SyntaxError.prototype", _SyntaxError.prototype],
    ["ReferenceError.prototype", _ReferenceError.prototype],
    ["EvalError.prototype", _EvalError ? _EvalError.prototype : null],
    ["URIError.prototype", _URIError ? _URIError.prototype : null],
    ["AggregateError.prototype", _AggregateError ? _AggregateError.prototype : null],
    ["Symbol.prototype", _Symbol ? _Symbol.prototype : null],
    ["WeakMap.prototype", _WeakMap ? _WeakMap.prototype : null],
    ["WeakSet.prototype", _WeakSet ? _WeakSet.prototype : null],
    ["BigInt.prototype", _BigInt ? _BigInt.prototype : null],
    ["Map.prototype", _Map.prototype],
    ["Set.prototype", _Set.prototype],
    ["String.prototype", _String.prototype],
    ["Number.prototype", _Number.prototype],
    ["Boolean.prototype", _Boolean.prototype],
    ["ArrayIterator.prototype", _ArrIterProto],
    ["Iterator.prototype", _SharedIterProto],
    ["MapIterator.prototype", _MapIterProto],
    ["SetIterator.prototype", _SetIterProto],
    ["StringIterator.prototype", _StrIterProto],
    ["Math", _Math],
    ["JSON", _JSON],
  ];
  for (let i = 0; i < toFreeze.length; i += 1) {
    const label = toFreeze[i][0];
    const target = toFreeze[i][1];
    if (!target) continue;
    _ObjectFreeze(target);
    if (!_ObjectIsFrozen(target)) {
      throw new _Error("SANDBOX_ASSERT: prototype not frozen: " + label);
    }
  }

  // Boot-time lockdown assertions (reject VM startup if any assertion fails).
  if (typeof _Global.eval !== "undefined") {
    throw new _Error("SANDBOX_ASSERT: global eval survived lockdown");
  }
  if (typeof _Global.Function !== "undefined") {
    throw new _Error("SANDBOX_ASSERT: global Function survived lockdown");
  }
  if (typeof (function () {}).constructor !== "undefined") {
    throw new _Error("SANDBOX_ASSERT: Function constructor survived lockdown");
  }
  if (typeof (() => {}).constructor !== "undefined") {
    throw new _Error("SANDBOX_ASSERT: Arrow constructor survived lockdown");
  }
  if (typeof (function* () {}).constructor !== "undefined") {
    throw new _Error("SANDBOX_ASSERT: GeneratorFunction constructor survived lockdown");
  }
  if (_GenFnProto && typeof _GenFnProto.constructor !== "undefined") {
    throw new _Error("SANDBOX_ASSERT: GeneratorFunction.prototype.constructor survived");
  }
  if (_GenFnCtorProto && typeof _GenFnCtorProto.constructor !== "undefined") {
    throw new _Error("SANDBOX_ASSERT: GeneratorFunction ctor.prototype.constructor survived");
  }
  if (_GenSharedProto && typeof _GenSharedProto.constructor !== "undefined") {
    throw new _Error("SANDBOX_ASSERT: Generator.prototype.constructor survived");
  }
  if (
    !_ObjectIsFrozen(_Object.prototype) ||
    !_ObjectIsFrozen(_Array.prototype) ||
    !_ObjectIsFrozen(_FnProto) ||
    !_ObjectIsFrozen(_Error.prototype) ||
    !_ObjectIsFrozen(_ObjectGetProto(function* () {})) ||
    (_GenFnCtorProto && !_ObjectIsFrozen(_GenFnCtorProto)) ||
    (_GenSharedProto && !_ObjectIsFrozen(_GenSharedProto))
  ) {
    throw new _Error("SANDBOX_ASSERT: reachable built-in prototype not frozen");
  }
  if (
    typeof _Global.Promise !== "undefined" ||
    typeof _Global.setTimeout !== "undefined" ||
    typeof _Global.setInterval !== "undefined" ||
    typeof _Global.console !== "undefined" ||
    typeof _Global.require !== "undefined" ||
    typeof _Global.__looi_native_sync !== "undefined"
  ) {
    throw new _Error("SANDBOX_ASSERT: forbidden ambient global present");
  }

  const FORBIDDEN_KEYS = new _Set(["__proto__", "prototype", "constructor"]);
  const PRIMITIVE_CONTAINERS = new _Set(["Panel", "Column", "Row", "Card", "List"]);
  const MAX_MAP_ITEMS = 16;
  const MAX_STR_LEN = 512;
  const MAX_EFFECT_ROUNDS = 4;
  const MAX_TOOL_CALLS = 4;
  const MAX_NODES = 128;
  const MAX_DEPTH = 10;
  const MAX_INSTANCES = 12;
  const MAX_HOOKS = 64;
  const MAX_DATA_BYTES = 16 * 1024;
  const MAX_TREE_BYTES = 48 * 1024;
  const MAX_INTERNAL_META_BYTES = 192 * 1024;
  const MAX_CHECKPOINT_BYTES = 16 * 1024;
  const MAX_WITNESSES = 256;
  const MAX_WITNESS_BYTES = 32 * 1024;

  const config = _JSONParse(configJson);
  const allowSet = new _Set(config.allow || []);

  // Private node brand set: only objects constructed inside `K.h` / `K.c` are valid JSX elements.
  const _nodeBrand = new _Set();
  // Private unforgeable Symbol for internal useRef slots (immune to `{kind:"useRef"}` data objects,
  // survives across COW snapshots for effect cleanups, and is automatically garbage-collected).
  if (!_Symbol) {
    throw new _Error("SANDBOX_ASSERT: Symbol is required for private ref branding");
  }
  const _REF_SLOT = _Symbol("iui.ref");
  const _THREW_MARK = _Symbol("iui.threw");

  function fail(stage, code, reason, siteId) {
    const err = { stage: stage, code: code, reason: reason };
    if (siteId !== undefined && siteId !== null) {
      err.siteId = siteId;
    }
    throw err;
  }

  function isPlainForbiddenKey(k) {
    return (
      typeof k !== "string" ||
      FORBIDDEN_KEYS.has(k) ||
      k.indexOf("__iui_") === 0 ||
      k.indexOf("__looi_") === 0 ||
      k.indexOf("__nsh_") === 0
    );
  }

  function isValidKey(k) {
    if (typeof k !== "string" || k.length < 1 || k.length > 32) {
      return false;
    }
    for (let i = 0; i < k.length; i += 1) {
      const c = k.charCodeAt(i);
      const ok =
        (c >= 48 && c <= 57) || // 0-9
        (c >= 65 && c <= 90) || // A-Z
        (c >= 97 && c <= 122) || // a-z
        c === 95 || // _
        c === 45; // -
      if (!ok) {
        return false;
      }
    }
    return !isPlainForbiddenKey(k);
  }

  function estimateUtf8Bytes(s) {
    let bytes = 0;
    for (let i = 0; i < s.length; i += 1) {
      const c = s.charCodeAt(i);
      if (c <= 0x7f) bytes += 1;
      else if (c <= 0x7ff) bytes += 2;
      else if (c >= 0xd800 && c <= 0xdbff) {
        bytes += 4;
        i += 1;
      } else bytes += 3;
    }
    return bytes;
  }

  function estimateJsonStringBytes(s) {
    let bytes = 2; // surrounding quotes
    for (let i = 0; i < s.length; i += 1) {
      const c = s.charCodeAt(i);
      if (c === 34 || c === 92 || c === 8 || c === 12 || c === 10 || c === 13 || c === 9) {
        bytes += 2;
      } else if (c < 0x20) {
        bytes += 6; // \u00XX
      } else if (c <= 0x7f) {
        bytes += 1;
      } else if (c <= 0x7ff) {
        bytes += 2;
      } else if (c >= 0xd800 && c <= 0xdbff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }

  function approxJsonBytes(val, limit, state, depth, maxDepth) {
    const cap = maxDepth !== undefined ? maxDepth : 48;
    if (depth > cap) fail("ui.reconciler", "E_LIMIT_EXCEEDED", "serialization depth exceeded");
    if (val === null || val === undefined) {
      state.bytes += 4;
    } else if (typeof val === "boolean") {
      state.bytes += val ? 4 : 5;
    } else if (typeof val === "number") {
      state.bytes += _String(val).length;
    } else if (typeof val === "string") {
      state.bytes += estimateJsonStringBytes(val);
    } else if (_ArrIsArray(val)) {
      state.bytes += 2;
      for (let i = 0; i < val.length; i += 1) {
        if (i > 0) state.bytes += 1;
        approxJsonBytes(val[i], limit, state, depth + 1, cap);
        if (state.bytes > limit) {
          fail("ui.reconciler", "E_LIMIT_EXCEEDED", "serialized payload exceeds budget");
        }
      }
    } else if (typeof val === "object") {
      state.bytes += 2;
      const keys = _ObjectKeys(val);
      for (let i = 0; i < keys.length; i += 1) {
        if (i > 0) state.bytes += 1;
        const k = keys[i];
        state.bytes += estimateJsonStringBytes(k) + 1;
        approxJsonBytes(val[k], limit, state, depth + 1, cap);
        if (state.bytes > limit) {
          fail("ui.reconciler", "E_LIMIT_EXCEEDED", "serialized payload exceeds budget");
        }
      }
    }
    if (state.bytes > limit) {
      fail("ui.reconciler", "E_LIMIT_EXCEEDED", "serialized payload exceeds budget");
    }
  }

  function cloneDataBounded(val, depth, budget) {
    if (depth > 16) fail("ui.reconciler", "E_LIMIT_EXCEEDED", "data depth exceeded");
    if (val === null || typeof val === "boolean") {
      budget.bytes += 4;
      if (budget.bytes > MAX_DATA_BYTES) {
        fail("ui.reconciler", "E_LIMIT_EXCEEDED", "data clone budget exceeded");
      }
      return val;
    }
    if (typeof val === "string") {
      budget.bytes += estimateJsonStringBytes(val);
      if (budget.bytes > MAX_DATA_BYTES) {
        fail("ui.reconciler", "E_LIMIT_EXCEEDED", "data clone budget exceeded");
      }
      return val;
    }
    if (typeof val === "number") {
      if (!_NumIsFinite(val)) fail("ui.reconciler", "E_NON_FINITE", "non-finite number");
      budget.bytes += _String(val).length;
      if (budget.bytes > MAX_DATA_BYTES) {
        fail("ui.reconciler", "E_LIMIT_EXCEEDED", "data clone budget exceeded");
      }
      return val === 0 ? 0 : val;
    }
    // P0-F & P1-K: Already-frozen immutable data is safely shared by reference (preserves Object.is).
    if (typeof val === "object" && _ObjectIsFrozen(val)) {
      return val;
    }
    if (_ArrIsArray(val)) {
      if (val.length > 128) fail("ui.reconciler", "E_LIMIT_EXCEEDED", "array length exceeded");
      budget.bytes += 2 + val.length;
      if (budget.bytes > MAX_DATA_BYTES) {
        fail("ui.reconciler", "E_LIMIT_EXCEEDED", "data clone budget exceeded");
      }
      const out = [];
      for (let i = 0; i < val.length; i += 1) {
        out.push(cloneDataBounded(val[i], depth + 1, budget));
      }
      return _ObjectFreeze(out);
    }
    if (typeof val === "object") {
      const out = _ObjectCreate(null);
      const keys = _ObjectKeys(val);
      if (keys.length > 64) fail("ui.reconciler", "E_LIMIT_EXCEEDED", "object key count exceeded");
      budget.bytes += 2;
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        if (isPlainForbiddenKey(k)) fail("ui.reconciler", "E_PROTO_POLLUTION", "forbidden key");
        budget.bytes += estimateJsonStringBytes(k) + 2;
        if (budget.bytes > MAX_DATA_BYTES) {
          fail("ui.reconciler", "E_LIMIT_EXCEEDED", "data clone budget exceeded");
        }
        out[k] = cloneDataBounded(val[k], depth + 1, budget);
      }
      return _ObjectFreeze(out);
    }
    fail("ui.reconciler", "E_INVALID_DATA", "unsupported value type in state/ref");
  }

  function makeRefSlot(path, idx, binding, valueKind, current) {
    const refObj = {
      kind: "useRef",
      binding: binding,
      valueKind: valueKind,
      current: current,
    };
    _ObjectDefineProperty(refObj, _REF_SLOT, {
      value: { path: path, idx: idx },
      writable: false,
      enumerable: false,
      configurable: false,
    });
    return refObj;
  }

  function isRefSlot(obj) {
    return obj !== null && typeof obj === "object" && obj[_REF_SLOT] !== undefined;
  }

  function rebuildRefMeta() {}

  function resolveActiveRef(refObj) {
    const meta = refObj ? refObj[_REF_SLOT] : undefined;
    if (activeTarget && meta) {
      const inst = activeTarget.instances.get(meta.path);
      if (inst && inst.hooks[meta.idx] && inst.hooks[meta.idx].kind === "useRef") {
        return inst.hooks[meta.idx];
      }
    }
    return refObj;
  }

  function cloneInstances(src) {
    const out = new _Map();
    const budget = { bytes: 0 };
    src.forEach(function (inst, path) {
      const hooks = [];
      for (let i = 0; i < inst.hooks.length; i += 1) {
        const h = inst.hooks[i];
        if (h.kind === "useState") {
          // Immutable values are frozen and safely shared by reference (preserves Object.is).
          hooks.push({
            kind: "useState",
            binding: h.binding,
            valueKind: h.valueKind,
            value: h.value,
          });
        } else if (h.kind === "useRef") {
          hooks.push(
            makeRefSlot(path, i, h.binding, h.valueKind, cloneDataBounded(h.current, 0, budget))
          );
        } else if (h.kind === "useMemo") {
          hooks.push({
            kind: "useMemo",
            binding: h.binding,
            memoSig: h.memoSig,
            deps: h.deps.slice(),
            value: h.value,
          });
        } else if (h.kind === "useEffect") {
          hooks.push({
            kind: "useEffect",
            binding: h.binding,
            sig: h.sig,
            deps: h.deps ? h.deps.slice() : null,
            cleanup: h.cleanup || null,
          });
        }
      }
      out.set(path, { hooks: hooks, prevHookCount: inst.hooks.length });
    });
    return out;
  }

  function depsEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!_ObjectIs(a[i], b[i])) return false;
    }
    return true;
  }

  function makeSafeObject(entries, siteId) {
    const obj = _ObjectCreate(null);
    for (let i = 0; i < entries.length; i += 1) {
      const k = entries[i][0];
      if (isPlainForbiddenKey(k)) {
        fail("ui.runtime", "E_PROTO_POLLUTION", "forbidden object key", siteId);
      }
      if (_HasOwn.call(obj, k)) {
        fail("ui.runtime", "E_DUPLICATE_KEY", "duplicate object key", siteId);
      }
      obj[k] = entries[i][1];
    }
    return obj;
  }

  // Persistent committed state (only swapped in `accept`).
  let committed = {
    rev: 0,
    throughEvent: 0,
    attempt: 0,
    isFinal: false,
    bundleFn: null,
    instances: new _Map(),
    handlers: new _Map(), // path -> { tag, disabled, fns }
    settersById: new _Map(), // "path#idx" -> { path, idx, valueKind }
    toolCallsUsed: 0,
    pendingTool: null, // { requestId, setterKey, path }
    nextRequestSeq: 1,
    rawTree: null,
  };

  let draft = null;
  let rtCtx = null;
  let activeTarget = null;
  // P0-D: Monotonic anti-replay watermark decoupled from accepted `throughEvent`.
  let consumedEventSeq = 0;

  function currentInst(path, siteId) {
    let inst = rtCtx.instances.get(path);
    if (!inst) {
      if (rtCtx.instances.size >= MAX_INSTANCES) {
        fail("ui.reconciler", "E_LIMIT_EXCEEDED", "component instance limit exceeded", siteId);
      }
      inst = { hooks: [], prevHookCount: 0 };
      rtCtx.instances.set(path, inst);
    }
    return inst;
  }

  function checkHookSlot(arr, index, expectedKind, binding, valueKind, siteId) {
    if (index >= MAX_HOOKS) {
      fail("ui.reconciler", "E_LIMIT_EXCEEDED", "hook count limit exceeded", siteId);
    }
    if (index < arr.length) {
      const slot = arr[index];
      if (slot.kind !== expectedKind || (expectedKind !== "useEffect" && slot.binding !== binding)) {
        fail(
          "ui.reconciler",
          "E_HOOK_SHAPE",
          "hook order or binding changed during hot update",
          siteId
        );
      }
      if (valueKind !== null && slot.valueKind !== valueKind) {
        fail(
          "ui.reconciler",
          "E_HOOK_SHAPE",
          "hook value kind changed during hot update",
          siteId
        );
      }
      return slot;
    }
    return null;
  }

  function recordHookSeen(path, idx, siteId) {
    rtCtx.hookTotal += 1;
    if (rtCtx.hookTotal > MAX_HOOKS) {
      fail("ui.reconciler", "E_LIMIT_EXCEEDED", "total live hooks exceeded 64", siteId);
    }
    const prevMax = rtCtx.seenHooksByPath.get(path) || 0;
    if (idx + 1 > prevMax) rtCtx.seenHooksByPath.set(path, idx + 1);
  }

  function makeSetter(path, idx, valueKind) {
    const setterKey = path + "#" + idx;
    rtCtx.settersById.set(setterKey, { path: path, idx: idx, valueKind: valueKind });
    const fn = function (arg) {
      if (rtCtx && rtCtx.inCleanup) {
        fail("ui.reconciler", "E_CLEANUP_SIDE_EFFECT", "setter forbidden in effect cleanup");
      }
      if (rtCtx && rtCtx.inRender) {
        fail("ui.reconciler", "E_RENDER_SIDE_EFFECT", "setter forbidden during render");
      }
      applySetterOnActive(path, idx, valueKind, arg);
    };
    _ObjectDefineProperty(fn, "__iui_setter_key", {
      value: setterKey,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    _ObjectDefineProperty(fn, "__iui_value_kind", {
      value: valueKind,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    return fn;
  }

  function applySetterOnActive(path, idx, valueKind, arg) {
    const target = activeTarget;
    if (!target) fail("ui.reconciler", "E_INTERNAL", "no active state target");
    const inst = target.instances.get(path);
    if (!inst || !inst.hooks[idx] || inst.hooks[idx].kind !== "useState") {
      fail("ui.reconciler", "E_INTERNAL", "state slot missing");
    }
    const prev = inst.hooks[idx].value;
    const nextRaw = typeof arg === "function" ? arg(prev) : arg;
    const next = cloneDataBounded(nextRaw, 0, { bytes: 0 });
    if (valueKind === "number" && typeof next !== "number") {
      fail("ui.runtime", "E_TYPE_MISMATCH", "expected number state update");
    }
    if (valueKind === "boolean" && typeof next !== "boolean") {
      fail("ui.runtime", "E_TYPE_MISMATCH", "expected boolean state update");
    }
    if (valueKind === "string" && typeof next !== "string") {
      fail("ui.runtime", "E_TYPE_MISMATCH", "expected string state update");
    }
    if (!_ObjectIs(prev, next)) {
      inst.hooks[idx].value = next;
      target.dirty = true;
    }
  }

  function makeK() {
    return {
      obj: makeSafeObject,
      get: function (obj, key, siteId) {
        if (obj === null || typeof obj !== "object") {
          fail("ui.runtime", "E_TYPE_MISMATCH", "cannot read property of non-object", siteId);
        }
        if (isPlainForbiddenKey(key)) {
          fail("ui.runtime", "E_PROTO_POLLUTION", "forbidden property read", siteId);
        }
        if (isRefSlot(obj)) {
          if (key !== "current") {
            fail("ui.runtime", "E_INVALID_REF", "only ref.current may be read", siteId);
          }
          return resolveActiveRef(obj).current;
        }
        return _HasOwn.call(obj, key) ? obj[key] : undefined;
      },
      idx: function (arr, i, siteId) {
        if (!_ArrIsArray(arr)) {
          fail("ui.runtime", "E_TYPE_MISMATCH", "index read requires array", siteId);
        }
        if (typeof i !== "number" || !_NumIsFinite(i) || _MathFloor(i) !== i || i < 0) {
          fail("ui.runtime", "E_INVALID_INDEX", "array index must be non-negative integer", siteId);
        }
        return i < arr.length ? arr[i] : undefined;
      },
      len: function (v, siteId) {
        if (_ArrIsArray(v) || typeof v === "string") return v.length;
        fail("ui.runtime", "E_TYPE_MISMATCH", ".length requires array or string", siteId);
      },
      neg: function (a, siteId) {
        if (typeof a !== "number" || !_NumIsFinite(a)) {
          fail("ui.runtime", "E_TYPE_MISMATCH", "unary '-' requires finite number", siteId);
        }
        const r = -a;
        return r === 0 ? 0 : r;
      },
      add: function (a, b, siteId) {
        if (typeof a === "number" && typeof b === "number") {
          const r = a + b;
          if (!_NumIsFinite(r)) fail("ui.runtime", "E_NON_FINITE", "numeric overflow", siteId);
          return r === 0 ? 0 : r;
        }
        if (
          (typeof a === "string" || typeof a === "number") &&
          (typeof b === "string" || typeof b === "number")
        ) {
          const s = _String(a) + _String(b);
          if (s.length > MAX_STR_LEN) {
            fail("ui.runtime", "E_LIMIT_EXCEEDED", "string concatenation limit exceeded", siteId);
          }
          if (rtCtx) {
            rtCtx.textBytes += estimateUtf8Bytes(s);
            if (rtCtx.textBytes > MAX_TREE_BYTES) {
              fail("ui.reconciler", "E_LIMIT_EXCEEDED", "total text budget exceeded", siteId);
            }
          }
          return s;
        }
        fail("ui.runtime", "E_TYPE_MISMATCH", "'+' only allows numbers or strings", siteId);
      },
      sub: function (a, b, siteId) {
        if (typeof a !== "number" || typeof b !== "number") {
          fail("ui.runtime", "E_TYPE_MISMATCH", "'-' requires numbers", siteId);
        }
        const r = a - b;
        if (!_NumIsFinite(r)) fail("ui.runtime", "E_NON_FINITE", "numeric overflow", siteId);
        return r === 0 ? 0 : r;
      },
      mul: function (a, b, siteId) {
        if (typeof a !== "number" || typeof b !== "number") {
          fail("ui.runtime", "E_TYPE_MISMATCH", "'*' requires numbers", siteId);
        }
        const r = a * b;
        if (!_NumIsFinite(r)) fail("ui.runtime", "E_NON_FINITE", "numeric overflow", siteId);
        return r === 0 ? 0 : r;
      },
      div: function (a, b, siteId) {
        if (typeof a !== "number" || typeof b !== "number") {
          fail("ui.runtime", "E_TYPE_MISMATCH", "'/' requires numbers", siteId);
        }
        if (b === 0) fail("ui.runtime", "E_DIV_ZERO", "division by zero", siteId);
        const r = a / b;
        if (!_NumIsFinite(r)) fail("ui.runtime", "E_NON_FINITE", "numeric overflow", siteId);
        return r === 0 ? 0 : r;
      },
      mod: function (a, b, siteId) {
        if (typeof a !== "number" || typeof b !== "number") {
          fail("ui.runtime", "E_TYPE_MISMATCH", "'%' requires numbers", siteId);
        }
        if (b === 0) fail("ui.runtime", "E_DIV_ZERO", "modulo by zero", siteId);
        const r = a % b;
        if (!_NumIsFinite(r)) fail("ui.runtime", "E_NON_FINITE", "numeric overflow", siteId);
        return r === 0 ? 0 : r;
      },
      math: function (name, args, siteId) {
        for (let i = 0; i < args.length; i += 1) {
          if (typeof args[i] !== "number" || !_NumIsFinite(args[i])) {
            fail("ui.runtime", "E_NON_FINITE", "math argument must be finite number", siteId);
          }
        }
        let r = 0;
        if (name === "round") r = _MathRound(args[0]);
        else if (name === "abs") r = _MathAbs(args[0]);
        else if (name === "floor") r = _MathFloor(args[0]);
        else if (name === "ceil") r = _MathCeil(args[0]);
        else if (name === "min") r = _MathMin.apply(null, args);
        else if (name === "max") r = _MathMax.apply(null, args);
        else fail("ui.runtime", "E_FORBIDDEN_SYNTAX", "unknown math function", siteId);
        if (!_NumIsFinite(r)) {
          fail("ui.runtime", "E_NON_FINITE", "math result non-finite", siteId);
        }
        return r === 0 ? 0 : r;
      },
      useState: function (idx, binding, valueKind, initFn, siteId) {
        const inst = currentInst(rtCtx.compPath, siteId);
        recordHookSeen(rtCtx.compPath, idx, siteId);
        const existing = checkHookSlot(inst.hooks, idx, "useState", binding, valueKind, siteId);
        if (existing) {
          return [existing.value, makeSetter(rtCtx.compPath, idx, valueKind)];
        }
        const initial = cloneDataBounded(initFn(), 0, { bytes: 0 });
        inst.hooks[idx] = {
          kind: "useState",
          binding: binding,
          valueKind: valueKind,
          value: initial,
        };
        return [initial, makeSetter(rtCtx.compPath, idx, valueKind)];
      },
      useRef: function (idx, binding, valueKind, initFn, siteId) {
        const inst = currentInst(rtCtx.compPath, siteId);
        recordHookSeen(rtCtx.compPath, idx, siteId);
        const existing = checkHookSlot(inst.hooks, idx, "useRef", binding, valueKind, siteId);
        if (existing) {
          return existing;
        }
        const refObj = makeRefSlot(
          rtCtx.compPath,
          idx,
          binding,
          valueKind,
          cloneDataBounded(initFn(), 0, { bytes: 0 })
        );
        inst.hooks[idx] = refObj;
        return refObj;
      },
      refSet: function (refObj, value, siteId) {
        if (!isRefSlot(refObj)) {
          fail("ui.runtime", "E_INVALID_REF", "refSet requires a useRef object", siteId);
        }
        if (rtCtx && rtCtx.inRender) {
          fail("ui.reconciler", "E_RENDER_SIDE_EFFECT", "ref.current cannot be written in render", siteId);
        }
        resolveActiveRef(refObj).current = cloneDataBounded(value, 0, { bytes: 0 });
      },
      useMemo: function (idx, binding, memoSig, computeFn, deps, siteId) {
        const inst = currentInst(rtCtx.compPath, siteId);
        recordHookSeen(rtCtx.compPath, idx, siteId);
        const existing = checkHookSlot(inst.hooks, idx, "useMemo", binding, null, siteId);
        if (existing && existing.memoSig === memoSig && depsEqual(existing.deps, deps)) {
          return existing.value;
        }
        const val = computeFn();
        inst.hooks[idx] = {
          kind: "useMemo",
          binding: binding,
          memoSig: memoSig,
          deps: deps.slice(),
          value: val,
        };
        return val;
      },
      useEffect: function (idx, effSig, effectFn, deps, siteId) {
        const inst = currentInst(rtCtx.compPath, siteId);
        recordHookSeen(rtCtx.compPath, idx, siteId);
        const existing = checkHookSlot(inst.hooks, idx, "useEffect", effSig, null, siteId);
        if (!existing) {
          inst.hooks[idx] = {
            kind: "useEffect",
            binding: effSig,
            sig: effSig,
            deps: null,
            cleanup: null,
          };
          rtCtx.pendingEffects.push({
            path: rtCtx.compPath,
            idx: idx,
            sig: effSig,
            effectFn: effectFn,
            deps: deps.slice(),
            prevCleanup: null,
          });
        } else if (existing.sig !== effSig || !depsEqual(existing.deps, deps)) {
          rtCtx.pendingEffects.push({
            path: rtCtx.compPath,
            idx: idx,
            sig: effSig,
            effectFn: effectFn,
            deps: deps.slice(),
            prevCleanup: existing.cleanup || null,
          });
        }
      },
      root: function (_name, fn) {
        rtCtx.compPath = "App\0root";
        rtCtx.compAncestorPaths = ["App\0root"];
        rtCtx.parentPathStack = [];
        rtCtx.visitedPaths.add(rtCtx.compPath);
        return fn();
      },
      w: function (fn) {
        try {
          return fn();
        } catch (_e) {
          return _THREW_MARK;
        }
      },
      domSlider: function (minV, maxV, stepV) {
        const encNum = function (v) {
          if (v === undefined) return { t: "undef" };
          if (v === null) return null;
          if (typeof v === "number") {
            if (!_NumIsFinite(v)) {
              return { t: "num", v: v !== v ? "NaN" : v > 0 ? "Inf" : "-Inf" };
            }
            if (v === 0 && _ObjectIs(v, -0)) return { t: "num", v: "-0" };
            return v;
          }
          return { t: "incomplete" };
        };
        return {
          kind: "Slider",
          min: encNum(minV),
          max: encNum(maxV),
          step: encNum(stepV),
        };
      },
      domSegs: function (opts) {
        if (!_ArrIsArray(opts) || opts.length > 64) {
          return { kind: "Segments", options: null, incomplete: true };
        }
        const vals = [];
        for (let i = 0; i < opts.length; i += 1) {
          const item = opts[i];
          if (item && typeof item === "object" && typeof item.value === "string") {
            vals.push(item.value);
          } else {
            return { kind: "Segments", options: null, incomplete: true };
          }
        }
        return { kind: "Segments", options: vals, incomplete: false };
      },
      branch: function (testVal, consFn, altFn, hiddenAltFn, hiddenConsFn) {
        if (testVal) {
          const res = consFn();
          if (typeof hiddenAltFn === "function") hiddenAltFn();
          return res;
        }
        const res = altFn();
        if (typeof hiddenConsFn === "function") hiddenConsFn();
        return res;
      },
      withParent: function (tag, keyFn, bodyFn) {
        let k = null;
        try {
          k = keyFn();
        } catch (_e) {
          return;
        }
        const stack = rtCtx.parentPathStack;
        if (stack.length === 0 && tag === "Panel") {
          k = "root";
        }
        if (!isValidKey(k)) {
          return;
        }
        const seg = tag + "\0" + k;
        const nextPath = stack.length === 0 ? seg : stack[stack.length - 1] + "\0" + seg;
        stack.push(nextPath);
        try {
          bodyFn();
        } finally {
          stack.pop();
        }
      },
      mapHidden: function (arrFn, bodyFn) {
        let arr = null;
        try {
          arr = arrFn();
        } catch (_e) {
          return;
        }
        if (!_ArrIsArray(arr) || arr.length > MAX_MAP_ITEMS) {
          return;
        }
        for (let i = 0; i < arr.length; i += 1) {
          bodyFn(arr[i]);
        }
      },
      witness: function (siteId, tag, keyFn, domFn, guardThunk, probesIncomplete) {
        if (!rtCtx) return;
        let k = null;
        try {
          k = keyFn();
        } catch (_e) {
          return;
        }
        if (!isValidKey(k)) return;
        const stack = rtCtx.parentPathStack;
        const parentPath = stack.length > 0 ? stack[stack.length - 1] : "";
        let dom = null;
        if (typeof domFn === "function") {
          try {
            dom = domFn();
          } catch (_e) {
            dom = { kind: tag, incomplete: true };
          }
        }
        const guards = evalGuardThunk(guardThunk);
        const entry = {
          siteId: siteId,
          type: tag,
          key: k,
          parentPath: parentPath,
          compAncestorPaths: rtCtx.compAncestorPaths.slice(),
          domain: dom,
          guards: guards,
        };
        if (probesIncomplete) entry.inc = true;
        if (rtCtx.witnesses.length >= MAX_WITNESSES) {
          fail("ui.reconciler", "E_LIMIT_EXCEEDED", "runtime witness count exceeded limit", siteId);
        }
        approxJsonBytes(entry, MAX_WITNESS_BYTES, rtCtx.witnessBudget, 0, 12);
        rtCtx.witnesses.push(entry);
      },
      witnessComp: function (compName, keyFn, guardThunk, probesIncomplete, siteId) {
        if (!rtCtx) return;
        let k = null;
        try {
          k = keyFn();
        } catch (_e) {
          return;
        }
        if (!isValidKey(k)) return;
        const stack = rtCtx.parentPathStack;
        const parentPath = stack.length > 0 ? stack[stack.length - 1] : "";
        const compPath = parentPath + "\0" + compName + "\0" + k;
        const guards = evalGuardThunk(guardThunk);
        const entry = {
          siteId: siteId,
          compName: compName,
          key: k,
          compPath: compPath,
          parentPath: parentPath,
          compAncestorPaths: rtCtx.compAncestorPaths.slice(),
          guards: guards,
        };
        if (probesIncomplete) entry.inc = true;
        if (rtCtx.compWitnesses.length >= MAX_WITNESSES) {
          fail("ui.reconciler", "E_LIMIT_EXCEEDED", "component witness count exceeded limit", siteId);
        }
        approxJsonBytes(entry, MAX_WITNESS_BYTES, rtCtx.witnessBudget, 0, 12);
        rtCtx.compWitnesses.push(entry);
      },
      hp: function (tag, key, props, events, childrenFn, actionKind, stateBinding, siteId, guardThunk, probesIncomplete) {
        const stack = rtCtx.parentPathStack;
        const segKey = stack.length === 0 && tag === "Panel" ? "root" : key;
        let children = [];
        if (typeof segKey === "string" && isValidKey(segKey)) {
          const seg = tag + "\0" + segKey;
          const nextPath = stack.length === 0 ? seg : stack[stack.length - 1] + "\0" + seg;
          stack.push(nextPath);
          try {
            children = childrenFn();
          } finally {
            stack.pop();
          }
        } else {
          children = childrenFn();
        }
        return this.h(tag, key, props, events, children, actionKind, stateBinding, siteId, guardThunk, probesIncomplete);
      },
      c: function (compName, compFn, key, props, siteId) {
        if (!isValidKey(key)) {
          fail("ui.reconciler", "E_INVALID_KEY", "custom component key must be valid string", siteId);
        }
        const node = {
          __comp: compName,
          compFn: compFn,
          key: key,
          props: props,
          siteId: siteId,
        };
        _nodeBrand.add(node);
        return node;
      },
      map: function (arr, mapFn, siteId) {
        if (!_ArrIsArray(arr)) {
          fail("ui.runtime", "E_TYPE_MISMATCH", ".map requires an array", siteId);
        }
        if (arr.length > MAX_MAP_ITEMS) {
          fail("ui.runtime", "E_LIMIT_EXCEEDED", ".map exceeds 16 items", siteId);
        }
        const out = [];
        for (let i = 0; i < arr.length; i += 1) {
          rtCtx.createdNodes += 1;
          if (rtCtx.createdNodes > MAX_NODES * 2) {
            fail("ui.reconciler", "E_LIMIT_EXCEEDED", "expanded node creation quota exceeded", siteId);
          }
          const item = mapFn(arr[i]);
          if (item === null || item === undefined) continue;
          if (!_nodeBrand.has(item)) {
            fail("ui.reconciler", "E_INVALID_TREE", ".map callback must return JSX element", siteId);
          }
          out.push(item);
        }
        return out;
      },
      h: function (tag, key, props, events, children, actionKind, stateBinding, siteId, guardThunk, probesIncomplete) {
        rtCtx.createdNodes += 1;
        if (rtCtx.createdNodes > MAX_NODES * 2) {
          fail("ui.reconciler", "E_LIMIT_EXCEEDED", "element creation quota exceeded", siteId);
        }
        if (key !== null && !isValidKey(key)) {
          fail("ui.reconciler", "E_INVALID_KEY", "JSX key must be valid string matching [A-Za-z0-9_-]{1,32}", siteId);
        }
        const guardWitnesses = typeof guardThunk === "function" ? evalGuardThunk(guardThunk) : null;
        const node = {
          tag: tag,
          key: key,
          props: props,
          events: events,
          children: children,
          actionKind: actionKind || null,
          stateBinding: stateBinding || null,
          guardWitnesses: guardWitnesses,
          probesIncomplete: !!probesIncomplete,
          siteId: siteId,
        };
        _nodeBrand.add(node);
        return node;
      },
      submit: function (siteId) {
        if (!activeTarget || !activeTarget.allowActions) {
          fail("ui.permission", "E_ACTION_DENIED", "submit() only allowed from user press", siteId);
        }
        if (activeTarget.isProvisional) {
          fail("ui.permission", "E_ACTION_DENIED", "submit() disabled on provisional frame", siteId);
        }
        // Only record the intent; Rust extracts values from the confirmed visible tree at click time.
        activeTarget.actions.push({ kind: "submit" });
      },
      close: function (siteId) {
        if (!activeTarget || !activeTarget.allowActions) {
          fail("ui.permission", "E_ACTION_DENIED", "close() only allowed from user press", siteId);
        }
        if (activeTarget.isProvisional) {
          fail("ui.permission", "E_ACTION_DENIED", "close() disabled on provisional frame", siteId);
        }
        activeTarget.actions.push({ kind: "close" });
      },
      invokeTool: function (toolName, setter, siteId) {
        if (!activeTarget || !activeTarget.allowActions) {
          fail("ui.permission", "E_ACTION_DENIED", "invokeTool() only allowed from user press", siteId);
        }
        if (activeTarget.isProvisional) {
          fail("ui.permission", "E_ACTION_DENIED", "invokeTool() disabled on provisional frame", siteId);
        }
        if (toolName !== "facts.summary" || !allowSet.has(toolName)) {
          fail("ui.permission", "E_FORBIDDEN_TOOL", "tool not permitted for this session", siteId);
        }
        if (activeTarget.pendingTool !== null) {
          fail("ui.tool", "E_TOOL_BUSY", "another tool call is already in flight", siteId);
        }
        if (activeTarget.toolCallsUsed >= MAX_TOOL_CALLS) {
          fail("ui.tool", "E_TOOL_LIMIT", "tool call limit (4) reached for this session", siteId);
        }
        const setterKey = setter && setter.__iui_setter_key;
        const valueKind = setter && setter.__iui_value_kind;
        if (!setterKey) {
          fail("ui.tool", "E_INVALID_SETTER", "invokeTool requires declared useState setter", siteId);
        }
        if (valueKind !== "number") {
          fail("ui.tool", "E_TYPE_MISMATCH", "invokeTool(\"facts.summary\") requires number setter", siteId);
        }
        const reqId = "iui_req_" + activeTarget.nextRequestSeq;
        activeTarget.nextRequestSeq += 1;
        activeTarget.toolCallsUsed += 1;
        activeTarget.pendingTool = { requestId: reqId, setterKey: setterKey };
        activeTarget.actions.push({
          kind: "invokeTool",
          name: "facts.summary",
          requestId: reqId,
          args: _ObjectCreate(null),
        });
      },
    };
  }

  function flattenChildrenBounded(rawChildren, out, state) {
    for (let i = 0; i < rawChildren.length; i += 1) {
      const ch = rawChildren[i];
      if (ch === null || ch === undefined || ch === false) continue;
      if (_ArrIsArray(ch)) {
        state.flattenOps += 1;
        if (state.flattenOps > MAX_NODES * 2) {
          fail("ui.reconciler", "E_LIMIT_EXCEEDED", "child expansion quota exceeded");
        }
        flattenChildrenBounded(ch, out, state);
      } else {
        out.push(ch);
        if (out.length > MAX_NODES) {
          fail("ui.reconciler", "E_LIMIT_EXCEEDED", "children count exceeded limit");
        }
      }
    }
  }

  function makeUniqueKey(base, nativeOutKeys, logicalKeys) {
    let cleaned = "";
    for (let i = 0; i < base.length && cleaned.length < 32; i += 1) {
      const c = base.charCodeAt(i);
      const ok =
        (c >= 48 && c <= 57) ||
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        c === 95 ||
        c === 45;
      cleaned += ok ? base[i] : "_";
    }
    if (cleaned.length === 0) cleaned = "k";
    const isTaken = function (cand) {
      return nativeOutKeys.has(cand) || (logicalKeys ? logicalKeys.has(cand) : false);
    };
    if (!isTaken(cleaned)) {
      nativeOutKeys.add(cleaned);
      return cleaned;
    }
    let idx = 1;
    while (idx < 1024) {
      const suffix = "_" + idx;
      const cand = cleaned.slice(0, 32 - suffix.length) + suffix;
      if (!isTaken(cand)) {
        nativeOutKeys.add(cand);
        return cand;
      }
      idx += 1;
    }
    fail("ui.reconciler", "E_LIMIT_EXCEEDED", "unable to allocate unique sibling key");
  }

  function hasVisibleTreeContent(node) {
    if (!node) return false;
    if (!PRIMITIVE_CONTAINERS.has(node.type)) return true;
    for (let i = 0; i < node.children.length; i += 1) {
      if (hasVisibleTreeContent(node.children[i])) return true;
    }
    return false;
  }

  function approxPublicTreeBytes(node, limit, state, depth) {
    if (depth > MAX_DEPTH + 1) {
      fail("ui.reconciler", "E_LIMIT_EXCEEDED", "tree depth exceeded");
    }
    // Count only public UiNode fields (`id` reserved ~12B, type, key, props, events, children).
    state.bytes += 48 + estimateJsonStringBytes(node.type) + estimateJsonStringBytes(node.key);
    approxJsonBytes(node.props, limit, state, 0, 24);
    approxJsonBytes(node.events, limit, state, 0, 8);
    if (state.bytes > limit) {
      fail("ui.reconciler", "E_LIMIT_EXCEEDED", "serialized payload exceeds budget");
    }
    for (let i = 0; i < node.children.length; i += 1) {
      approxPublicTreeBytes(node.children[i], limit, state, depth + 1);
    }
  }

  function encodeWitnessVal(v) {
    if (v === _THREW_MARK) return { t: "threw" };
    if (v === undefined) return { t: "undef" };
    if (v === null) return null;
    if (typeof v === "boolean") return v;
    if (typeof v === "number") {
      if (!_NumIsFinite(v)) {
        return { t: "num", v: v !== v ? "NaN" : v > 0 ? "Inf" : "-Inf" };
      }
      if (v === 0 && _ObjectIs(v, -0)) return { t: "num", v: "-0" };
      return v;
    }
    if (typeof v === "string") {
      if (v.length > MAX_STR_LEN) return { t: "incomplete" };
      return v;
    }
    // Non-scalar in boolean guard context preserves exact JS ToBoolean semantics.
    return { t: "truthy", v: !!v };
  }

  function evalGuardThunk(guardThunk) {
    if (typeof guardThunk !== "function") return [];
    let raw = null;
    try {
      raw = guardThunk();
    } catch (_e) {
      return [{ t: "threw" }];
    }
    if (!_ArrIsArray(raw)) return [];
    const out = [];
    for (let i = 0; i < raw.length && i < 32; i += 1) {
      out.push(encodeWitnessVal(raw[i]));
    }
    return out;
  }

  function unwrapComponentChain(raw, parentPath, callDepth, ownerCompPath, callSiteChain, compAncestorPaths) {
    let cur = raw;
    let curParent = parentPath;
    let curDepth = callDepth;
    let curOwner = ownerCompPath;
    let curChain = callSiteChain ? callSiteChain.slice() : [];
    let curAncestors = compAncestorPaths ? compAncestorPaths.slice() : ["App\0root"];
    let compKeyHint = null;
    while (cur.__comp !== undefined) {
      if (curDepth + 1 > 12) {
        fail("ui.reconciler", "E_LIMIT_EXCEEDED", "component call depth exceeded", cur.siteId);
      }
      const nextCompPath = curParent + "\0" + cur.__comp + "\0" + cur.key;
      const nextChain = curChain.concat([cur.siteId]);
      const nextAncestors = curAncestors.concat([nextCompPath]);
      const prevCompPath = rtCtx.compPath;
      const prevAncestors = rtCtx.compAncestorPaths;
      const prevParentStack = rtCtx.parentPathStack;
      rtCtx.compPath = nextCompPath;
      rtCtx.compAncestorPaths = nextAncestors;
      rtCtx.parentPathStack = [nextCompPath];
      rtCtx.visitedPaths.add(nextCompPath);
      let rendered = null;
      try {
        rendered = cur.compFn(cur.props);
      } finally {
        rtCtx.compPath = prevCompPath;
        rtCtx.compAncestorPaths = prevAncestors;
        rtCtx.parentPathStack = prevParentStack;
      }
      if (!_nodeBrand.has(rendered)) {
        fail("ui.reconciler", "E_INVALID_TREE", "component must return a JSX element", cur.siteId);
      }
      compKeyHint = cur.key;
      cur = rendered;
      curParent = nextCompPath;
      curDepth += 1;
      curOwner = nextCompPath;
      curChain = nextChain;
      curAncestors = nextAncestors;
    }
    return {
      node: cur,
      parentPath: curParent,
      callDepth: curDepth,
      compKeyHint: compKeyHint,
      ownerCompPath: curOwner,
      callSiteChain: curChain,
      compAncestorPaths: curAncestors,
    };
  }

  function expandAndNormalize(
    raw,
    parentPath,
    depth,
    typeCounts,
    state,
    callDepth,
    compKeyHint,
    siblingNativeOutKeys,
    siblingLogicalKeys,
    skipExplicitReserve,
    ownerCompPath,
    callSiteChain,
    compAncestorPaths
  ) {
    if (!_nodeBrand.has(raw)) {
      fail("ui.reconciler", "E_INVALID_TREE", "forged or non-JSX object rejected");
    }
    if (raw.__comp !== undefined) {
      const unwrapped = unwrapComponentChain(
        raw,
        parentPath,
        callDepth,
        ownerCompPath,
        callSiteChain,
        compAncestorPaths
      );
      return expandAndNormalize(
        unwrapped.node,
        unwrapped.parentPath,
        depth,
        typeCounts,
        state,
        unwrapped.callDepth,
        unwrapped.compKeyHint,
        siblingNativeOutKeys,
        siblingLogicalKeys,
        skipExplicitReserve,
        unwrapped.ownerCompPath,
        unwrapped.callSiteChain,
        unwrapped.compAncestorPaths
      );
    }

    if (depth > MAX_DEPTH) {
      fail("ui.reconciler", "E_LIMIT_EXCEEDED", "tree depth exceeded", raw.siteId);
    }
    state.nodeCount += 1;
    if (state.nodeCount > MAX_NODES) {
      fail("ui.reconciler", "E_LIMIT_EXCEEDED", "tree node count exceeded", raw.siteId);
    }

    let key = raw.key;
    if (depth === 1 && raw.tag === "Panel") {
      key = "root";
    } else if (key === null) {
      if (
        raw.tag !== "Text" &&
        raw.tag !== "Metric" &&
        raw.tag !== "Progress" &&
        raw.tag !== "Bars" &&
        raw.tag !== "QrCode"
      ) {
        fail("ui.reconciler", "E_MISSING_KEY", raw.tag + " requires an explicit key", raw.siteId);
      }
      if (compKeyHint && siblingNativeOutKeys) {
        key = makeUniqueKey(raw.tag + "_" + compKeyHint, siblingNativeOutKeys, siblingLogicalKeys);
      } else {
        const prev = typeCounts.get(raw.tag) || 0;
        typeCounts.set(raw.tag, prev + 1);
        key = siblingNativeOutKeys
          ? makeUniqueKey(raw.tag + "_" + prev, siblingNativeOutKeys, siblingLogicalKeys)
          : raw.tag + "_" + prev;
      }
    } else if (siblingNativeOutKeys && !skipExplicitReserve) {
      if (siblingNativeOutKeys.has(key)) {
        fail("ui.reconciler", "E_DUPLICATE_KEY", 'duplicate sibling key "' + key + '"', raw.siteId);
      }
      siblingNativeOutKeys.add(key);
    }

    const path = parentPath === "" ? raw.tag + "\0" + key : parentPath + "\0" + raw.tag + "\0" + key;
    const props = _ObjectCreate(null);
    const pKeys = _ObjectKeys(raw.props);
    for (let i = 0; i < pKeys.length; i += 1) {
      const pk = pKeys[i];
      props[pk] = cloneDataBounded(raw.props[pk], 0, state.dataBudget);
    }
    if (raw.tag === "Button" && raw.actionKind) {
      props.actionKind = raw.actionKind;
    }

    const events = _ObjectCreate(null);
    const handlerEntry = {};
    const eKeys = _ObjectKeys(raw.events);
    for (let i = 0; i < eKeys.length; i += 1) {
      const ek = eKeys[i];
      const fn = raw.events[ek];
      if (typeof fn === "function") {
        handlerEntry[ek] = fn;
        events[ek] = true;
        if (raw.tag === "Slider" && ek === "change") {
          handlerEntry.end = fn;
          events.end = true;
        }
      }
    }
    if (eKeys.length > 0) {
      state.handlers.set(path, {
        tag: raw.tag,
        disabled: !!props.disabled,
        fns: handlerEntry,
      });
    }

    const children = [];
    if (raw.tag === "Text") {
      // P0-F & P1-11: Pre-charge UTF-8 bytes before concatenating scalar Text children.
      let buf = "";
      for (let i = 0; i < raw.children.length; i += 1) {
        const item = raw.children[i];
        if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
          const piece = _String(item);
          const addBytes = estimateUtf8Bytes(piece);
          rtCtx.textBytes += addBytes;
          if (rtCtx.textBytes > MAX_TREE_BYTES || buf.length + piece.length > MAX_STR_LEN) {
            fail("ui.reconciler", "E_LIMIT_EXCEEDED", "Text content exceeds budget", raw.siteId);
          }
          buf += piece;
        } else {
          fail("ui.reconciler", "E_INVALID_TREE", "Text only allows scalar children", raw.siteId);
        }
      }
      props.text = buf;
    } else if (PRIMITIVE_CONTAINERS.has(raw.tag)) {
      const flat = [];
      flattenChildrenBounded(raw.children, flat, state);
      const childCounts = new _Map();
      const childLogicalKeys = new _Set();
      const childNativeOutKeys = new _Set();
      // P1-2: Separate logical sibling keys (components + primitives) from native output keys
      // (primitives + expanded component roots) so `<Leaf key="a"/>` returning `<Text key="a"/>`
      // does not collide with itself while `crossKey` stays rejected.
      for (let i = 0; i < flat.length; i += 1) {
        const item = flat[i];
        if (_nodeBrand.has(item)) {
          const explicitKey = item.key;
          if (explicitKey !== null && explicitKey !== undefined) {
            if (childLogicalKeys.has(explicitKey)) {
              fail(
                "ui.reconciler",
                "E_DUPLICATE_KEY",
                'duplicate sibling key "' + explicitKey + '"',
                item.siteId
              );
            }
            childLogicalKeys.add(explicitKey);
            if (item.__comp === undefined) {
              childNativeOutKeys.add(explicitKey);
            }
          }
        }
      }
      // Pass 2 (P1-2 Round 5): Unwrap all direct component children ONCE and reserve every
      // explicit native output key BEFORE allocating any auto-keys, eliminating order dependence.
      const unwrappedChildren = [];
      for (let i = 0; i < flat.length; i += 1) {
        const item = flat[i];
        if (_nodeBrand.has(item)) {
          const isComp = item.__comp !== undefined;
          const u = isComp
            ? unwrapComponentChain(
                item,
                path,
                callDepth,
                ownerCompPath,
                callSiteChain,
                compAncestorPaths
              )
            : {
                node: item,
                parentPath: path,
                callDepth: callDepth,
                compKeyHint: null,
                ownerCompPath: ownerCompPath,
                callSiteChain: callSiteChain || [],
                compAncestorPaths: compAncestorPaths || ["App\0root"],
              };
          if (isComp && u.node.key !== null && u.node.key !== undefined) {
            if (childNativeOutKeys.has(u.node.key)) {
              fail(
                "ui.reconciler",
                "E_DUPLICATE_KEY",
                'duplicate sibling key "' + u.node.key + '"',
                u.node.siteId
              );
            }
            childNativeOutKeys.add(u.node.key);
          }
          unwrappedChildren.push({
            u: u,
            alreadyReservedNative: u.node.key !== null && u.node.key !== undefined,
          });
        } else if (typeof item === "string" && item.trim().length === 0) {
          continue;
        } else {
          fail("ui.reconciler", "E_INVALID_TREE", "container only allows JSX children", raw.siteId);
        }
      }
      // Pass 3 — normalize already-unwrapped native nodes; auto-keys avoid ALL explicit output keys.
      for (let i = 0; i < unwrappedChildren.length; i += 1) {
        const entry = unwrappedChildren[i];
        const u = entry.u;
        children.push(
          expandAndNormalize(
            u.node,
            u.parentPath,
            depth + 1,
            childCounts,
            state,
            u.callDepth,
            u.compKeyHint,
            childNativeOutKeys,
            childLogicalKeys,
            entry.alreadyReservedNative,
            u.ownerCompPath,
            u.callSiteChain,
            u.compAncestorPaths
          )
        );
      }
    } else if (raw.children.length > 0) {
      fail("ui.reconciler", "E_INVALID_TREE", raw.tag + " cannot have children", raw.siteId);
    }

    return {
      path: path,
      type: raw.tag,
      key: key,
      props: props,
      events: events,
      children: children,
      binding: raw.stateBinding || null,
      compPath: ownerCompPath,
      compAncestorPaths: compAncestorPaths ? compAncestorPaths.slice() : ["App\0root"],
      callSiteChain: callSiteChain || [],
      guardWitnesses: raw.guardWitnesses || null,
      probesIncomplete: !!raw.probesIncomplete,
      siteId: raw.siteId,
    };
  }

  function verifyHookCounts() {
    rtCtx.instances.forEach(function (inst, path) {
      if (!rtCtx.visitedPaths.has(path)) return;
      const seen = rtCtx.seenHooksByPath.get(path) || 0;
      if (seen < inst.prevHookCount) {
        fail("ui.reconciler", "E_HOOK_SHAPE", "hook count shrank during hot update");
      }
      inst.prevHookCount = inst.hooks.length;
    });
  }

  function runRenderWithEffects(target, bundleFn, isFinal) {
    const K = makeK();
    activeTarget = target;
    let tree = null;
    try {
      for (let round = 0; round <= MAX_EFFECT_ROUNDS; round += 1) {
        target.dirty = false;
        target.settersById = new _Map();
        target.handlers = new _Map();
        rtCtx = {
          compPath: "App\0root",
          compAncestorPaths: ["App\0root"],
          parentPathStack: [],
          instances: target.instances,
          settersById: target.settersById,
          visitedPaths: new _Set(),
          seenHooksByPath: new _Map(),
          hookTotal: 0,
          createdNodes: 0,
          textBytes: 0,
          pendingEffects: [],
          witnesses: [],
          compWitnesses: [],
          witnessBudget: { bytes: 0 },
          inRender: true,
          inCleanup: false,
        };
        const rawRoot = bundleFn(K);
        rtCtx.inRender = false;

        const normState = {
          nodeCount: 0,
          flattenOps: 0,
          dataBudget: { bytes: 0 },
          handlers: target.handlers,
        };
        tree = expandAndNormalize(
          rawRoot,
          "",
          1,
          new _Map(),
          normState,
          1,
          null,
          new _Set(),
          new _Set(),
          false,
          "App\0root",
          [],
          ["App\0root"]
        );
        target.witnesses = rtCtx.witnesses;
        target.compWitnesses = rtCtx.compWitnesses;
        target.visitedPaths = rtCtx.visitedPaths;
        verifyHookCounts();

        if (!isFinal) {
          if (!hasVisibleTreeContent(tree)) {
            return { emptyProvisional: true };
          }
          break;
        }

        // P1-L & P1-5: Check public tree budget separately from internal metadata before host validation.
        if (typeof hostValidateTree === "function") {
          approxPublicTreeBytes(tree, MAX_TREE_BYTES, { bytes: 0 }, 0);
          approxJsonBytes(tree, MAX_INTERNAL_META_BYTES, { bytes: 0 }, 0, 48);
          const vErrJson = hostValidateTree(_JSONStringify(tree));
          if (vErrJson) {
            throw _JSONParse(vErrJson);
          }
        }

        const pending = rtCtx.pendingEffects;
        // Clean up unmounted instances (only on final frames).
        const toDelete = [];
        target.instances.forEach(function (inst, path) {
          if (!rtCtx.visitedPaths.has(path)) {
            toDelete.push({ path: path, inst: inst });
          }
        });

        if (round === MAX_EFFECT_ROUNDS) {
          // 5th pass only checks convergence; never runs another round of effects.
          if (pending.length > 0 || toDelete.length > 0) {
            fail("ui.reconciler", "E_EFFECT_LOOP", "useEffect did not converge within 4 rounds");
          }
          break;
        }

        for (let i = 0; i < toDelete.length; i += 1) {
          const entry = toDelete[i];
          rtCtx.inCleanup = true;
          for (let j = 0; j < entry.inst.hooks.length; j += 1) {
            const h = entry.inst.hooks[j];
            if (h.kind === "useEffect" && typeof h.cleanup === "function") h.cleanup();
          }
          rtCtx.inCleanup = false;
          target.instances.delete(entry.path);
        }

        if (pending.length === 0) break;

        for (let i = 0; i < pending.length; i += 1) {
          if (typeof pending[i].prevCleanup === "function") {
            rtCtx.inCleanup = true;
            pending[i].prevCleanup();
            rtCtx.inCleanup = false;
          }
        }
        for (let i = 0; i < pending.length; i += 1) {
          const pe = pending[i];
          const inst = target.instances.get(pe.path);
          if (!inst) continue;
          const cleanup = pe.effectFn();
          inst.hooks[pe.idx] = {
            kind: "useEffect",
            binding: pe.sig,
            sig: pe.sig,
            deps: pe.deps,
            cleanup: typeof cleanup === "function" ? cleanup : null,
          };
        }

        if (!target.dirty) break;
      }
    } finally {
      _nodeBrand.clear();
      rtCtx = null;
      activeTarget = null;
    }
    return tree;
  }

  function exportCheckpointData(instances) {
    const out = [];
    instances.forEach(function (inst, path) {
      const states = [];
      const refs = [];
      for (let i = 0; i < inst.hooks.length; i += 1) {
        const h = inst.hooks[i];
        if (h.kind === "useState") {
          states.push({ index: i, kind: h.kind, binding: h.binding, valueKind: h.valueKind, value: h.value });
        } else if (h.kind === "useRef") {
          refs.push({ index: i, kind: h.kind, binding: h.binding, valueKind: h.valueKind, current: h.current });
        }
      }
      out.push({ path: path, states: states, refs: refs });
    });
    return out;
  }

  function serializeResult(target, tree, toolError) {
    const cp = exportCheckpointData(target.instances);
    const witnesses = target.witnesses || [];
    const compWitnesses = target.compWitnesses || [];
    const visitedPaths = [];
    if (target.visitedPaths) {
      target.visitedPaths.forEach(function (p) {
        visitedPaths.push(p);
      });
    }
    // P1-5 & P1-2 (Round 11): Account public UiNode budget (48 KiB), witness budget (32 KiB),
    // checkpoint budget (16 KiB), AND full internal payload budget (192 KiB) BEFORE stringify.
    approxPublicTreeBytes(tree, MAX_TREE_BYTES, { bytes: 0 }, 0);
    approxJsonBytes(cp, MAX_CHECKPOINT_BYTES, { bytes: 0 }, 0, 24);
    const witnessBudget = { bytes: 0 };
    approxJsonBytes(witnesses, MAX_WITNESS_BYTES, witnessBudget, 0, 14);
    approxJsonBytes(compWitnesses, MAX_WITNESS_BYTES, witnessBudget, 0, 14);
    const totalBudget = { bytes: 0 };
    approxJsonBytes(tree, MAX_INTERNAL_META_BYTES, totalBudget, 0, 48);
    approxJsonBytes(cp, MAX_INTERNAL_META_BYTES, totalBudget, 0, 24);
    approxJsonBytes(witnesses, MAX_INTERNAL_META_BYTES, totalBudget, 0, 14);
    approxJsonBytes(compWitnesses, MAX_INTERNAL_META_BYTES, totalBudget, 0, 14);
    approxJsonBytes(visitedPaths, MAX_INTERNAL_META_BYTES, totalBudget, 0, 4);
    return _JSONStringify({
      rev: target.rev,
      baseRev: committed.rev,
      throughEvent: target.throughEvent,
      attempt: target.attempt,
      final: target.isFinal,
      tree: tree,
      actions: target.actions,
      checkpoint: cp,
      witnesses: witnesses,
      compWitnesses: compWitnesses,
      visitedPaths: visitedPaths,
      toolError: toolError || null,
    });
  }

  return {
    compileAndRender: function (bundleFn, metaJson) {
      if (draft !== null) {
        fail("ui.tx", "E_TX_PENDING", "previous transaction must be accepted or rejected first");
      }
      const meta = _JSONParse(metaJson);
      const target = {
        rev: committed.rev + 1,
        throughEvent: committed.throughEvent,
        attempt: meta.attempt,
        isFinal: !meta.provisional,
        isProvisional: !!meta.provisional,
        allowActions: false,
        bundleFn: bundleFn,
        instances: cloneInstances(committed.instances),
        handlers: new _Map(),
        settersById: new _Map(),
        toolCallsUsed: committed.toolCallsUsed,
        // P1-2: Cross-attempt repair revokes stale in-flight tool locks while preserving call count & seq.
        pendingTool: meta.attempt !== committed.attempt ? null : committed.pendingTool,
        nextRequestSeq: committed.nextRequestSeq,
        actions: [],
        dirty: false,
        rawTree: null,
      };
      try {
        const tree = runRenderWithEffects(target, bundleFn, !meta.provisional);
        if (tree && tree.emptyProvisional) {
          draft = null;
          rebuildRefMeta();
          return _JSONStringify({ emptyProvisional: true });
        }
        target.rawTree = tree;
        const out = serializeResult(target, tree, null);
        draft = target;
        return out;
      } catch (err) {
        draft = null;
        rebuildRefMeta();
        throw err;
      }
    },

    dispatchEvent: function (reqJson) {
      if (draft !== null) {
        fail("ui.tx", "E_TX_PENDING", "previous transaction must be accepted or rejected first");
      }
      const req = _JSONParse(reqJson);
      if (!committed.bundleFn || committed.rev === 0) {
        fail("ui.event", "E_NO_SESSION", "no committed tree for event");
      }
      if (req.rev !== committed.rev) {
        fail("ui.event", "E_STALE_REV", "event rev does not match committed rev");
      }
      if (!_NumIsSafeInteger(req.eventSeq) || req.eventSeq <= consumedEventSeq) {
        fail("ui.event", "E_STALE_EVENT", "eventSeq must strictly increase");
      }
      const entry = committed.handlers.get(req.path);
      if (!entry) {
        fail("ui.event", "E_UNKNOWN_NODE", "event target node is not visible");
      }
      if (entry.disabled) {
        fail("ui.event", "E_DISABLED", "event target node is disabled");
      }
      const fn = entry.fns[req.name];
      if (typeof fn !== "function") {
        fail("ui.event", "E_UNKNOWN_EVENT", "event handler not found for node");
      }

      // P0-D: Consume eventSeq once validation passes and before invoking callback; never revert on reject.
      consumedEventSeq = req.eventSeq;

      const target = {
        rev: committed.rev + 1,
        throughEvent: req.eventSeq,
        attempt: committed.attempt,
        isFinal: committed.isFinal,
        isProvisional: !committed.isFinal,
        allowActions: req.name === "press" && committed.isFinal,
        bundleFn: committed.bundleFn,
        instances: cloneInstances(committed.instances),
        handlers: new _Map(),
        settersById: new _Map(),
        toolCallsUsed: committed.toolCallsUsed,
        pendingTool: committed.pendingTool,
        nextRequestSeq: committed.nextRequestSeq,
        actions: [],
        dirty: false,
        rawTree: null,
      };

      try {
        // P0-2: Directly run the accepted handler closure against the COW draft via `activeTarget`.
        // Never re-render before invoking the clicked callback.
        activeTarget = target;
        try {
          if (req.name === "press") {
            fn();
          } else {
            fn(req.value);
          }
        } finally {
          activeTarget = null;
        }
        target.allowActions = false;
        const tree = runRenderWithEffects(target, committed.bundleFn, committed.isFinal);
        if (tree && tree.emptyProvisional) {
          // P1-7: Never serialize `emptyProvisional` marker as a UiNode; reject event & keep LKG tree.
          draft = null;
          rebuildRefMeta();
          fail("ui.reconciler", "E_EMPTY_PANEL", "event would leave Panel with no visible element");
        }
        target.rawTree = tree;
        const out = serializeResult(target, tree, null);
        draft = target;
        return out;
      } catch (err) {
        draft = null;
        rebuildRefMeta();
        throw err;
      }
    },

    deliverResult: function (reqJson) {
      if (draft !== null) {
        fail("ui.tx", "E_TX_PENDING", "previous transaction must be accepted or rejected first");
      }
      const req = _JSONParse(reqJson);
      if (!committed.pendingTool || committed.pendingTool.requestId !== req.requestId) {
        fail("ui.tool", "E_STALE_REQUEST", "requestId does not match active tool call");
      }
      if (req.attempt !== undefined && req.attempt !== committed.attempt) {
        committed.pendingTool = null;
        fail("ui.tool", "E_STALE_REQUEST", "tool request belongs to a superseded attempt");
      }
      const activeTool = committed.pendingTool;
      // P1-M: Decouple in-flight tool completion from render transaction commit so a
      // rejected/invalid render never permanently deadlocks future tool calls.
      committed.pendingTool = null;
      const target = {
        rev: committed.rev + 1,
        throughEvent: committed.throughEvent,
        attempt: committed.attempt,
        isFinal: committed.isFinal,
        isProvisional: !committed.isFinal,
        allowActions: false,
        bundleFn: committed.bundleFn,
        instances: cloneInstances(committed.instances),
        handlers: new _Map(),
        settersById: new _Map(),
        toolCallsUsed: committed.toolCallsUsed,
        pendingTool: null,
        nextRequestSeq: committed.nextRequestSeq,
        actions: [],
        dirty: false,
        rawTree: null,
      };
      try {
        let toolError = null;
        if (req.hasValue) {
          const count = req.count;
          if (!_NumIsSafeInteger(count) || count < 0) {
            fail("ui.tool", "E_INVALID_RESULT", "facts.summary count must be non-negative integer");
          }
          const meta = committed.settersById.get(activeTool.setterKey);
          if (!meta || meta.valueKind !== "number") {
            fail("ui.tool", "E_TYPE_MISMATCH", "tool setter slot missing or not numeric");
          }
          if (!target.instances.has(meta.path)) {
            fail("ui.tool", "E_STALE_REQUEST", "tool target component instance no longer mounted");
          }
          activeTarget = target;
          try {
            applySetterOnActive(meta.path, meta.idx, meta.valueKind, count);
          } finally {
            activeTarget = null;
          }
        } else {
          toolError = req.error || { stage: "facts.summary", code: "E_TOOL_FAILED", reason: "tool call failed" };
        }
        const tree = runRenderWithEffects(target, committed.bundleFn, committed.isFinal);
        target.rawTree = tree;
        const out = serializeResult(target, tree, toolError);
        draft = target;
        return out;
      } catch (err) {
        draft = null;
        rebuildRefMeta();
        throw err;
      }
    },

    accept: function (rev) {
      if (!draft || draft.rev !== rev) {
        fail("ui.tx", "E_STALE_REV", "no matching pending transaction to accept");
      }
      const actions = draft.actions;
      committed = {
        rev: draft.rev,
        throughEvent: draft.throughEvent,
        attempt: draft.attempt,
        isFinal: draft.isFinal,
        bundleFn: draft.bundleFn,
        instances: draft.instances,
        handlers: draft.handlers,
        settersById: draft.settersById,
        toolCallsUsed: draft.toolCallsUsed,
        pendingTool: draft.pendingTool,
        nextRequestSeq: draft.nextRequestSeq,
        rawTree: draft.rawTree,
      };
      draft = null;
      rebuildRefMeta();
      return _JSONStringify({ actions: actions });
    },

    reject: function (rev) {
      // P0-C: Missing or mismatched rev must fail with E_STALE_REV and zero side effects.
      if (!draft || draft.rev !== rev) {
        fail("ui.tx", "E_STALE_REV", "no matching pending transaction to reject");
      }
      draft = null;
      rebuildRefMeta();
      return _JSONStringify({ rev: committed.rev, throughEvent: committed.throughEvent });
    },

    discardDraft: function () {
      draft = null;
      rebuildRefMeta();
      return _JSONStringify({ rev: committed.rev });
    },

    exportCheckpoint: function () {
      return _JSONStringify(exportCheckpointData(committed.instances));
    },

    restoreCheckpoint: function (cpJson) {
      const list = _JSONParse(cpJson);
      const next = new _Map();
      for (let i = 0; i < list.length; i += 1) {
        const entry = list[i];
        const hooks = [];
        const states = cloneDataBounded(entry.states || [], 0, { bytes: 0 });
        const refs = cloneDataBounded(entry.refs || [], 0, { bytes: 0 });
        for (let j = 0; j < states.length; j += 1) hooks[states[j].index] = states[j];
        for (let j = 0; j < refs.length; j += 1) {
          const r = refs[j];
          hooks[r.index] = makeRefSlot(entry.path, r.index, r.binding, r.valueKind, r.current);
        }
        next.set(entry.path, { hooks: hooks, prevHookCount: hooks.length });
      }
      committed.instances = next;
      draft = null;
    },

    inspectState: function (path, idx) {
      const inst = committed.instances.get(path);
      if (!inst) return null;
      let count = 0;
      for (let i = 0; i < inst.hooks.length; i += 1) {
        const h = inst.hooks[i];
        if (h && h.kind === "useState") {
          if (count === idx) return _JSONStringify(h.value);
          count += 1;
        }
      }
      return null;
    },

    inspectRef: function (path, idx) {
      const inst = committed.instances.get(path);
      if (!inst) return null;
      let count = 0;
      for (let i = 0; i < inst.hooks.length; i += 1) {
        const h = inst.hooks[i];
        if (h && h.kind === "useRef") {
          if (count === idx) return _JSONStringify(h.current);
          count += 1;
        }
      }
      return null;
    },
  };
})
