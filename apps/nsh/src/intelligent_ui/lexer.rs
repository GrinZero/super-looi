//! Mode-aware bounded lexer for Intelligent UI v1 closed JSX grammar.
//! Supports incremental streaming boundaries by distinguishing recoverable
//! incomplete tokens from deterministic syntax/security errors.

use super::protocol::{MAX_TOKENS, UiFailure};

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LexMode {
    Code,
    Tag,
    AttrString,
    Text,
    Expr,
    String,
    CloseTag,
}

#[derive(Debug, Clone, PartialEq)]
pub enum TokenKind {
    Ident(String),
    Number(f64),
    Str(String),
    Text(String),
    LParen,
    RParen,
    LBrace,
    RBrace,
    LBracket,
    RBracket,
    Comma,
    Colon,
    Semi,
    Dot,
    Question,
    Arrow,
    Assign,
    EqEqEq,
    NotEqEq,
    Lt,
    Le,
    Gt,
    Ge,
    Plus,
    Minus,
    Star,
    Slash,
    Percent,
    Bang,
    AndAnd,
    OrOr,
    TagCloseOpen, // </
    TagSelfClose, // />
    Eof,
}

#[derive(Debug, Clone)]
pub struct Token {
    pub kind: TokenKind,
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Clone)]
pub enum LexOutcome {
    Token(Token),
    Incomplete { reason: &'static str, start: usize },
    Error(UiFailure),
}

/// Computes 1-based Unicode scalar `(line, column)` preserving original newlines.
pub fn line_col(source: &str, byte_offset: usize) -> (u32, u32) {
    let mut clamped = byte_offset.min(source.len());
    while clamped > 0 && !source.is_char_boundary(clamped) {
        clamped -= 1;
    }
    let mut line = 1u32;
    let mut col = 1u32;
    for ch in source[..clamped].chars() {
        if ch == '\n' {
            line += 1;
            col = 1;
        } else {
            col += 1;
        }
    }
    (line, col)
}

#[derive(Debug, Clone)]
pub struct Lexer<'a> {
    pub source: &'a str,
    pub pos: usize,
    pub tokens_emitted: usize,
    pub mode: LexMode,
}

impl<'a> Lexer<'a> {
    pub fn new(source: &'a str) -> Self {
        Self {
            source,
            pos: 0,
            tokens_emitted: 0,
            mode: LexMode::Code,
        }
    }

    pub fn cursor(&self) -> (usize, usize, LexMode) {
        (self.pos, self.tokens_emitted, self.mode)
    }

    pub fn restore(&mut self, cursor: (usize, usize, LexMode)) {
        self.pos = cursor.0;
        self.tokens_emitted = cursor.1;
        self.mode = cursor.2;
    }

    fn err(&self, start: usize, code: &str, reason: impl Into<String>) -> LexOutcome {
        let (line, col) = line_col(self.source, start);
        LexOutcome::Error(UiFailure::at("ui.lexer", code, reason, line, col, None))
    }

    fn bump_token(&mut self, kind: TokenKind, start: usize) -> LexOutcome {
        self.tokens_emitted += 1;
        if self.tokens_emitted > MAX_TOKENS {
            return self.err(
                start,
                "E_LIMIT_EXCEEDED",
                format!("token count exceeds {MAX_TOKENS}"),
            );
        }
        LexOutcome::Token(Token {
            kind,
            start,
            end: self.pos,
        })
    }

    pub fn skip_ws(&mut self) {
        let bytes = self.source.as_bytes();
        while self.pos < bytes.len() {
            match bytes[self.pos] {
                b' ' | b'\t' | b'\r' | b'\n' => self.pos += 1,
                _ => break,
            }
        }
    }

    fn peek_byte(&self) -> Option<u8> {
        self.source.as_bytes().get(self.pos).copied()
    }

    fn peek_byte_at(&self, offset: usize) -> Option<u8> {
        self.source.as_bytes().get(self.pos + offset).copied()
    }

