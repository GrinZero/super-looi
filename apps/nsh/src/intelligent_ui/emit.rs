//! Forward-only code generator for Intelligent UI v1 AST.
//! Renames every user binding to synthetic `_vN` identifiers, reads object
//! fields exclusively through `K.get`, escapes all strings including U+2028/U+2029,
//! and emits structured `SpanMap` entries. Never splices raw source text.

use std::collections::HashMap;

use super::parser::{
    AttrValue, BinOp, ComponentDef, DataVal, Decl, Expr, ExprKind, Handler, HandlerOp, JsxChild,
    JsxNode, LocalOp, Program, RefWrite, Span, UnOp,
};
use super::protocol::SpanMap;

pub struct EmitOutput {
    pub js: String,
    pub spans: Vec<SpanMap>,
}

struct Emitter {
    out: String,
    spans: Vec<SpanMap>,
    next_var: u32,
    comp_names: HashMap<String, String>,
    env: HashMap<String, String>,
}

/// Escapes a Rust string as a safe JS string literal, including U+2028 / U+2029.
pub fn escape_js_string(s: &str) -> String {
    let encoded = serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into());
    encoded
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

fn format_number(n: f64) -> String {
    if !n.is_finite() {
        return "0".into();
    }
    let norm = if n == 0.0 { 0.0 } else { n };
    serde_json::to_string(&norm).unwrap_or_else(|_| "0".into())
}

impl Emitter {
    fn new() -> Self {
        Self {
            out: String::new(),
            spans: Vec::new(),
            next_var: 0,
            comp_names: HashMap::new(),
            env: HashMap::new(),
        }
    }

    fn alloc_var(&mut self, orig: &str) -> String {
        let name = format!("_v{}", self.next_var);
        self.next_var += 1;
        self.env.insert(orig.to_owned(), name.clone());
        name
    }

    fn resolve_var(&self, orig: &str) -> String {
        self.env
            .get(orig)
            .cloned()
            .unwrap_or_else(|| "undefined".into())
    }

    fn record_span(&mut self, start_gen: usize, src: Span, site_id: u32) {
        self.spans.push(SpanMap {
            generated_start: start_gen as u32,
            generated_end: self.out.len() as u32,
            source_start: src.start,
            source_end: src.end,
            site_id,
        });
    }

