//! Incremental streaming JSX compiler with checkpointed prefixes and strict EOF re-validation.

use super::emit::emit_program;
use super::lexer::{LexOutcome, Lexer};
use super::parser::{ParseOutcome, parse_program};
use super::protocol::{Diagnostic, HookSig, MAX_SOURCE_BYTES, SpanMap, UiFailure};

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

pub struct StreamingCompiler {
    source: String,
    last_emitted_js: Option<String>,
    last_emitted_provisional: Option<bool>,
    scanned_bytes: usize,
    in_string: bool,
    string_escaped: bool,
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
            last_emitted_js: None,
            last_emitted_provisional: None,
            scanned_bytes: 0,
            in_string: false,
            string_escaped: false,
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
        self.last_emitted_js = None;
        self.last_emitted_provisional = None;
        self.scanned_bytes = 0;
        self.in_string = false;
        self.string_escaped = false;
    }

    /// Incrementally advances the monotonic UTF-8 source buffer and returns
    /// either `NeedMore`, `Unchanged`, or a validated `Candidate(Bundle)`.
    pub fn push(&mut self, offset: u32, chunk: &str, eof: bool) -> Result<CompileStep, UiFailure> {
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
        // Reject lone surrogate-like replacement issues cannot exist in valid UTF-8 &str,
        // and reject control NUL bytes immediately.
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
            let outcome = parse_program(&self.source, false)?;
            let ParseOutcome::Complete(program) = outcome else {
                return Err(UiFailure::new(
                    "ui.compiler",
                    "E_UNEXPECTED_EOF",
                    "final frame is incomplete",
                ));
            };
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

        // Fast incremental string-continuation tracking so long chunked strings
        // do not repeatedly re-parse the entire buffer per byte.
        let prev_in_string = self.in_string;
        self.scan_string_state(chunk);
        if prev_in_string && self.in_string && self.last_emitted_js.is_some() {
            return Ok(CompileStep::Unchanged);
        }

        // Quick bail when chunk is pure whitespace and we already have a frame.
        if chunk.trim().is_empty() && self.last_emitted_js.is_some() {
            return Ok(CompileStep::Unchanged);
        }

        // Parse read-only prefix candidate with provisional container auto-closure.
        match parse_program(&self.source, true)? {
            ParseOutcome::NeedMore => Ok(CompileStep::NeedMore),
            ParseOutcome::Complete(program) => {
                // Empty Panel provisional frames are never emitted.
                if program.app.body.children.is_empty() {
                    return Ok(CompileStep::NeedMore);
                }
                let emitted = emit_program(&program);
                let is_prov = program.provisional;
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

    fn scan_string_state(&mut self, chunk: &str) {
        for b in chunk.bytes() {
            if self.in_string {
                if self.string_escaped {
                    self.string_escaped = false;
                } else if b == b'\\' {
                    self.string_escaped = true;
                } else if b == b'"' {
                    self.in_string = false;
                }
            } else if b == b'"' {
                self.in_string = true;
                self.string_escaped = false;
            }
        }
        self.scanned_bytes += chunk.len();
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