    /// Reads a JSON double-quoted string with strict standard escapes.
    pub fn read_json_string(&mut self, start: usize) -> LexOutcome {
        self.mode = LexMode::String;
        debug_assert_eq!(self.peek_byte(), Some(b'"'));
        self.pos += 1;
        let bytes = self.source.as_bytes();
        while self.pos < bytes.len() {
            let b = bytes[self.pos];
            if b == b'\\' {
                if self.pos + 1 >= bytes.len() {
                    return LexOutcome::Incomplete {
                        reason: "incomplete escape in string",
                        start,
                    };
                }
                let esc = bytes[self.pos + 1];
                match esc {
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {
                        self.pos += 2;
                    }
                    b'u' => {
                        if self.pos + 6 > bytes.len() {
                            // Validate partial hex digits immediately so invalid escapes fail fast.
                            for &h in &bytes[self.pos + 2..] {
                                if !h.is_ascii_hexdigit() {
                                    return self.err(
                                        self.pos,
                                        "E_INVALID_ESCAPE",
                                        "invalid unicode escape digit",
                                    );
                                }
                            }
                            return LexOutcome::Incomplete {
                                reason: "incomplete unicode escape",
                                start,
                            };
                        }
                        if !bytes[self.pos + 2..self.pos + 6]
                            .iter()
                            .all(u8::is_ascii_hexdigit)
                        {
                            return self.err(
                                self.pos,
                                "E_INVALID_ESCAPE",
                                "invalid unicode escape sequence",
                            );
                        }
                        self.pos += 6;
                    }
                    _ => {
                        return self.err(
                            self.pos,
                            "E_INVALID_ESCAPE",
                            format!("unsupported escape sequence \\{}", esc as char),
                        );
                    }
                }
                continue;
            }
            if b == b'"' {
                self.pos += 1;
                let slice = &self.source[start..self.pos];
                return match serde_json::from_str::<String>(slice) {
                    Ok(decoded) => {
                        self.mode = LexMode::Code;
                        self.bump_token(TokenKind::Str(decoded), start)
                    }
                    Err(e) => self.err(start, "E_INVALID_STRING", e.to_string()),
                };
            }
            if b < 0x20 {
                return self.err(
                    self.pos,
                    "E_INVALID_STRING",
                    "unescaped control character in string literal",
                );
            }
            let ch = self.source[self.pos..].chars().next().unwrap();
            self.pos += ch.len_utf8();
        }
        LexOutcome::Incomplete {
            reason: "unterminated string literal",
            start,
        }
    }

    fn read_ident(&mut self, start: usize) -> LexOutcome {
        let bytes = self.source.as_bytes();
        while self.pos < bytes.len() {
            let b = bytes[self.pos];
            if b.is_ascii_alphanumeric() || b == b'_' {
                self.pos += 1;
            } else if b == b'\\' {
                return self.err(
                    self.pos,
                    "E_FORBIDDEN_SYNTAX",
                    "escaped identifiers are forbidden",
                );
            } else {
                break;
            }
        }
        let ident = self.source[start..self.pos].to_owned();
        self.bump_token(TokenKind::Ident(ident), start)
    }

    fn read_number(&mut self, start: usize) -> LexOutcome {
        let bytes = self.source.as_bytes();
        // Integer part
        if bytes[self.pos] == b'0' {
            self.pos += 1;
            if let Some(next) = self.peek_byte() {
                if next.is_ascii_digit() {
                    return self.err(start, "E_INVALID_NUMBER", "leading zero not allowed");
                }
                if matches!(next, b'x' | b'X' | b'b' | b'B' | b'o' | b'O') {
                    return self.err(
                        start,
                        "E_FORBIDDEN_SYNTAX",
                        "only decimal numbers are allowed",
                    );
                }
            }
        } else {
            while self.pos < bytes.len() && bytes[self.pos].is_ascii_digit() {
                self.pos += 1;
            }
        }
        // Fraction part
        if self.peek_byte() == Some(b'.') {
            self.pos += 1;
            if self.pos >= bytes.len() {
                return LexOutcome::Incomplete {
                    reason: "incomplete fractional number",
                    start,
                };
            }
            if !bytes[self.pos].is_ascii_digit() {
                return self.err(
                    start,
                    "E_INVALID_NUMBER",
                    "expected digit after decimal point",
                );
            }
            while self.pos < bytes.len() && bytes[self.pos].is_ascii_digit() {
                self.pos += 1;
            }
        }
        // Exponent part
        if matches!(self.peek_byte(), Some(b'e' | b'E')) {
            self.pos += 1;
            if self.pos >= bytes.len() {
                return LexOutcome::Incomplete {
                    reason: "incomplete exponent",
                    start,
                };
            }
            if matches!(self.peek_byte(), Some(b'+' | b'-')) {
                self.pos += 1;
                if self.pos >= bytes.len() {
                    return LexOutcome::Incomplete {
                        reason: "incomplete exponent sign",
                        start,
                    };
                }
            }
            if !bytes[self.pos].is_ascii_digit() {
                return self.err(start, "E_INVALID_NUMBER", "expected digit in exponent");
            }
            while self.pos < bytes.len() && bytes[self.pos].is_ascii_digit() {
                self.pos += 1;
            }
        }
        if let Some(b) = self.peek_byte()
            && (b.is_ascii_alphabetic() || b == b'_')
        {
            return self.err(
                self.pos,
                "E_INVALID_NUMBER",
                "unexpected suffix after number",
            );
        }
        let raw = &self.source[start..self.pos];
        match raw.parse::<f64>() {
            Ok(n) if n.is_finite() => self.bump_token(TokenKind::Number(n), start),
            _ => self.err(start, "E_INVALID_NUMBER", "number must be finite decimal"),
        }
    }

