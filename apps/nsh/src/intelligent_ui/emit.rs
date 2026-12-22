//! Forward-only code generator for Intelligent UI v1 AST.
//! Renames every user binding to synthetic `_vN` identifiers, reads object
//! fields exclusively through `K.get`, escapes all strings including U+2028/U+2029,
//! computes canonical AST hashes for `useMemo`/`useEffect` invalidation, and
//! emits structured `SpanMap` entries. Never splices raw source text.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use super::parser::{
    AttrValue, BinOp, ComponentDef, DataVal, Decl, Expr, ExprKind, Handler, HandlerOp, JsxChild,
    JsxNode, LocalOp, Program, RefWrite, Span, UnOp,
};
use super::protocol::{
    MAX_AST_DEPTH, SpanMap, UiFailure, is_container_primitive, is_input_primitive,
};

const MAX_WITNESS_PROBES: usize = 32;
const MAX_EMIT_DEP_WORK: usize = 50_000;

pub struct EmitOutput {
    pub js: String,
    pub spans: Vec<SpanMap>,
}

#[derive(Clone)]
struct ProbeSpec<'a> {
    sig: u64,
    expr: &'a Expr,
    fields: Vec<&'a str>,
}

#[derive(Clone)]
struct ExtractedDeps<'a> {
    depends_on_mutable: bool,
    probes: Vec<ProbeSpec<'a>>,
    incomplete: bool,
}

struct Emitter<'a> {
    out: String,
    spans: Vec<SpanMap>,
    next_var: u32,
    comp_names: HashMap<String, String>,
    env: HashMap<String, String>,
    guard_stack: Vec<(&'a Expr, bool)>,
    comp_decls: &'a [Decl],
    mutable_dep_cache: Option<HashMap<&'a str, ExtractedDeps<'a>>>,
    record_spans: bool,
    deadline: Option<Instant>,
    cancelled: Option<&'a AtomicBool>,
    aborted: Option<UiFailure>,
    work_steps: usize,
    #[cfg(test)]
    dep_nodes_visited: usize,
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

fn fnv_write(hash: &mut u64, bytes: &[u8]) {
    for &b in bytes {
        *hash ^= b as u64;
        *hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
}

fn fnv_tag_len_bytes(hash: &mut u64, tag: u8, bytes: &[u8]) {
    fnv_write(hash, &[tag]);
    fnv_write(hash, &(bytes.len() as u64).to_le_bytes());
    fnv_write(hash, bytes);
}

fn fnv_tag_count(hash: &mut u64, tag: u8, count: usize) {
    fnv_write(hash, &[tag]);
    fnv_write(hash, &(count as u64).to_le_bytes());
}

fn hash_expr(expr: &Expr, hash: &mut u64, depth: usize) {
    if depth > MAX_AST_DEPTH {
        fnv_write(hash, &[0xfe]);
        return;
    }
    match &expr.kind {
        ExprKind::Null => fnv_write(hash, &[0x01]),
        ExprKind::Bool(b) => fnv_write(hash, &[if *b { 0x02 } else { 0x03 }]),
        ExprKind::Number(n) => {
            fnv_tag_len_bytes(hash, 0x04, &n.to_bits().to_le_bytes());
        }
        ExprKind::Str(s) => {
            fnv_tag_len_bytes(hash, 0x05, s.as_bytes());
        }
        ExprKind::Ident(id) => {
            fnv_tag_len_bytes(hash, 0x06, id.as_bytes());
        }
        ExprKind::Array(items) => {
            fnv_tag_count(hash, 0x07, items.len());
            for it in items {
                hash_expr(it, hash, depth + 1);
            }
        }
        ExprKind::Object(entries) => {
            fnv_tag_count(hash, 0x08, entries.len());
            for (k, v) in entries {
                fnv_tag_len_bytes(hash, 0x09, k.as_bytes());
                hash_expr(v, hash, depth + 1);
            }
        }
        ExprKind::Member { object, field } => {
            fnv_write(hash, &[0x0a]);
            hash_expr(object, hash, depth + 1);
            fnv_tag_len_bytes(hash, 0x0b, field.as_bytes());
        }
        ExprKind::Index { object, index } => {
            fnv_write(hash, &[0x0c]);
            hash_expr(object, hash, depth + 1);
            hash_expr(index, hash, depth + 1);
        }
        ExprKind::Unary { op, arg } => {
            fnv_write(hash, &[0x0d, if matches!(op, UnOp::Not) { 1 } else { 2 }]);
            hash_expr(arg, hash, depth + 1);
        }
        ExprKind::Binary { op, left, right } => {
            let tag: u8 = match op {
                BinOp::Mul => 1,
                BinOp::Div => 2,
                BinOp::Mod => 3,
                BinOp::Add => 4,
                BinOp::Sub => 5,
                BinOp::Lt => 6,
                BinOp::Le => 7,
                BinOp::Gt => 8,
                BinOp::Ge => 9,
                BinOp::Eq => 10,
                BinOp::Ne => 11,
                BinOp::And => 12,
                BinOp::Or => 13,
            };
            fnv_write(hash, &[0x0e, tag]);
            hash_expr(left, hash, depth + 1);
            hash_expr(right, hash, depth + 1);
        }
        ExprKind::Cond {
            test,
            consequent,
            alternate,
        } => {
            fnv_write(hash, &[0x0f]);
            hash_expr(test, hash, depth + 1);
            hash_expr(consequent, hash, depth + 1);
            hash_expr(alternate, hash, depth + 1);
        }
        ExprKind::MathCall { name, args } => {
            fnv_tag_len_bytes(hash, 0x10, name.as_bytes());
            fnv_tag_count(hash, 0x11, args.len());
            for a in args {
                hash_expr(a, hash, depth + 1);
            }
        }
        ExprKind::Jsx(n) => {
            fnv_tag_len_bytes(hash, 0x12, n.tag.as_bytes());
            fnv_tag_count(hash, 0x13, n.attrs.len());
            for a in &n.attrs {
                fnv_tag_len_bytes(hash, 0x14, a.name.as_bytes());
            }
        }
    }
}

fn canonical_memo_sig(expr: &Expr) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    hash_expr(expr, &mut hash, 0);
    format!("m_{hash:016x}")
}

fn canonical_effect_sig(ops: &[LocalOp], cleanup: &[RefWrite]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    fnv_tag_count(&mut hash, 0x20, ops.len());
    for op in ops {
        match op {
            LocalOp::SetValue { setter, value, .. } => {
                fnv_tag_len_bytes(&mut hash, 0x21, setter.as_bytes());
                hash_expr(value, &mut hash, 0);
            }
            LocalOp::SetUpdater {
                setter,
                param,
                body,
                ..
            } => {
                fnv_tag_len_bytes(&mut hash, 0x22, setter.as_bytes());
                fnv_tag_len_bytes(&mut hash, 0x23, param.as_bytes());
                hash_expr(body, &mut hash, 0);
            }
            LocalOp::RefWrite(rw) => {
                fnv_tag_len_bytes(&mut hash, 0x24, rw.ref_name.as_bytes());
                hash_expr(&rw.value, &mut hash, 0);
            }
        }
    }
    fnv_tag_count(&mut hash, 0x25, cleanup.len());
    for rw in cleanup {
        fnv_tag_len_bytes(&mut hash, 0x26, rw.ref_name.as_bytes());
        hash_expr(&rw.value, &mut hash, 0);
    }
    format!("e_{hash:016x}")
}

fn expr_canonical_sig(expr: &Expr) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    hash_expr(expr, &mut hash, 0);
    hash
}

