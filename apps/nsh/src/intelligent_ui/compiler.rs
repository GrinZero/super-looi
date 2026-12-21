//! Incremental streaming JSX compiler with persisted lexical scan state,
//! checkpointed prefix tracking, and strict EOF re-validation.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

use super::emit::emit_program;
use super::lexer::{LexOutcome, Lexer};
use super::parser::{
    AttrValue, BinOp, ComponentDef, Decl, Expr, ExprKind, JsxChild, JsxNode, ParseOutcome, Program,
    UnOp, parse_program_with_budget,
};
use super::protocol::{
    Diagnostic, HookSig, MAX_CALL_DEPTH, MAX_SOURCE_BYTES, SpanMap, UiFailure,
    is_container_primitive, is_input_primitive,
};

#[derive(Debug, Clone, PartialEq)]
pub enum DeclaredBound {
    Missing,
    Literal(f64),
    Dynamic,
}

#[derive(Debug, Clone, PartialEq)]
pub enum DeclaredOptions {
    Missing,
    Literal(Vec<String>),
    Dynamic,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DeclaredInput {
    pub comp_path: Option<String>,
    pub parent_path: Option<String>,
    pub key: Option<String>,
    pub node_type: String,
    pub state_binding: Option<String>,
    pub min: DeclaredBound,
    pub max: DeclaredBound,
    pub step: DeclaredBound,
    pub options: DeclaredOptions,
}

#[derive(Debug, Clone)]
pub struct Bundle {
    pub js: String,
    pub source_end: u32,
    pub provisional: bool,
    pub spans: Vec<SpanMap>,
    #[allow(dead_code)]
    pub diagnostics: Vec<Diagnostic>,
    pub hooks: Vec<HookSig>,
    pub declared_inputs: Vec<DeclaredInput>,
}

#[derive(Debug, Clone)]
pub enum CompileStep {
    NeedMore,
    Unchanged,
    Candidate(Bundle),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScanFrame {
    Code,
    TagOpen,
    TagClose,
    JsxText,
}

#[derive(Debug, Clone, Default)]
struct ScanState {
    stack: Vec<ScanFrame>,
    in_string: bool,
    string_escaped: bool,
    pending_lt: bool,
    prev_byte: u8,
    panel_tail: [u8; 6],
    panel_tail_len: usize,
    last_significant_close: bool,
    expr_brace_depth: usize,
    expr_paren_depth: usize,
    expr_bracket_depth: usize,
}

impl ScanState {
    fn top(&self) -> ScanFrame {
        self.stack.last().copied().unwrap_or(ScanFrame::Code)
    }

    fn feed_panel_probe(&mut self, b: u8) -> bool {
        if self.panel_tail_len < self.panel_tail.len() {
            self.panel_tail[self.panel_tail_len] = b;
            self.panel_tail_len += 1;
        } else {
            self.panel_tail.rotate_left(1);
            self.panel_tail[5] = b;
        }
        self.panel_tail_len == 6 && &self.panel_tail == b"<Panel"
    }

    fn reset_panel_probe(&mut self) {
        self.panel_tail_len = 0;
    }
}

pub struct StreamingCompiler {
    source: String,
    committed_source: String,
    last_emitted_js: Option<String>,
    last_emitted_provisional: Option<bool>,
    scan: ScanState,
    committed_scan: ScanState,
    scanned_bytes: usize,
    has_seen_panel_open: bool,
    #[cfg(test)]
    parsed_bytes_total: usize,
    #[cfg(test)]
    parse_calls: usize,
}

impl Default for StreamingCompiler {
    fn default() -> Self {
        Self::new()
    }
}

impl StreamingCompiler {
    pub fn new() -> Self {
        Self {
            source: String::new(),
            committed_source: String::new(),
            last_emitted_js: None,
            last_emitted_provisional: None,
            scan: ScanState::default(),
            committed_scan: ScanState::default(),
            scanned_bytes: 0,
            has_seen_panel_open: false,
            #[cfg(test)]
            parsed_bytes_total: 0,
            #[cfg(test)]
            parse_calls: 0,
        }
    }

    #[cfg(test)]
    pub fn parsed_bytes_total(&self) -> usize {
        self.parsed_bytes_total
    }

    #[cfg(test)]
    pub fn parse_calls(&self) -> usize {
        self.parse_calls
    }