    pub fn next_code_token(&mut self) -> LexOutcome {
        self.mode = LexMode::Code;
        self.skip_ws();
        let start = self.pos;
        let Some(b) = self.peek_byte() else {
            return LexOutcome::Token(Token {
                kind: TokenKind::Eof,
                start,
                end: start,
            });
        };
        match b {
            b'"' => self.read_json_string(start),
            b'\'' => self.err(
                start,
                "E_FORBIDDEN_SYNTAX",
                "single-quoted strings are forbidden; use double quotes",
            ),
            b'`' => self.err(
                start,
                "E_FORBIDDEN_SYNTAX",
                "template literals are forbidden",
            ),
            b'(' => {
                self.pos += 1;
                self.bump_token(TokenKind::LParen, start)
            }
            b')' => {
                self.pos += 1;
                self.bump_token(TokenKind::RParen, start)
            }
            b'{' => {
                self.pos += 1;
                self.bump_token(TokenKind::LBrace, start)
            }
            b'}' => {
                self.pos += 1;
                self.bump_token(TokenKind::RBrace, start)
            }
            b'[' => {
                self.pos += 1;
                self.bump_token(TokenKind::LBracket, start)
            }
            b']' => {
                self.pos += 1;
                self.bump_token(TokenKind::RBracket, start)
            }
            b',' => {
                self.pos += 1;
                self.bump_token(TokenKind::Comma, start)
            }
            b':' => {
                self.pos += 1;
                self.bump_token(TokenKind::Colon, start)
            }
            b';' => {
                self.pos += 1;
                self.bump_token(TokenKind::Semi, start)
            }
            b'?' => {
                self.pos += 1;
                if self.peek_byte() == Some(b'?') || self.peek_byte() == Some(b'.') {
                    return self.err(
                        start,
                        "E_FORBIDDEN_SYNTAX",
                        "optional chaining and nullish coalescing are forbidden",
                    );
                }
                self.bump_token(TokenKind::Question, start)
            }
            b'.' => {
                if self.peek_byte_at(1) == Some(b'.') {
                    return self.err(
                        start,
                        "E_FORBIDDEN_SYNTAX",
                        "spread/rest syntax is forbidden",
                    );
                }
                self.pos += 1;
                self.bump_token(TokenKind::Dot, start)
            }
            b'+' => {
                if self.peek_byte_at(1) == Some(b'+') || self.peek_byte_at(1) == Some(b'=') {
                    return self.err(
                        start,
                        "E_FORBIDDEN_SYNTAX",
                        "increment and compound assignment are forbidden",
                    );
                }
                self.pos += 1;
                self.bump_token(TokenKind::Plus, start)
            }
            b'-' => {
                if self.peek_byte_at(1) == Some(b'-') || self.peek_byte_at(1) == Some(b'=') {
                    return self.err(
                        start,
                        "E_FORBIDDEN_SYNTAX",
                        "decrement and compound assignment are forbidden",
                    );
                }
                self.pos += 1;
                self.bump_token(TokenKind::Minus, start)
            }
            b'*' => {
                if self.peek_byte_at(1) == Some(b'*') || self.peek_byte_at(1) == Some(b'=') {
                    return self.err(
                        start,
                        "E_FORBIDDEN_SYNTAX",
                        "exponentiation and compound assignment are forbidden",
                    );
                }
                self.pos += 1;
                self.bump_token(TokenKind::Star, start)
            }
            b'%' => {
                if self.peek_byte_at(1) == Some(b'=') {
                    return self.err(
                        start,
                        "E_FORBIDDEN_SYNTAX",
                        "compound assignment is forbidden",
                    );
                }
                self.pos += 1;
                self.bump_token(TokenKind::Percent, start)
            }
            b'/' => match self.peek_byte_at(1) {
                None => LexOutcome::Incomplete {
                    reason: "incomplete '/' operator",
                    start,
                },
                Some(b'/') | Some(b'*') => self.err(
                    start,
                    "E_FORBIDDEN_SYNTAX",
                    "comments are forbidden in Intelligent UI source",
                ),
                Some(b'>') => {
                    self.pos += 2;
                    self.bump_token(TokenKind::TagSelfClose, start)
                }
                Some(b'=') => self.err(
                    start,
                    "E_FORBIDDEN_SYNTAX",
                    "compound assignment is forbidden",
                ),
                Some(_) => {
                    self.pos += 1;
                    self.bump_token(TokenKind::Slash, start)
                }
            },
            b'=' => match self.peek_byte_at(1) {
                None => LexOutcome::Incomplete {
                    reason: "incomplete '=' token",
                    start,
                },
                Some(b'>') => {
                    self.pos += 2;
                    self.bump_token(TokenKind::Arrow, start)
                }
                Some(b'=') => match self.peek_byte_at(2) {
                    None => LexOutcome::Incomplete {
                        reason: "incomplete '===' operator",
                        start,
                    },
                    Some(b'=') => {
                        self.pos += 3;
                        self.bump_token(TokenKind::EqEqEq, start)
                    }
                    Some(_) => self.err(
                        start,
                        "E_FORBIDDEN_SYNTAX",
                        "loose equality '==' is forbidden; use '==='",
                    ),
                },
                Some(_) => {
                    self.pos += 1;
                    self.bump_token(TokenKind::Assign, start)
                }
            },
            b'!' => match self.peek_byte_at(1) {
                None => LexOutcome::Incomplete {
                    reason: "incomplete '!' token",
                    start,
                },
                Some(b'=') => match self.peek_byte_at(2) {
                    None => LexOutcome::Incomplete {
                        reason: "incomplete '!==' operator",
                        start,
                    },
                    Some(b'=') => {
                        self.pos += 3;
                        self.bump_token(TokenKind::NotEqEq, start)
                    }
                    Some(_) => self.err(
                        start,
                        "E_FORBIDDEN_SYNTAX",
                        "loose inequality '!=' is forbidden; use '!=='",
                    ),
                },
                Some(_) => {
                    self.pos += 1;
                    self.bump_token(TokenKind::Bang, start)
                }
            },
            b'<' => match self.peek_byte_at(1) {
                None => LexOutcome::Incomplete {
                    reason: "incomplete '<' token",
                    start,
                },
                Some(b'=') => {
                    self.pos += 2;
                    self.bump_token(TokenKind::Le, start)
                }
                Some(b'/') => {
                    self.pos += 2;
                    self.bump_token(TokenKind::TagCloseOpen, start)
                }
                Some(b'<') => self.err(start, "E_FORBIDDEN_SYNTAX", "bitwise shift is forbidden"),
                Some(_) => {
                    self.pos += 1;
                    self.bump_token(TokenKind::Lt, start)
                }
            },
            b'>' => match self.peek_byte_at(1) {
                None => {
                    self.pos += 1;
                    self.bump_token(TokenKind::Gt, start)
                }
                Some(b'=') => {
                    self.pos += 2;
                    self.bump_token(TokenKind::Ge, start)
                }
                Some(b'>') => self.err(start, "E_FORBIDDEN_SYNTAX", "bitwise shift is forbidden"),
                Some(_) => {
                    self.pos += 1;
                    self.bump_token(TokenKind::Gt, start)
                }
            },
            b'&' => match self.peek_byte_at(1) {
                None => LexOutcome::Incomplete {
                    reason: "incomplete '&&' operator",
                    start,
                },
                Some(b'&') => {
                    self.pos += 2;
                    self.bump_token(TokenKind::AndAnd, start)
                }
                Some(_) => self.err(
                    start,
                    "E_FORBIDDEN_SYNTAX",
                    "bitwise '&' is forbidden; use '&&'",
                ),
            },
            b'|' => match self.peek_byte_at(1) {
                None => LexOutcome::Incomplete {
                    reason: "incomplete '||' operator",
                    start,
                },
                Some(b'|') => {
                    self.pos += 2;
                    self.bump_token(TokenKind::OrOr, start)
                }
                Some(_) => self.err(
                    start,
                    "E_FORBIDDEN_SYNTAX",
                    "bitwise '|' is forbidden; use '||'",
                ),
            },
            b'0'..=b'9' => self.read_number(start),
            b'a'..=b'z' | b'A'..=b'Z' => self.read_ident(start),
            b'_' | b'$' => self.err(
                start,
                "E_FORBIDDEN_SYNTAX",
                "identifiers must start with an ASCII letter",
            ),
            b'\\' => self.err(
                start,
                "E_FORBIDDEN_SYNTAX",
                "escaped identifiers are forbidden",
            ),
            _ => {
                let ch = self.source[start..].chars().next().unwrap();
                self.err(
                    start,
                    "E_UNEXPECTED_CHAR",
                    format!("unexpected character '{}'", ch),
                )
            }
        }
    }