/// True when an expression contains no identifier references at all (pure compile-time constant
/// expression such as `true`, `10`, `5+5`, or `0.1+0.2===0.3?20:10`). Such expressions never depend
/// on mutable runtime state or map row data, so they never need to consume a witness probe slot;
/// their evaluated results are still verified directly via `domain`/`key`/`guard`.
fn is_pure_literal_expr(expr: &Expr, depth: usize) -> bool {
    if depth > MAX_AST_DEPTH {
        return false;
    }
    match &expr.kind {
        ExprKind::Null | ExprKind::Bool(_) | ExprKind::Number(_) | ExprKind::Str(_) => true,
        ExprKind::Ident(_) | ExprKind::Jsx(_) => false,
        ExprKind::Unary { arg, .. } => is_pure_literal_expr(arg, depth + 1),
        ExprKind::Binary { left, right, .. } => {
            is_pure_literal_expr(left, depth + 1) && is_pure_literal_expr(right, depth + 1)
        }
        ExprKind::Cond {
            test,
            consequent,
            alternate,
        } => {
            is_pure_literal_expr(test, depth + 1)
                && is_pure_literal_expr(consequent, depth + 1)
                && is_pure_literal_expr(alternate, depth + 1)
        }
        ExprKind::Array(items) => items.iter().all(|it| is_pure_literal_expr(it, depth + 1)),
        ExprKind::Object(entries) => entries
            .iter()
            .all(|(_, v)| is_pure_literal_expr(v, depth + 1)),
        ExprKind::Member { object, .. } => is_pure_literal_expr(object, depth + 1),
        ExprKind::Index { object, index } => {
            is_pure_literal_expr(object, depth + 1) && is_pure_literal_expr(index, depth + 1)
        }
        ExprKind::MathCall { args, .. } => args.iter().all(|a| is_pure_literal_expr(a, depth + 1)),
    }
}

