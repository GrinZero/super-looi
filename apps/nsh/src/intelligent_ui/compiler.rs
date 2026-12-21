//! Incremental streaming JSX compiler with persisted lexical scan state,
//! checkpointed prefix tracking, and strict EOF re-validation.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

use super::emit::emit_program;
use super::lexer::{LexOutcome, Lexer};
use super::parser::{
    AttrValue, Expr, ExprKind, JsxChild, JsxNode, ParseOutcome, Program, UnOp,
    parse_program_with_budget,
};
use super::protocol::{
    Diagnostic, HookSig, MAX_SOURCE_BYTES, SpanMap, UiFailure, is_container_primitive,
    is_input_primitive,
};

#[derive(Debug, Clone, PartialEq)]
pub struct DeclaredInput {
    pub node_type: String,
    pub state_binding: Option<String>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub step: Option<f64>,
    pub options: Option<Vec<String>>,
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
    pub declared_inputs: HashMap<String, DeclaredInput>,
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
        }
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

        if chunk.is_empty() && self.last_emitted_js.is_some() {
            return Ok(CompileStep::Unchanged);
        }

        // Incremental O(ΔN) scan over newly appended bytes only.
        let prev_in_string = self.scan.in_string;
        let saw_structural_boundary = self.scan_incremental(chunk);

        // Avoid O(N^2) re-parsing while accumulating characters inside a long string literal
        // or before any structural close boundary (`>`, `}`, `]`, `)`) has been seen.
        if prev_in_string && self.scan.in_string && !saw_structural_boundary {
            return Ok(if self.last_emitted_js.is_some() {
                CompileStep::Unchanged
            } else {
                CompileStep::NeedMore
            });
        }
        if chunk.trim().is_empty() && self.last_emitted_js.is_some() {
            return Ok(CompileStep::Unchanged);
        }
        if !saw_structural_boundary && self.last_emitted_js.is_none() && !self.has_seen_panel_open {
            return Ok(CompileStep::NeedMore);
        }
        if !saw_structural_boundary && self.last_emitted_js.is_some() {
            return Ok(CompileStep::Unchanged);
        }

        // Parse read-only prefix candidate with provisional container auto-closure.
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
                    if self.has_seen_panel_open {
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
                    b'{' => self.scan.stack.push(ScanFrame::Code),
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
                        self.scan.reset_panel_probe();
                    }
                    b'>' => {
                        self.scan.stack.pop();
                        if self.scan.prev_byte != b'/' {
                            self.scan.stack.push(ScanFrame::JsxText);
                        }
                        self.scan.last_significant_close = true;
                        if self.has_seen_panel_open {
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
                        if self.has_seen_panel_open {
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
                        self.scan.reset_panel_probe();
                    }
                    b'}' => {
                        let popped = self.scan.stack.pop();
                        let _ = popped;
                        if self.has_seen_panel_open || self.scan.stack.is_empty() {
                            boundary = true;
                        }
                        self.scan.reset_panel_probe();
                    }
                    b'<' => {
                        self.scan.pending_lt = true;
                    }
                    b')' | b']' => {
                        if self.has_seen_panel_open {
                            boundary = true;
                        }
                        self.scan.reset_panel_probe();
                    }
                    b'\'' | b'`' => {
                        boundary = true;
                        self.scan.reset_panel_probe();
                    }
                    b'/' if bytes.get(i + 1).is_some_and(|n| *n == b'/' || *n == b'*') => {
                        boundary = true;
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

fn const_num_from_expr(expr: &Expr) -> Option<f64> {
    match &expr.kind {
        ExprKind::Number(n) => Some(*n),
        ExprKind::Unary { op: UnOp::Neg, arg } => const_num_from_expr(arg).map(|n| -n),
        _ => None,
    }
}

fn collect_declared_inputs_from_expr(expr: &Expr, out: &mut HashMap<String, DeclaredInput>) {
    match &expr.kind {
        ExprKind::Jsx(node) => collect_declared_inputs_from_jsx(node, out),
        ExprKind::Cond {
            test,
            consequent,
            alternate,
        } => {
            collect_declared_inputs_from_expr(test, out);
            collect_declared_inputs_from_expr(consequent, out);
            collect_declared_inputs_from_expr(alternate, out);
        }
        ExprKind::Array(items) => {
            for it in items {
                collect_declared_inputs_from_expr(it, out);
            }
        }
        ExprKind::Binary { left, right, .. } => {
            collect_declared_inputs_from_expr(left, out);
            collect_declared_inputs_from_expr(right, out);
        }
        ExprKind::Unary { arg, .. } => collect_declared_inputs_from_expr(arg, out),
        _ => {}
    }
}

fn collect_declared_inputs_from_jsx(node: &JsxNode, out: &mut HashMap<String, DeclaredInput>) {
    if node.is_primitive && is_input_primitive(&node.tag) {
        let key = node.attrs.iter().find_map(|a| {
            if a.name == "key" {
                match &a.value {
                    AttrValue::Str(s) => Some(s.clone()),
                    _ => None,
                }
            } else {
                None
            }
        });
        if let Some(k) = key {
            let find_num = |name: &str| {
                node.attrs.iter().find_map(|a| {
                    if a.name == name {
                        match &a.value {
                            AttrValue::Expr(e) => const_num_from_expr(e),
                            _ => None,
                        }
                    } else {
                        None
                    }
                })
            };
            let options = if node.tag == "Segments" {
                node.attrs.iter().find_map(|a| {
                    if a.name == "options" {
                        if let AttrValue::Expr(Expr {
                            kind: ExprKind::Array(items),
                            ..
                        }) = &a.value
                        {
                            let mut vals = Vec::new();
                            for it in items {
                                if let ExprKind::Object(entries) = &it.kind
                                    && let Some((_, ve)) =
                                        entries.iter().find(|(ek, _)| ek == "value")
                                    && let ExprKind::Str(vs) = &ve.kind
                                {
                                    vals.push(vs.clone());
                                }
                            }
                            if !vals.is_empty() {
                                return Some(vals);
                            }
                        }
                        None
                    } else {
                        None
                    }
                })
            } else {
                None
            };
            out.insert(
                k,
                DeclaredInput {
                    node_type: node.tag.clone(),
                    state_binding: node.state_binding.as_ref().map(|(name, _)| name.clone()),
                    min: if node.tag == "Slider" {
                        find_num("min")
                    } else {
                        None
                    },
                    max: if node.tag == "Slider" {
                        find_num("max")
                    } else {
                        None
                    },
                    step: if node.tag == "Slider" {
                        find_num("step")
                    } else {
                        None
                    },
                    options,
                },
            );
        }
    }
    for ch in &node.children {
        match ch {
            JsxChild::Jsx(c) => collect_declared_inputs_from_jsx(c, out),
            JsxChild::Expr(e) => collect_declared_inputs_from_expr(e, out),
            JsxChild::KeyedMap { body, .. } => collect_declared_inputs_from_jsx(body, out),
            JsxChild::Text(..) => {}
        }
    }
}

fn collect_declared_inputs_from_program(program: &Program) -> HashMap<String, DeclaredInput> {
    let mut out = HashMap::new();
    for comp in &program.components {
        collect_declared_inputs_from_jsx(&comp.body, &mut out);
    }
    collect_declared_inputs_from_jsx(&program.app.body, &mut out);
    out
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