    pub fn next_tag_token(&mut self) -> LexOutcome {
        self.mode = LexMode::Tag;
        self.skip_ws();
        let start = self.pos;
        let Some(b) = self.peek_byte() else {
            return LexOutcome::Token(Token {
                kind: TokenKind::Eof,
                start,
                end: start,
            });
        };
        match b {
            b'>' => {
                self.pos += 1;
                self.bump_token(TokenKind::Gt, start)
            }
            b'/' => match self.peek_byte_at(1) {
                None => LexOutcome::Incomplete {
                    reason: "incomplete self-closing tag",
                    start,
                },
                Some(b'>') => {
                    self.pos += 2;
                    self.bump_token(TokenKind::TagSelfClose, start)
                }
                Some(b'/') | Some(b'*') => self.err(
                    start,
                    "E_FORBIDDEN_SYNTAX",
                    "comments are forbidden inside JSX tags",
                ),
                Some(_) => self.err(
                    start,
                    "E_UNEXPECTED_CHAR",
                    "expected '/>' in JSX opening tag",
                ),
            },
            b'=' => {
                self.pos += 1;
                self.bump_token(TokenKind::Assign, start)
            }
            b'{' => {
                self.pos += 1;
                self.mode = LexMode::Expr;
                self.bump_token(TokenKind::LBrace, start)
            }
            b'"' => {
                self.mode = LexMode::AttrString;
                self.read_json_string(start)
            }
            b'\'' => self.err(
                start,
                "E_FORBIDDEN_SYNTAX",
                "single-quoted JSX attribute strings are forbidden",
            ),
            b'a'..=b'z' | b'A'..=b'Z' => self.read_ident(start),
            _ => {
                let ch = self.source[start..].chars().next().unwrap();
                self.err(
                    start,
                    "E_FORBIDDEN_SYNTAX",
                    format!("unexpected token '{}' in JSX tag", ch),
                )
            }
        }
    }