fn probe_sig_with_fields(expr: &Expr, fields: &[&str]) -> u64 {
    let mut h = expr_canonical_sig(expr);
    if !fields.is_empty() {
        h ^= 0x9e37_79b9_7f4a_7c15;
        for f in fields {
            for &b in f.as_bytes() {
                h ^= b as u64;
                h = h.wrapping_mul(0x0100_0000_01b3);
            }
            h ^= 0xff;
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
    }
    h
}

fn push_probe<'a>(
    sig: u64,
    expr: &'a Expr,
    fields: &[&'a str],
    out: &mut Vec<ProbeSpec<'a>>,
    seen: &mut HashSet<u64>,
    incomplete: &mut bool,
) {
    if seen.insert(sig) {
        if out.len() < MAX_WITNESS_PROBES {
            out.push(ProbeSpec {
                sig,
                expr,
                fields: fields.to_vec(),
            });
        } else {
            *incomplete = true;
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn expr_depends_on_mutable_memo<'a>(
    expr: &'a Expr,
    cache: &HashMap<&'a str, ExtractedDeps<'a>>,
    memo: &mut HashMap<usize, bool>,
    depth: usize,
    work: &mut usize,
    incomplete: &mut bool,
    #[cfg(test)] dep_nodes_visited: &mut usize,
) -> bool {
    if depth > MAX_AST_DEPTH {
        *incomplete = true;
        return true;
    }
    let key = expr as *const Expr as usize;
    if let Some(&cached) = memo.get(&key) {
        return cached;
    }
    *work += 1;
    #[cfg(test)]
    {
        *dep_nodes_visited += 1;
    }
    if *work > MAX_EMIT_DEP_WORK {
        *incomplete = true;
        return true;
    }
    let res = match &expr.kind {
        ExprKind::Null | ExprKind::Bool(_) | ExprKind::Number(_) | ExprKind::Str(_) => false,
        ExprKind::Ident(name) => cache
            .get(name.as_str())
            .is_some_and(|d| d.depends_on_mutable),
        ExprKind::Array(items) => items.iter().any(|it| {
            expr_depends_on_mutable_memo(
                it,
                cache,
                memo,
                depth + 1,
                work,
                incomplete,
                #[cfg(test)]
                dep_nodes_visited,
            )
        }),
        ExprKind::Object(entries) => entries.iter().any(|(_, v)| {
            expr_depends_on_mutable_memo(
                v,
                cache,
                memo,
                depth + 1,
                work,
                incomplete,
                #[cfg(test)]
                dep_nodes_visited,
            )
        }),
        ExprKind::Member { object, .. } => expr_depends_on_mutable_memo(
            object,
            cache,
            memo,
            depth + 1,
            work,
            incomplete,
            #[cfg(test)]
            dep_nodes_visited,
        ),
        ExprKind::Index { object, index } => {
            let l = expr_depends_on_mutable_memo(
                object,
                cache,
                memo,
                depth + 1,
                work,
                incomplete,
                #[cfg(test)]
                dep_nodes_visited,
            );
            let r = expr_depends_on_mutable_memo(
                index,
                cache,
                memo,
                depth + 1,
                work,
                incomplete,
                #[cfg(test)]
                dep_nodes_visited,
            );
            l || r
        }
        ExprKind::Unary { arg, .. } => expr_depends_on_mutable_memo(
            arg,
            cache,
            memo,
            depth + 1,
            work,
            incomplete,
            #[cfg(test)]
            dep_nodes_visited,
        ),
        ExprKind::Binary { op, left, right } => {
            if matches!(op, BinOp::And | BinOp::Or) {
                true
            } else {
                let l = expr_depends_on_mutable_memo(
                    left,
                    cache,
                    memo,
                    depth + 1,
                    work,
                    incomplete,
                    #[cfg(test)]
                    dep_nodes_visited,
                );
                let r = expr_depends_on_mutable_memo(
                    right,
                    cache,
                    memo,
                    depth + 1,
                    work,
                    incomplete,
                    #[cfg(test)]
                    dep_nodes_visited,
                );
                l || r
            }
        }
        ExprKind::Cond { .. } => true,
        ExprKind::MathCall { args, .. } => args.iter().any(|a| {
            expr_depends_on_mutable_memo(
                a,
                cache,
                memo,
                depth + 1,
                work,
                incomplete,
                #[cfg(test)]
                dep_nodes_visited,
            )
        }),
        ExprKind::Jsx(_) => {
            *incomplete = true;
            false
        }
    };
    memo.insert(key, res);
    res
}

/// Generic recursive extractor:
/// - Skips pure literals / identifier-free constant expressions (never consume probe quota).
/// - Unconditionally splits ALL short-circuit / conditional branch expressions (`&&`, `||`,
///   `?:`, and local `const`/`useMemo` aliases referencing them) even when they do NOT depend
///   on a local mutable slot, so row-field / prop-passed switches can never mask inactive arms.
/// - Projects outer `Member` field chains (`fields`, inner-to-outer order) onto the value arms
///   of `?:` (consequent & alternate), `||` (left & right), and `&&` (right), so expressions
///   like `(t.active ? t.left : t.right).show` or `(t.left || t.right).max` never lose their
///   outer scalar field reads.
/// - If an expression neither depends on any local mutable slot (`useState`/`useRef`) nor
///   contains `&&`/`||`/`?:`, emits it as a maximal external probe (preserving `===`, `!==`,
///   and `undefined` vs `null` semantics).
/// - Otherwise recurses into ALL child expressions and merges memoized DAG results.
#[allow(clippy::too_many_arguments)]
fn extract_expr_probes<'a>(
    expr: &'a Expr,
    fields: &[&'a str],
    cache: &HashMap<&'a str, ExtractedDeps<'a>>,
    dep_memo: &mut HashMap<usize, bool>,
    out: &mut Vec<ProbeSpec<'a>>,
    seen: &mut HashSet<u64>,
    incomplete: &mut bool,
    work: &mut usize,
    depth: usize,
    #[cfg(test)] dep_nodes_visited: &mut usize,
) {
    if depth > MAX_AST_DEPTH {
        *incomplete = true;
        return;
    }
    *work += 1;
    #[cfg(test)]
    {
        *dep_nodes_visited += 1;
    }
    if *work > MAX_EMIT_DEP_WORK {
        *incomplete = true;
        return;
    }
    if is_pure_literal_expr(expr, 0) {
        return;
    }
    if !expr_depends_on_mutable_memo(
        expr,
        cache,
        dep_memo,
        0,
        work,
        incomplete,
        #[cfg(test)]
        dep_nodes_visited,
    ) {
        let sig = probe_sig_with_fields(expr, fields);
        push_probe(sig, expr, fields, out, seen, incomplete);
        return;
    }
    match &expr.kind {
        ExprKind::Null | ExprKind::Bool(_) | ExprKind::Number(_) | ExprKind::Str(_) => {}
        ExprKind::Ident(name) => {
            if let Some(cached) = cache.get(name.as_str()) {
                if cached.incomplete {
                    *incomplete = true;
                }
                if !fields.is_empty() {
                    // Fail closed if an outer Member projection reaches a split local alias
                    // whose internal test vs value arms cannot be distinguished here.
                    *incomplete = true;
                    return;
                }
                for p in &cached.probes {
                    push_probe(p.sig, p.expr, &p.fields, out, seen, incomplete);
                }
            }
        }
        ExprKind::Binary { op, left, right } => {
            let (left_fields, right_fields): (&[&'a str], &[&'a str]) = match op {
                BinOp::And => (&[], fields),
                BinOp::Or => (fields, fields),
                _ => {
                    if !fields.is_empty() {
                        *incomplete = true;
                    }
                    (&[], &[])
                }
            };
            extract_expr_probes(
                left,
                left_fields,
                cache,
                dep_memo,
                out,
                seen,
                incomplete,
                work,
                depth + 1,
                #[cfg(test)]
                dep_nodes_visited,
            );
            extract_expr_probes(
                right,
                right_fields,
                cache,
                dep_memo,
                out,
                seen,
                incomplete,
                work,
                depth + 1,
                #[cfg(test)]
                dep_nodes_visited,
            );
        }
        ExprKind::Unary { arg, .. } => {
            if !fields.is_empty() {
                *incomplete = true;
            }
            extract_expr_probes(
                arg,
                &[],
                cache,
                dep_memo,
                out,
                seen,
                incomplete,
                work,
                depth + 1,
                #[cfg(test)]
                dep_nodes_visited,
            );
        }
        ExprKind::Cond {
            test,
            consequent,
            alternate,
        } => {
            extract_expr_probes(
                test,
                &[],
                cache,
                dep_memo,
                out,
                seen,
                incomplete,
                work,
                depth + 1,
                #[cfg(test)]
                dep_nodes_visited,
            );
            extract_expr_probes(
                consequent,
                fields,
                cache,
                dep_memo,
                out,
                seen,
                incomplete,
                work,
                depth + 1,
                #[cfg(test)]
                dep_nodes_visited,
            );
            extract_expr_probes(
                alternate,
                fields,
                cache,
                dep_memo,
                out,
                seen,
                incomplete,
                work,
                depth + 1,
                #[cfg(test)]
                dep_nodes_visited,
            );
        }
        ExprKind::MathCall { args, .. } => {
            if !fields.is_empty() {
                *incomplete = true;
            }
            for a in args {
                extract_expr_probes(
                    a,
                    &[],
                    cache,
                    dep_memo,
                    out,
                    seen,
                    incomplete,
                    work,
                    depth + 1,
                    #[cfg(test)]
                    dep_nodes_visited,
                );
            }
        }
        ExprKind::Member { object, field } => {
            let mut next_fields = Vec::with_capacity(fields.len() + 1);
            next_fields.push(field.as_str());
            next_fields.extend_from_slice(fields);
            extract_expr_probes(
                object,
                &next_fields,
                cache,
                dep_memo,
                out,
                seen,
                incomplete,
                work,
                depth + 1,
                #[cfg(test)]
                dep_nodes_visited,
            );
        }
        ExprKind::Index { object, index } => {
            if !fields.is_empty() {
                *incomplete = true;
            }
            extract_expr_probes(
                object,
                &[],
                cache,
                dep_memo,
                out,
                seen,
                incomplete,
                work,
                depth + 1,
                #[cfg(test)]
                dep_nodes_visited,
            );
            extract_expr_probes(
                index,
                &[],
                cache,
                dep_memo,
                out,
                seen,
                incomplete,
                work,
                depth + 1,
                #[cfg(test)]
                dep_nodes_visited,
            );
        }
        ExprKind::Array(items) => {
            if !fields.is_empty() {
                *incomplete = true;
            }
            for it in items {
                extract_expr_probes(
                    it,
                    &[],
                    cache,
                    dep_memo,
                    out,
                    seen,
                    incomplete,
                    work,
                    depth + 1,
                    #[cfg(test)]
                    dep_nodes_visited,
                );
            }
        }
        ExprKind::Object(entries) => {
            if !fields.is_empty() {
                *incomplete = true;
            }
            for (_, v) in entries {
                extract_expr_probes(
                    v,
                    &[],
                    cache,
                    dep_memo,
                    out,
                    seen,
                    incomplete,
                    work,
                    depth + 1,
                    #[cfg(test)]
                    dep_nodes_visited,
                );
            }
        }
        ExprKind::Jsx(_) => {
            *incomplete = true;
        }
    }
}

fn build_mutable_dep_cache<'a>(
    decls: &'a [Decl],
    deadline: Option<Instant>,
    cancelled: Option<&AtomicBool>,
    aborted: &mut Option<UiFailure>,
    work: &mut usize,
    #[cfg(test)] dep_nodes_visited: &mut usize,
) -> HashMap<&'a str, ExtractedDeps<'a>> {
    let mut cache: HashMap<&'a str, ExtractedDeps<'a>> = HashMap::new();
    for d in decls {
        if cancelled.is_some_and(|c| c.load(Ordering::Relaxed)) {
            *aborted = Some(UiFailure::new(
                "ui.compiler",
                "E_CANCELLED",
                "session cancelled",
            ));
            return cache;
        }
        if deadline.is_some_and(|dl| Instant::now() > dl) {
            *aborted = Some(UiFailure::new(
                "ui.compiler",
                "E_TIMEOUT",
                "execution deadline (250ms) exceeded",
            ));
            return cache;
        }
        match d {
            Decl::Const { name, expr, .. } => {
                let mut dep_memo = HashMap::new();
                let mut incomplete = false;
                let depends = expr_depends_on_mutable_memo(
                    expr,
                    &cache,
                    &mut dep_memo,
                    0,
                    work,
                    &mut incomplete,
                    #[cfg(test)]
                    dep_nodes_visited,
                );
                let mut probes = Vec::new();
                let mut seen = HashSet::new();
                if depends {
                    extract_expr_probes(
                        expr,
                        &[],
                        &cache,
                        &mut dep_memo,
                        &mut probes,
                        &mut seen,
                        &mut incomplete,
                        work,
                        0,
                        #[cfg(test)]
                        dep_nodes_visited,
                    );
                }
                cache.insert(
                    name.as_str(),
                    ExtractedDeps {
                        depends_on_mutable: depends,
                        probes,
                        incomplete,
                    },
                );
            }
            Decl::UseMemo {
                name, expr, deps, ..
            } => {
                let mut dep_memo = HashMap::new();
                let mut incomplete = false;
                let mut depends = expr_depends_on_mutable_memo(
                    expr,
                    &cache,
                    &mut dep_memo,
                    0,
                    work,
                    &mut incomplete,
                    #[cfg(test)]
                    dep_nodes_visited,
                );
                for dep_expr in deps {
                    if expr_depends_on_mutable_memo(
                        dep_expr,
                        &cache,
                        &mut dep_memo,
                        0,
                        work,
                        &mut incomplete,
                        #[cfg(test)]
                        dep_nodes_visited,
                    ) {
                        depends = true;
                    }
                }
                let mut probes = Vec::new();
                let mut seen = HashSet::new();
                if depends {
                    extract_expr_probes(
                        expr,
                        &[],
                        &cache,
                        &mut dep_memo,
                        &mut probes,
                        &mut seen,
                        &mut incomplete,
                        work,
                        0,
                        #[cfg(test)]
                        dep_nodes_visited,
                    );
                    for dep_expr in deps {
                        extract_expr_probes(
                            dep_expr,
                            &[],
                            &cache,
                            &mut dep_memo,
                            &mut probes,
                            &mut seen,
                            &mut incomplete,
                            work,
                            0,
                            #[cfg(test)]
                            dep_nodes_visited,
                        );
                    }
                }
                cache.insert(
                    name.as_str(),
                    ExtractedDeps {
                        depends_on_mutable: depends,
                        probes,
                        incomplete,
                    },
                );
            }
            Decl::UseState {
                state_name,
                setter_name,
                ..
            } => {
                cache.insert(
                    state_name.as_str(),
                    ExtractedDeps {
                        depends_on_mutable: true,
                        probes: Vec::new(),
                        incomplete: false,
                    },
                );
                cache.insert(
                    setter_name.as_str(),
                    ExtractedDeps {
                        depends_on_mutable: false,
                        probes: Vec::new(),
                        incomplete: false,
                    },
                );
            }
            Decl::UseRef { name, .. } => {
                cache.insert(
                    name.as_str(),
                    ExtractedDeps {
                        depends_on_mutable: true,
                        probes: Vec::new(),
                        incomplete: false,
                    },
                );
            }
            Decl::UseEffect { .. } => {}
        }
    }
    cache
}

fn expr_has_input_or_comp(expr: &Expr, depth: usize) -> bool {
    if depth > MAX_AST_DEPTH {
        return false;
    }
    match &expr.kind {
        ExprKind::Jsx(node) => jsx_has_input_or_comp(node, depth + 1),
        ExprKind::Cond {
            consequent,
            alternate,
            ..
        } => {
            expr_has_input_or_comp(consequent, depth + 1)
                || expr_has_input_or_comp(alternate, depth + 1)
        }
        ExprKind::Binary {
            op: BinOp::And | BinOp::Or,
            left,
            right,
        } => expr_has_input_or_comp(left, depth + 1) || expr_has_input_or_comp(right, depth + 1),
        _ => false,
    }
}

fn jsx_has_input_or_comp(node: &JsxNode, depth: usize) -> bool {
    if depth > MAX_AST_DEPTH {
        return false;
    }
    if !node.is_primitive || is_input_primitive(&node.tag) {
        return true;
    }
    if is_container_primitive(&node.tag) {
        for ch in &node.children {
            match ch {
                JsxChild::Jsx(c) if jsx_has_input_or_comp(c, depth + 1) => return true,
                JsxChild::Expr(e) if expr_has_input_or_comp(e, depth + 1) => return true,
                JsxChild::KeyedMap { body, .. } if jsx_has_input_or_comp(body, depth + 1) => {
                    return true;
                }
                _ => {}
            }
        }
    }
    false
}

fn expr_has_cond_input_or_comp(expr: &Expr, depth: usize) -> bool {
    if depth > MAX_AST_DEPTH {
        return false;
    }
    match &expr.kind {
        ExprKind::Cond {
            consequent,
            alternate,
            ..
        } => {
            expr_has_input_or_comp(consequent, depth + 1)
                || expr_has_input_or_comp(alternate, depth + 1)
        }
        ExprKind::Jsx(node) => jsx_has_cond_input_or_comp(node, depth + 1),
        _ => false,
    }
}

fn jsx_has_cond_input_or_comp(node: &JsxNode, depth: usize) -> bool {
    if depth > MAX_AST_DEPTH || !node.is_primitive || !is_container_primitive(&node.tag) {
        return false;
    }
    for ch in &node.children {
        match ch {
            JsxChild::Jsx(c) if jsx_has_cond_input_or_comp(c, depth + 1) => return true,
            JsxChild::Expr(e) if expr_has_cond_input_or_comp(e, depth + 1) => return true,
            JsxChild::KeyedMap { body, .. } if jsx_has_cond_input_or_comp(body, depth + 1) => {
                return true;
            }
            _ => {}
        }
    }
    false
}

impl<'a> Emitter<'a> {
    fn new(deadline: Option<Instant>, cancelled: Option<&'a AtomicBool>) -> Self {
        Self {
            out: String::new(),
            spans: Vec::new(),
            next_var: 0,
            comp_names: HashMap::new(),
            env: HashMap::new(),
            guard_stack: Vec::new(),
            comp_decls: &[],
            mutable_dep_cache: None,
            record_spans: true,
            deadline,
            cancelled,
            aborted: None,
            work_steps: 0,
            #[cfg(test)]
            dep_nodes_visited: 0,
        }
    }

    fn check_budget(&mut self) -> bool {
        if self.aborted.is_some() {
            return false;
        }
        if self.cancelled.is_some_and(|c| c.load(Ordering::Relaxed)) {
            self.aborted = Some(UiFailure::new(
                "ui.compiler",
                "E_CANCELLED",
                "session cancelled",
            ));
            return false;
        }
        if self.deadline.is_some_and(|dl| Instant::now() > dl) {
            self.aborted = Some(UiFailure::new(
                "ui.compiler",
                "E_TIMEOUT",
                "execution deadline (250ms) exceeded",
            ));
            return false;
        }
        true
    }

    fn extract_witness_probes(&mut self, node: Option<&'a JsxNode>) -> (Vec<ProbeSpec<'a>>, bool) {
        let mut exprs: Vec<&'a Expr> = self.guard_stack.iter().map(|&(e, _)| e).collect();
        if let Some(n) = node {
            for attr in &n.attrs {
                let include = attr.name == "key"
                    || (n.tag == "Slider" && matches!(attr.name.as_str(), "min" | "max" | "step"))
                    || (n.tag == "Segments" && attr.name == "options");
                if include && let AttrValue::Expr(e) = &attr.value {
                    exprs.push(e);
                }
            }
        }
        let mut out: Vec<ProbeSpec<'a>> = Vec::new();
        let mut seen: HashSet<u64> = HashSet::new();
        let mut incomplete = false;

        if self.mutable_dep_cache.is_none() {
            let built = build_mutable_dep_cache(
                self.comp_decls,
                self.deadline,
                self.cancelled,
                &mut self.aborted,
                &mut self.work_steps,
                #[cfg(test)]
                &mut self.dep_nodes_visited,
            );
            if self.aborted.is_some() {
                return (Vec::new(), true);
            }
            self.mutable_dep_cache = Some(built);
        }
        let cache = self.mutable_dep_cache.clone().unwrap_or_default();
        let mut dep_memo = HashMap::new();
        for ge in exprs {
            if !self.check_budget() {
                return (Vec::new(), true);
            }
            extract_expr_probes(
                ge,
                &[],
                &cache,
                &mut dep_memo,
                &mut out,
                &mut seen,
                &mut incomplete,
                &mut self.work_steps,
                0,
                #[cfg(test)]
                &mut self.dep_nodes_visited,
            );
        }
        (out, incomplete)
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
        if !self.record_spans {
            return;
        }
        self.spans.push(SpanMap {
            generated_start: start_gen as u32,
            generated_end: self.out.len() as u32,
            source_start: src.start,
            source_end: src.end,
            site_id,
        });
    }

    fn emit_guard_witness_thunk(&mut self, node: Option<&'a JsxNode>) {
        let (probes, incomplete) = self.extract_witness_probes(node);
        if probes.is_empty() {
            self.out.push_str(if incomplete {
                "null,true"
            } else {
                "null,false"
            });
            return;
        }
        let saved_spans = self.record_spans;
        self.record_spans = false;
        self.out.push_str("()=>[");
        for (i, probe) in probes.iter().enumerate() {
            if i > 0 {
                self.out.push(',');
            }
            self.out.push_str("K.w(()=>");
            if probe.fields.is_empty() {
                self.emit_expr(probe.expr, 0);
            } else {
                for field in probe.fields.iter().rev() {
                    if *field == "length" {
                        self.out.push_str("K.len(");
                    } else {
                        self.out.push_str("K.get(");
                    }
                }
                self.emit_expr(probe.expr, 0);
                for field in probe.fields.iter().rev() {
                    if *field == "length" {
                        self.out.push_str(",0)");
                    } else {
                        self.out.push(',');
                        self.out.push_str(&escape_js_string(field));
                        self.out.push_str(",0)");
                    }
                }
            }
            self.out.push(')');
        }
        self.out
            .push_str(if incomplete { "],true" } else { "],false" });
        self.record_spans = saved_spans;
    }

    fn emit_domain_thunk(&mut self, node: &'a JsxNode, depth: usize) {
        let saved_spans = self.record_spans;
        self.record_spans = false;
        match node.tag.as_str() {
            "Slider" => {
                self.out.push_str("()=>K.domSlider(");
                for (idx, attr_name) in ["min", "max", "step"].iter().enumerate() {
                    if idx > 0 {
                        self.out.push(',');
                    }
                    match node
                        .attrs
                        .iter()
                        .find(|a| a.name == *attr_name)
                        .map(|a| &a.value)
                    {
                        Some(AttrValue::Expr(e)) => self.emit_expr(e, depth + 1),
                        Some(AttrValue::Str(s)) => self.out.push_str(&escape_js_string(s)),
                        _ => self.out.push_str("undefined"),
                    }
                }
                self.out.push(')');
            }
            "Segments" => {
                self.out.push_str("()=>K.domSegs(");
                match node
                    .attrs
                    .iter()
                    .find(|a| a.name == "options")
                    .map(|a| &a.value)
                {
                    Some(AttrValue::Expr(e)) => self.emit_expr(e, depth + 1),
                    _ => self.out.push_str("undefined"),
                }
                self.out.push(')');
            }
            _ => {
                self.out.push_str("null");
            }
        }
        self.record_spans = saved_spans;
    }

    fn emit_hidden_expr(&mut self, expr: &'a Expr, depth: usize) {
        if depth > MAX_AST_DEPTH {
            return;
        }
        match &expr.kind {
            ExprKind::Jsx(node) => self.emit_hidden_jsx(node, depth + 1),
            ExprKind::Cond {
                test,
                consequent,
                alternate,
            } => {
                if expr_has_input_or_comp(consequent, depth + 1) {
                    self.guard_stack.push((test, true));
                    self.emit_hidden_expr(consequent, depth + 1);
                    self.guard_stack.pop();
                    self.out.push(';');
                }
                if expr_has_input_or_comp(alternate, depth + 1) {
                    self.guard_stack.push((test, false));
                    self.emit_hidden_expr(alternate, depth + 1);
                    self.guard_stack.pop();
                    self.out.push(';');
                }
            }
            _ => {}
        }
    }

    fn emit_hidden_jsx(&mut self, node: &'a JsxNode, depth: usize) {
        if depth > MAX_AST_DEPTH {
            return;
        }
        if !node.is_primitive {
            self.out.push_str(&format!(
                "K.witnessComp({},()=>",
                escape_js_string(&node.tag)
            ));
            if let Some(ka) = node.attrs.iter().find(|a| a.name == "key") {
                match &ka.value {
                    AttrValue::Str(s) => self.out.push_str(&escape_js_string(s)),
                    AttrValue::Expr(e) => self.emit_expr(e, depth + 1),
                    AttrValue::Handler(_) => self.out.push_str("null"),
                }
            } else {
                self.out.push_str("null");
            }
            self.out.push(',');
            self.emit_guard_witness_thunk(None);
            self.out.push_str(&format!(",{});", node.site_id));
            return;
        }
        if is_input_primitive(&node.tag) {
            self.out.push_str(&format!(
                "K.witness({},{},()=>",
                node.site_id,
                escape_js_string(&node.tag)
            ));
            if let Some(ka) = node.attrs.iter().find(|a| a.name == "key") {
                match &ka.value {
                    AttrValue::Str(s) => self.out.push_str(&escape_js_string(s)),
                    AttrValue::Expr(e) => self.emit_expr(e, depth + 1),
                    AttrValue::Handler(_) => self.out.push_str("null"),
                }
            } else {
                self.out.push_str("null");
            }
            self.out.push(',');
            self.emit_domain_thunk(node, depth);
            self.out.push(',');
            self.emit_guard_witness_thunk(Some(node));
            self.out.push_str(");");
            return;
        }
        if is_container_primitive(&node.tag) && jsx_has_input_or_comp(node, depth) {
            self.out.push_str(&format!(
                "K.withParent({},()=>",
                escape_js_string(&node.tag)
            ));
            if let Some(ka) = node.attrs.iter().find(|a| a.name == "key") {
                match &ka.value {
                    AttrValue::Str(s) => self.out.push_str(&escape_js_string(s)),
                    AttrValue::Expr(e) => self.emit_expr(e, depth + 1),
                    AttrValue::Handler(_) => self.out.push_str("null"),
                }
            } else {
                self.out.push_str("null");
            }
            self.out.push_str(",()=>{");
            for ch in &node.children {
                match ch {
                    JsxChild::Jsx(c) if jsx_has_input_or_comp(c, depth + 1) => {
                        self.emit_hidden_jsx(c, depth + 1);
                    }
                    JsxChild::Expr(e) if expr_has_input_or_comp(e, depth + 1) => {
                        self.emit_hidden_expr(e, depth + 1);
                    }
                    JsxChild::KeyedMap {
                        array, param, body, ..
                    } if jsx_has_input_or_comp(body, depth + 1) => {
                        let prev = self.env.get(param).cloned();
                        let pv = self.alloc_var(param);
                        self.out.push_str("K.mapHidden(()=>");
                        self.emit_expr(array, depth + 1);
                        self.out.push_str(&format!(",({pv})=>{{"));
                        self.emit_hidden_jsx(body, depth + 1);
                        self.out.push_str("});");
                        if let Some(old) = prev {
                            self.env.insert(param.clone(), old);
                        } else {
                            self.env.remove(param);
                        }
                    }
                    _ => {}
                }
            }
            self.out.push_str("});");
        }
    }

    fn emit_data(&mut self, val: &DataVal, site_id: u32) {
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
                    self.emit_data(item, site_id);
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
                    self.emit_data(v, site_id);
                    self.out.push(']');
                }
                self.out.push_str(&format!("],{site_id})"));
            }
        }
    }

    fn emit_component(&mut self, comp: &'a ComponentDef, is_app: bool) {
        if !self.check_budget() {
            return;
        }
        let saved_env = self.env.clone();
        let saved_guards = std::mem::take(&mut self.guard_stack);
        let saved_decls = std::mem::replace(&mut self.comp_decls, comp.decls.as_slice());
        let saved_cache = self.mutable_dep_cache.take();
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
                    self.emit_data(init, *site_id);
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
                    self.emit_data(init, *site_id);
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
                    let memo_sig = canonical_memo_sig(expr);
                    self.out.push_str(&format!(
                        "const {v}=K.useMemo({hook_index},{},{},()=>",
                        escape_js_string(name),
                        escape_js_string(&memo_sig)
                    ));
                    self.emit_expr(expr, 0);
                    self.out.push_str(",[");
                    for (i, d) in deps.iter().enumerate() {
                        if i > 0 {
                            self.out.push(',');
                        }
                        self.emit_expr(d, 0);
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
                    self.emit_expr(expr, 0);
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
                    let eff_sig = canonical_effect_sig(ops, cleanup);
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
                        self.emit_expr(d, 0);
                    }
                    self.out.push_str(&format!("],{site_id});"));
                    self.record_span(ds, *span, *site_id);
                }
            }
        }

        self.out.push_str("return ");
        self.emit_jsx(&comp.body, 0);
        self.out.push_str(";})");
        if is_app {
            self.record_span(gstart, comp.span, comp.site_id);
        } else {
            self.out.pop();
            self.record_span(gstart, comp.span, comp.site_id);
        }
        self.env = saved_env;
        self.guard_stack = saved_guards;
        self.comp_decls = saved_decls;
        self.mutable_dep_cache = saved_cache;
    }

    fn emit_local_op(&mut self, op: &'a LocalOp) {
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
                self.emit_expr(value, 0);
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
                self.emit_expr(body, 0);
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

    fn emit_ref_write(&mut self, rw: &'a RefWrite) {
        let ds = self.out.len();
        let rv = self.resolve_var(&rw.ref_name);
        self.out.push_str(&format!("K.refSet({rv},"));
        self.emit_expr(&rw.value, 0);
        self.out.push_str(&format!(",{})", rw.site_id));
        self.record_span(ds, rw.span, rw.site_id);
    }

    fn emit_handler(&mut self, handler: &'a Handler) {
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

    fn emit_expr(&mut self, expr: &'a Expr, depth: usize) {
        if depth > MAX_AST_DEPTH {
            self.out.push_str("null");
            return;
        }
        let ds = self.out.len();
        let sid = expr.site_id;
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
                    self.emit_expr(item, depth + 1);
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
                    self.emit_expr(v, depth + 1);
                    self.out.push(']');
                }
                self.out.push_str(&format!("],{sid})"));
            }
            ExprKind::Member { object, field } => {
                if field == "length" {
                    self.out.push_str("K.len(");
                    self.emit_expr(object, depth + 1);
                    self.out.push_str(&format!(",{sid})"));
                } else {
                    self.out.push_str("K.get(");
                    self.emit_expr(object, depth + 1);
                    self.out.push(',');
                    self.out.push_str(&escape_js_string(field));
                    self.out.push_str(&format!(",{sid})"));
                }
            }
            ExprKind::Index { object, index } => {
                self.out.push_str("K.idx(");
                self.emit_expr(object, depth + 1);
                self.out.push(',');
                self.emit_expr(index, depth + 1);
                self.out.push_str(&format!(",{sid})"));
            }
            ExprKind::Unary { op, arg } => {
                match op {
                    UnOp::Not => self.out.push('!'),
                    UnOp::Neg => self.out.push_str("K.neg("),
                }
                self.emit_expr(arg, depth + 1);
                if matches!(op, UnOp::Neg) {
                    self.out.push_str(&format!(",{sid})"));
                }
            }
            ExprKind::Binary { op, left, right } => match op {
                BinOp::Add => {
                    self.out.push_str("K.add(");
                    self.emit_expr(left, depth + 1);
                    self.out.push(',');
                    self.emit_expr(right, depth + 1);
                    self.out.push_str(&format!(",{sid})"));
                }
                BinOp::Sub => {
                    self.out.push_str("K.sub(");
                    self.emit_expr(left, depth + 1);
                    self.out.push(',');
                    self.emit_expr(right, depth + 1);
                    self.out.push_str(&format!(",{sid})"));
                }
                BinOp::Mul => {
                    self.out.push_str("K.mul(");
                    self.emit_expr(left, depth + 1);
                    self.out.push(',');
                    self.emit_expr(right, depth + 1);
                    self.out.push_str(&format!(",{sid})"));
                }
                BinOp::Div => {
                    self.out.push_str("K.div(");
                    self.emit_expr(left, depth + 1);
                    self.out.push(',');
                    self.emit_expr(right, depth + 1);
                    self.out.push_str(&format!(",{sid})"));
                }
                BinOp::Mod => {
                    self.out.push_str("K.mod(");
                    self.emit_expr(left, depth + 1);
                    self.out.push(',');
                    self.emit_expr(right, depth + 1);
                    self.out.push_str(&format!(",{sid})"));
                }
                other => {
                    self.out.push('(');
                    self.emit_expr(left, depth + 1);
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
                    self.emit_expr(right, depth + 1);
                    self.out.push(')');
                }
            },
            ExprKind::Cond {
                test,
                consequent,
                alternate,
            } => {
                let has_cons = expr_has_input_or_comp(consequent, depth + 1);
                let has_alt = expr_has_input_or_comp(alternate, depth + 1);
                if has_cons || has_alt {
                    self.out.push_str("K.branch(");
                    self.emit_expr(test, depth + 1);
                    self.out.push_str(",()=>");
                    self.guard_stack.push((test, true));
                    self.emit_expr(consequent, depth + 1);
                    self.guard_stack.pop();
                    self.out.push_str(",()=>");
                    self.guard_stack.push((test, false));
                    self.emit_expr(alternate, depth + 1);
                    self.guard_stack.pop();
                    self.out.push(',');
                    if has_alt {
                        let saved_spans = self.record_spans;
                        self.record_spans = false;
                        self.out.push_str("()=>{");
                        self.guard_stack.push((test, false));
                        self.emit_hidden_expr(alternate, depth + 1);
                        self.guard_stack.pop();
                        self.out.push('}');
                        self.record_spans = saved_spans;
                    } else {
                        self.out.push_str("null");
                    }
                    self.out.push(',');
                    if has_cons {
                        let saved_spans = self.record_spans;
                        self.record_spans = false;
                        self.out.push_str("()=>{");
                        self.guard_stack.push((test, true));
                        self.emit_hidden_expr(consequent, depth + 1);
                        self.guard_stack.pop();
                        self.out.push('}');
                        self.record_spans = saved_spans;
                    } else {
                        self.out.push_str("null");
                    }
                    self.out.push(')');
                } else {
                    self.out.push('(');
                    self.emit_expr(test, depth + 1);
                    self.out.push('?');
                    self.emit_expr(consequent, depth + 1);
                    self.out.push(':');
                    self.emit_expr(alternate, depth + 1);
                    self.out.push(')');
                }
            }
            ExprKind::MathCall { name, args } => {
                self.out
                    .push_str(&format!("K.math({},[", escape_js_string(name)));
                for (i, a) in args.iter().enumerate() {
                    if i > 0 {
                        self.out.push(',');
                    }
                    self.emit_expr(a, depth + 1);
                }
                self.out.push_str(&format!("],{sid})"));
            }
            ExprKind::Jsx(node) => self.emit_jsx(node, depth + 1),
        }
        self.record_span(ds, expr.span, expr.site_id);
    }

    fn emit_jsx(&mut self, node: &'a JsxNode, depth: usize) {
        if depth > MAX_AST_DEPTH {
            self.out.push_str("null");
            return;
        }
        let ds = self.out.len();
        if !node.is_primitive {
            let fn_name = self.comp_names.get(&node.tag).cloned().unwrap();
            let key_expr = node.attrs.iter().find(|a| a.name == "key");
            self.out
                .push_str(&format!("K.c({},{fn_name},", escape_js_string(&node.tag)));
            if let Some(ka) = key_expr {
                match &ka.value {
                    AttrValue::Str(s) => self.out.push_str(&escape_js_string(s)),
                    AttrValue::Expr(e) => self.emit_expr(e, depth + 1),
                    AttrValue::Handler(_) => self.out.push_str("null"),
                }
            } else {
                self.out.push_str("null");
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
                    AttrValue::Expr(e) => self.emit_expr(e, depth + 1),
                    AttrValue::Handler(h) => self.emit_handler(h),
                }
                self.out.push(']');
            }
            self.out
                .push_str(&format!("],{}),{})", node.site_id, node.site_id));
            self.record_span(ds, node.span, node.site_id);
            return;
        }

        // Built-in primitive:
        // - Container with conditional inputs/comps: K.hp(tag, key, props, events, () => children, actionKind, stateBinding, siteId, null)
        // - Otherwise: K.h(tag, key, props, events, children, actionKind, stateBinding, siteId, guardWitnessThunk)
        let use_hp = is_container_primitive(&node.tag) && jsx_has_cond_input_or_comp(node, depth);
        self.out.push_str(&format!(
            "{}({},",
            if use_hp { "K.hp" } else { "K.h" },
            escape_js_string(&node.tag)
        ));
        if let Some(ka) = node.attrs.iter().find(|a| a.name == "key") {
            match &ka.value {
                AttrValue::Str(s) => self.out.push_str(&escape_js_string(s)),
                AttrValue::Expr(e) => self.emit_expr(e, depth + 1),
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
                AttrValue::Expr(e) => self.emit_expr(e, depth + 1),
                AttrValue::Handler(_) => unreachable!(),
            }
            self.out.push(']');
        }
        self.out.push_str(&format!("],{})", node.site_id));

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
        self.out.push_str(&format!("],{})", node.site_id));

        // Children array (wrapped in thunk for K.hp so parentPathStack is pushed before child eval)
        if use_hp {
            self.out.push_str(",()=>[");
        } else {
            self.out.push_str(",[");
        }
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
                JsxChild::Jsx(c) => self.emit_jsx(c, depth + 1),
                JsxChild::Text(t, _, _) => self.out.push_str(&escape_js_string(t)),
                JsxChild::Expr(e) => self.emit_expr(e, depth + 1),
                JsxChild::KeyedMap {
                    array,
                    param,
                    body,
                    span,
                    site_id,
                } => {
                    let prev = self.env.get(param).cloned();
                    let pv = self.alloc_var(param);
                    let ms = self.out.len();
                    self.out.push_str("K.map(");
                    self.emit_expr(array, depth + 1);
                    self.out.push_str(&format!(",({pv})=>"));
                    self.emit_jsx(body, depth + 1);
                    self.out.push_str(&format!(",{site_id})"));
                    self.record_span(ms, *span, *site_id);
                    if let Some(old) = prev {
                        self.env.insert(param.clone(), old);
                    } else {
                        self.env.remove(param);
                    }
                }
            }
        }
        self.out.push(']');

        // Trusted actionKind + controlled stateBinding metadata
        let ak_js = match node.action_kind {
            Some(ak) => escape_js_string(ak),
            None => "null".into(),
        };
        let sb_js = match &node.state_binding {
            Some((name, kind)) => format!(
                "K.obj([[\"name\",{}],[\"kind\",{}]],{})",
                escape_js_string(name),
                escape_js_string(kind),
                node.site_id
            ),
            None => "null".into(),
        };
        self.out
            .push_str(&format!(",{ak_js},{sb_js},{},", node.site_id));
        if is_input_primitive(&node.tag) {
            self.emit_guard_witness_thunk(Some(node));
        } else {
            self.out.push_str("null,false");
        }
        self.out.push(')');
        self.record_span(ds, node.span, node.site_id);
    }
}

