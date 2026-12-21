(function (configJson) {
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
  const _ObjectIs = _Object.is;
  const _ObjectCreate = _Object.create;
  const _ObjectKeys = _Object.keys;
  const _ObjectFreeze = _Object.freeze;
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
  const _FnProto = (function () {}).constructor.prototype;
  const _Global = globalThis;

  function lockOut(target, prop) {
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
  lockOut(_FnProto, "constructor");
  lockOut(_Global, "AsyncFunction");
  lockOut(_Global, "GeneratorFunction");
  lockOut(_Global, "AsyncGeneratorFunction");
  lockOut(_Global, "Promise");
  lockOut(_Global, "setTimeout");
  lockOut(_Global, "setInterval");
  lockOut(_Global, "console");
  lockOut(_Global, "require");

  // Also strip constructor property on async/generator prototypes if somehow present.
  try {
    const _fnCtor = function () {};
    _ObjectDefineProperty(_Object.getPrototypeOf(_fnCtor), "constructor", {
      value: undefined,
      writable: false,
      configurable: false,
    });
  } catch (_e) {}

  // Freeze reachable built-in prototypes so user code cannot mutate them.
  const toFreeze = [
    _Object.prototype,
    _Array.prototype,
    _Object.getPrototypeOf(function () {}),
    _Map.prototype,
    _Set.prototype,
    _String.prototype,
    _Number.prototype,
    _Boolean.prototype,
    _Math,
    _JSON,
  ];
  for (let i = 0; i < toFreeze.length; i += 1) {
    try {
      _ObjectFreeze(toFreeze[i]);
    } catch (_e) {}
  }

  // Boot-time lockdown assertions.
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
  const MAX_MAP_ITEMS = 16;
  const MAX_STR_LEN = 512;
  const MAX_EFFECT_ROUNDS = 4;
  const MAX_TOOL_CALLS = 4;
  const MAX_NODES = 128;
  const MAX_DEPTH = 10;

  const config = _JSONParse(configJson);
  const allowSet = new _Set(config.allow || []);

  function fail(stage, code, reason, siteId) {
    const err = { stage: stage, code: code, reason: reason };
    if (siteId !== undefined && siteId !== null) {
      err.siteId = siteId;
    }
    throw err;
  }

  function isPlainForbiddenKey(k) {
    return (
      FORBIDDEN_KEYS.has(k) ||
      (typeof k === "string" && (k.indexOf("__looi_") === 0 || k.indexOf("__nsh_") === 0))
    );
  }

  function cloneData(val, depth) {
    if (depth > 16) fail("ui.reconciler", "E_LIMIT_EXCEEDED", "data depth exceeded");
    if (val === null || typeof val === "boolean" || typeof val === "string") return val;
    if (typeof val === "number") {
      if (!_NumIsFinite(val)) fail("ui.reconciler", "E_NON_FINITE", "non-finite number");
      return val === 0 ? 0 : val;
    }
    if (_ArrIsArray(val)) {
      const out = [];
      for (let i = 0; i < val.length; i += 1) {
        out.push(cloneData(val[i], depth + 1));
      }
      return out;
    }
    if (typeof val === "object") {
      const out = _ObjectCreate(null);
      const keys = _ObjectKeys(val);
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        if (isPlainForbiddenKey(k)) fail("ui.reconciler", "E_PROTO_POLLUTION", "forbidden key");
        out[k] = cloneData(val[k], depth + 1);
      }
      return out;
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
    _ObjectDefineProperty(refObj, "__iui_path", {
      value: path,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    _ObjectDefineProperty(refObj, "__iui_idx", {
      value: idx,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    return refObj;
  }

  function resolveActiveRef(refObj) {
    if (
      activeTarget &&
      refObj &&
      refObj.__iui_path !== undefined &&
      refObj.__iui_idx !== undefined
    ) {
      const inst = activeTarget.instances.get(refObj.__iui_path);
      if (inst && inst.hooks[refObj.__iui_idx] && inst.hooks[refObj.__iui_idx].kind === "useRef") {
        return inst.hooks[refObj.__iui_idx];
      }
    }
    return refObj;
  }

  function cloneInstances(src) {
    const out = new _Map();
    src.forEach(function (inst, path) {
      const hooks = [];
      for (let i = 0; i < inst.hooks.length; i += 1) {
        const h = inst.hooks[i];
        if (h.kind === "useState") {
          hooks.push({
            kind: "useState",
            binding: h.binding,
            valueKind: h.valueKind,
            value: cloneData(h.value, 0),
          });
        } else if (h.kind === "useRef") {
          hooks.push(makeRefSlot(path, i, h.binding, h.valueKind, cloneData(h.current, 0)));
        } else if (h.kind === "useMemo") {
          hooks.push({
            kind: "useMemo",
            binding: h.binding,
            memoSig: h.memoSig,
            deps: h.deps.slice(),
            value: cloneData(h.value, 0),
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
      out.set(path, { hooks: hooks });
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

  function makeSafeObject(entries) {
    const obj = _ObjectCreate(null);
    for (let i = 0; i < entries.length; i += 1) {
      const k = entries[i][0];
      if (typeof k !== "string" || isPlainForbiddenKey(k)) {
        fail("ui.runtime", "E_PROTO_POLLUTION", "forbidden object key");
      }
      if (_HasOwn.call(obj, k)) {
        fail("ui.runtime", "E_DUPLICATE_KEY", "duplicate object key");
      }
      obj[k] = entries[i][1];
    }
    return obj;
  }

  // Persistent committed state.
  let committed = {
    rev: 0,
    throughEvent: 0,
    attempt: 0,
    isFinal: false,
    bundleFn: null,
    instances: new _Map(),
    handlers: new _Map(), // path -> { change?, press? }
    settersById: new _Map(), // "path#idx" -> { path, idx, valueKind }
    visibleInputs: [], // [{ key, value }]
    toolCallsUsed: 0,
    pendingTool: null, // { requestId, setterKey }
    nextRequestSeq: 1,
    rawTree: null,
  };

  let draft = null;

  // Per-render runtime context (set only during synchronous render/effect execution).
  let rtCtx = null;

  function currentInst(path) {
    let inst = rtCtx.instances.get(path);
    if (!inst) {
      inst = { hooks: [] };
      rtCtx.instances.set(path, inst);
    }
    return inst;
  }

  function checkHookSlot(arr, index, expectedKind, binding, valueKind, siteId) {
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

  function makeSetter(path, idx, valueKind) {
    const setterKey = path + "#" + idx;
    rtCtx.settersById.set(setterKey, { path: path, idx: idx, valueKind: valueKind });
    const fn = function (arg) {
      if (!rtCtx) {
        // Handler invoked outside render via dispatchEvent.
        applySetterOnActive(path, idx, valueKind, arg);
        return;
      }
      if (rtCtx.inCleanup) {
        fail("ui.reconciler", "E_CLEANUP_SIDE_EFFECT", "setter forbidden in effect cleanup");
      }
      if (rtCtx.inRender) {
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
    return fn;
  }

  let activeTarget = null;

  function applySetterOnActive(path, idx, valueKind, arg) {
    const target = activeTarget;
    if (!target) fail("ui.reconciler", "E_INTERNAL", "no active state target");
    const inst = target.instances.get(path);
    if (!inst || !inst.hooks[idx] || inst.hooks[idx].kind !== "useState") {
      fail("ui.reconciler", "E_INTERNAL", "state slot missing");
    }
    const prev = inst.hooks[idx].value;
    const nextRaw = typeof arg === "function" ? arg(prev) : arg;
    const next = cloneData(nextRaw, 0);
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
      get: function (obj, key) {
        if (obj === null || typeof obj !== "object") {
          fail("ui.runtime", "E_TYPE_MISMATCH", "cannot read property of non-object");
        }
        if (typeof key !== "string" || isPlainForbiddenKey(key)) {
          fail("ui.runtime", "E_PROTO_POLLUTION", "forbidden property read");
        }
        if (obj.kind === "useRef" && key === "current") {
          return resolveActiveRef(obj).current;
        }
        return _HasOwn.call(obj, key) ? obj[key] : undefined;
      },
      idx: function (arr, i) {
        if (!_ArrIsArray(arr)) {
          fail("ui.runtime", "E_TYPE_MISMATCH", "index read requires array");
        }
        if (typeof i !== "number" || !_NumIsFinite(i) || _MathFloor(i) !== i || i < 0) {
          fail("ui.runtime", "E_INVALID_INDEX", "array index must be non-negative integer");
        }
        return i < arr.length ? arr[i] : undefined;
      },
      len: function (v) {
        if (_ArrIsArray(v) || typeof v === "string") return v.length;
        fail("ui.runtime", "E_TYPE_MISMATCH", ".length requires array or string");
      },
      neg: function (a) {
        if (typeof a !== "number" || !_NumIsFinite(a)) {
          fail("ui.runtime", "E_TYPE_MISMATCH", "unary '-' requires finite number");
        }
        const r = -a;
        return r === 0 ? 0 : r;
      },
      add: function (a, b) {
        if (typeof a === "number" && typeof b === "number") {
          const r = a + b;
          if (!_NumIsFinite(r)) fail("ui.runtime", "E_NON_FINITE", "numeric overflow");
          return r === 0 ? 0 : r;
        }
        if (
          (typeof a === "string" || typeof a === "number") &&
          (typeof b === "string" || typeof b === "number")
        ) {
          const s = _String(a) + _String(b);
          if (s.length > MAX_STR_LEN) {
            fail("ui.runtime", "E_LIMIT_EXCEEDED", "string concatenation limit exceeded");
          }
          return s;
        }
        fail("ui.runtime", "E_TYPE_MISMATCH", "'+' only allows numbers or strings");
      },
      sub: function (a, b) {
        if (typeof a !== "number" || typeof b !== "number") {
          fail("ui.runtime", "E_TYPE_MISMATCH", "'-' requires numbers");
        }
        const r = a - b;
        if (!_NumIsFinite(r)) fail("ui.runtime", "E_NON_FINITE", "numeric overflow");
        return r === 0 ? 0 : r;
      },
      mul: function (a, b) {
        if (typeof a !== "number" || typeof b !== "number") {
          fail("ui.runtime", "E_TYPE_MISMATCH", "'*' requires numbers");
        }
        const r = a * b;
        if (!_NumIsFinite(r)) fail("ui.runtime", "E_NON_FINITE", "numeric overflow");
        return r === 0 ? 0 : r;
      },
      div: function (a, b) {
        if (typeof a !== "number" || typeof b !== "number") {
          fail("ui.runtime", "E_TYPE_MISMATCH", "'/' requires numbers");
        }
        if (b === 0) fail("ui.runtime", "E_DIV_ZERO", "division by zero");
        const r = a / b;
        if (!_NumIsFinite(r)) fail("ui.runtime", "E_NON_FINITE", "numeric overflow");
        return r === 0 ? 0 : r;
      },
      mod: function (a, b) {
        if (typeof a !== "number" || typeof b !== "number") {
          fail("ui.runtime", "E_TYPE_MISMATCH", "'%' requires numbers");
        }
        if (b === 0) fail("ui.runtime", "E_DIV_ZERO", "modulo by zero");
        const r = a % b;
        if (!_NumIsFinite(r)) fail("ui.runtime", "E_NON_FINITE", "numeric overflow");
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
        const inst = currentInst(rtCtx.compPath);
        const existing = checkHookSlot(inst.hooks, idx, "useState", binding, valueKind, siteId);
        if (existing) {
          return [cloneData(existing.value, 0), makeSetter(rtCtx.compPath, idx, valueKind)];
        }
        const initial = cloneData(initFn(), 0);
        inst.hooks[idx] = {
          kind: "useState",
          binding: binding,
          valueKind: valueKind,
          value: initial,
        };
        return [cloneData(initial, 0), makeSetter(rtCtx.compPath, idx, valueKind)];
      },
      useRef: function (idx, binding, valueKind, initFn, siteId) {
        const inst = currentInst(rtCtx.compPath);
        const existing = checkHookSlot(inst.hooks, idx, "useRef", binding, valueKind, siteId);
        if (existing) {
          return existing;
        }
        const refObj = makeRefSlot(rtCtx.compPath, idx, binding, valueKind, cloneData(initFn(), 0));
        inst.hooks[idx] = refObj;
        return refObj;
      },
      refSet: function (refObj, value, siteId) {
        if (!refObj || typeof refObj !== "object" || refObj.kind !== "useRef") {
          fail("ui.runtime", "E_INVALID_REF", "refSet requires a useRef object", siteId);
        }
        if (rtCtx && rtCtx.inRender) {
          fail("ui.reconciler", "E_RENDER_SIDE_EFFECT", "ref.current cannot be written in render", siteId);
        }
        resolveActiveRef(refObj).current = cloneData(value, 0);
      },
      useMemo: function (idx, binding, memoSig, computeFn, deps, siteId) {
        const inst = currentInst(rtCtx.compPath);
        const existing = checkHookSlot(inst.hooks, idx, "useMemo", binding, null, siteId);
        if (existing && existing.memoSig === memoSig && depsEqual(existing.deps, deps)) {
          return cloneData(existing.value, 0);
        }
        const val = cloneData(computeFn(), 0);
        inst.hooks[idx] = {
          kind: "useMemo",
          binding: binding,
          memoSig: memoSig,
          deps: deps.slice(),
          value: val,
        };
        return cloneData(val, 0);
      },
      useEffect: function (idx, effSig, effectFn, deps, siteId) {
        const inst = currentInst(rtCtx.compPath);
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
        rtCtx.visitedPaths.add(rtCtx.compPath);
        return fn();
      },
      c: function (compName, compFn, key, props, siteId) {
        if (typeof key !== "string" || key.length === 0) {
          fail("ui.reconciler", "E_MISSING_KEY", "custom component requires string key", siteId);
        }
        const prevPath = rtCtx.compPath;
        const nextPath = prevPath + "\0" + compName + "\0" + key;
        rtCtx.compPath = nextPath;
        rtCtx.visitedPaths.add(nextPath);
        try {
          return compFn(props);
        } finally {
          rtCtx.compPath = prevPath;
        }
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
          out.push(mapFn(arr[i]));
        }
        return out;
      },
      h: function (tag, key, props, events, children, isSubmit, hasClose, siteId) {
        return {
          __iui_node: true,
          tag: tag,
          key: key,
          props: props,
          events: events,
          children: children,
          isSubmit: !!isSubmit,
          hasClose: !!hasClose,
          siteId: siteId,
        };
      },
      submit: function (siteId) {
        if (!activeTarget || !activeTarget.allowActions) {
          fail("ui.permission", "E_ACTION_DENIED", "submit() only allowed from user press", siteId);
        }
        if (activeTarget.isProvisional) {
          fail("ui.permission", "E_ACTION_DENIED", "submit() disabled on provisional frame", siteId);
        }
        const values = _ObjectCreate(null);
        for (let i = 0; i < activeTarget.visibleInputs.length; i += 1) {
          const inp = activeTarget.visibleInputs[i];
          values[inp.key] = inp.value;
        }
        activeTarget.actions.push({ kind: "submit", values: values });
      },
      close: function (siteId) {
        if (!activeTarget || !activeTarget.allowActions) {
          fail("ui.permission", "E_ACTION_DENIED", "close() only allowed from user press", siteId);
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
        if (!setterKey) {
          fail("ui.tool", "E_INVALID_SETTER", "invokeTool requires declared useState setter", siteId);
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

  function flattenChildren(rawChildren, out) {
    for (let i = 0; i < rawChildren.length; i += 1) {
      const ch = rawChildren[i];
      if (ch === null || ch === undefined || ch === false) continue;
      if (_ArrIsArray(ch)) {
        flattenChildren(ch, out);
      } else {
        out.push(ch);
      }
    }
  }

  function normalizeNode(raw, parentPath, depth, typeCounts, state) {
    if (!raw || !raw.__iui_node) {
      fail("ui.reconciler", "E_INVALID_TREE", "expected JSX element");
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
    } else if (typeof key !== "string" || key.length === 0) {
      const prev = typeCounts.get(raw.tag) || 0;
      typeCounts.set(raw.tag, prev + 1);
      key = raw.tag + "_" + prev;
    }

    const path = parentPath === "" ? raw.tag + "\0" + key : parentPath + "\0" + raw.tag + "\0" + key;
    const props = _ObjectCreate(null);
    const pKeys = _ObjectKeys(raw.props);
    for (let i = 0; i < pKeys.length; i += 1) {
      const pk = pKeys[i];
      props[pk] = cloneData(raw.props[pk], 0);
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
        props: props,
        fns: handlerEntry,
      });
    }

    if (raw.tag === "Slider") {
      state.visibleInputs.push({ key: key, value: props.value });
    } else if (raw.tag === "Switch") {
      state.visibleInputs.push({ key: key, value: props.checked });
    } else if (raw.tag === "Segments") {
      state.visibleInputs.push({ key: key, value: props.value });
    }

    const flat = [];
    flattenChildren(raw.children, flat);
    const children = [];
    if (raw.tag === "Text") {
      let buf = "";
      for (let i = 0; i < flat.length; i += 1) {
        const item = flat[i];
        if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
          buf += _String(item);
        } else {
          fail("ui.reconciler", "E_INVALID_TREE", "Text only allows scalar content", raw.siteId);
        }
      }
      props.text = buf;
    } else {
      const childCounts = new _Map();
      for (let i = 0; i < flat.length; i += 1) {
        const item = flat[i];
        if (typeof item === "object" && item !== null && item.__iui_node) {
          children.push(normalizeNode(item, path, depth + 1, childCounts, state));
        } else if (typeof item === "string" && item.trim().length === 0) {
          continue;
        } else {
          fail("ui.reconciler", "E_INVALID_TREE", "unexpected non-element child", raw.siteId);
        }
      }
    }

    return {
      path: path,
      type: raw.tag,
      key: key,
      props: props,
      events: events,
      children: children,
      isSubmit: raw.isSubmit,
      hasClose: raw.hasClose,
    };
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
        target.visibleInputs = [];
        rtCtx = {
          compPath: "App\0root",
          instances: target.instances,
          settersById: target.settersById,
          visitedPaths: new _Set(),
          pendingEffects: [],
          inRender: true,
          inCleanup: false,
        };
        const rawRoot = bundleFn(K);
        rtCtx.inRender = false;

        const normState = {
          nodeCount: 0,
          handlers: target.handlers,
          visibleInputs: target.visibleInputs,
        };
        tree = normalizeNode(rawRoot, "", 1, new _Map(), normState);

        if (!isFinal) {
          // Provisional frames never run effects and never purge absent instances.
          break;
        }

        // Clean up unmounted instances (only on final frames).
        const toDelete = [];
        target.instances.forEach(function (inst, path) {
          if (!rtCtx.visitedPaths.has(path)) {
            toDelete.push({ path: path, inst: inst });
          }
        });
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

        // Run changed effect cleanups first, then new effects.
        const pending = rtCtx.pendingEffects;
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
        if (round === MAX_EFFECT_ROUNDS) {
          fail("ui.reconciler", "E_EFFECT_LOOP", "useEffect did not converge within 4 rounds");
        }
      }
    } finally {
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

  return {
    compileAndRender: function (bundleFn, metaJson) {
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
        visibleInputs: [],
        toolCallsUsed: committed.toolCallsUsed,
        pendingTool: committed.pendingTool,
        nextRequestSeq: committed.nextRequestSeq,
        actions: [],
        dirty: false,
        rawTree: null,
      };
      const tree = runRenderWithEffects(target, bundleFn, !meta.provisional);
      target.rawTree = tree;
      draft = target;
      return _JSONStringify({
        rev: target.rev,
        baseRev: committed.rev,
        throughEvent: target.throughEvent,
        attempt: target.attempt,
        final: target.isFinal,
        tree: tree,
        actions: target.actions,
        checkpoint: exportCheckpointData(target.instances),
      });
    },

    dispatchEvent: function (reqJson) {
      const req = _JSONParse(reqJson);
      if (!committed.bundleFn || committed.rev === 0) {
        fail("ui.event", "E_NO_SESSION", "no committed tree for event");
      }
      if (req.rev !== committed.rev) {
        fail("ui.event", "E_STALE_REV", "event rev does not match committed rev");
      }
      if (!_NumIsSafeInteger(req.eventSeq) || req.eventSeq <= committed.throughEvent) {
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

      const target = {
        rev: committed.rev + 1,
        throughEvent: req.eventSeq,
        attempt: committed.attempt,
        isFinal: committed.isFinal,
        isProvisional: !committed.isFinal,
        allowActions: req.name === "press",
        bundleFn: committed.bundleFn,
        instances: cloneInstances(committed.instances),
        handlers: new _Map(),
        settersById: new _Map(),
        visibleInputs: [],
        toolCallsUsed: committed.toolCallsUsed,
        pendingTool: committed.pendingTool,
        nextRequestSeq: committed.nextRequestSeq,
        actions: [],
        dirty: false,
        rawTree: null,
      };

      // Re-bind active setters onto draft instances so the handler mutates COW draft.
      activeTarget = target;
      try {
        // Re-render once without effects to bind closures to draft slots.
        const savedAllow = target.allowActions;
        target.allowActions = false;
        runRenderWithEffects(target, committed.bundleFn, false);
        const draftEntry = target.handlers.get(req.path);
        const draftFn = draftEntry && draftEntry.fns[req.name];
        if (typeof draftFn !== "function") {
          fail("ui.event", "E_UNKNOWN_EVENT", "handler missing on draft");
        }
        target.allowActions = savedAllow;
        activeTarget = target;
        if (req.name === "press") {
          draftFn();
        } else {
          draftFn(req.value);
        }
      } finally {
        activeTarget = null;
      }

      target.allowActions = false;
      const tree = runRenderWithEffects(target, committed.bundleFn, committed.isFinal);
      target.rawTree = tree;
      draft = target;
      return _JSONStringify({
        rev: target.rev,
        baseRev: committed.rev,
        throughEvent: target.throughEvent,
        attempt: target.attempt,
        final: target.isFinal,
        tree: tree,
        actions: target.actions,
        checkpoint: exportCheckpointData(target.instances),
      });
    },

    deliverResult: function (reqJson) {
      const req = _JSONParse(reqJson);
      if (!committed.pendingTool || committed.pendingTool.requestId !== req.requestId) {
        fail("ui.tool", "E_STALE_REQUEST", "requestId does not match active tool call");
      }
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
        visibleInputs: [],
        toolCallsUsed: committed.toolCallsUsed,
        pendingTool: null,
        nextRequestSeq: committed.nextRequestSeq,
        actions: [],
        dirty: false,
        rawTree: null,
      };
      if (req.hasValue) {
        const count = req.count;
        if (!_NumIsSafeInteger(count) || count < 0) {
          fail("ui.tool", "E_INVALID_RESULT", "facts.summary count must be non-negative integer");
        }
        const meta = committed.settersById.get(committed.pendingTool.setterKey);
        if (!meta) {
          fail("ui.tool", "E_INTERNAL", "tool setter slot missing");
        }
        activeTarget = target;
        try {
          applySetterOnActive(meta.path, meta.idx, meta.valueKind, count);
        } finally {
          activeTarget = null;
        }
      }
      const tree = runRenderWithEffects(target, committed.bundleFn, committed.isFinal);
      target.rawTree = tree;
      draft = target;
      return _JSONStringify({
        rev: target.rev,
        baseRev: committed.rev,
        throughEvent: target.throughEvent,
        attempt: target.attempt,
        final: target.isFinal,
        tree: tree,
        actions: [],
        checkpoint: exportCheckpointData(target.instances),
      });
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
        visibleInputs: draft.visibleInputs,
        toolCallsUsed: draft.toolCallsUsed,
        pendingTool: draft.pendingTool,
        nextRequestSeq: draft.nextRequestSeq,
        rawTree: draft.rawTree,
      };
      draft = null;
      return _JSONStringify({ actions: actions });
    },

    reject: function (rev) {
      if (draft && draft.rev === rev) {
        draft = null;
      }
      return _JSONStringify({ rev: committed.rev });
    },

    discardDraft: function () {
      draft = null;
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
        const states = cloneData(entry.states || [], 0);
        const refs = cloneData(entry.refs || [], 0);
        for (let j = 0; j < states.length; j += 1) hooks[states[j].index] = states[j];
        for (let j = 0; j < refs.length; j += 1) {
          const r = refs[j];
          hooks[r.index] = makeRefSlot(entry.path, r.index, r.binding, r.valueKind, r.current);
        }
        next.set(entry.path, { hooks: hooks });
      }
      committed.instances = next;
    },

    inspectState: function (path, idx) {
      const inst = committed.instances.get(path);
      if (!inst) return null;
      let count = 0;
      for (let i = 0; i < inst.hooks.length; i += 1) {
        const h = inst.hooks[i];
        if (h.kind === "useState") {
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
        if (h.kind === "useRef") {
          if (count === idx) return _JSONStringify(h.current);
          count += 1;
        }
      }
      return null;
    },
  };
})