    fn emit_data(&mut self, val: &DataVal) {
        match val {
            DataVal::Null => self.out.push_str("null"),
            DataVal::Bool(true) => self.out.push_str("true"),
            DataVal::Bool(false) => self.out.push_str("false"),
            DataVal::Number(n) => self.out.push_str(&format_number(*n)),
            DataVal::Str(s) => self.out.push_str(&escape_js_string(s)),
            DataVal::Array(items) => {
                self.out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        self.out.push(',');
                    }
                    self.emit_data(item);
                }
                self.out.push(']');
            }
            DataVal::Object(entries) => {
                self.out.push_str("K.obj([");
                for (i, (k, v)) in entries.iter().enumerate() {
                    if i > 0 {
                        self.out.push(',');
                    }
                    self.out.push('[');
                    self.out.push_str(&escape_js_string(k));
                    self.out.push(',');
                    self.emit_data(v);
                    self.out.push(']');
                }
                self.out.push_str("])");
            }
        }
    }

    fn emit_component(&mut self, comp: &ComponentDef, is_app: bool) {
        let saved_env = self.env.clone();
        self.env.clear();
        let gstart = self.out.len();
        if is_app {
            self.out.push_str("K.root(\"App\",function(){");
        } else {
            let fn_name = self.comp_names.get(&comp.name).cloned().unwrap();
            let param_js = if let Some(p) = &comp.props_param {
                self.alloc_var(p)
            } else {
                String::new()
            };
            self.out
                .push_str(&format!("function {fn_name}({param_js}){{"));
        }

        // Emit declarations in order (hooks retain strict deterministic indices).
        for decl in &comp.decls {
            let ds = self.out.len();
            match decl {
                Decl::UseState {
                    state_name,
                    setter_name,
                    init,
                    value_kind,
                    hook_index,
                    span,
                    site_id,
                } => {
                    let s_var = self.alloc_var(state_name);
                    let set_var = self.alloc_var(setter_name);
                    let pair_var = format!("_h{}", self.next_var);
                    self.next_var += 1;
                    self.out.push_str(&format!(
                        "const {pair_var}=K.useState({hook_index},{},{},()=>",
                        escape_js_string(state_name),
                        escape_js_string(value_kind)
                    ));
                    self.emit_data(init);
                    self.out.push_str(&format!(
                        ",{site_id});const {s_var}={pair_var}[0];const {set_var}={pair_var}[1];"
                    ));
                    self.record_span(ds, *span, *site_id);
                }
                Decl::UseRef {
                    name,
                    init,
                    value_kind,
                    hook_index,
                    span,
                    site_id,
                } => {
                    let v = self.alloc_var(name);
                    self.out.push_str(&format!(
                        "const {v}=K.useRef({hook_index},{},{},()=>",
                        escape_js_string(name),
                        escape_js_string(value_kind)
                    ));
                    self.emit_data(init);
                    self.out.push_str(&format!(",{site_id});"));
                    self.record_span(ds, *span, *site_id);
                }
                Decl::UseMemo {
                    name,
                    expr,
                    deps,
                    hook_index,
                    span,
                    site_id,
                } => {
                    let v = self.alloc_var(name);
                    let memo_sig = format!("memo_{site_id}");
                    self.out.push_str(&format!(
                        "const {v}=K.useMemo({hook_index},{},{},()=>",
                        escape_js_string(name),
                        escape_js_string(&memo_sig)
                    ));
                    self.emit_expr(expr);
                    self.out.push_str(",[");
                    for (i, d) in deps.iter().enumerate() {
                        if i > 0 {
                            self.out.push(',');
                        }
                        self.emit_expr(d);
                    }
                    self.out.push_str(&format!("],{site_id});"));
                    self.record_span(ds, *span, *site_id);
                }
                Decl::Const {
                    name,
                    expr,
                    span,
                    site_id,
                } => {
                    let v = self.alloc_var(name);
                    self.out.push_str(&format!("const {v}="));
                    self.emit_expr(expr);
                    self.out.push(';');
                    self.record_span(ds, *span, *site_id);
                }
                Decl::UseEffect {
                    ops,
                    cleanup,
                    deps,
                    hook_index,
                    span,
                    site_id,
                } => {
                    let eff_sig = format!("effect_{site_id}");
                    self.out.push_str(&format!(
                        "K.useEffect({hook_index},{},()=>{{",
                        escape_js_string(&eff_sig)
                    ));
                    for op in ops {
                        self.emit_local_op(op);
                        self.out.push(';');
                    }
                    if !cleanup.is_empty() {
                        self.out.push_str("return ()=>{");
                        for rw in cleanup {
                            self.emit_ref_write(rw);
                            self.out.push(';');
                        }
                        self.out.push_str("};");
                    }
                    self.out.push_str("},[");
                    for (i, d) in deps.iter().enumerate() {
                        if i > 0 {
                            self.out.push(',');
                        }
                        self.emit_expr(d);
                    }
                    self.out.push_str(&format!("],{site_id});"));
                    self.record_span(ds, *span, *site_id);
                }
            }
        }

        self.out.push_str("return ");
        self.emit_jsx(&comp.body);
        self.out.push_str(";})");
        if is_app {
            self.record_span(gstart, comp.span, comp.site_id);
        } else {
            // Remove extra trailing ')' for non-app function declarations.
            self.out.pop();
            self.record_span(gstart, comp.span, comp.site_id);
        }
        self.env = saved_env;
    }

    fn emit_local_op(&mut self, op: &LocalOp) {
        let ds = self.out.len();
        match op {
            LocalOp::SetValue {
                setter,
                value,
                span,
                site_id,
            } => {
                let sv = self.resolve_var(setter);
                self.out.push_str(&format!("{sv}("));
                self.emit_expr(value);
                self.out.push(')');
                self.record_span(ds, *span, *site_id);
            }
            LocalOp::SetUpdater {
                setter,
                param,
                body,
                span,
                site_id,
            } => {
                let sv = self.resolve_var(setter);
                let prev = self.env.get(param).cloned();
                let pv = self.alloc_var(param);
                self.out.push_str(&format!("{sv}(({pv})=>"));
                self.emit_expr(body);
                self.out.push(')');
                if let Some(p) = prev {
                    self.env.insert(param.clone(), p);
                } else {
                    self.env.remove(param);
                }
                self.record_span(ds, *span, *site_id);
            }
            LocalOp::RefWrite(rw) => self.emit_ref_write(rw),
        }
    }

    fn emit_ref_write(&mut self, rw: &RefWrite) {
        let ds = self.out.len();
        let rv = self.resolve_var(&rw.ref_name);
        self.out.push_str(&format!("K.refSet({rv},"));
        self.emit_expr(&rw.value);
        self.out.push_str(&format!(",{})", rw.site_id));
        self.record_span(ds, rw.span, rw.site_id);
    }

    fn emit_handler(&mut self, handler: &Handler) {
        let ds = self.out.len();
        if let Some(direct) = &handler.setter_direct {
            let sv = self.resolve_var(direct);
            self.out.push_str(&sv);
            self.record_span(ds, handler.span, handler.site_id);
            return;
        }
        let prev = handler
            .param
            .as_ref()
            .and_then(|p| self.env.get(p).cloned());
        let param_js = if let Some(p) = &handler.param {
            self.alloc_var(p)
        } else {
            String::new()
        };
        self.out.push_str(&format!("({param_js})=>{{"));
        for op in &handler.ops {
            match op {
                HandlerOp::Local(lop) => {
                    self.emit_local_op(lop);
                    self.out.push(';');
                }
                HandlerOp::Submit { site_id, .. } => {
                    self.out.push_str(&format!("K.submit({site_id});"));
                }
                HandlerOp::Close { site_id, .. } => {
                    self.out.push_str(&format!("K.close({site_id});"));
                }
                HandlerOp::InvokeTool {
                    tool,
                    setter,
                    site_id,
                    ..
                } => {
                    let sv = self.resolve_var(setter);
                    self.out.push_str(&format!(
                        "K.invokeTool({},{sv},{site_id});",
                        escape_js_string(tool)
                    ));
                }
            }
        }
        self.out.push('}');
        if let Some(p) = &handler.param {
            if let Some(old) = prev {
                self.env.insert(p.clone(), old);
            } else {
                self.env.remove(p);
            }
        }
        self.record_span(ds, handler.span, handler.site_id);
    }

    fn emit_expr(&mut self, expr: &Expr) {
        let ds = self.out.len();
        match &expr.kind {
            ExprKind::Null => self.out.push_str("null"),
            ExprKind::Bool(true) => self.out.push_str("true"),
            ExprKind::Bool(false) => self.out.push_str("false"),
            ExprKind::Number(n) => self.out.push_str(&format_number(*n)),
            ExprKind::Str(s) => self.out.push_str(&escape_js_string(s)),
            ExprKind::Ident(name) => self.out.push_str(&self.resolve_var(name)),
            ExprKind::Array(items) => {
                self.out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        self.out.push(',');
                    }
                    self.emit_expr(item);
                }
                self.out.push(']');
            }
            ExprKind::Object(entries) => {
                self.out.push_str("K.obj([");
                for (i, (k, v)) in entries.iter().enumerate() {
                    if i > 0 {
                        self.out.push(',');
                    }
                    self.out.push('[');
                    self.out.push_str(&escape_js_string(k));
                    self.out.push(',');
                    self.emit_expr(v);
                    self.out.push(']');
                }
                self.out.push_str("])");
            }
            ExprKind::Member { object, field } => {
                if field == "length" {
                    self.out.push_str("K.len(");
                    self.emit_expr(object);
                    self.out.push(')');
                } else {
                    self.out.push_str("K.get(");
                    self.emit_expr(object);
                    self.out.push(',');
                    self.out.push_str(&escape_js_string(field));
                    self.out.push(')');
                }
            }
            ExprKind::Index { object, index } => {
                self.out.push_str("K.idx(");
                self.emit_expr(object);
                self.out.push(',');
                self.emit_expr(index);
                self.out.push(')');
            }
            ExprKind::Unary { op, arg } => {
                match op {
                    UnOp::Not => self.out.push('!'),
                    UnOp::Neg => self.out.push_str("K.neg("),
                }
                self.emit_expr(arg);
                if matches!(op, UnOp::Neg) {
                    self.out.push(')');
                }
            }
            ExprKind::Binary { op, left, right } => match op {
                BinOp::Add => {
                    self.out.push_str("K.add(");
                    self.emit_expr(left);
                    self.out.push(',');
                    self.emit_expr(right);
                    self.out.push(')');
                }
                BinOp::Sub => {
                    self.out.push_str("K.sub(");
                    self.emit_expr(left);
                    self.out.push(',');
                    self.emit_expr(right);
                    self.out.push(')');
                }
                BinOp::Mul => {
                    self.out.push_str("K.mul(");
                    self.emit_expr(left);
                    self.out.push(',');
                    self.emit_expr(right);
                    self.out.push(')');
                }
                BinOp::Div => {
                    self.out.push_str("K.div(");
                    self.emit_expr(left);
                    self.out.push(',');
                    self.emit_expr(right);
                    self.out.push(')');
                }
                BinOp::Mod => {
                    self.out.push_str("K.mod(");
                    self.emit_expr(left);
                    self.out.push(',');
                    self.emit_expr(right);
                    self.out.push(')');
                }
                other => {
                    self.out.push('(');
                    self.emit_expr(left);
                    let sym = match other {
                        BinOp::Lt => "<",
                        BinOp::Le => "<=",
                        BinOp::Gt => ">",
                        BinOp::Ge => ">=",
                        BinOp::Eq => "===",
                        BinOp::Ne => "!==",
                        BinOp::And => "&&",
                        BinOp::Or => "||",
                        _ => unreachable!(),
                    };
                    self.out.push_str(sym);
                    self.emit_expr(right);
                    self.out.push(')');
                }
            },
            ExprKind::Cond {
                test,
                consequent,
                alternate,
            } => {
                self.out.push('(');
                self.emit_expr(test);
                self.out.push('?');
                self.emit_expr(consequent);
                self.out.push(':');
                self.emit_expr(alternate);
                self.out.push(')');
            }
            ExprKind::MathCall { name, args } => {
                self.out
                    .push_str(&format!("K.math({},[", escape_js_string(name)));
                for (i, a) in args.iter().enumerate() {
                    if i > 0 {
                        self.out.push(',');
                    }
                    self.emit_expr(a);
                }
                self.out.push_str(&format!("],{})", expr.site_id));
            }
            ExprKind::Jsx(node) => self.emit_jsx(node),
        }
        self.record_span(ds, expr.span, expr.site_id);
    }

    fn emit_jsx(&mut self, node: &JsxNode) {
        let ds = self.out.len();
        if !node.is_primitive {
            let fn_name = self.comp_names.get(&node.tag).cloned().unwrap();
            let key_expr = node.attrs.iter().find(|a| a.name == "key");
            self.out
                .push_str(&format!("K.c({},{fn_name},", escape_js_string(&node.tag)));
            if let Some(ka) = key_expr {
                match &ka.value {
                    AttrValue::Str(s) => self.out.push_str(&escape_js_string(s)),
                    AttrValue::Expr(e) => self.emit_expr(e),
                    AttrValue::Handler(_) => self.out.push_str("\"\""),
                }
            } else {
                self.out.push_str("\"\"");
            }
            self.out.push_str(",K.obj([");
            let mut first = true;
            for attr in &node.attrs {
                if attr.name == "key" {
                    continue;
                }
                if !first {
                    self.out.push(',');
                }
                first = false;
                self.out.push('[');
                self.out.push_str(&escape_js_string(&attr.name));
                self.out.push(',');
                match &attr.value {
                    AttrValue::Str(s) => self.out.push_str(&escape_js_string(s)),
                    AttrValue::Expr(e) => self.emit_expr(e),
                    AttrValue::Handler(h) => self.emit_handler(h),
                }
                self.out.push(']');
            }
            self.out.push_str(&format!("]),{})", node.site_id));
            self.record_span(ds, node.span, node.site_id);
            return;
        }

        // Built-in primitive: K.h(tag, key, props, events, children, meta, siteId)
        self.out
            .push_str(&format!("K.h({},", escape_js_string(&node.tag)));
        if let Some(ka) = node.attrs.iter().find(|a| a.name == "key") {
            match &ka.value {
                AttrValue::Str(s) => self.out.push_str(&escape_js_string(s)),
                AttrValue::Expr(e) => self.emit_expr(e),
                AttrValue::Handler(_) => self.out.push_str("null"),
            }
        } else {
            self.out.push_str("null");
        }

        // Props object
        self.out.push_str(",K.obj([");
        let mut first = true;
        for attr in &node.attrs {
            if attr.name == "key" || matches!(attr.value, AttrValue::Handler(_)) {
                continue;
            }
            if !first {
                self.out.push(',');
            }
            first = false;
            self.out.push('[');
            self.out.push_str(&escape_js_string(&attr.name));
            self.out.push(',');
            match &attr.value {
                AttrValue::Str(s) => self.out.push_str(&escape_js_string(s)),
                AttrValue::Expr(e) => self.emit_expr(e),
                AttrValue::Handler(_) => unreachable!(),
            }
            self.out.push(']');
        }
        self.out.push_str("])");

        // Events object
        self.out.push_str(",K.obj([");
        let mut first_ev = true;
        for attr in &node.attrs {
            if let AttrValue::Handler(h) = &attr.value {
                if !first_ev {
                    self.out.push(',');
                }
                first_ev = false;
                let ev_name = if attr.name == "onPress" {
                    "press"
                } else {
                    "change"
                };
                self.out.push('[');
                self.out.push_str(&escape_js_string(ev_name));
                self.out.push(',');
                self.emit_handler(h);
                self.out.push(']');
            }
        }
        self.out.push_str("])");

        // Children array
        self.out.push_str(",[");
        let mut first_ch = true;
        for ch in &node.children {
            match ch {
                JsxChild::Text(t, _, _) if node.tag != "Text" && t.trim().is_empty() => continue,
                _ => {}
            }
            if !first_ch {
                self.out.push(',');
            }
            first_ch = false;
            match ch {
                JsxChild::Jsx(c) => self.emit_jsx(c),
                JsxChild::Text(t, _, _) => self.out.push_str(&escape_js_string(t)),
                JsxChild::Expr(e) => self.emit_expr(e),
                JsxChild::KeyedMap {
                    array,
                    param,
                    body,
                    site_id,
                    ..
                } => {
                    let prev = self.env.get(param).cloned();
                    let pv = self.alloc_var(param);
                    self.out.push_str("K.map(");
                    self.emit_expr(array);
                    self.out.push_str(&format!(",({pv})=>"));
                    self.emit_jsx(body);
                    self.out.push_str(&format!(",{site_id})"));
                    if let Some(old) = prev {
                        self.env.insert(param.clone(), old);
                    } else {
                        self.env.remove(param);
                    }
                }
            }
        }
        self.out.push(']');

        // Meta flags (submit/close annotations)
        self.out.push_str(&format!(
            ",{},{},{})",
            if node.is_submit { "true" } else { "false" },
            if node.has_close_action {
                "true"
            } else {
                "false"
            },
            node.site_id
        ));
        self.record_span(ds, node.span, node.site_id);
    }
}

pub fn emit_program(program: &Program) -> EmitOutput {
    let mut emitter = Emitter::new();
    for (idx, comp) in program.components.iter().enumerate() {
        emitter
            .comp_names
            .insert(comp.name.clone(), format!("_c{idx}"));
    }
    emitter.out.push_str("(K)=>{\"use strict\";");
    for comp in &program.components {
        emitter.emit_component(comp, false);
    }
    emitter.out.push_str("return ");
    emitter.emit_component(&program.app, true);
    emitter.out.push_str(";}");
    EmitOutput {
        js: emitter.out,
        spans: emitter.spans,
    }
}