    pub fn source(&self) -> &str {
        &self.source
    }

    pub fn consumed_to(&self) -> u32 {
        self.source.len() as u32
    }

    pub fn reset(&mut self) {
        self.source.clear();
        self.committed_source.clear();
        self.last_emitted_js = None;
        self.last_emitted_provisional = None;
        self.scan = ScanState::default();
        self.committed_scan = ScanState::default();
        self.scanned_bytes = 0;
        self.has_seen_panel_open = false;
        #[cfg(test)]
        {
            self.parsed_bytes_total = 0;
            self.parse_calls = 0;
        }
    }

    /// Marks the latest emitted candidate as accepted so future `reject` calls can roll back.
    pub fn mark_committed(&mut self) {
        self.committed_source = self.source.clone();
        self.committed_scan = self.scan.clone();
    }

    /// Rolls the emitted cache back to the last committed point without discarding consumed source.
    pub fn rollback_pending(&mut self) {
        self.last_emitted_js = None;
        self.last_emitted_provisional = None;
    }

    /// Restores compiler buffer to the last committed snapshot (used after rejected provisional frames).
    #[allow(dead_code)]
    pub fn restore_committed(&mut self) {
        self.source = self.committed_source.clone();
        self.scan = self.committed_scan.clone();
        self.scanned_bytes = self.source.len();
        self.last_emitted_js = None;
        self.last_emitted_provisional = None;
    }

    #[cfg(test)]
    pub fn push(&mut self, offset: u32, chunk: &str, eof: bool) -> Result<CompileStep, UiFailure> {
        self.push_with_budget(offset, chunk, eof, None, None)
    }