pub fn emit_program_with_budget(
    program: &Program,
    deadline: Option<Instant>,
    cancelled: Option<&AtomicBool>,
) -> Result<EmitOutput, UiFailure> {
    let mut emitter = Emitter::new(deadline, cancelled);
    for (idx, comp) in program.components.iter().enumerate() {
        emitter
            .comp_names
            .insert(comp.name.clone(), format!("_c{idx}"));
    }
    emitter.out.push_str("(K)=>{\"use strict\";");
    for comp in &program.components {
        if !emitter.check_budget() {
            break;
        }
        emitter.emit_component(comp, false);
    }
    if emitter.check_budget() {
        emitter.out.push_str("return ");
        emitter.emit_component(&program.app, true);
        emitter.out.push_str(";}");
    }
    if let Some(err) = emitter.aborted {
        return Err(err);
    }
    Ok(EmitOutput {
        js: emitter.out,
        spans: emitter.spans,
    })
}

#[cfg(test)]
pub fn emit_program_stats_for_test(
    program: &Program,
    deadline: Option<Instant>,
    cancelled: Option<&AtomicBool>,
) -> Result<(EmitOutput, usize), UiFailure> {
    let mut emitter = Emitter::new(deadline, cancelled);
    for (idx, comp) in program.components.iter().enumerate() {
        emitter
            .comp_names
            .insert(comp.name.clone(), format!("_c{idx}"));
    }
    emitter.out.push_str("(K)=>{\"use strict\";");
    for comp in &program.components {
        if !emitter.check_budget() {
            break;
        }
        emitter.emit_component(comp, false);
    }
    if emitter.check_budget() {
        emitter.out.push_str("return ");
        emitter.emit_component(&program.app, true);
        emitter.out.push_str(";}");
    }
    if let Some(err) = emitter.aborted {
        return Err(err);
    }
    Ok((
        EmitOutput {
            js: emitter.out,
            spans: emitter.spans,
        },
        emitter.dep_nodes_visited,
    ))
}