    pub fn next_jsx_child_token(&mut self) -> LexOutcome {
        self.mode = LexMode::Text;
        let start = self.pos;
        let Some(b) = self.peek_byte() else {
            return LexOutcome::Token(Token {
                kind: TokenKind::Eof,
                start,
                end: start,
            });
        };
        match b {
            b'<' => match self.peek_byte_at(1) {
                None => LexOutcome::Incomplete {
                    reason: "incomplete '<' in JSX",
                    start,
                },
                Some(b'/') => {
                    self.pos += 2;
                    self.mode = LexMode::CloseTag;
                    self.bump_token(TokenKind::TagCloseOpen, start)
                }
                Some(b'>') => self.err(
                    start,
                    "E_FORBIDDEN_SYNTAX",
                    "JSX fragments '<>' are forbidden",
                ),
                Some(_) => {
                    self.pos += 1;
                    self.mode = LexMode::Tag;
                    self.bump_token(TokenKind::Lt, start)
                }
            },
            b'{' => {
                self.pos += 1;
                self.mode = LexMode::Expr;
                self.bump_token(TokenKind::LBrace, start)
            }
            b'}' => self.err(start, "E_UNEXPECTED_CHAR", "unexpected '}' in JSX text"),
            _ => {
                while self.pos < self.source.len() {
                    let cur = self.source.as_bytes()[self.pos];
                    if cur == b'<' || cur == b'{' || cur == b'}' {
                        break;
                    }
                    if cur == b'>' {
                        return self.err(
                            self.pos,
                            "E_UNEXPECTED_CHAR",
                            "unexpected '>' in JSX text",
                        );
                    }
                    let ch = self.source[self.pos..].chars().next().unwrap();
                    self.pos += ch.len_utf8();
                }
                let text = self.source[start..self.pos].to_owned();
                self.bump_token(TokenKind::Text(text), start)
            }
        }
    }

    pub fn peek_code_token(&mut self) -> LexOutcome {
        let saved = self.cursor();
        let out = self.next_code_token();
        self.restore(saved);
        out
    }

    #[allow(dead_code)]
    pub fn peek_tag_token(&mut self) -> LexOutcome {
        let saved = self.cursor();
        let out = self.next_tag_token();
        self.restore(saved);
        out
    }
}