    /// Incrementally advances the monotonic UTF-8 source buffer and returns
    /// either `NeedMore`, `Unchanged`, or a validated `Candidate(Bundle)`.
    /// All non-EOF candidates are strictly marked `provisional = true`.
    pub fn push_with_budget(
        &mut self,
        offset: u32,
        chunk: &str,
        eof: bool,
        deadline: Option<Instant>,
        cancelled: Option<Arc<AtomicBool>>,
    ) -> Result<CompileStep, UiFailure> {
        let expected = self.source.len();
        if offset as usize != expected {
            return Err(UiFailure::new(
                "ui.compiler",
                "E_OFFSET_MISMATCH",
                format!("expected offset {expected}, got {offset}"),
            ));
        }
        let next_len = expected.saturating_add(chunk.len());
        if next_len > MAX_SOURCE_BYTES {
            return Err(UiFailure::new(
                "ui.compiler",
                "E_LIMIT_EXCEEDED",
                format!("source exceeds {MAX_SOURCE_BYTES} bytes"),
            ));
        }
        if chunk.as_bytes().contains(&0) {
            return Err(UiFailure::new(
                "ui.compiler",
                "E_UNEXPECTED_CHAR",
                "NUL byte is forbidden in source",
            ));
        }

        self.source.push_str(chunk);

        if eof {
            // Strict final re-validation directly from full source buffer (no checkpoints).
            #[cfg(test)]
            {
                self.parsed_bytes_total += self.source.len();
                self.parse_calls += 1;
            }
            let outcome = parse_program_with_budget(&self.source, false, deadline, cancelled)?;
            let ParseOutcome::Complete(program) = outcome else {
                return Err(UiFailure::new(
                    "ui.compiler",
                    "E_UNEXPECTED_EOF",
                    "final frame is incomplete",
                ));
            };
            if !has_visible_jsx(&program.app.body) {
                return Err(UiFailure::new(
                    "ui.compiler",
                    "E_EMPTY_PANEL",
                    "Panel must contain at least one visible element",
                ));
            }
            let emitted = emit_program(&program);
            let declared_inputs = collect_declared_inputs_from_program(&program);
            let bundle = Bundle {
                js: emitted.js.clone(),
                source_end: self.source.len() as u32,
                provisional: false,
                spans: emitted.spans,
                diagnostics: program.diagnostics,
                hooks: program.hooks,
                declared_inputs,
            };
            self.last_emitted_js = Some(emitted.js);
            self.last_emitted_provisional = Some(false);
            return Ok(CompileStep::Candidate(bundle));
        }

        if chunk.is_empty() {
            return Ok(if self.last_emitted_js.is_some() {
                CompileStep::Unchanged
            } else {
                CompileStep::NeedMore
            });
        }

        // Incremental O(ΔN) scan over newly appended bytes only.
        let prev_in_string = self.scan.in_string;
        let saw_structural_boundary = self.scan_incremental(chunk);

        // Avoid O(N^2) re-parsing while accumulating characters inside a long string literal,
        // inter-tag whitespace (including after `<Panel>` before the first visible leaf),
        // or before any structural boundary (`<Tag`, `</`, `>`, `}`, `]`, `)`) has been seen.
        if prev_in_string && self.scan.in_string && !saw_structural_boundary {
            return Ok(if self.last_emitted_js.is_some() {
                CompileStep::Unchanged
            } else {
                CompileStep::NeedMore
            });
        }
        if chunk.trim().is_empty() {
            return Ok(if self.last_emitted_js.is_some() {
                CompileStep::Unchanged
            } else {
                CompileStep::NeedMore
            });
        }
        if !saw_structural_boundary {
            return Ok(if self.last_emitted_js.is_some() {
                CompileStep::Unchanged
            } else {
                CompileStep::NeedMore
            });
        }

        // Parse read-only prefix candidate with provisional container auto-closure.
        #[cfg(test)]
        {
            self.parsed_bytes_total += self.source.len();
            self.parse_calls += 1;
        }
        match parse_program_with_budget(&self.source, true, deadline, cancelled)? {
            ParseOutcome::NeedMore => Ok(CompileStep::NeedMore),
            ParseOutcome::Complete(program) => {
                // Only emit provisional frames that have at least one visible leaf element.
                if !has_visible_jsx(&program.app.body) {
                    return Ok(CompileStep::NeedMore);
                }
                let emitted = emit_program(&program);
                let declared_inputs = collect_declared_inputs_from_program(&program);
                // P0-1: Every non-EOF candidate is strictly provisional.
                let is_prov = true;
                if self.last_emitted_js.as_deref() == Some(emitted.js.as_str())
                    && self.last_emitted_provisional == Some(is_prov)
                {
                    return Ok(CompileStep::Unchanged);
                }
                let bundle = Bundle {
                    js: emitted.js.clone(),
                    source_end: self.source.len() as u32,
                    provisional: is_prov,
                    spans: emitted.spans,
                    diagnostics: program.diagnostics,
                    hooks: program.hooks,
                    declared_inputs,
                };
                self.last_emitted_js = Some(emitted.js);
                self.last_emitted_provisional = Some(is_prov);
                Ok(CompileStep::Candidate(bundle))
            }
        }
    }

