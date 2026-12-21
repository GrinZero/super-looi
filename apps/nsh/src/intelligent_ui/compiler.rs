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
    Dynamic(u64),
}

#[derive(Debug, Clone, PartialEq)]
pub enum DeclaredOptions {
    Missing,
    Literal(Vec<String>),
    Dynamic(u64),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DepSlotRef {
    pub comp_path: Option<String>,
    pub comp_call_chain_sig: u64,
    pub hook_index: u32,
    pub binding: String,
    pub is_ref: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DeclaredInput {
    pub site_id: u32,
    pub comp_path: Option<String>,
    pub comp_call_chain_sig: u64,
    pub parent_path: Option<String>,
    pub parent_expr_sig: u64,
    pub parent_deps_sig: u64,
    pub key: Option<String>,
    pub key_expr_sig: Option<u64>,
    pub node_type: String,
    pub state_binding: Option<String>,
    pub min: DeclaredBound,
    pub max: DeclaredBound,
    pub step: DeclaredBound,
    pub options: DeclaredOptions,
    pub guard_sig: u64,
    pub deps_sig: u64,
    pub dep_slots: Vec<DepSlotRef>,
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
    JsxText { is_leaf: bool },
}

#[derive(Debug, Clone, Default)]
struct ScanState {
    stack: Vec<ScanFrame>,
    in_string: bool,
    string_escaped: bool,
    pending_lt: bool,
    pending_slash: bool,
    prev_byte: u8,
    panel_tail: [u8; 6],
    panel_tail_len: usize,
    tag_name_buf: [u8; 16],
    tag_name_len: usize,
    in_tag_attrs: bool,
    current_tag_name: String,
    current_tag_is_leaf: bool,
    tag_stack: Vec<String>,
    close_tag_buf: Vec<u8>,
    last_significant_close: bool,
    expr_brace_depth: usize,
    expr_paren_depth: usize,
    expr_bracket_depth: usize,
    open_leaf_depth: usize,
    interp_start: Option<usize>,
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

    fn start_tag_name(&mut self, first: u8) {
        self.tag_name_buf[0] = first;
        self.tag_name_len = 1;
        self.in_tag_attrs = false;
        self.current_tag_name.clear();
        self.current_tag_is_leaf = false;
    }

    fn feed_tag_name(&mut self, b: u8) {
        // P1-2 (Round 7): Lock tag classification at the first non-identifier byte after `<Tag`
        // so attribute names like `key=` never clobber `current_tag_is_leaf`.
        if self.in_tag_attrs {
            return;
        }
        if b.is_ascii_alphanumeric() || b == b'_' {
            if self.tag_name_len < self.tag_name_buf.len() {
                self.tag_name_buf[self.tag_name_len] = b;
                self.tag_name_len += 1;
            }
        } else if self.tag_name_len > 0 {
            self.finalize_tag_name();
        }
    }

    fn finalize_tag_name(&mut self) {
        if self.tag_name_len > 0 {
            if let Ok(name) = std::str::from_utf8(&self.tag_name_buf[..self.tag_name_len]) {
                self.current_tag_name.clear();
                self.current_tag_name.push_str(name);
                self.current_tag_is_leaf = matches!(
                    name,
                    "Text"
                        | "Metric"
                        | "Progress"
                        | "Bars"
                        | "Button"
                        | "Slider"
                        | "Switch"
                        | "Segments"
                );
            }
            self.tag_name_len = 0;
        }
        self.in_tag_attrs = true;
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
            let outcome =
                parse_program_with_budget(&self.source, false, deadline, cancelled.clone())?;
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
            let declared_inputs =
                collect_declared_inputs_from_program(&program, deadline, cancelled.as_deref());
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
        let (saw_structural_boundary, immediate_error, closed_interps) =
            self.scan_incremental(chunk, expected);

        // P1-3 (Round 7/8): Validate any newly closed `{...}` interpolation inside an unclosed leaf
        // using a bounded slice parse (linear in total stream size). On the rare error path,
        // re-parse the real source prefix so `siteId` matches strict EOF instead of leaking
        // the synthetic wrapper tree's `siteId`.
        if !immediate_error && !closed_interps.is_empty() {
            for (s, e) in closed_interps {
                if let Err(mut slice_err) =
                    validate_interpolation_slice(&self.source, s, e, deadline, cancelled.clone())
                {
                    #[cfg(test)]
                    {
                        self.parsed_bytes_total += self.source.len();
                        self.parse_calls += 1;
                    }
                    match parse_program_with_budget(&self.source, true, deadline, cancelled.clone())
                    {
                        Err(real_err) => return Err(real_err),
                        Ok(_) => {
                            slice_err.site_id = None;
                            return Err(slice_err);
                        }
                    }
                }
            }
        }

        // P1-3 (Round 6): Definite forbidden syntax (single quote, backtick, `//`, `/*`)
        // MUST immediately invoke the parser regardless of brace/leaf nesting so diagnostics
        // match one-shot compilation without waiting for chunk boundaries.
        if !immediate_error {
            // Avoid O(N^2) re-parsing while accumulating characters inside a long string literal,
            // inter-tag whitespace (including after `<Panel>` before the first visible leaf),
            // unclosed `{...}` interpolations, or unclosed non-container leaves (`<Text>...</Text>`).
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
        }

        // Parse read-only prefix candidate with provisional container auto-closure.
        #[cfg(test)]
        {
            self.parsed_bytes_total += self.source.len();
            self.parse_calls += 1;
        }
        match parse_program_with_budget(&self.source, true, deadline, cancelled.clone())? {
            ParseOutcome::NeedMore => Ok(CompileStep::NeedMore),
            ParseOutcome::Complete(program) => {
                // Only emit provisional frames that have at least one visible leaf element.
                if !has_visible_jsx(&program.app.body) {
                    return Ok(CompileStep::NeedMore);
                }
                let emitted = emit_program(&program);
                let declared_inputs =
                    collect_declared_inputs_from_program(&program, deadline, cancelled.as_deref());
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

    fn scan_incremental(
        &mut self,
        chunk: &str,
        base_offset: usize,
    ) -> (bool, bool, Vec<(usize, usize)>) {
        let mut boundary = false;
        let mut immediate_error = false;
        let mut closed_interps = Vec::new();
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
                    if self.has_seen_panel_open
                        && self.scan.expr_brace_depth == 0
                        && self.scan.expr_paren_depth == 0
                        && self.scan.expr_bracket_depth == 0
                        && self.scan.open_leaf_depth == 0
                    {
                        boundary = true;
                    }
                }
                self.scan.prev_byte = b;
                i += 1;
                continue;
            }

            if self.scan.pending_slash {
                self.scan.pending_slash = false;
                if b == b'/' || b == b'*' {
                    // Definite forbidden comment (`//` or `/*`) across chunks.
                    immediate_error = true;
                    boundary = true;
                }
            }

            if self.scan.pending_lt {
                self.scan.pending_lt = false;
                if b == b'/' {
                    self.scan.stack.push(ScanFrame::TagClose);
                    self.scan.close_tag_buf.clear();
                    if self.has_seen_panel_open && self.scan.open_leaf_depth == 0 {
                        boundary = true;
                    }
                    self.scan.reset_panel_probe();
                    self.scan.prev_byte = b;
                    i += 1;
                    continue;
                } else if b.is_ascii_uppercase() {
                    self.scan.stack.push(ScanFrame::TagOpen);
                    self.scan.start_tag_name(b);
                    if self.has_seen_panel_open && self.scan.open_leaf_depth == 0 {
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
                ScanFrame::JsxText { .. } => match b {
                    b'<' => self.scan.pending_lt = true,
                    b'{' => {
                        if self.scan.expr_brace_depth == 0 {
                            self.scan.interp_start = Some(base_offset + i);
                        }
                        self.scan.stack.push(ScanFrame::Code);
                        self.scan.expr_brace_depth += 1;
                    }
                    _ => {} // Quotes inside JSX text content (`<Text>say "ok</Text>`) are plain text.
                },
                ScanFrame::TagOpen => match b {
                    b'"' => {
                        self.scan.finalize_tag_name();
                        self.scan.in_string = true;
                        self.scan.string_escaped = false;
                        self.scan.reset_panel_probe();
                    }
                    b'\'' | b'`' => {
                        immediate_error = true;
                        boundary = true;
                        self.scan.reset_panel_probe();
                    }
                    b'{' => {
                        self.scan.finalize_tag_name();
                        if self.scan.expr_brace_depth == 0 {
                            self.scan.interp_start = Some(base_offset + i);
                        }
                        // Entering JSX attribute expression (`onPress={()=>...}`); arrow `>` stays in Code frame.
                        self.scan.stack.push(ScanFrame::Code);
                        self.scan.expr_brace_depth += 1;
                        self.scan.reset_panel_probe();
                    }
                    b'>' => {
                        self.scan.finalize_tag_name();
                        let is_leaf = self.scan.current_tag_is_leaf;
                        let tag_name = std::mem::take(&mut self.scan.current_tag_name);
                        self.scan.current_tag_is_leaf = false;
                        self.scan.in_tag_attrs = false;
                        self.scan.stack.pop();
                        if self.scan.prev_byte != b'/' {
                            self.scan.stack.push(ScanFrame::JsxText { is_leaf });
                            self.scan.tag_stack.push(tag_name);
                            if is_leaf {
                                self.scan.open_leaf_depth += 1;
                            }
                        }
                        self.scan.last_significant_close = true;
                        if self.has_seen_panel_open
                            && self.scan.expr_brace_depth == 0
                            && self.scan.open_leaf_depth == 0
                        {
                            boundary = true;
                        }
                    }
                    _ => {
                        self.scan.feed_tag_name(b);
                        if !self.has_seen_panel_open && self.scan.feed_panel_probe(b) {
                            self.has_seen_panel_open = true;
                        }
                    }
                },
                ScanFrame::TagClose => {
                    if b == b'>' {
                        self.scan.stack.pop(); // pop TagClose
                        if let ScanFrame::JsxText { is_leaf } = self.scan.top() {
                            self.scan.stack.pop(); // pop matching JsxText
                            let expected_tag = self.scan.tag_stack.pop();
                            let mismatch = match expected_tag.as_deref() {
                                Some(exp) => exp.as_bytes() != self.scan.close_tag_buf.as_slice(),
                                None => true,
                            };
                            if mismatch {
                                immediate_error = true;
                                boundary = true;
                            }
                            if is_leaf && self.scan.open_leaf_depth > 0 {
                                self.scan.open_leaf_depth -= 1;
                            }
                        }
                        self.scan.close_tag_buf.clear();
                        self.scan.last_significant_close = true;
                        if self.has_seen_panel_open
                            && self.scan.expr_brace_depth == 0
                            && self.scan.open_leaf_depth == 0
                        {
                            boundary = true;
                        }
                    } else if b.is_ascii_alphanumeric() || b == b'_' {
                        self.scan.close_tag_buf.push(b);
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
                            if self.scan.expr_brace_depth == 0 {
                                if self.scan.open_leaf_depth > 0 {
                                    if let Some(start) = self.scan.interp_start.take() {
                                        closed_interps.push((start, base_offset + i + 1));
                                    }
                                } else {
                                    self.scan.interp_start = None;
                                    if self.has_seen_panel_open {
                                        boundary = true;
                                    }
                                }
                            }
                        } else if (self.has_seen_panel_open && self.scan.open_leaf_depth == 0)
                            || self.scan.stack.is_empty()
                        {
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
                            && self.scan.open_leaf_depth == 0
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
                            && self.scan.open_leaf_depth == 0
                        {
                            boundary = true;
                        }
                        self.scan.reset_panel_probe();
                    }
                    b'<' => {
                        self.scan.pending_lt = true;
                    }
                    b'\'' | b'`' => {
                        // P1-3 (Round 6): Always report definite forbidden syntax immediately.
                        immediate_error = true;
                        boundary = true;
                        self.scan.reset_panel_probe();
                    }
                    b'/' => {
                        self.scan.pending_slash = true;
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
        (boundary, immediate_error, closed_interps)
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

fn line_col_to_byte_offset(source: &str, target_line: u32, target_col: u32) -> usize {
    let mut line = 1u32;
    let mut col = 1u32;
    for (idx, ch) in source.char_indices() {
        if line == target_line && col == target_col {
            return idx;
        }
        if ch == '\n' {
            if line == target_line {
                return idx;
            }
            line += 1;
            col = 1;
        } else {
            col += 1;
        }
    }
    source.len()
}

/// Validates a single newly closed `{...}` interpolation inside an unclosed leaf
/// without re-parsing the entire preceding source buffer.
fn validate_interpolation_slice(
    full_source: &str,
    start: usize,
    end: usize,
    deadline: Option<Instant>,
    cancelled: Option<Arc<AtomicBool>>,
) -> Result<(), UiFailure> {
    if end < start + 2 || end > full_source.len() {
        return Ok(());
    }
    let expr_slice = &full_source[start + 1..end - 1];
    // O(1) fast path for simple unescaped double-quoted string literals (`""`, `"x"`).
    if expr_slice.len() >= 2
        && expr_slice.starts_with('"')
        && expr_slice.ends_with('"')
        && expr_slice.encode_utf16().count() <= MAX_CONST_STR_UTF16 + 2
    {
        let inner = &expr_slice[1..expr_slice.len() - 1];
        if !inner.bytes().any(|b| b == b'\\' || b == b'"' || b < 0x20) {
            return Ok(());
        }
    }
    let prefix = "function App(){return <Panel title=\"P\"><Text>{";
    let suffix = "}</Text></Panel>;}";
    let mut wrapped = String::with_capacity(prefix.len() + expr_slice.len() + suffix.len());
    wrapped.push_str(prefix);
    wrapped.push_str(expr_slice);
    wrapped.push_str(suffix);
    match parse_program_with_budget(&wrapped, true, deadline, cancelled) {
        Ok(_) => Ok(()),
        Err(mut err) => {
            if matches!(
                &err.code,
                super::protocol::FailureCode::Text(c)
                    if c == "E_UNKNOWN_IDENT" || c == "E_UNKNOWN_COMPONENT"
            ) {
                return Ok(());
            }
            if let (Some(l), Some(c)) = (err.line, err.column) {
                let wrapped_off = line_col_to_byte_offset(&wrapped, l, c);
                let rel_off = wrapped_off
                    .saturating_sub(prefix.len())
                    .min(expr_slice.len());
                let (gl, gc) = super::lexer::line_col(full_source, start + 1 + rel_off);
                err.line = Some(gl);
                err.column = Some(gc);
            }
            Err(err)
        }
    }
}

const MAX_CONST_STR_UTF16: usize = 512;
const MAX_CONST_TOTAL_BYTES: usize = 4096;
const MAX_CONST_STEPS: usize = 256;

#[derive(Debug, Clone)]
enum ConstVal {
    Str(String),
    Num(f64),
    Bool(bool),
}

fn fnv_write(hash: &mut u64, bytes: &[u8]) {
    for &b in bytes {
        *hash ^= b as u64;
        *hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
}

fn fnv_tag_len(hash: &mut u64, tag: u8, bytes: &[u8]) {
    fnv_write(hash, &[tag]);
    fnv_write(hash, &(bytes.len() as u64).to_le_bytes());
    fnv_write(hash, bytes);
}

fn fnv_tag_count(hash: &mut u64, tag: u8, count: usize) {
    fnv_write(hash, &[tag]);
    fnv_write(hash, &(count as u64).to_le_bytes());
}

fn hash_expr_canonical(expr: &Expr, hash: &mut u64, depth: usize) {
    if depth > super::protocol::MAX_AST_DEPTH {
        fnv_write(hash, &[0xfe]);
        return;
    }
    match &expr.kind {
        ExprKind::Null => fnv_write(hash, &[0x01]),
        ExprKind::Bool(b) => fnv_write(hash, &[if *b { 0x02 } else { 0x03 }]),
        ExprKind::Number(n) => fnv_tag_len(hash, 0x04, &n.to_bits().to_le_bytes()),
        ExprKind::Str(s) => fnv_tag_len(hash, 0x05, s.as_bytes()),
        ExprKind::Ident(id) => fnv_tag_len(hash, 0x06, id.as_bytes()),
        ExprKind::Array(items) => {
            fnv_tag_count(hash, 0x07, items.len());
            for it in items {
                hash_expr_canonical(it, hash, depth + 1);
            }
        }
        ExprKind::Object(entries) => {
            fnv_tag_count(hash, 0x08, entries.len());
            for (k, v) in entries {
                fnv_tag_len(hash, 0x09, k.as_bytes());
                hash_expr_canonical(v, hash, depth + 1);
            }
        }
        ExprKind::Member { object, field } => {
            fnv_write(hash, &[0x0a]);
            hash_expr_canonical(object, hash, depth + 1);
            fnv_tag_len(hash, 0x0b, field.as_bytes());
        }
        ExprKind::Index { object, index } => {
            fnv_write(hash, &[0x0c]);
            hash_expr_canonical(object, hash, depth + 1);
            hash_expr_canonical(index, hash, depth + 1);
        }
        ExprKind::Unary { op, arg } => {
            fnv_write(hash, &[0x0d, if matches!(op, UnOp::Not) { 1 } else { 2 }]);
            hash_expr_canonical(arg, hash, depth + 1);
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
            hash_expr_canonical(left, hash, depth + 1);
            hash_expr_canonical(right, hash, depth + 1);
        }
        ExprKind::Cond {
            test,
            consequent,
            alternate,
        } => {
            fnv_write(hash, &[0x0f]);
            hash_expr_canonical(test, hash, depth + 1);
            hash_expr_canonical(consequent, hash, depth + 1);
            hash_expr_canonical(alternate, hash, depth + 1);
        }
        ExprKind::MathCall { name, args } => {
            fnv_tag_len(hash, 0x10, name.as_bytes());
            fnv_tag_count(hash, 0x11, args.len());
            for a in args {
                hash_expr_canonical(a, hash, depth + 1);
            }
        }
        ExprKind::Jsx(n) => {
            fnv_tag_len(hash, 0x12, n.tag.as_bytes());
            fnv_tag_count(hash, 0x13, n.attrs.len());
            for a in &n.attrs {
                fnv_tag_len(hash, 0x14, a.name.as_bytes());
            }
        }
    }
}

fn expr_sig(expr: &Expr) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    hash_expr_canonical(expr, &mut h, 0);
    h
}

enum DepEntry<'a> {
    Const(&'a Expr),
    Memo {
        expr: &'a Expr,
        deps: &'a [Expr],
        hook_index: u32,
    },
    State {
        value_kind: &'a str,
        hook_index: u32,
    },
    Ref {
        value_kind: &'a str,
        hook_index: u32,
    },
}

fn build_dep_map(decls: &[Decl]) -> HashMap<&str, DepEntry<'_>> {
    let mut map = HashMap::new();
    for d in decls {
        match d {
            Decl::Const { name, expr, .. } => {
                map.insert(name.as_str(), DepEntry::Const(expr));
            }
            Decl::UseMemo {
                name,
                expr,
                deps,
                hook_index,
                ..
            } => {
                map.insert(
                    name.as_str(),
                    DepEntry::Memo {
                        expr,
                        deps,
                        hook_index: *hook_index,
                    },
                );
            }
            Decl::UseState {
                state_name,
                value_kind,
                hook_index,
                ..
            } => {
                map.insert(
                    state_name.as_str(),
                    DepEntry::State {
                        value_kind: value_kind.as_str(),
                        hook_index: *hook_index,
                    },
                );
            }
            Decl::UseRef {
                name,
                value_kind,
                hook_index,
                ..
            } => {
                map.insert(
                    name.as_str(),
                    DepEntry::Ref {
                        value_kind: value_kind.as_str(),
                        hook_index: *hook_index,
                    },
                );
            }
            Decl::UseEffect { .. } => {}
        }
    }
    map
}

fn dep_entry_sig(entry: &DepEntry<'_>) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    match entry {
        DepEntry::Const(rhs) => {
            fnv_write(&mut h, &[0x51]);
            hash_expr_canonical(rhs, &mut h, 0);
        }
        DepEntry::Memo {
            expr,
            deps,
            hook_index,
        } => {
            fnv_write(&mut h, &[0x52]);
            fnv_write(&mut h, &hook_index.to_le_bytes());
            hash_expr_canonical(expr, &mut h, 0);
            fnv_tag_count(&mut h, 0x53, deps.len());
            for d in *deps {
                hash_expr_canonical(d, &mut h, 0);
            }
        }
        DepEntry::State {
            value_kind,
            hook_index,
        } => {
            fnv_write(&mut h, &[0x54]);
            fnv_write(&mut h, &hook_index.to_le_bytes());
            fnv_tag_len(&mut h, 0x55, value_kind.as_bytes());
        }
        DepEntry::Ref {
            value_kind,
            hook_index,
        } => {
            fnv_write(&mut h, &[0x56]);
            fnv_write(&mut h, &hook_index.to_le_bytes());
            fnv_tag_len(&mut h, 0x57, value_kind.as_bytes());
        }
    }
    h
}

struct PropDepInfo {
    expr_sig: u64,
    deps_sig: u64,
    slots: Vec<DepSlotRef>,
}

fn push_unique_slot(dst: &mut Vec<DepSlotRef>, slot: DepSlotRef) {
    if !dst.contains(&slot) {
        dst.push(slot);
    }
}

#[allow(clippy::too_many_arguments)]
fn collect_transitive_deps(
    expr: &Expr,
    dep_map: &HashMap<&str, DepEntry<'_>>,
    scope_comp_path: Option<&str>,
    scope_call_chain_sig: u64,
    props_param: Option<&str>,
    caller_props: &HashMap<String, PropDepInfo>,
    visited: &mut HashSet<String>,
    out: &mut Vec<(String, u64)>,
    out_slots: &mut Vec<DepSlotRef>,
    depth: usize,
) {
    if depth > super::protocol::MAX_AST_DEPTH {
        return;
    }
    match &expr.kind {
        ExprKind::Ident(name) => {
            if let Some(entry) = dep_map.get(name.as_str())
                && visited.insert(name.clone())
            {
                out.push((name.clone(), dep_entry_sig(entry)));
                match entry {
                    DepEntry::Const(rhs) => collect_transitive_deps(
                        rhs,
                        dep_map,
                        scope_comp_path,
                        scope_call_chain_sig,
                        props_param,
                        caller_props,
                        visited,
                        out,
                        out_slots,
                        depth + 1,
                    ),
                    DepEntry::Memo { expr, deps, .. } => {
                        collect_transitive_deps(
                            expr,
                            dep_map,
                            scope_comp_path,
                            scope_call_chain_sig,
                            props_param,
                            caller_props,
                            visited,
                            out,
                            out_slots,
                            depth + 1,
                        );
                        for d in *deps {
                            collect_transitive_deps(
                                d,
                                dep_map,
                                scope_comp_path,
                                scope_call_chain_sig,
                                props_param,
                                caller_props,
                                visited,
                                out,
                                out_slots,
                                depth + 1,
                            );
                        }
                    }
                    DepEntry::State { hook_index, .. } => {
                        push_unique_slot(
                            out_slots,
                            DepSlotRef {
                                comp_path: scope_comp_path.map(str::to_owned),
                                comp_call_chain_sig: scope_call_chain_sig,
                                hook_index: *hook_index,
                                binding: name.clone(),
                                is_ref: false,
                            },
                        );
                    }
                    DepEntry::Ref { hook_index, .. } => {
                        push_unique_slot(
                            out_slots,
                            DepSlotRef {
                                comp_path: scope_comp_path.map(str::to_owned),
                                comp_call_chain_sig: scope_call_chain_sig,
                                hook_index: *hook_index,
                                binding: name.clone(),
                                is_ref: true,
                            },
                        );
                    }
                }
            }
        }
        ExprKind::Array(items) => {
            for it in items {
                collect_transitive_deps(
                    it,
                    dep_map,
                    scope_comp_path,
                    scope_call_chain_sig,
                    props_param,
                    caller_props,
                    visited,
                    out,
                    out_slots,
                    depth + 1,
                );
            }
        }
        ExprKind::Object(entries) => {
            for (_, v) in entries {
                collect_transitive_deps(
                    v,
                    dep_map,
                    scope_comp_path,
                    scope_call_chain_sig,
                    props_param,
                    caller_props,
                    visited,
                    out,
                    out_slots,
                    depth + 1,
                );
            }
        }
        ExprKind::Member { object, field } => {
            if let Some(pp) = props_param
                && let ExprKind::Ident(id) = &object.kind
                && id == pp
            {
                let key = format!("props.{field}");
                if visited.insert(key.clone()) {
                    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
                    if let Some(info) = caller_props.get(field) {
                        fnv_write(&mut h, &info.expr_sig.to_le_bytes());
                        fnv_write(&mut h, &info.deps_sig.to_le_bytes());
                        for sl in &info.slots {
                            push_unique_slot(out_slots, sl.clone());
                        }
                    } else {
                        fnv_write(&mut h, &0u64.to_le_bytes());
                        fnv_write(&mut h, &0u64.to_le_bytes());
                    }
                    out.push((key, h));
                }
                return;
            }
            collect_transitive_deps(
                object,
                dep_map,
                scope_comp_path,
                scope_call_chain_sig,
                props_param,
                caller_props,
                visited,
                out,
                out_slots,
                depth + 1,
            );
        }
        ExprKind::Index { object, index } => {
            collect_transitive_deps(
                object,
                dep_map,
                scope_comp_path,
                scope_call_chain_sig,
                props_param,
                caller_props,
                visited,
                out,
                out_slots,
                depth + 1,
            );
            collect_transitive_deps(
                index,
                dep_map,
                scope_comp_path,
                scope_call_chain_sig,
                props_param,
                caller_props,
                visited,
                out,
                out_slots,
                depth + 1,
            );
        }
        ExprKind::Unary { arg, .. } => {
            collect_transitive_deps(
                arg,
                dep_map,
                scope_comp_path,
                scope_call_chain_sig,
                props_param,
                caller_props,
                visited,
                out,
                out_slots,
                depth + 1,
            );
        }
        ExprKind::Binary { left, right, .. } => {
            collect_transitive_deps(
                left,
                dep_map,
                scope_comp_path,
                scope_call_chain_sig,
                props_param,
                caller_props,
                visited,
                out,
                out_slots,
                depth + 1,
            );
            collect_transitive_deps(
                right,
                dep_map,
                scope_comp_path,
                scope_call_chain_sig,
                props_param,
                caller_props,
                visited,
                out,
                out_slots,
                depth + 1,
            );
        }
        ExprKind::Cond {
            test,
            consequent,
            alternate,
        } => {
            collect_transitive_deps(
                test,
                dep_map,
                scope_comp_path,
                scope_call_chain_sig,
                props_param,
                caller_props,
                visited,
                out,
                out_slots,
                depth + 1,
            );
            collect_transitive_deps(
                consequent,
                dep_map,
                scope_comp_path,
                scope_call_chain_sig,
                props_param,
                caller_props,
                visited,
                out,
                out_slots,
                depth + 1,
            );
            collect_transitive_deps(
                alternate,
                dep_map,
                scope_comp_path,
                scope_call_chain_sig,
                props_param,
                caller_props,
                visited,
                out,
                out_slots,
                depth + 1,
            );
        }
        ExprKind::MathCall { args, .. } => {
            for a in args {
                collect_transitive_deps(
                    a,
                    dep_map,
                    scope_comp_path,
                    scope_call_chain_sig,
                    props_param,
                    caller_props,
                    visited,
                    out,
                    out_slots,
                    depth + 1,
                );
            }
        }
        _ => {}
    }
}

fn hash_transitive_deps(exprs: &[&Expr], scope: &ScopeCtx<'_>) -> (u64, Vec<DepSlotRef>) {
    let mut visited = HashSet::new();
    let mut deps = Vec::new();
    let mut slots = Vec::new();
    for e in exprs {
        collect_transitive_deps(
            e,
            &scope.dep_map,
            scope.comp_path.as_deref(),
            scope.comp_call_chain_sig,
            scope.props_param,
            &scope.caller_props,
            &mut visited,
            &mut deps,
            &mut slots,
            0,
        );
    }
    deps.sort_by(|a, b| a.0.cmp(&b.0));
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    fnv_tag_count(&mut h, 0x30, deps.len());
    for (name, sig) in deps {
        fnv_tag_len(&mut h, 0x31, name.as_bytes());
        fnv_write(&mut h, &sig.to_le_bytes());
    }
    (h, slots)
}

/// On-demand, budgeted constant evaluator aligned strictly with IEEE-754 JS semantics.
/// Never eagerly expands unrelated `const` declarations; checks UTF-16 length (512),
/// cumulative byte budget (4096), step limit (256), cancellation flag, and deadline
/// BEFORE allocating any concatenated string.
struct ConstEval<'a> {
    decls: HashMap<&'a str, &'a Expr>,
    cache: HashMap<String, Option<ConstVal>>,
    resolving: HashSet<String>,
    props_param: Option<&'a str>,
    prop_env: HashMap<String, String>,
    bytes_used: usize,
    steps: usize,
    deadline: Option<Instant>,
    cancelled: Option<&'a AtomicBool>,
}

impl<'a> ConstEval<'a> {
    fn new(
        decls: &'a [Decl],
        props_param: Option<&'a str>,
        prop_env: HashMap<String, String>,
        deadline: Option<Instant>,
        cancelled: Option<&'a AtomicBool>,
    ) -> Self {
        let mut map = HashMap::new();
        for d in decls {
            if let Decl::Const { name, expr, .. } = d {
                map.insert(name.as_str(), expr);
            }
        }
        Self {
            decls: map,
            cache: HashMap::new(),
            resolving: HashSet::new(),
            props_param,
            prop_env,
            bytes_used: 0,
            steps: 0,
            deadline,
            cancelled,
        }
    }

    fn tick(&mut self) -> bool {
        self.steps += 1;
        if self.steps > MAX_CONST_STEPS {
            return false;
        }
        if let Some(c) = self.cancelled
            && c.load(std::sync::atomic::Ordering::Relaxed)
        {
            return false;
        }
        if let Some(dl) = self.deadline
            && Instant::now() > dl
        {
            return false;
        }
        true
    }

    fn check_and_concat(&mut self, a: &str, b: &str) -> Option<String> {
        let utf16_len = a
            .encode_utf16()
            .count()
            .saturating_add(b.encode_utf16().count());
        if utf16_len > MAX_CONST_STR_UTF16 {
            return None;
        }
        let byte_len = a.len().saturating_add(b.len());
        let next_total = self.bytes_used.saturating_add(byte_len);
        if next_total > MAX_CONST_TOTAL_BYTES {
            return None;
        }
        self.bytes_used = next_total;
        let mut out = String::with_capacity(byte_len);
        out.push_str(a);
        out.push_str(b);
        Some(out)
    }

    fn charge_str(&mut self, s: &str) -> Option<String> {
        if s.encode_utf16().count() > MAX_CONST_STR_UTF16 {
            return None;
        }
        let next_total = self.bytes_used.saturating_add(s.len());
        if next_total > MAX_CONST_TOTAL_BYTES {
            return None;
        }
        self.bytes_used = next_total;
        Some(s.to_owned())
    }

    fn resolve_ident(&mut self, name: &str) -> Option<ConstVal> {
        if let Some(cached) = self.cache.get(name) {
            return cached.clone();
        }
        let &rhs = self.decls.get(name)?;
        if !self.resolving.insert(name.to_owned()) {
            return None;
        }
        let val = self.eval_val(rhs, 0);
        self.resolving.remove(name);
        self.cache.insert(name.to_owned(), val.clone());
        val
    }

    fn eval_val(&mut self, expr: &Expr, depth: usize) -> Option<ConstVal> {
        if depth > super::protocol::MAX_AST_DEPTH || !self.tick() {
            return None;
        }
        match &expr.kind {
            ExprKind::Bool(b) => Some(ConstVal::Bool(*b)),
            ExprKind::Number(n) if n.is_finite() => Some(ConstVal::Num(*n)),
            ExprKind::Str(s) => self.charge_str(s).map(ConstVal::Str),
            ExprKind::Ident(name) => self.resolve_ident(name),
            ExprKind::Member { object, field } => {
                if let Some(pp) = self.props_param
                    && let ExprKind::Ident(id) = &object.kind
                    && id == pp
                    && let Some(val) = self.prop_env.get(field).cloned()
                {
                    return self.charge_str(&val).map(ConstVal::Str);
                }
                None
            }
            ExprKind::Unary { op, arg } => match (op, self.eval_val(arg, depth + 1)?) {
                (UnOp::Not, ConstVal::Bool(b)) => Some(ConstVal::Bool(!b)),
                (UnOp::Neg, ConstVal::Num(n)) => Some(ConstVal::Num(-n)),
                _ => None,
            },
            ExprKind::Binary { op, left, right } => match op {
                BinOp::And => self
                    .eval_bool_and(left, right, depth + 1)
                    .map(ConstVal::Bool),
                BinOp::Or => self
                    .eval_bool_or(left, right, depth + 1)
                    .map(ConstVal::Bool),
                BinOp::Eq | BinOp::Ne => {
                    let a = self.eval_val(left, depth + 1)?;
                    let b = self.eval_val(right, depth + 1)?;
                    // P0-2 (Round 6): Strict IEEE-754 JS equality (NO 1e-9 epsilon!).
                    let eq = match (a, b) {
                        (ConstVal::Num(x), ConstVal::Num(y)) => x == y,
                        (ConstVal::Bool(x), ConstVal::Bool(y)) => x == y,
                        (ConstVal::Str(x), ConstVal::Str(y)) => x == y,
                        _ => false,
                    };
                    Some(ConstVal::Bool(if matches!(op, BinOp::Eq) {
                        eq
                    } else {
                        !eq
                    }))
                }
                BinOp::Lt | BinOp::Le | BinOp::Gt | BinOp::Ge => {
                    let (ConstVal::Num(a), ConstVal::Num(b)) = (
                        self.eval_val(left, depth + 1)?,
                        self.eval_val(right, depth + 1)?,
                    ) else {
                        return None;
                    };
                    Some(ConstVal::Bool(match op {
                        BinOp::Lt => a < b,
                        BinOp::Le => a <= b,
                        BinOp::Gt => a > b,
                        BinOp::Ge => a >= b,
                        _ => unreachable!(),
                    }))
                }
                BinOp::Add => {
                    let a = self.eval_val(left, depth + 1)?;
                    let b = self.eval_val(right, depth + 1)?;
                    match (a, b) {
                        (ConstVal::Num(x), ConstVal::Num(y)) => {
                            let r = x + y;
                            r.is_finite().then_some(ConstVal::Num(r))
                        }
                        (ConstVal::Str(x), ConstVal::Str(y)) => {
                            self.check_and_concat(&x, &y).map(ConstVal::Str)
                        }
                        _ => None,
                    }
                }
                BinOp::Sub | BinOp::Mul | BinOp::Div | BinOp::Mod => {
                    let (ConstVal::Num(x), ConstVal::Num(y)) = (
                        self.eval_val(left, depth + 1)?,
                        self.eval_val(right, depth + 1)?,
                    ) else {
                        return None;
                    };
                    let r = match op {
                        BinOp::Sub => x - y,
                        BinOp::Mul => x * y,
                        BinOp::Div if y != 0.0 => x / y,
                        BinOp::Mod if y != 0.0 => x % y,
                        _ => return None,
                    };
                    r.is_finite().then_some(ConstVal::Num(r))
                }
            },
            ExprKind::Cond {
                test,
                consequent,
                alternate,
            } => match self.eval_bool(test, depth + 1) {
                Some(true) => self.eval_val(consequent, depth + 1),
                Some(false) => self.eval_val(alternate, depth + 1),
                None => {
                    let a = self.eval_val(consequent, depth + 1)?;
                    let b = self.eval_val(alternate, depth + 1)?;
                    match (&a, &b) {
                        (ConstVal::Num(x), ConstVal::Num(y)) if x == y => Some(a),
                        (ConstVal::Bool(x), ConstVal::Bool(y)) if x == y => Some(a),
                        (ConstVal::Str(x), ConstVal::Str(y)) if x == y => Some(a),
                        _ => None,
                    }
                }
            },
            _ => None,
        }
    }

    fn collect_logic_terms<'b>(expr: &'b Expr, op: BinOp, out: &mut Vec<&'b Expr>, depth: usize) {
        if depth > super::protocol::MAX_AST_DEPTH {
            return;
        }
        if let ExprKind::Binary {
            op: bop,
            left,
            right,
        } = &expr.kind
            && *bop == op
        {
            Self::collect_logic_terms(left, op, out, depth + 1);
            Self::collect_logic_terms(right, op, out, depth + 1);
            return;
        }
        out.push(expr);
    }

    fn eval_bool_and(&mut self, left: &Expr, right: &Expr, depth: usize) -> Option<bool> {
        let mut terms = Vec::new();
        Self::collect_logic_terms(left, BinOp::And, &mut terms, depth);
        Self::collect_logic_terms(right, BinOp::And, &mut terms, depth);
        let mut pos = HashSet::new();
        let mut neg = HashSet::new();
        let mut all_true = true;
        for term in terms {
            if let Some(b) = self.eval_bool(term, depth + 1) {
                if !b {
                    return Some(false);
                }
            } else {
                all_true = false;
                if let ExprKind::Unary { op: UnOp::Not, arg } = &term.kind {
                    let s = expr_sig(arg);
                    if pos.contains(&s) {
                        return Some(false); // contradiction: x && !x
                    }
                    neg.insert(s);
                } else {
                    let s = expr_sig(term);
                    if neg.contains(&s) {
                        return Some(false); // contradiction: !x && x
                    }
                    pos.insert(s);
                }
            }
        }
        all_true.then_some(true)
    }

    fn eval_bool_or(&mut self, left: &Expr, right: &Expr, depth: usize) -> Option<bool> {
        let mut terms = Vec::new();
        Self::collect_logic_terms(left, BinOp::Or, &mut terms, depth);
        Self::collect_logic_terms(right, BinOp::Or, &mut terms, depth);
        let mut pos = HashSet::new();
        let mut neg = HashSet::new();
        let mut all_false = true;
        for term in terms {
            if let Some(b) = self.eval_bool(term, depth + 1) {
                if b {
                    return Some(true);
                }
            } else {
                all_false = false;
                if let ExprKind::Unary { op: UnOp::Not, arg } = &term.kind {
                    let s = expr_sig(arg);
                    if pos.contains(&s) {
                        return Some(true); // tautology: x || !x
                    }
                    neg.insert(s);
                } else {
                    let s = expr_sig(term);
                    if neg.contains(&s) {
                        return Some(true); // tautology: !x || x
                    }
                    pos.insert(s);
                }
            }
        }
        all_false.then_some(false)
    }

    fn eval_bool(&mut self, expr: &Expr, depth: usize) -> Option<bool> {
        match self.eval_val(expr, depth)? {
            ConstVal::Bool(b) => Some(b),
            _ => None,
        }
    }

    fn eval_num(&mut self, expr: &Expr) -> Option<f64> {
        match self.eval_val(expr, 0)? {
            ConstVal::Num(n) => Some(n),
            _ => None,
        }
    }

    fn eval_str(&mut self, expr: &Expr) -> Option<String> {
        match self.eval_val(expr, 0)? {
            ConstVal::Str(s) => Some(s),
            _ => None,
        }
    }

    fn resolve_attr_str(&mut self, value: &AttrValue) -> Option<String> {
        match value {
            AttrValue::Str(s) => self.charge_str(s),
            AttrValue::Expr(e) => self.eval_str(e),
            AttrValue::Handler(_) => None,
        }
    }
}

#[derive(Clone)]
struct GuardEntry {
    polarity: bool,
    test_sig: u64,
    test_deps_sig: u64,
    slots: Vec<DepSlotRef>,
}

struct ScopeCtx<'a> {
    dep_map: HashMap<&'a str, DepEntry<'a>>,
    comp_path: Option<String>,
    comp_call_chain_sig: u64,
    props_param: Option<&'a str>,
    caller_props: HashMap<String, PropDepInfo>,
}

struct DeclCollector<'a> {
    comp_map: HashMap<&'a str, &'a ComponentDef>,
    out: Vec<DeclaredInput>,
    call_stack: HashSet<String>,
    deadline: Option<Instant>,
    cancelled: Option<&'a AtomicBool>,
}

impl<'a> DeclCollector<'a> {
    #[allow(clippy::too_many_arguments)]
    fn collect_expr(
        &mut self,
        expr: &'a Expr,
        comp_path: Option<&str>,
        comp_call_chain_sig: u64,
        parent_path: Option<&str>,
        parent_expr_sig: u64,
        ancestor_deps_sig: u64,
        ancestor_dep_slots: &[DepSlotRef],
        depth: usize,
        call_depth: usize,
        eval: &mut ConstEval<'a>,
        scope: &ScopeCtx<'a>,
        guards: &mut Vec<GuardEntry>,
    ) {
        if depth > super::protocol::MAX_AST_DEPTH {
            return;
        }
        match &expr.kind {
            ExprKind::Jsx(node) => self.collect_jsx(
                node,
                comp_path,
                comp_call_chain_sig,
                parent_path,
                parent_expr_sig,
                ancestor_deps_sig,
                ancestor_dep_slots,
                depth,
                call_depth,
                eval,
                scope,
                guards,
            ),
            ExprKind::Cond {
                test,
                consequent,
                alternate,
            } => match eval.eval_bool(test, 0) {
                Some(true) => self.collect_expr(
                    consequent,
                    comp_path,
                    comp_call_chain_sig,
                    parent_path,
                    parent_expr_sig,
                    ancestor_deps_sig,
                    ancestor_dep_slots,
                    depth + 1,
                    call_depth,
                    eval,
                    scope,
                    guards,
                ),
                Some(false) => self.collect_expr(
                    alternate,
                    comp_path,
                    comp_call_chain_sig,
                    parent_path,
                    parent_expr_sig,
                    ancestor_deps_sig,
                    ancestor_dep_slots,
                    depth + 1,
                    call_depth,
                    eval,
                    scope,
                    guards,
                ),
                None => {
                    let test_sig = expr_sig(test);
                    let (test_deps_sig, test_slots) = hash_transitive_deps(&[test], scope);
                    guards.push(GuardEntry {
                        polarity: true,
                        test_sig,
                        test_deps_sig,
                        slots: test_slots.clone(),
                    });
                    self.collect_expr(
                        consequent,
                        comp_path,
                        comp_call_chain_sig,
                        parent_path,
                        parent_expr_sig,
                        ancestor_deps_sig,
                        ancestor_dep_slots,
                        depth + 1,
                        call_depth,
                        eval,
                        scope,
                        guards,
                    );
                    guards.pop();
                    guards.push(GuardEntry {
                        polarity: false,
                        test_sig,
                        test_deps_sig,
                        slots: test_slots,
                    });
                    self.collect_expr(
                        alternate,
                        comp_path,
                        comp_call_chain_sig,
                        parent_path,
                        parent_expr_sig,
                        ancestor_deps_sig,
                        ancestor_dep_slots,
                        depth + 1,
                        call_depth,
                        eval,
                        scope,
                        guards,
                    );
                    guards.pop();
                }
            },
            ExprKind::Array(items) => {
                for it in items {
                    self.collect_expr(
                        it,
                        comp_path,
                        comp_call_chain_sig,
                        parent_path,
                        parent_expr_sig,
                        ancestor_deps_sig,
                        ancestor_dep_slots,
                        depth + 1,
                        call_depth,
                        eval,
                        scope,
                        guards,
                    );
                }
            }
            ExprKind::Binary { op, left, right } => {
                let left_bool = eval.eval_bool(left, 0);
                self.collect_expr(
                    left,
                    comp_path,
                    comp_call_chain_sig,
                    parent_path,
                    parent_expr_sig,
                    ancestor_deps_sig,
                    ancestor_dep_slots,
                    depth + 1,
                    call_depth,
                    eval,
                    scope,
                    guards,
                );
                let skip_right = matches!(op, BinOp::And) && left_bool == Some(false)
                    || matches!(op, BinOp::Or) && left_bool == Some(true);
                if !skip_right {
                    self.collect_expr(
                        right,
                        comp_path,
                        comp_call_chain_sig,
                        parent_path,
                        parent_expr_sig,
                        ancestor_deps_sig,
                        ancestor_dep_slots,
                        depth + 1,
                        call_depth,
                        eval,
                        scope,
                        guards,
                    );
                }
            }
            ExprKind::Unary { arg, .. } => self.collect_expr(
                arg,
                comp_path,
                comp_call_chain_sig,
                parent_path,
                parent_expr_sig,
                ancestor_deps_sig,
                ancestor_dep_slots,
                depth + 1,
                call_depth,
                eval,
                scope,
                guards,
            ),
            _ => {}
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn collect_jsx(
        &mut self,
        node: &'a JsxNode,
        comp_path: Option<&str>,
        comp_call_chain_sig: u64,
        parent_path: Option<&str>,
        parent_expr_sig: u64,
        ancestor_deps_sig: u64,
        ancestor_dep_slots: &[DepSlotRef],
        depth: usize,
        call_depth: usize,
        eval: &mut ConstEval<'a>,
        scope: &ScopeCtx<'a>,
        guards: &mut Vec<GuardEntry>,
    ) {
        if depth > super::protocol::MAX_AST_DEPTH {
            return;
        }
        let key_attr = node.attrs.iter().find(|a| a.name == "key");
        let resolved_key = if depth == 1 && node.tag == "Panel" {
            Some("root".to_owned())
        } else {
            key_attr.and_then(|a| eval.resolve_attr_str(&a.value))
        };
        let key_expr_sig = key_attr.map(|a| match &a.value {
            AttrValue::Str(s) => {
                let mut h: u64 = 0xcbf2_9ce4_8422_2325;
                fnv_tag_len(&mut h, 0x05, s.as_bytes());
                h
            }
            AttrValue::Expr(e) => expr_sig(e),
            AttrValue::Handler(_) => 0,
        });
        let (key_deps_sig, key_dep_slots) = match key_attr.map(|a| &a.value) {
            Some(AttrValue::Expr(e)) => hash_transitive_deps(&[e], scope),
            _ => (0, Vec::new()),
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
            let mut next_comp_call_chain_sig = comp_call_chain_sig;
            fnv_tag_len(
                &mut next_comp_call_chain_sig,
                0x62,
                target_comp.name.as_bytes(),
            );
            fnv_write(
                &mut next_comp_call_chain_sig,
                &key_expr_sig.unwrap_or(0).to_le_bytes(),
            );
            let mut next_parent_expr_sig = parent_expr_sig;
            fnv_tag_len(&mut next_parent_expr_sig, 0x60, target_comp.name.as_bytes());
            fnv_write(
                &mut next_parent_expr_sig,
                &key_expr_sig.unwrap_or(0).to_le_bytes(),
            );
            let mut next_ancestor_deps_sig = ancestor_deps_sig;
            fnv_write(&mut next_ancestor_deps_sig, &key_deps_sig.to_le_bytes());
            let mut next_ancestor_dep_slots = ancestor_dep_slots.to_vec();
            for sl in key_dep_slots {
                push_unique_slot(&mut next_ancestor_dep_slots, sl);
            }
            let mut next_prop_env = HashMap::new();
            let mut next_caller_props = HashMap::new();
            for attr in &node.attrs {
                if attr.name == "key" {
                    continue;
                }
                if let Some(s) = eval.resolve_attr_str(&attr.value) {
                    next_prop_env.insert(attr.name.clone(), s);
                }
                let p_info = match &attr.value {
                    AttrValue::Str(s) => {
                        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
                        fnv_tag_len(&mut h, 0x05, s.as_bytes());
                        PropDepInfo {
                            expr_sig: h,
                            deps_sig: 0,
                            slots: Vec::new(),
                        }
                    }
                    AttrValue::Expr(e) => {
                        let (deps_sig, slots) = hash_transitive_deps(&[e], scope);
                        PropDepInfo {
                            expr_sig: expr_sig(e),
                            deps_sig,
                            slots,
                        }
                    }
                    AttrValue::Handler(_) => PropDepInfo {
                        expr_sig: 0,
                        deps_sig: 0,
                        slots: Vec::new(),
                    },
                };
                next_caller_props.insert(attr.name.clone(), p_info);
            }
            let mut child_eval = ConstEval::new(
                &target_comp.decls,
                target_comp.props_param.as_deref(),
                next_prop_env,
                self.deadline,
                self.cancelled,
            );
            let child_scope = ScopeCtx {
                dep_map: build_dep_map(&target_comp.decls),
                comp_path: next_comp_path.clone(),
                comp_call_chain_sig: next_comp_call_chain_sig,
                props_param: target_comp.props_param.as_deref(),
                caller_props: next_caller_props,
            };
            self.call_stack.insert(target_comp.name.clone());
            self.collect_jsx(
                &target_comp.body,
                next_comp_path.as_deref(),
                next_comp_call_chain_sig,
                next_comp_path.as_deref(),
                next_parent_expr_sig,
                next_ancestor_deps_sig,
                &next_ancestor_dep_slots,
                depth,
                call_depth + 1,
                &mut child_eval,
                &child_scope,
                guards,
            );
            self.call_stack.remove(&target_comp.name);
            return;
        }

        if is_input_primitive(&node.tag) {
            let mut dep_exprs: Vec<&Expr> = Vec::new();
            if let Some(ka) = key_attr
                && let AttrValue::Expr(e) = &ka.value
            {
                dep_exprs.push(e);
            }
            let mut find_bound = |name: &str| -> DeclaredBound {
                match node.attrs.iter().find(|a| a.name == name) {
                    None => DeclaredBound::Missing,
                    Some(attr) => match &attr.value {
                        AttrValue::Expr(e) => {
                            dep_exprs.push(e);
                            match eval.eval_num(e) {
                                Some(n) => DeclaredBound::Literal(n),
                                None => DeclaredBound::Dynamic(expr_sig(e)),
                            }
                        }
                        _ => DeclaredBound::Dynamic(0),
                    },
                }
            };
            let min_b = if node.tag == "Slider" {
                find_bound("min")
            } else {
                DeclaredBound::Missing
            };
            let max_b = if node.tag == "Slider" {
                find_bound("max")
            } else {
                DeclaredBound::Missing
            };
            let step_b = if node.tag == "Slider" {
                find_bound("step")
            } else {
                DeclaredBound::Missing
            };
            let options = if node.tag == "Segments" {
                match node.attrs.iter().find(|a| a.name == "options") {
                    None => DeclaredOptions::Missing,
                    Some(attr) => match &attr.value {
                        AttrValue::Expr(e) => {
                            dep_exprs.push(e);
                            if let ExprKind::Array(items) = &e.kind {
                                let mut vals = Vec::with_capacity(items.len());
                                let mut all_literal = !items.is_empty();
                                for it in items {
                                    if let ExprKind::Object(entries) = &it.kind
                                        && let Some((_, ve)) =
                                            entries.iter().find(|(ek, _)| ek == "value")
                                        && let Some(vs) = eval.eval_str(ve)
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
                                    DeclaredOptions::Dynamic(expr_sig(e))
                                }
                            } else {
                                DeclaredOptions::Dynamic(expr_sig(e))
                            }
                        }
                        _ => DeclaredOptions::Dynamic(0),
                    },
                }
            } else {
                DeclaredOptions::Missing
            };
            let mut guard_sig: u64 = 0xcbf2_9ce4_8422_2325;
            fnv_tag_count(&mut guard_sig, 0x40, guards.len());
            let mut dep_slots = ancestor_dep_slots.to_vec();
            for g in guards.iter() {
                fnv_write(&mut guard_sig, &[u8::from(g.polarity)]);
                fnv_write(&mut guard_sig, &g.test_sig.to_le_bytes());
                fnv_write(&mut guard_sig, &g.test_deps_sig.to_le_bytes());
                for sl in &g.slots {
                    push_unique_slot(&mut dep_slots, sl.clone());
                }
            }
            let (local_deps_sig, local_dep_slots) = hash_transitive_deps(&dep_exprs, scope);
            for sl in local_dep_slots {
                push_unique_slot(&mut dep_slots, sl);
            }
            let mut deps_sig = local_deps_sig;
            fnv_write(&mut deps_sig, &ancestor_deps_sig.to_le_bytes());
            self.out.push(DeclaredInput {
                site_id: node.site_id,
                comp_path: comp_path.map(str::to_owned),
                comp_call_chain_sig,
                parent_path: parent_path.map(str::to_owned),
                parent_expr_sig,
                parent_deps_sig: ancestor_deps_sig,
                key: resolved_key.clone(),
                key_expr_sig,
                node_type: node.tag.clone(),
                state_binding: node.state_binding.as_ref().map(|(name, _)| name.clone()),
                min: min_b,
                max: max_b,
                step: step_b,
                options,
                guard_sig,
                deps_sig,
                dep_slots,
            });
        }

        let next_parent_path = match (parent_path, resolved_key.as_deref()) {
            (Some(""), Some(k)) => Some(format!("{}\0{k}", node.tag)),
            (Some(pp), Some(k)) => Some(format!("{pp}\0{}\0{k}", node.tag)),
            _ => None,
        };
        let mut next_parent_expr_sig = parent_expr_sig;
        fnv_tag_len(&mut next_parent_expr_sig, 0x61, node.tag.as_bytes());
        fnv_write(
            &mut next_parent_expr_sig,
            &key_expr_sig.unwrap_or(0).to_le_bytes(),
        );
        let mut next_ancestor_deps_sig = ancestor_deps_sig;
        fnv_write(&mut next_ancestor_deps_sig, &key_deps_sig.to_le_bytes());
        let mut next_ancestor_dep_slots = ancestor_dep_slots.to_vec();
        for sl in key_dep_slots {
            push_unique_slot(&mut next_ancestor_dep_slots, sl);
        }
        for ch in &node.children {
            match ch {
                JsxChild::Jsx(c) => self.collect_jsx(
                    c,
                    comp_path,
                    comp_call_chain_sig,
                    next_parent_path.as_deref(),
                    next_parent_expr_sig,
                    next_ancestor_deps_sig,
                    &next_ancestor_dep_slots,
                    depth + 1,
                    call_depth,
                    eval,
                    scope,
                    guards,
                ),
                JsxChild::Expr(e) => self.collect_expr(
                    e,
                    comp_path,
                    comp_call_chain_sig,
                    next_parent_path.as_deref(),
                    next_parent_expr_sig,
                    next_ancestor_deps_sig,
                    &next_ancestor_dep_slots,
                    depth + 1,
                    call_depth,
                    eval,
                    scope,
                    guards,
                ),
                JsxChild::KeyedMap { body, .. } => self.collect_jsx(
                    body,
                    comp_path,
                    comp_call_chain_sig,
                    next_parent_path.as_deref(),
                    next_parent_expr_sig,
                    next_ancestor_deps_sig,
                    &next_ancestor_dep_slots,
                    depth + 1,
                    call_depth,
                    eval,
                    scope,
                    guards,
                ),
                JsxChild::Text(..) => {}
            }
        }
    }
}

fn collect_declared_inputs_from_program(
    program: &Program,
    deadline: Option<Instant>,
    cancelled: Option<&AtomicBool>,
) -> Vec<DeclaredInput> {
    let mut comp_map = HashMap::new();
    for comp in &program.components {
        comp_map.insert(comp.name.as_str(), comp);
    }
    let mut eval = ConstEval::new(
        &program.app.decls,
        None,
        HashMap::new(),
        deadline,
        cancelled,
    );
    let root_scope = ScopeCtx {
        dep_map: build_dep_map(&program.app.decls),
        comp_path: Some("App\0root".to_owned()),
        comp_call_chain_sig: 0xcbf2_9ce4_8422_2325,
        props_param: None,
        caller_props: HashMap::new(),
    };
    let mut collector = DeclCollector {
        comp_map,
        out: Vec::new(),
        call_stack: HashSet::new(),
        deadline,
        cancelled,
    };
    let mut guards = Vec::new();
    collector.call_stack.insert("App".to_owned());
    collector.collect_jsx(
        &program.app.body,
        Some("App\0root"),
        0xcbf2_9ce4_8422_2325,
        Some(""),
        0xcbf2_9ce4_8422_2325,
        0xcbf2_9ce4_8422_2325,
        &[],
        1,
        1,
        &mut eval,
        &root_scope,
        &mut guards,
    );
    collector.out
}

#[cfg(test)]
pub fn const_eval_cache_stats_for_test(
    source: &str,
    root_name: &str,
) -> Option<(usize, usize, usize, bool)> {
    let ParseOutcome::Complete(program) =
        parse_program_with_budget(source, false, None, None).ok()?
    else {
        return None;
    };
    let mut eval = ConstEval::new(&program.app.decls, None, HashMap::new(), None, None);
    let resolved = eval.resolve_ident(root_name).is_some();
    let max_utf16 = eval
        .cache
        .values()
        .filter_map(|v| match v {
            Some(ConstVal::Str(s)) => Some(s.encode_utf16().count()),
            _ => None,
        })
        .max()
        .unwrap_or(0);
    let total_bytes: usize = eval
        .cache
        .values()
        .filter_map(|v| match v {
            Some(ConstVal::Str(s)) => Some(s.len()),
            _ => None,
        })
        .sum();
    Some((eval.cache.len(), max_utf16, total_bytes, resolved))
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
