//! Incremental streaming JSX compiler with persisted lexical scan state,
//! checkpointed prefix tracking, and strict EOF re-validation.

use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

use super::emit::emit_program;
use super::lexer::{LexOutcome, Lexer};
use super::parser::{JsxChild, JsxNode, ParseOutcome, parse_program_with_budget};
use super::protocol::{
    Diagnostic, HookSig, MAX_SOURCE_BYTES, SpanMap, UiFailure, is_container_primitive,
};

#[derive(Debug, Clone)]
pub struct Bundle {
    pub js: String,
    pub source_end: u32,
    pub provisional: bool,
    pub spans: Vec<SpanMap>,
    #[allow(dead_code)]
    pub diagnostics: Vec<Diagnostic>,
    pub hooks: Vec<HookSig>,
}

#[derive(Debug, Clone)]
pub enum CompileStep {
    NeedMore,
    Unchanged,
    Candidate(Bundle),
}

#[derive(Debug, Clone, Default)]
struct ScanState {
    in_string: bool,
    string_escaped: bool,
    brace_depth: i32,
    paren_depth: i32,
    bracket_depth: i32,
    in_tag_open: bool,
    in_tag_close: bool,
    in_jsx_text: bool,
    pending_lt: bool,
    jsx_tag_depth: i32,
    prev_byte: u8,
    panel_tail: [u8; 6],
    panel_tail_len: usize,
    last_significant_close: bool,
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
            let bundle = Bundle {
                js: emitted.js.clone(),
                source_end: self.source.len() as u32,
                provisional: false,
                spans: emitted.spans,
                diagnostics: program.diagnostics,
                hooks: program.hooks,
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
            if !self.has_seen_panel_open {
                if self.scan.panel_tail_len < self.scan.panel_tail.len() {
                    self.scan.panel_tail[self.scan.panel_tail_len] = b;
                    self.scan.panel_tail_len += 1;
                } else {
                    self.scan.panel_tail.rotate_left(1);
                    self.scan.panel_tail[5] = b;
                }
                if self.scan.panel_tail_len == 6 && &self.scan.panel_tail == b"<Panel" {
                    self.has_seen_panel_open = true;
                }
            }
            if self.scan.pending_lt {
                self.scan.pending_lt = false;
                if b == b'/' {
                    self.scan.in_tag_close = true;
                    self.scan.in_tag_open = false;
                    self.scan.in_jsx_text = false;
                    self.scan.jsx_tag_depth = (self.scan.jsx_tag_depth - 1).max(0);
                    boundary = true;
                } else if b.is_ascii_uppercase() {
                    self.scan.in_tag_open = true;
                    self.scan.in_tag_close = false;
                    self.scan.in_jsx_text = false;
                    boundary = true;
                }
            }
            if self.scan.in_string {
                if self.scan.string_escaped {
                    self.scan.string_escaped = false;
                } else if b == b'\\' {
                    self.scan.string_escaped = true;
                } else if b == b'"' {
                    self.scan.in_string = false;
                    if self.has_seen_panel_open {
                        boundary = true;
                    }
                }
            } else if self.scan.in_jsx_text && !self.scan.in_tag_open && !self.scan.in_tag_close {
                // Inside JSX text content (`<Text>say "ok</Text>`), quotes are plain text.
                match b {
                    b'<' => {
                        self.scan.pending_lt = true;
                    }
                    b'{' => {
                        self.scan.in_jsx_text = false;
                        self.scan.brace_depth += 1;
                    }
                    _ => {}
                }
            } else {
                match b {
                    b'"' => {
                        self.scan.in_string = true;
                        self.scan.string_escaped = false;
                    }
                    b'{' => self.scan.brace_depth += 1,
                    b'}' => {
                        self.scan.brace_depth -= 1;
                        if self.scan.jsx_tag_depth > 0
                            && !self.scan.in_tag_open
                            && !self.scan.in_tag_close
                        {
                            self.scan.in_jsx_text = true;
                        }
                        if self.has_seen_panel_open || self.scan.brace_depth == 0 {
                            boundary = true;
                        }
                    }
                    b'(' => self.scan.paren_depth += 1,
                    b')' => {
                        self.scan.paren_depth -= 1;
                        if self.has_seen_panel_open {
                            boundary = true;
                        }
                    }
                    b'[' => self.scan.bracket_depth += 1,
                    b']' => {
                        self.scan.bracket_depth -= 1;
                        if self.has_seen_panel_open {
                            boundary = true;
                        }
                    }
                    b'<' => {
                        self.scan.pending_lt = true;
                    }
                    b'>' => {
                        if self.scan.in_tag_close {
                            self.scan.in_tag_close = false;
                            if self.scan.jsx_tag_depth > 0 {
                                self.scan.in_jsx_text = true;
                            }
                            self.scan.last_significant_close = true;
                            boundary = true;
                        } else if self.scan.in_tag_open {
                            self.scan.in_tag_open = false;
                            if self.scan.prev_byte != b'/' && self.scan.prev_byte != b'=' {
                                self.scan.jsx_tag_depth += 1;
                                self.scan.in_jsx_text = true;
                            } else if self.scan.jsx_tag_depth > 0 {
                                self.scan.in_jsx_text = true;
                            }
                            self.scan.last_significant_close = true;
                            boundary = true;
                        }
                    }
                    b'\'' | b'`' => boundary = true,
                    b'/' if bytes.get(i + 1).is_some_and(|n| *n == b'/' || *n == b'*') => {
                        boundary = true;
                    }
                    _ => {}
                }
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