    fn scan_incremental(&mut self, chunk: &str) -> bool {
        let mut boundary = false;
        let bytes = chunk.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            let b = bytes[i];
            if self.scan.in_string {
                // Inside a JS string literal (`const hint = "<Panel"`), ignore JSX/tag probes entirely.
                if self.scan.string_escaped {
                    self.scan.string_escaped = false;
                } else if b == b'\\' {
                    self.scan.string_escaped = true;
                } else if b == b'"' {
                    self.scan.in_string = false;
                    self.scan.reset_panel_probe();
                    // P1-3 (Round 5): Quotes inside an unclosed `{...}` interpolation must NOT
                    // trigger a full prefix re-parse.
                    if self.has_seen_panel_open
                        && self.scan.expr_brace_depth == 0
                        && self.scan.expr_paren_depth == 0
                        && self.scan.expr_bracket_depth == 0
                    {
                        boundary = true;
                    }
                }
                self.scan.prev_byte = b;
                i += 1;
                continue;
            }

            if self.scan.pending_lt {
                self.scan.pending_lt = false;
                if b == b'/' {
                    self.scan.stack.push(ScanFrame::TagClose);
                    if self.has_seen_panel_open {
                        boundary = true;
                    }
                    self.scan.reset_panel_probe();
                    self.scan.prev_byte = b;
                    i += 1;
                    continue;
                } else if b.is_ascii_uppercase() {
                    self.scan.stack.push(ScanFrame::TagOpen);
                    if self.has_seen_panel_open {
                        boundary = true;
                    }
                    if !self.has_seen_panel_open {
                        self.scan.reset_panel_probe();
                        let _ = self.scan.feed_panel_probe(b'<');
                        if self.scan.feed_panel_probe(b) {
                            self.has_seen_panel_open = true;
                        }
                    }
                    self.scan.prev_byte = b;
                    i += 1;
                    continue;
                }
                self.scan.reset_panel_probe();
            }

            match self.scan.top() {
                ScanFrame::JsxText => match b {
                    b'<' => self.scan.pending_lt = true,
                    b'{' => {
                        self.scan.stack.push(ScanFrame::Code);
                        self.scan.expr_brace_depth += 1;
                    }
                    _ => {} // Quotes inside JSX text content (`<Text>say "ok</Text>`) are plain text.
                },
                ScanFrame::TagOpen => match b {
                    b'"' => {
                        self.scan.in_string = true;
                        self.scan.string_escaped = false;
                        self.scan.reset_panel_probe();
                    }
                    b'{' => {
                        // Entering JSX attribute expression (`onPress={()=>...}`); arrow `>` stays in Code frame.
                        self.scan.stack.push(ScanFrame::Code);
                        self.scan.expr_brace_depth += 1;
                        self.scan.reset_panel_probe();
                    }
                    b'>' => {
                        self.scan.stack.pop();
                        if self.scan.prev_byte != b'/' {
                            self.scan.stack.push(ScanFrame::JsxText);
                        }
                        self.scan.last_significant_close = true;
                        if self.has_seen_panel_open && self.scan.expr_brace_depth == 0 {
                            boundary = true;
                        }
                    }
                    _ => {
                        if !self.has_seen_panel_open && self.scan.feed_panel_probe(b) {
                            self.has_seen_panel_open = true;
                        }
                    }
                },
                ScanFrame::TagClose => {
                    if b == b'>' {
                        self.scan.stack.pop(); // pop TagClose
                        if matches!(self.scan.top(), ScanFrame::JsxText) {
                            self.scan.stack.pop(); // pop matching JsxText
                        }
                        self.scan.last_significant_close = true;
                        if self.has_seen_panel_open && self.scan.expr_brace_depth == 0 {
                            boundary = true;
                        }
                    }
                }
                ScanFrame::Code => match b {
                    b'"' => {
                        self.scan.in_string = true;
                        self.scan.string_escaped = false;
                        self.scan.reset_panel_probe();
                    }
                    b'{' => {
                        self.scan.stack.push(ScanFrame::Code);
                        if self.scan.expr_brace_depth > 0 {
                            self.scan.expr_brace_depth += 1;
                        }
                        self.scan.reset_panel_probe();
                    }
                    b'}' => {
                        let _ = self.scan.stack.pop();
                        if self.scan.expr_brace_depth > 0 {
                            self.scan.expr_brace_depth -= 1;
                            if self.has_seen_panel_open && self.scan.expr_brace_depth == 0 {
                                boundary = true;
                            }
                        } else if self.has_seen_panel_open || self.scan.stack.is_empty() {
                            boundary = true;
                        }
                        self.scan.reset_panel_probe();
                    }
                    b'(' => {
                        if self.scan.expr_brace_depth > 0 {
                            self.scan.expr_paren_depth += 1;
                        }
                        self.scan.reset_panel_probe();
                    }
                    b')' => {
                        if self.scan.expr_paren_depth > 0 {
                            self.scan.expr_paren_depth -= 1;
                        }
                        if self.has_seen_panel_open
                            && self.scan.expr_brace_depth == 0
                            && self.scan.expr_paren_depth == 0
                            && self.scan.expr_bracket_depth == 0
                        {
                            boundary = true;
                        }
                        self.scan.reset_panel_probe();
                    }
                    b'[' => {
                        if self.scan.expr_brace_depth > 0 {
                            self.scan.expr_bracket_depth += 1;
                        }
                        self.scan.reset_panel_probe();
                    }
                    b']' => {
                        if self.scan.expr_bracket_depth > 0 {
                            self.scan.expr_bracket_depth -= 1;
                        }
                        if self.has_seen_panel_open
                            && self.scan.expr_brace_depth == 0
                            && self.scan.expr_paren_depth == 0
                            && self.scan.expr_bracket_depth == 0
                        {
                            boundary = true;
                        }
                        self.scan.reset_panel_probe();
                    }
                    b'<' => {
                        self.scan.pending_lt = true;
                    }
                    b'\'' | b'`' => {
                        if self.scan.expr_brace_depth == 0 {
                            boundary = true;
                        }
                        self.scan.reset_panel_probe();
                    }
                    b'/' if bytes.get(i + 1).is_some_and(|n| *n == b'/' || *n == b'*') => {
                        if self.scan.expr_brace_depth == 0 {
                            boundary = true;
                        }
                        self.scan.reset_panel_probe();
                    }
                    _ => {
                        self.scan.reset_panel_probe();
                    }
                },
            }
            self.scan.prev_byte = b;
            i += 1;
        }
        self.scanned_bytes += chunk.len();
        boundary
    }

    /// Helper used by tests to confirm lexer sees no forbidden characters.
    #[allow(dead_code)]
    pub fn lex_all_strict(source: &str) -> Result<usize, UiFailure> {
        let mut lex = Lexer::new(source);
        let mut count = 0usize;
        loop {
            match lex.next_code_token() {
                LexOutcome::Token(tok) => {
                    if matches!(tok.kind, super::lexer::TokenKind::Eof) {
                        return Ok(count);
                    }
                    count += 1;
                }
                LexOutcome::Incomplete { reason, start } => {
                    let (line, col) = super::lexer::line_col(source, start);
                    return Err(UiFailure::at(
                        "ui.lexer",
                        "E_INCOMPLETE",
                        reason,
                        line,
                        col,
                        None,
                    ));
                }
                LexOutcome::Error(err) => return Err(err),
            }
        }
    }
}

#[derive(Debug, Clone, Default)]
struct ConstEnv {
    strs: HashMap<String, String>,
    nums: HashMap<String, f64>,
    bools: HashMap<String, bool>,
}

fn eval_const_bool(expr: &Expr, env: &ConstEnv) -> Option<bool> {
    match &expr.kind {
        ExprKind::Bool(b) => Some(*b),
        ExprKind::Ident(name) => env.bools.get(name).copied(),
        ExprKind::Unary { op: UnOp::Not, arg } => eval_const_bool(arg, env).map(|b| !b),
        ExprKind::Binary { op, left, right } => match op {
            BinOp::And => match eval_const_bool(left, env) {
                Some(false) => Some(false),
                Some(true) => eval_const_bool(right, env),
                None => None,
            },
            BinOp::Or => match eval_const_bool(left, env) {
                Some(true) => Some(true),
                Some(false) => eval_const_bool(right, env),
                None => None,
            },
            BinOp::Eq | BinOp::Ne => {
                let eq = if let (Some(a), Some(b)) =
                    (eval_const_num(left, env), eval_const_num(right, env))
                {
                    (a - b).abs() <= 1e-9
                } else if let (Some(a), Some(b)) =
                    (eval_const_bool(left, env), eval_const_bool(right, env))
                {
                    a == b
                } else if let (Some(a), Some(b)) = (
                    eval_const_str(left, env, None, &HashMap::new()),
                    eval_const_str(right, env, None, &HashMap::new()),
                ) {
                    a == b
                } else {
                    return None;
                };
                Some(if matches!(op, BinOp::Eq) { eq } else { !eq })
            }
            BinOp::Lt | BinOp::Le | BinOp::Gt | BinOp::Ge => {
                let a = eval_const_num(left, env)?;
                let b = eval_const_num(right, env)?;
                Some(match op {
                    BinOp::Lt => a < b,
                    BinOp::Le => a <= b,
                    BinOp::Gt => a > b,
                    BinOp::Ge => a >= b,
                    _ => unreachable!(),
                })
            }
            _ => None,
        },
        _ => None,
    }
}

fn eval_const_num(expr: &Expr, env: &ConstEnv) -> Option<f64> {
    match &expr.kind {
        ExprKind::Number(n) if n.is_finite() => Some(*n),
        ExprKind::Ident(name) => env.nums.get(name).copied(),
        ExprKind::Unary { op: UnOp::Neg, arg } => eval_const_num(arg, env).map(|n| -n),
        ExprKind::Binary { op, left, right } => {
            let a = eval_const_num(left, env)?;
            let b = eval_const_num(right, env)?;
            let r = match op {
                BinOp::Add => a + b,
                BinOp::Sub => a - b,
                BinOp::Mul => a * b,
                BinOp::Div if b != 0.0 => a / b,
                BinOp::Mod if b != 0.0 => a % b,
                _ => return None,
            };
            r.is_finite().then_some(r)
        }
        ExprKind::Cond {
            test,
            consequent,
            alternate,
        } => match eval_const_bool(test, env) {
            Some(true) => eval_const_num(consequent, env),
            Some(false) => eval_const_num(alternate, env),
            None => {
                let a = eval_const_num(consequent, env)?;
                let b = eval_const_num(alternate, env)?;
                ((a - b).abs() <= 1e-9).then_some(a)
            }
        },
        _ => None,
    }
}

fn eval_const_str(
    expr: &Expr,
    env: &ConstEnv,
    props_param: Option<&str>,
    prop_env: &HashMap<String, String>,
) -> Option<String> {
    match &expr.kind {
        ExprKind::Str(s) => Some(s.clone()),
        ExprKind::Ident(name) => env.strs.get(name).cloned(),
        ExprKind::Member { object, field } => {
            if let Some(pp) = props_param
                && let ExprKind::Ident(id) = &object.kind
                && id == pp
            {
                return prop_env.get(field).cloned();
            }
            None
        }
        ExprKind::Binary {
            op: BinOp::Add,
            left,
            right,
        } => {
            let a = eval_const_str(left, env, props_param, prop_env)?;
            let b = eval_const_str(right, env, props_param, prop_env)?;
            Some(format!("{a}{b}"))
        }
        ExprKind::Cond {
            test,
            consequent,
            alternate,
        } => match eval_const_bool(test, env) {
            Some(true) => eval_const_str(consequent, env, props_param, prop_env),
            Some(false) => eval_const_str(alternate, env, props_param, prop_env),
            None => {
                let a = eval_const_str(consequent, env, props_param, prop_env)?;
                let b = eval_const_str(alternate, env, props_param, prop_env)?;
                (a == b).then_some(a)
            }
        },
        _ => None,
    }
}

fn resolve_attr_str(
    value: &AttrValue,
    env: &ConstEnv,
    props_param: Option<&str>,
    prop_env: &HashMap<String, String>,
) -> Option<String> {
    match value {
        AttrValue::Str(s) => Some(s.clone()),
        AttrValue::Expr(e) => eval_const_str(e, env, props_param, prop_env),
        AttrValue::Handler(_) => None,
    }
}

fn build_const_env(
    decls: &[Decl],
    props_param: Option<&str>,
    prop_env: &HashMap<String, String>,
) -> ConstEnv {
    let mut env = ConstEnv::default();
    for d in decls {
        if let Decl::Const { name, expr, .. } = d {
            if let Some(s) = eval_const_str(expr, &env, props_param, prop_env) {
                env.strs.insert(name.clone(), s);
            } else if let Some(n) = eval_const_num(expr, &env) {
                env.nums.insert(name.clone(), n);
            } else if let Some(b) = eval_const_bool(expr, &env) {
                env.bools.insert(name.clone(), b);
            }
        }
    }
    env
}

struct DeclCollector<'a> {
    comp_map: HashMap<&'a str, &'a ComponentDef>,
    out: Vec<DeclaredInput>,
    call_stack: HashSet<String>,
}

impl<'a> DeclCollector<'a> {
    #[allow(clippy::too_many_arguments)]
    fn collect_expr(
        &mut self,
        expr: &'a Expr,
        comp_path: Option<&str>,
        parent_path: Option<&str>,
        depth: usize,
        call_depth: usize,
        const_env: &ConstEnv,
        props_param: Option<&str>,
        prop_env: &HashMap<String, String>,
    ) {
        if depth > super::protocol::MAX_AST_DEPTH {
            return;
        }
        match &expr.kind {
            ExprKind::Jsx(node) => self.collect_jsx(
                node,
                comp_path,
                parent_path,
                depth,
                call_depth,
                const_env,
                props_param,
                prop_env,
            ),
            ExprKind::Cond {
                test,
                consequent,
                alternate,
            } => {
                // P0-1 (Round 5): Skip statically unreachable branches (e.g. `false ? <Switch/> : null`).
                match eval_const_bool(test, const_env) {
                    Some(true) => self.collect_expr(
                        consequent,
                        comp_path,
                        parent_path,
                        depth + 1,
                        call_depth,
                        const_env,
                        props_param,
                        prop_env,
                    ),
                    Some(false) => self.collect_expr(
                        alternate,
                        comp_path,
                        parent_path,
                        depth + 1,
                        call_depth,
                        const_env,
                        props_param,
                        prop_env,
                    ),
                    None => {
                        self.collect_expr(
                            consequent,
                            comp_path,
                            parent_path,
                            depth + 1,
                            call_depth,
                            const_env,
                            props_param,
                            prop_env,
                        );
                        self.collect_expr(
                            alternate,
                            comp_path,
                            parent_path,
                            depth + 1,
                            call_depth,
                            const_env,
                            props_param,
                            prop_env,
                        );
                    }
                }
            }
            ExprKind::Array(items) => {
                for it in items {
                    self.collect_expr(
                        it,
                        comp_path,
                        parent_path,
                        depth + 1,
                        call_depth,
                        const_env,
                        props_param,
                        prop_env,
                    );
                }
            }
            ExprKind::Binary { op, left, right } => {
                let left_bool = eval_const_bool(left, const_env);
                self.collect_expr(
                    left,
                    comp_path,
                    parent_path,
                    depth + 1,
                    call_depth,
                    const_env,
                    props_param,
                    prop_env,
                );
                let skip_right = matches!(op, BinOp::And) && left_bool == Some(false)
                    || matches!(op, BinOp::Or) && left_bool == Some(true);
                if !skip_right {
                    self.collect_expr(
                        right,
                        comp_path,
                        parent_path,
                        depth + 1,
                        call_depth,
                        const_env,
                        props_param,
                        prop_env,
                    );
                }
            }
            ExprKind::Unary { arg, .. } => self.collect_expr(
                arg,
                comp_path,
                parent_path,
                depth + 1,
                call_depth,
                const_env,
                props_param,
                prop_env,
            ),
            _ => {}
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn collect_jsx(
        &mut self,
        node: &'a JsxNode,
        comp_path: Option<&str>,
        parent_path: Option<&str>,
        depth: usize,
        call_depth: usize,
        const_env: &ConstEnv,
        props_param: Option<&str>,
        prop_env: &HashMap<String, String>,
    ) {
        if depth > super::protocol::MAX_AST_DEPTH {
            return;
        }
        let resolved_key = if depth == 1 && node.tag == "Panel" {
            Some("root".to_owned())
        } else {
            node.attrs.iter().find_map(|a| {
                if a.name == "key" {
                    resolve_attr_str(&a.value, const_env, props_param, prop_env)
                } else {
                    None
                }
            })
        };

        // Follow reachable custom component call graph from `App`; never scan unused components.
        if !node.is_primitive {
            if call_depth >= MAX_CALL_DEPTH || self.call_stack.contains(&node.tag) {
                return;
            }
            let Some(&target_comp) = self.comp_map.get(node.tag.as_str()) else {
                return;
            };
            let next_comp_path = match (parent_path, resolved_key.as_deref()) {
                (Some(pp), Some(k)) => Some(format!("{pp}\0{}\0{k}", target_comp.name)),
                _ => None,
            };
            let mut next_prop_env = HashMap::new();
            for attr in &node.attrs {
                if attr.name == "key" {
                    continue;
                }
                if let Some(s) = resolve_attr_str(&attr.value, const_env, props_param, prop_env) {
                    next_prop_env.insert(attr.name.clone(), s);
                }
            }
            let next_const_env = build_const_env(
                &target_comp.decls,
                target_comp.props_param.as_deref(),
                &next_prop_env,
            );
            self.call_stack.insert(target_comp.name.clone());
            self.collect_jsx(
                &target_comp.body,
                next_comp_path.as_deref(),
                next_comp_path.as_deref(),
                depth,
                call_depth + 1,
                &next_const_env,
                target_comp.props_param.as_deref(),
                &next_prop_env,
            );
            self.call_stack.remove(&target_comp.name);
            return;
        }

        if is_input_primitive(&node.tag) {
            let find_bound = |name: &str| -> DeclaredBound {
                match node.attrs.iter().find(|a| a.name == name) {
                    None => DeclaredBound::Missing,
                    Some(attr) => match &attr.value {
                        AttrValue::Expr(e) => match eval_const_num(e, const_env) {
                            Some(n) => DeclaredBound::Literal(n),
                            None => DeclaredBound::Dynamic,
                        },
                        _ => DeclaredBound::Dynamic,
                    },
                }
            };
            let options = if node.tag == "Segments" {
                match node.attrs.iter().find(|a| a.name == "options") {
                    None => DeclaredOptions::Missing,
                    Some(attr) => match &attr.value {
                        AttrValue::Expr(Expr {
                            kind: ExprKind::Array(items),
                            ..
                        }) => {
                            let mut vals = Vec::with_capacity(items.len());
                            let mut all_literal = !items.is_empty();
                            for it in items {
                                if let ExprKind::Object(entries) = &it.kind
                                    && let Some((_, ve)) =
                                        entries.iter().find(|(ek, _)| ek == "value")
                                    && let Some(vs) =
                                        eval_const_str(ve, const_env, props_param, prop_env)
                                {
                                    vals.push(vs);
                                } else {
                                    all_literal = false;
                                    break;
                                }
                            }
                            if all_literal {
                                DeclaredOptions::Literal(vals)
                            } else {
                                DeclaredOptions::Dynamic
                            }
                        }
                        _ => DeclaredOptions::Dynamic,
                    },
                }
            } else {
                DeclaredOptions::Missing
            };
            self.out.push(DeclaredInput {
                comp_path: comp_path.map(str::to_owned),
                parent_path: parent_path.map(str::to_owned),
                key: resolved_key.clone(),
                node_type: node.tag.clone(),
                state_binding: node.state_binding.as_ref().map(|(name, _)| name.clone()),
                min: if node.tag == "Slider" {
                    find_bound("min")
                } else {
                    DeclaredBound::Missing
                },
                max: if node.tag == "Slider" {
                    find_bound("max")
                } else {
                    DeclaredBound::Missing
                },
                step: if node.tag == "Slider" {
                    find_bound("step")
                } else {
                    DeclaredBound::Missing
                },
                options,
            });
        }

        let next_parent_path = match (parent_path, resolved_key.as_deref()) {
            (Some(""), Some(k)) => Some(format!("{}\0{k}", node.tag)),
            (Some(pp), Some(k)) => Some(format!("{pp}\0{}\0{k}", node.tag)),
            _ => None,
        };
        for ch in &node.children {
            match ch {
                JsxChild::Jsx(c) => self.collect_jsx(
                    c,
                    comp_path,
                    next_parent_path.as_deref(),
                    depth + 1,
                    call_depth,
                    const_env,
                    props_param,
                    prop_env,
                ),
                JsxChild::Expr(e) => self.collect_expr(
                    e,
                    comp_path,
                    next_parent_path.as_deref(),
                    depth + 1,
                    call_depth,
                    const_env,
                    props_param,
                    prop_env,
                ),
                JsxChild::KeyedMap { body, .. } => self.collect_jsx(
                    body,
                    comp_path,
                    next_parent_path.as_deref(),
                    depth + 1,
                    call_depth,
                    const_env,
                    props_param,
                    prop_env,
                ),
                JsxChild::Text(..) => {}
            }
        }
    }
}

fn collect_declared_inputs_from_program(program: &Program) -> Vec<DeclaredInput> {
    let mut comp_map = HashMap::new();
    for comp in &program.components {
        comp_map.insert(comp.name.as_str(), comp);
    }
    let empty_props = HashMap::new();
    let const_env = build_const_env(&program.app.decls, None, &empty_props);
    let mut collector = DeclCollector {
        comp_map,
        out: Vec::new(),
        call_stack: HashSet::new(),
    };
    collector.call_stack.insert("App".to_owned());
    collector.collect_jsx(
        &program.app.body,
        Some("App\0root"),
        Some(""),
        1,
        1,
        &const_env,
        None,
        &empty_props,
    );
    collector.out
}

fn has_visible_jsx(node: &JsxNode) -> bool {
    if !node.is_primitive {
        return true;
    }
    if !is_container_primitive(&node.tag) {
        return true;
    }
    for ch in &node.children {
        match ch {
            JsxChild::Jsx(c) if has_visible_jsx(c) => return true,
            JsxChild::Expr(_) | JsxChild::KeyedMap { .. } => return true,
            _ => {}
        }
    }
    false
}
