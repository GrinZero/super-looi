//! Bounded recursive-descent JSX parser, Pratt expression parser, streaming
//! provisional recovery, and static semantic validator for Intelligent UI v1.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use super::lexer::{LexOutcome, Lexer, Token, TokenKind, line_col};
use super::protocol::{
    ALLOWED_TOOLS, Diagnostic, HookSig, MAX_AST_DEPTH, MAX_CALL_DEPTH, MAX_COMPONENTS, MAX_HOOKS,
    MAX_INTERACTIVE_NODES, MAX_LABEL_SCALARS, MAX_SLIDER_STEPS, MAX_TEXT_SCALARS, MAX_TREE_DEPTH,
    MAX_TREE_NODES, MAX_UNIT_SCALARS, UiFailure, is_container_primitive, is_forbidden_key,
    is_input_primitive, is_interactive_primitive, is_primitive, is_valid_key, validate_https_url,
    validate_slider_alignment,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Span {
    pub start: u32,
    pub end: u32,
}

#[derive(Debug, Clone)]
pub struct Program {
    pub components: Vec<ComponentDef>,
    pub app: ComponentDef,
    pub hooks: Vec<HookSig>,
    pub diagnostics: Vec<Diagnostic>,
    pub provisional: bool,
}

#[derive(Debug, Clone)]
pub struct ComponentDef {
    pub name: String,
    #[allow(dead_code)]
    pub has_props: bool,
    pub props_param: Option<String>,
    pub decls: Vec<Decl>,
    pub body: JsxNode,
    pub span: Span,
    pub site_id: u32,
}

#[derive(Debug, Clone)]
pub enum Decl {
    Const {
        name: String,
        expr: Expr,
        span: Span,
        site_id: u32,
    },
    UseState {
        state_name: String,
        setter_name: String,
        init: DataVal,
        value_kind: String,
        hook_index: u32,
        span: Span,
        site_id: u32,
    },
    UseMemo {
        name: String,
        expr: Expr,
        deps: Vec<Expr>,
        hook_index: u32,
        span: Span,
        site_id: u32,
    },
    UseRef {
        name: String,
        init: DataVal,
        value_kind: String,
        hook_index: u32,
        span: Span,
        site_id: u32,
    },
    UseEffect {
        ops: Vec<LocalOp>,
        cleanup: Vec<RefWrite>,
        deps: Vec<Expr>,
        hook_index: u32,
        span: Span,
        site_id: u32,
    },
}

#[derive(Debug, Clone)]
pub enum DataVal {
    Null,
    Bool(bool),
    Number(f64),
    Str(String),
    Array(Vec<DataVal>),
    Object(Vec<(String, DataVal)>),
}

impl DataVal {
    pub fn value_kind(&self) -> &'static str {
        match self {
            DataVal::Null => "null",
            DataVal::Bool(_) => "boolean",
            DataVal::Number(_) => "number",
            DataVal::Str(_) => "string",
            DataVal::Array(_) => "array",
            DataVal::Object(_) => "object",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnOp {
    Not,
    Neg,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BinOp {
    Mul,
    Div,
    Mod,
    Add,
    Sub,
    Lt,
    Le,
    Gt,
    Ge,
    Eq,
    Ne,
    And,
    Or,
}

#[derive(Debug, Clone)]
pub struct Expr {
    pub kind: ExprKind,
    pub span: Span,
    pub site_id: u32,
}

#[derive(Debug, Clone)]
pub enum ExprKind {
    Null,
    Bool(bool),
    Number(f64),
    Str(String),
    Array(Vec<Expr>),
    Object(Vec<(String, Expr)>),
    Ident(String),
    Member {
        object: Box<Expr>,
        field: String,
    },
    Index {
        object: Box<Expr>,
        index: Box<Expr>,
    },
    Unary {
        op: UnOp,
        arg: Box<Expr>,
    },
    Binary {
        op: BinOp,
        left: Box<Expr>,
        right: Box<Expr>,
    },
    Cond {
        test: Box<Expr>,
        consequent: Box<Expr>,
        alternate: Box<Expr>,
    },
    MathCall {
        name: String,
        args: Vec<Expr>,
    },
    Jsx(Box<JsxNode>),
}

#[derive(Debug, Clone)]
pub struct JsxNode {
    pub tag: String,
    pub is_primitive: bool,
    pub attrs: Vec<JsxAttr>,
    pub children: Vec<JsxChild>,
    pub action_kind: Option<&'static str>,
    pub state_binding: Option<(String, String)>,
    pub synthetic_close: bool,
    pub span: Span,
    pub site_id: u32,
}

#[derive(Debug, Clone)]
pub struct JsxAttr {
    pub name: String,
    pub value: AttrValue,
    pub span: Span,
    pub site_id: u32,
}

#[derive(Debug, Clone)]
pub enum AttrValue {
    Str(String),
    Expr(Expr),
    Handler(Handler),
}

#[derive(Debug, Clone)]
pub enum JsxChild {
    Jsx(JsxNode),
    Text(String, Span, u32),
    Expr(Expr),
    KeyedMap {
        array: Expr,
        param: String,
        body: Box<JsxNode>,
        span: Span,
        site_id: u32,
    },
}

#[derive(Debug, Clone)]
pub struct Handler {
    pub param: Option<String>,
    pub ops: Vec<HandlerOp>,
    pub setter_direct: Option<String>,
    pub span: Span,
    pub site_id: u32,
}

#[derive(Debug, Clone)]
pub enum HandlerOp {
    Local(LocalOp),
    Submit {
        span: Span,
        site_id: u32,
    },
    Close {
        span: Span,
        site_id: u32,
    },
    InvokeTool {
        tool: String,
        setter: String,
        span: Span,
        site_id: u32,
    },
}

#[derive(Debug, Clone)]
pub enum LocalOp {
    SetValue {
        setter: String,
        value: Expr,
        span: Span,
        site_id: u32,
    },
    SetUpdater {
        setter: String,
        param: String,
        body: Expr,
        span: Span,
        site_id: u32,
    },
    RefWrite(RefWrite),
}

#[derive(Debug, Clone)]
pub struct RefWrite {
    pub ref_name: String,
    pub value: Expr,
    pub span: Span,
    pub site_id: u32,
}

pub enum ParseOutcome {
    Complete(Box<Program>),
    NeedMore,
}

enum PError {
    Incomplete { start: usize, reason: &'static str },
    Fatal(UiFailure),
}

enum ChildBreak {
    Closed(String, usize, usize),
    Truncated { start: usize, reason: &'static str },
    Eof,
}

const MATH_FNS: &[&str] = &["min", "max", "round", "abs", "floor", "ceil"];
const HOOK_NAMES: &[&str] = &["useState", "useMemo", "useRef", "useEffect"];
const ACTION_NAMES: &[&str] = &["submit", "close", "invokeTool"];

const FORBIDDEN_IDENTS: &[&str] = &[
    "import",
    "export",
    "require",
    "eval",
    "Function",
    "this",
    "globalThis",
    "window",
    "document",
    "new",
    "class",
    "try",
    "catch",
    "finally",
    "throw",
    "for",
    "while",
    "do",
    "switch",
    "case",
    "break",
    "continue",
    "var",
    "let",
    "delete",
    "void",
    "typeof",
    "instanceof",
    "in",
    "of",
    "async",
    "await",
    "yield",
    "Promise",
    "setTimeout",
    "setInterval",
    "clearTimeout",
    "clearInterval",
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "console",
    "Object",
    "Array",
    "Map",
    "Set",
    "WeakMap",
    "WeakSet",
    "JSON",
    "Math",
    "Number",
    "String",
    "Boolean",
    "Symbol",
    "Proxy",
    "Reflect",
    "Error",
    "TypeError",
    "RangeError",
    "RegExp",
    "Date",
    "parseInt",
    "parseFloat",
    "isNaN",
    "isFinite",
    "undefined",
    "NaN",
    "Infinity",
    "process",
    "Buffer",
    "global",
    "K",
];

fn is_forbidden_ident(name: &str) -> bool {
    is_forbidden_key(name)
        || name.starts_with("__looi_")
        || name.starts_with("__nsh_")
        || FORBIDDEN_IDENTS.contains(&name)
}

fn is_upper_start(name: &str) -> bool {
    name.as_bytes()
        .first()
        .is_some_and(|b| b.is_ascii_uppercase())
}

struct Parser<'a> {
    lexer: Lexer<'a>,
    provisional: bool,
    next_site_id: u32,
    diagnostics: Vec<Diagnostic>,
    hooks: Vec<HookSig>,
    component_names: HashSet<String>,
    depth: usize,
    in_app_return: bool,
    synthesized: bool,
    deadline: Option<Instant>,
    cancelled: Option<Arc<AtomicBool>>,
}

impl<'a> Parser<'a> {
    fn new(
        source: &'a str,
        provisional: bool,
        deadline: Option<Instant>,
        cancelled: Option<Arc<AtomicBool>>,
    ) -> Self {
        Self {
            lexer: Lexer::new(source),
            provisional,
            next_site_id: 1,
            diagnostics: Vec::new(),
            hooks: Vec::new(),
            component_names: HashSet::new(),
            depth: 0,
            in_app_return: false,
            synthesized: false,
            deadline,
            cancelled,
        }
    }

    fn check_budget(&self) -> Result<(), PError> {
        if let Some(c) = &self.cancelled
            && c.load(Ordering::Relaxed)
        {
            return Err(PError::Fatal(UiFailure::new(
                "ui.parser",
                "E_CANCELLED",
                "parse cancelled",
            )));
        }
        if let Some(d) = self.deadline
            && Instant::now() >= d
        {
            return Err(PError::Fatal(UiFailure::new(
                "ui.parser",
                "E_TIMEOUT",
                "parse deadline exceeded",
            )));
        }
        Ok(())
    }

    fn alloc_site(&mut self) -> u32 {
        let id = self.next_site_id;
        self.next_site_id += 1;
        id
    }

    fn fatal(&self, start: usize, code: &str, reason: impl Into<String>) -> PError {
        let (line, col) = line_col(self.lexer.source, start);
        PError::Fatal(UiFailure::at("ui.parser", code, reason, line, col, None))
    }

    fn diag_synthetic(&mut self, code: &str, reason: &str, start: usize, end: usize) {
        let (line, col) = line_col(self.lexer.source, start);
        self.diagnostics.push(Diagnostic {
            stage: "ui.parser".into(),
            code: code.into(),
            reason: reason.into(),
            start: start as u32,
            end: end as u32,
            line,
            column: col,
            synthetic: true,
            recoverable: true,
        });
    }

    fn enter_depth(&mut self, start: usize) -> Result<(), PError> {
        self.depth += 1;
        if self.depth > MAX_AST_DEPTH {
            return Err(self.fatal(
                start,
                "E_LIMIT_EXCEEDED",
                format!("AST nesting depth exceeds {MAX_AST_DEPTH}"),
            ));
        }
        Ok(())
    }

    fn exit_depth(&mut self) {
        self.depth = self.depth.saturating_sub(1);
    }

    fn next_code(&mut self) -> Result<Token, PError> {
        self.check_budget()?;
        match self.lexer.next_code_token() {
            LexOutcome::Token(tok) => Ok(tok),
            LexOutcome::Incomplete { reason, start } => Err(PError::Incomplete { start, reason }),
            LexOutcome::Error(err) => Err(PError::Fatal(err)),
        }
    }

    fn peek_code(&mut self) -> Result<Token, PError> {
        self.check_budget()?;
        match self.lexer.peek_code_token() {
            LexOutcome::Token(tok) => Ok(tok),
            LexOutcome::Incomplete { reason, start } => Err(PError::Incomplete { start, reason }),
            LexOutcome::Error(err) => Err(PError::Fatal(err)),
        }
    }

    fn next_tag(&mut self) -> Result<Token, PError> {
        match self.lexer.next_tag_token() {
            LexOutcome::Token(tok) => Ok(tok),
            LexOutcome::Incomplete { reason, start } => Err(PError::Incomplete { start, reason }),
            LexOutcome::Error(err) => Err(PError::Fatal(err)),
        }
    }

    #[allow(dead_code)]
    fn peek_tag(&mut self) -> Result<Token, PError> {
        match self.lexer.peek_tag_token() {
            LexOutcome::Token(tok) => Ok(tok),
            LexOutcome::Incomplete { reason, start } => Err(PError::Incomplete { start, reason }),
            LexOutcome::Error(err) => Err(PError::Fatal(err)),
        }
    }

    fn expect_code(
        &mut self,
        expected: &TokenKind,
        code: &str,
        msg: &str,
    ) -> Result<Token, PError> {
        let tok = self.next_code()?;
        if tok.kind == TokenKind::Eof {
            return Err(PError::Incomplete {
                start: tok.start,
                reason: "unexpected EOF",
            });
        }
        if &tok.kind == expected {
            Ok(tok)
        } else {
            Err(self.fatal(tok.start, code, msg))
        }
    }

    fn expect_keyword(&mut self, kw: &str) -> Result<Token, PError> {
        let tok = self.next_code()?;
        match &tok.kind {
            TokenKind::Eof => Err(PError::Incomplete {
                start: tok.start,
                reason: "unexpected EOF expecting keyword",
            }),
            TokenKind::Ident(s) if s == kw => Ok(tok),
            TokenKind::Ident(s)
                if self.provisional
                    && tok.end == self.lexer.source.len()
                    && kw.starts_with(s.as_str()) =>
            {
                Err(PError::Incomplete {
                    start: tok.start,
                    reason: "incomplete keyword at stream boundary",
                })
            }
            _ => Err(self.fatal(
                tok.start,
                "E_EXPECTED_TOKEN",
                format!("expected keyword \"{kw}\""),
            )),
        }
    }

    fn expect_ident(&mut self, allow_reserved_param: bool) -> Result<(String, Span), PError> {
        let tok = self.next_code()?;
        match tok.kind {
            TokenKind::Eof => Err(PError::Incomplete {
                start: tok.start,
                reason: "unexpected EOF expecting identifier",
            }),
            TokenKind::Ident(name) => {
                if self.provisional
                    && tok.end == self.lexer.source.len()
                    && (is_forbidden_ident(&name)
                        || (!allow_reserved_param
                            && matches!(
                                name.as_str(),
                                "function"
                                    | "const"
                                    | "return"
                                    | "true"
                                    | "false"
                                    | "null"
                                    | "if"
                                    | "else"
                            )))
                {
                    return Err(PError::Incomplete {
                        start: tok.start,
                        reason: "incomplete identifier at stream boundary",
                    });
                }
                if is_forbidden_ident(&name) {
                    return Err(self.fatal(
                        tok.start,
                        "E_FORBIDDEN_SYNTAX",
                        format!("identifier \"{name}\" is forbidden"),
                    ));
                }
                if !allow_reserved_param
                    && matches!(
                        name.as_str(),
                        "function" | "const" | "return" | "true" | "false" | "null" | "if" | "else"
                    )
                {
                    return Err(self.fatal(
                        tok.start,
                        "E_FORBIDDEN_SYNTAX",
                        format!("reserved word \"{name}\" cannot be used as identifier"),
                    ));
                }
                Ok((
                    name,
                    Span {
                        start: tok.start as u32,
                        end: tok.end as u32,
                    },
                ))
            }
            _ => Err(self.fatal(tok.start, "E_EXPECTED_IDENT", "expected ASCII identifier")),
        }
    }

    fn check_key_name(&self, start: usize, name: &str) -> Result<(), PError> {
        if is_forbidden_key(name) {
            return Err(self.fatal(
                start,
                "E_PROTO_POLLUTION",
                format!("forbidden key \"{name}\""),
            ));
        }
        if name.starts_with("__looi_") || name.starts_with("__nsh_") {
            return Err(self.fatal(
                start,
                "E_FORBIDDEN_SYNTAX",
                format!("reserved prefix in key \"{name}\""),
            ));
        }
        Ok(())
    }

    fn parse_program(&mut self) -> Result<Program, PError> {
        let mut components = Vec::new();
        let mut app: Option<ComponentDef> = None;
        loop {
            let tok = self.peek_code()?;
            if tok.kind == TokenKind::Eof {
                break;
            }
            match &tok.kind {
                TokenKind::Ident(kw) if kw == "function" => {
                    if app.is_some() {
                        return Err(self.fatal(
                            tok.start,
                            "E_TRAILING_DECLARATION",
                            "no declarations allowed after App",
                        ));
                    }
                    let def = self.parse_function()?;
                    if def.name == "App" {
                        app = Some(def);
                        if self.provisional && self.synthesized {
                            break;
                        }
                    } else {
                        // Reserve 1 slot for App so total components (including App) <= MAX_COMPONENTS.
                        if components.len() + 1 >= MAX_COMPONENTS {
                            return Err(self.fatal(
                                def.span.start as usize,
                                "E_LIMIT_EXCEEDED",
                                format!("component count (including App) exceeds {MAX_COMPONENTS}"),
                            ));
                        }
                        if self.component_names.contains(&def.name) {
                            return Err(self.fatal(
                                def.span.start as usize,
                                "E_DUPLICATE_COMPONENT",
                                format!("duplicate component \"{}\"", def.name),
                            ));
                        }
                        self.component_names.insert(def.name.clone());
                        components.push(def);
                    }
                }
                TokenKind::Ident(kw)
                    if self.provisional
                        && tok.end == self.lexer.source.len()
                        && "function".starts_with(kw.as_str()) =>
                {
                    return Err(PError::Incomplete {
                        start: tok.start,
                        reason: "incomplete function keyword",
                    });
                }
                _ => {
                    return Err(self.fatal(
                        tok.start,
                        "E_FORBIDDEN_SYNTAX",
                        "program may only contain function Component definitions and App",
                    ));
                }
            }
        }

        let Some(app) = app else {
            return Err(PError::Incomplete {
                start: self.lexer.pos,
                reason: "missing App function",
            });
        };

        let mut program = Program {
            components,
            app,
            hooks: std::mem::take(&mut self.hooks),
            diagnostics: std::mem::take(&mut self.diagnostics),
            provisional: self.synthesized,
        };
        validate_program_semantics(&mut program, self.lexer.source).map_err(PError::Fatal)?;
        Ok(program)
    }

    fn parse_function(&mut self) -> Result<ComponentDef, PError> {
        let fn_tok = self.expect_keyword("function")?;
        let (name, name_span) = self.expect_ident(false)?;
        if !is_upper_start(&name) {
            return Err(self.fatal(
                name_span.start as usize,
                "E_INVALID_COMPONENT",
                "component name must start with an uppercase ASCII letter",
            ));
        }
        if is_primitive(&name) {
            return Err(self.fatal(
                name_span.start as usize,
                "E_SHADOW_PRIMITIVE",
                format!("component \"{name}\" shadows built-in primitive"),
            ));
        }
        let is_app = name == "App";
        self.expect_code(&TokenKind::LParen, "E_EXPECTED_TOKEN", "expected '('")?;
        let props_param = {
            let next = self.peek_code()?;
            match next.kind {
                TokenKind::RParen => {
                    self.next_code()?;
                    None
                }
                TokenKind::Ident(ref p) if !is_app && p == "props" => {
                    self.next_code()?;
                    self.expect_code(&TokenKind::RParen, "E_EXPECTED_TOKEN", "expected ')'")?;
                    Some("props".to_owned())
                }
                TokenKind::Ident(ref p)
                    if !is_app
                        && self.provisional
                        && next.end == self.lexer.source.len()
                        && "props".starts_with(p.as_str()) =>
                {
                    return Err(PError::Incomplete {
                        start: next.start,
                        reason: "incomplete parameter name at stream boundary",
                    });
                }
                TokenKind::Eof => {
                    return Err(PError::Incomplete {
                        start: next.start,
                        reason: "incomplete parameter list",
                    });
                }
                _ => {
                    return Err(self.fatal(
                        next.start,
                        "E_INVALID_PARAMS",
                        if is_app {
                            "App takes no parameters"
                        } else {
                            "component accepts at most one parameter named \"props\""
                        },
                    ));
                }
            }
        };
        self.expect_code(&TokenKind::LBrace, "E_EXPECTED_TOKEN", "expected '{'")?;

        let mut decls = Vec::new();
        let mut hook_index = 0u32;
        loop {
            let tok = self.peek_code()?;
            match &tok.kind {
                TokenKind::Eof => {
                    return Err(PError::Incomplete {
                        start: tok.start,
                        reason: "incomplete function body",
                    });
                }
                TokenKind::Ident(kw) if kw == "const" => {
                    let decl = self.parse_const_decl(&name, &mut hook_index)?;
                    decls.push(decl);
                }
                TokenKind::Ident(kw) if kw == "useEffect" => {
                    let decl = self.parse_effect_decl(&name, &mut hook_index)?;
                    decls.push(decl);
                }
                TokenKind::Ident(kw) if kw == "return" => break,
                TokenKind::Ident(kw) if HOOK_NAMES.contains(&kw.as_str()) => {
                    return Err(self.fatal(
                        tok.start,
                        "E_HOOK_ORDER",
                        format!("hook \"{kw}\" must be bound with const destructuring"),
                    ));
                }
                TokenKind::Ident(kw)
                    if self.provisional
                        && tok.end == self.lexer.source.len()
                        && ("const".starts_with(kw.as_str())
                            || "useEffect".starts_with(kw.as_str())
                            || "return".starts_with(kw.as_str())) =>
                {
                    return Err(PError::Incomplete {
                        start: tok.start,
                        reason: "incomplete declaration keyword",
                    });
                }
                _ => {
                    return Err(self.fatal(
                        tok.start,
                        "E_FORBIDDEN_SYNTAX",
                        "only top-level const declarations, useEffect, and return JSX allowed",
                    ));
                }
            }
        }

        self.expect_keyword("return")?;
        self.in_app_return = is_app && self.provisional;
        let body = self.parse_jsx_in_return(is_app)?;
        self.in_app_return = false;

        let synthesized_fn_end = if self.provisional && is_app && self.synthesized {
            // Optional trailing `;` and `}` may be absent on provisional frames.
            if matches!(
                self.peek_code(),
                Ok(Token {
                    kind: TokenKind::Semi,
                    ..
                })
            ) {
                let _ = self.next_code();
            }
            if matches!(
                self.peek_code(),
                Ok(Token {
                    kind: TokenKind::RBrace,
                    ..
                })
            ) {
                let end_tok = self.next_code()?;
                end_tok.end
            } else {
                self.diag_synthetic(
                    "E_SYNTH_CLOSE_APP",
                    "synthesized closing brace for App",
                    self.lexer.pos,
                    self.lexer.pos,
                );
                self.lexer.pos
            }
        } else {
            if matches!(
                self.peek_code()?,
                Token {
                    kind: TokenKind::Semi,
                    ..
                }
            ) {
                let _ = self.next_code()?;
            }
            let rbrace = self.expect_code(
                &TokenKind::RBrace,
                "E_UNCLOSED_FN",
                "expected '}' to close function",
            )?;
            rbrace.end
        };

        let site_id = self.alloc_site();
        Ok(ComponentDef {
            name,
            has_props: props_param.is_some(),
            props_param,
            decls,
            body,
            span: Span {
                start: fn_tok.start as u32,
                end: synthesized_fn_end as u32,
            },
            site_id,
        })
    }

    fn parse_const_decl(&mut self, component: &str, hook_index: &mut u32) -> Result<Decl, PError> {
        let start_tok = self.expect_keyword("const")?;
        let next = self.peek_code()?;
        if next.kind == TokenKind::LBracket {
            // const [state, setter] = useState(Data);
            self.next_code()?;
            let (state_name, _) = self.expect_ident(false)?;
            self.expect_code(&TokenKind::Comma, "E_EXPECTED_TOKEN", "expected ','")?;
            let (setter_name, _) = self.expect_ident(false)?;
            self.expect_code(&TokenKind::RBracket, "E_EXPECTED_TOKEN", "expected ']'")?;
            self.expect_code(&TokenKind::Assign, "E_EXPECTED_TOKEN", "expected '='")?;
            let hook_tok = self.expect_keyword("useState")?;
            self.expect_code(&TokenKind::LParen, "E_EXPECTED_TOKEN", "expected '('")?;
            let init = self.parse_data_val()?;
            self.expect_code(&TokenKind::RParen, "E_EXPECTED_TOKEN", "expected ')'")?;
            let semi = self.expect_code(&TokenKind::Semi, "E_EXPECTED_TOKEN", "expected ';'")?;
            if self.hooks.len() >= MAX_HOOKS {
                return Err(self.fatal(
                    hook_tok.start,
                    "E_LIMIT_EXCEEDED",
                    format!("total hooks exceed {MAX_HOOKS}"),
                ));
            }
            let idx = *hook_index;
            *hook_index += 1;
            let site_id = self.alloc_site();
            let value_kind = init.value_kind().to_owned();
            self.hooks.push(HookSig {
                component: component.to_owned(),
                index: idx,
                kind: "useState".into(),
                binding: state_name.clone(),
                value_kind: value_kind.clone(),
                site_id,
            });
            return Ok(Decl::UseState {
                state_name,
                setter_name,
                init,
                value_kind,
                hook_index: idx,
                span: Span {
                    start: start_tok.start as u32,
                    end: semi.end as u32,
                },
                site_id,
            });
        }
        let (name, _) = self.expect_ident(false)?;
        self.expect_code(&TokenKind::Assign, "E_EXPECTED_TOKEN", "expected '='")?;
        let rhs_peek = self.peek_code()?;
        match &rhs_peek.kind {
            TokenKind::Ident(h) if h == "useMemo" => {
                let hook_tok = self.next_code()?;
                self.expect_code(&TokenKind::LParen, "E_EXPECTED_TOKEN", "expected '('")?;
                // Pure = "()=>" Expr
                self.expect_code(&TokenKind::LParen, "E_EXPECTED_TOKEN", "expected '()'")?;
                self.expect_code(&TokenKind::RParen, "E_EXPECTED_TOKEN", "expected '()'")?;
                self.expect_code(&TokenKind::Arrow, "E_EXPECTED_TOKEN", "expected '=>'")?;
                let expr = self.parse_expr(false)?;
                self.expect_code(&TokenKind::Comma, "E_EXPECTED_TOKEN", "expected ','")?;
                let deps = self.parse_deps()?;
                self.expect_code(&TokenKind::RParen, "E_EXPECTED_TOKEN", "expected ')'")?;
                let semi =
                    self.expect_code(&TokenKind::Semi, "E_EXPECTED_TOKEN", "expected ';'")?;
                if self.hooks.len() >= MAX_HOOKS {
                    return Err(self.fatal(
                        hook_tok.start,
                        "E_LIMIT_EXCEEDED",
                        format!("total hooks exceed {MAX_HOOKS}"),
                    ));
                }
                let idx = *hook_index;
                *hook_index += 1;
                let site_id = self.alloc_site();
                self.hooks.push(HookSig {
                    component: component.to_owned(),
                    index: idx,
                    kind: "useMemo".into(),
                    binding: name.clone(),
                    value_kind: "memo".into(),
                    site_id,
                });
                Ok(Decl::UseMemo {
                    name,
                    expr,
                    deps,
                    hook_index: idx,
                    span: Span {
                        start: start_tok.start as u32,
                        end: semi.end as u32,
                    },
                    site_id,
                })
            }
            TokenKind::Ident(h) if h == "useRef" => {
                let hook_tok = self.next_code()?;
                self.expect_code(&TokenKind::LParen, "E_EXPECTED_TOKEN", "expected '('")?;
                let init = self.parse_data_val()?;
                self.expect_code(&TokenKind::RParen, "E_EXPECTED_TOKEN", "expected ')'")?;
                let semi =
                    self.expect_code(&TokenKind::Semi, "E_EXPECTED_TOKEN", "expected ';'")?;
                if self.hooks.len() >= MAX_HOOKS {
                    return Err(self.fatal(
                        hook_tok.start,
                        "E_LIMIT_EXCEEDED",
                        format!("total hooks exceed {MAX_HOOKS}"),
                    ));
                }
                let idx = *hook_index;
                *hook_index += 1;
                let site_id = self.alloc_site();
                let value_kind = init.value_kind().to_owned();
                self.hooks.push(HookSig {
                    component: component.to_owned(),
                    index: idx,
                    kind: "useRef".into(),
                    binding: name.clone(),
                    value_kind: value_kind.clone(),
                    site_id,
                });
                Ok(Decl::UseRef {
                    name,
                    init,
                    value_kind,
                    hook_index: idx,
                    span: Span {
                        start: start_tok.start as u32,
                        end: semi.end as u32,
                    },
                    site_id,
                })
            }
            TokenKind::Ident(h)
                if self.provisional
                    && rhs_peek.end == self.lexer.source.len()
                    && ("useMemo".starts_with(h.as_str())
                        || "useRef".starts_with(h.as_str())
                        || "useState".starts_with(h.as_str())) =>
            {
                Err(PError::Incomplete {
                    start: rhs_peek.start,
                    reason: "incomplete hook call at stream boundary",
                })
            }
            TokenKind::Ident(h) if h == "useState" => Err(self.fatal(
                rhs_peek.start,
                "E_HOOK_ORDER",
                "useState must be destructured as const [value, setValue] = useState(...)",
            )),
            TokenKind::LBrace => {
                let expr = self.parse_expr(false)?;
                let semi =
                    self.expect_code(&TokenKind::Semi, "E_EXPECTED_TOKEN", "expected ';'")?;
                let site_id = self.alloc_site();
                Ok(Decl::Const {
                    name,
                    expr,
                    span: Span {
                        start: start_tok.start as u32,
                        end: semi.end as u32,
                    },
                    site_id,
                })
            }
            _ => {
                let expr = self.parse_expr(false)?;
                let semi =
                    self.expect_code(&TokenKind::Semi, "E_EXPECTED_TOKEN", "expected ';'")?;
                let site_id = self.alloc_site();
                Ok(Decl::Const {
                    name,
                    expr,
                    span: Span {
                        start: start_tok.start as u32,
                        end: semi.end as u32,
                    },
                    site_id,
                })
            }
        }
    }

    fn parse_effect_decl(&mut self, component: &str, hook_index: &mut u32) -> Result<Decl, PError> {
        let hook_tok = self.expect_keyword("useEffect")?;
        self.expect_code(&TokenKind::LParen, "E_EXPECTED_TOKEN", "expected '('")?;
        self.expect_code(&TokenKind::LParen, "E_EXPECTED_TOKEN", "expected '()'")?;
        self.expect_code(&TokenKind::RParen, "E_EXPECTED_TOKEN", "expected '()'")?;
        self.expect_code(&TokenKind::Arrow, "E_EXPECTED_TOKEN", "expected '=>'")?;
        self.expect_code(&TokenKind::LBrace, "E_EXPECTED_TOKEN", "expected '{'")?;

        let mut ops = Vec::new();
        let mut cleanup = Vec::new();
        loop {
            let tok = self.peek_code()?;
            match &tok.kind {
                TokenKind::Eof => {
                    return Err(PError::Incomplete {
                        start: tok.start,
                        reason: "incomplete useEffect body",
                    });
                }
                TokenKind::RBrace => {
                    self.next_code()?;
                    break;
                }
                TokenKind::Ident(kw) if kw == "return" => {
                    self.next_code()?;
                    self.expect_code(&TokenKind::LParen, "E_EXPECTED_TOKEN", "expected '()'")?;
                    self.expect_code(&TokenKind::RParen, "E_EXPECTED_TOKEN", "expected '()'")?;
                    self.expect_code(&TokenKind::Arrow, "E_EXPECTED_TOKEN", "expected '=>'")?;
                    self.expect_code(&TokenKind::LBrace, "E_EXPECTED_TOKEN", "expected '{'")?;
                    loop {
                        let ctok = self.peek_code()?;
                        if ctok.kind == TokenKind::RBrace {
                            self.next_code()?;
                            break;
                        }
                        if ctok.kind == TokenKind::Eof {
                            return Err(PError::Incomplete {
                                start: ctok.start,
                                reason: "incomplete cleanup body",
                            });
                        }
                        let rw = self.parse_ref_write()?;
                        cleanup.push(rw);
                        self.expect_code(
                            &TokenKind::Semi,
                            "E_EXPECTED_TOKEN",
                            "expected ';' in effect cleanup",
                        )?;
                    }
                    if matches!(
                        self.peek_code()?,
                        Token {
                            kind: TokenKind::Semi,
                            ..
                        }
                    ) {
                        self.next_code()?;
                    }
                    self.expect_code(
                        &TokenKind::RBrace,
                        "E_EXPECTED_TOKEN",
                        "expected '}' after effect return",
                    )?;
                    break;
                }
                _ => {
                    let op = self.parse_local_op()?;
                    ops.push(op);
                    self.expect_code(
                        &TokenKind::Semi,
                        "E_EXPECTED_TOKEN",
                        "expected ';' after effect statement",
                    )?;
                }
            }
        }

        self.expect_code(&TokenKind::Comma, "E_EXPECTED_TOKEN", "expected ','")?;
        let deps = self.parse_deps()?;
        self.expect_code(&TokenKind::RParen, "E_EXPECTED_TOKEN", "expected ')'")?;
        let semi = self.expect_code(&TokenKind::Semi, "E_EXPECTED_TOKEN", "expected ';'")?;
        if self.hooks.len() >= MAX_HOOKS {
            return Err(self.fatal(
                hook_tok.start,
                "E_LIMIT_EXCEEDED",
                format!("total hooks exceed {MAX_HOOKS}"),
            ));
        }
        let idx = *hook_index;
        *hook_index += 1;
        let site_id = self.alloc_site();
        self.hooks.push(HookSig {
            component: component.to_owned(),
            index: idx,
            kind: "useEffect".into(),
            binding: format!("effect_{idx}"),
            value_kind: "effect".into(),
            site_id,
        });
        Ok(Decl::UseEffect {
            ops,
            cleanup,
            deps,
            hook_index: idx,
            span: Span {
                start: hook_tok.start as u32,
                end: semi.end as u32,
            },
            site_id,
        })
    }

    fn parse_deps(&mut self) -> Result<Vec<Expr>, PError> {
        self.expect_code(&TokenKind::LBracket, "E_EXPECTED_TOKEN", "expected '['")?;
        let mut deps = Vec::new();
        if matches!(
            self.peek_code()?,
            Token {
                kind: TokenKind::RBracket,
                ..
            }
        ) {
            self.next_code()?;
            return Ok(deps);
        }
        loop {
            let expr = self.parse_expr(false)?;
            deps.push(expr);
            let sep = self.next_code()?;
            match sep.kind {
                TokenKind::Comma => continue,
                TokenKind::RBracket => break,
                TokenKind::Eof => {
                    return Err(PError::Incomplete {
                        start: sep.start,
                        reason: "incomplete dependency array",
                    });
                }
                _ => {
                    return Err(self.fatal(
                        sep.start,
                        "E_EXPECTED_TOKEN",
                        "expected ',' or ']' in dependency array",
                    ));
                }
            }
        }
        Ok(deps)
    }

    fn parse_data_val(&mut self) -> Result<DataVal, PError> {
        let tok = self.next_code()?;
        self.enter_depth(tok.start)?;
        let res = match tok.kind {
            TokenKind::Eof => Err(PError::Incomplete {
                start: tok.start,
                reason: "incomplete data literal",
            }),
            TokenKind::Ident(s) if s == "null" => Ok(DataVal::Null),
            TokenKind::Ident(s) if s == "true" => Ok(DataVal::Bool(true)),
            TokenKind::Ident(s) if s == "false" => Ok(DataVal::Bool(false)),
            TokenKind::Number(n) => Ok(DataVal::Number(n)),
            TokenKind::Minus => {
                let nt = self.next_code()?;
                match nt.kind {
                    TokenKind::Number(n) => Ok(DataVal::Number(-n)),
                    TokenKind::Eof => Err(PError::Incomplete {
                        start: nt.start,
                        reason: "incomplete negative number",
                    }),
                    _ => Err(self.fatal(
                        nt.start,
                        "E_INVALID_DATA",
                        "hook initial value must be a JSON literal",
                    )),
                }
            }
            TokenKind::Str(s) => Ok(DataVal::Str(s)),
            TokenKind::LBracket => {
                let mut items = Vec::new();
                if matches!(
                    self.peek_code()?,
                    Token {
                        kind: TokenKind::RBracket,
                        ..
                    }
                ) {
                    self.next_code()?;
                    Ok(DataVal::Array(items))
                } else {
                    loop {
                        if matches!(
                            self.peek_code()?,
                            Token {
                                kind: TokenKind::Comma,
                                ..
                            }
                        ) {
                            return Err(self.fatal(
                                self.lexer.pos,
                                "E_FORBIDDEN_SYNTAX",
                                "sparse arrays are forbidden",
                            ));
                        }
                        items.push(self.parse_data_val()?);
                        let sep = self.next_code()?;
                        match sep.kind {
                            TokenKind::Comma => {
                                if matches!(
                                    self.peek_code()?,
                                    Token {
                                        kind: TokenKind::RBracket,
                                        ..
                                    }
                                ) {
                                    self.next_code()?;
                                    break;
                                }
                            }
                            TokenKind::RBracket => break,
                            TokenKind::Eof => {
                                return Err(PError::Incomplete {
                                    start: sep.start,
                                    reason: "incomplete data array",
                                });
                            }
                            _ => {
                                return Err(self.fatal(
                                    sep.start,
                                    "E_INVALID_DATA",
                                    "expected ',' or ']' in data array",
                                ));
                            }
                        }
                    }
                    Ok(DataVal::Array(items))
                }
            }
            TokenKind::LBrace => {
                let mut entries = Vec::new();
                let mut seen = HashSet::new();
                if matches!(
                    self.peek_code()?,
                    Token {
                        kind: TokenKind::RBrace,
                        ..
                    }
                ) {
                    self.next_code()?;
                    Ok(DataVal::Object(entries))
                } else {
                    loop {
                        let ktok = self.next_code()?;
                        let key = match ktok.kind {
                            TokenKind::Str(s) | TokenKind::Ident(s) => s,
                            TokenKind::Eof => {
                                return Err(PError::Incomplete {
                                    start: ktok.start,
                                    reason: "incomplete data object key",
                                });
                            }
                            _ => {
                                return Err(self.fatal(
                                    ktok.start,
                                    "E_INVALID_DATA",
                                    "object keys must be static identifiers or strings",
                                ));
                            }
                        };
                        self.check_key_name(ktok.start, &key)?;
                        if !seen.insert(key.clone()) {
                            return Err(self.fatal(
                                ktok.start,
                                "E_DUPLICATE_KEY",
                                format!("duplicate object key \"{key}\""),
                            ));
                        }
                        self.expect_code(&TokenKind::Colon, "E_EXPECTED_TOKEN", "expected ':'")?;
                        let val = self.parse_data_val()?;
                        entries.push((key, val));
                        let sep = self.next_code()?;
                        match sep.kind {
                            TokenKind::Comma => {
                                if matches!(
                                    self.peek_code()?,
                                    Token {
                                        kind: TokenKind::RBrace,
                                        ..
                                    }
                                ) {
                                    self.next_code()?;
                                    break;
                                }
                            }
                            TokenKind::RBrace => break,
                            TokenKind::Eof => {
                                return Err(PError::Incomplete {
                                    start: sep.start,
                                    reason: "incomplete data object",
                                });
                            }
                            _ => {
                                return Err(self.fatal(
                                    sep.start,
                                    "E_INVALID_DATA",
                                    "expected ',' or '}' in data object",
                                ));
                            }
                        }
                    }
                    Ok(DataVal::Object(entries))
                }
            }
            TokenKind::Ident(s)
                if self.provisional
                    && tok.end == self.lexer.source.len()
                    && ("null".starts_with(s.as_str())
                        || "true".starts_with(s.as_str())
                        || "false".starts_with(s.as_str())) =>
            {
                Err(PError::Incomplete {
                    start: tok.start,
                    reason: "incomplete data literal",
                })
            }
            _ => Err(self.fatal(
                tok.start,
                "E_INVALID_DATA",
                "hook initial value must be a pure JSON literal",
            )),
        };
        self.exit_depth();
        res
    }

    fn parse_jsx_in_return(&mut self, is_app: bool) -> Result<JsxNode, PError> {
        let lt = self.next_code()?;
        match lt.kind {
            TokenKind::Eof => Err(PError::Incomplete {
                start: lt.start,
                reason: "incomplete return JSX",
            }),
            TokenKind::Lt => {
                let node = self.parse_jsx_after_lt(lt.start, is_app && self.provisional)?;
                if is_app && node.tag != "Panel" {
                    return Err(self.fatal(
                        node.span.start as usize,
                        "E_ROOT_NOT_PANEL",
                        "App return root must be <Panel>",
                    ));
                }
                Ok(node)
            }
            _ => Err(self.fatal(
                lt.start,
                "E_EXPECTED_JSX",
                "return must produce a JSX element",
            )),
        }
    }

    fn parse_jsx_after_lt(
        &mut self,
        lt_start: usize,
        allow_synth_close: bool,
    ) -> Result<JsxNode, PError> {
        self.enter_depth(lt_start)?;
        let res = self.parse_jsx_after_lt_inner(lt_start, allow_synth_close);
        self.exit_depth();
        res
    }

    fn parse_jsx_after_lt_inner(
        &mut self,
        lt_start: usize,
        allow_synth_close: bool,
    ) -> Result<JsxNode, PError> {
        let tag_tok = self.next_tag()?;
        let tag = match tag_tok.kind {
            TokenKind::Eof => {
                return Err(PError::Incomplete {
                    start: lt_start,
                    reason: "incomplete JSX opening tag",
                });
            }
            TokenKind::Ident(name) => name,
            TokenKind::Gt => {
                return Err(self.fatal(
                    lt_start,
                    "E_FORBIDDEN_SYNTAX",
                    "JSX fragments '<>' are forbidden",
                ));
            }
            _ => {
                return Err(self.fatal(
                    tag_tok.start,
                    "E_INVALID_TAG",
                    "expected component or primitive tag name",
                ));
            }
        };
        if !is_upper_start(&tag) {
            return Err(self.fatal(
                tag_tok.start,
                "E_FORBIDDEN_TAG",
                format!("native/lowercase tag \"{tag}\" is forbidden"),
            ));
        }
        let prim = is_primitive(&tag);
        if !prim && !self.component_names.contains(&tag) {
            if self.provisional && tag_tok.end == self.lexer.source.len() {
                let maybe_prim = super::protocol::PRIMITIVES
                    .iter()
                    .any(|p| p.starts_with(tag.as_str()));
                let maybe_comp = self
                    .component_names
                    .iter()
                    .any(|c| c.starts_with(tag.as_str()));
                if maybe_prim || maybe_comp {
                    return Err(PError::Incomplete {
                        start: lt_start,
                        reason: "incomplete JSX tag name at stream boundary",
                    });
                }
            }
            return Err(self.fatal(
                tag_tok.start,
                "E_UNKNOWN_COMPONENT",
                format!("unknown component or primitive \"{tag}\""),
            ));
        }

        // Parse attributes
        let mut attrs = Vec::new();
        let mut seen_attrs = HashSet::new();
        let self_closing = loop {
            let tok = self.next_tag()?;
            match tok.kind {
                TokenKind::Eof => {
                    return Err(PError::Incomplete {
                        start: lt_start,
                        reason: "incomplete JSX opening tag",
                    });
                }
                TokenKind::TagSelfClose => break true,
                TokenKind::Gt => break false,
                TokenKind::Ident(attr_name) => {
                    if self.provisional && tok.end == self.lexer.source.len() {
                        return Err(PError::Incomplete {
                            start: lt_start,
                            reason: "incomplete JSX attribute name at stream boundary",
                        });
                    }
                    self.check_key_name(tok.start, &attr_name)?;
                    if !seen_attrs.insert(attr_name.clone()) {
                        return Err(self.fatal(
                            tok.start,
                            "E_DUPLICATE_ATTR",
                            format!("duplicate attribute \"{attr_name}\" on <{tag}>"),
                        ));
                    }
                    let eq = self.next_tag()?;
                    if eq.kind == TokenKind::Eof {
                        return Err(PError::Incomplete {
                            start: lt_start,
                            reason: "incomplete JSX attribute",
                        });
                    }
                    if eq.kind != TokenKind::Assign {
                        return Err(self.fatal(
                            eq.start,
                            "E_EXPECTED_TOKEN",
                            format!("expected '=' after attribute \"{attr_name}\""),
                        ));
                    }
                    let val_tok = self.next_tag()?;
                    let (value, val_end) = match val_tok.kind {
                        TokenKind::Eof => {
                            return Err(PError::Incomplete {
                                start: lt_start,
                                reason: "incomplete JSX attribute value",
                            });
                        }
                        TokenKind::Str(s) => (AttrValue::Str(s), val_tok.end),
                        TokenKind::LBrace => {
                            let val_res = if matches!(attr_name.as_str(), "onPress" | "onChange") {
                                self.parse_handler().map(AttrValue::Handler)
                            } else {
                                self.parse_expr(true).map(AttrValue::Expr)
                            };
                            let val = match val_res {
                                Ok(v) => v,
                                Err(PError::Incomplete { start, .. }) => {
                                    return Err(PError::Incomplete {
                                        start,
                                        reason: "incomplete JSX attribute expression",
                                    });
                                }
                                Err(e) => return Err(e),
                            };
                            let rb = self.expect_code(
                                &TokenKind::RBrace,
                                "E_INCOMPLETE_ATTR",
                                "expected '}' closing attribute expression",
                            )?;
                            (val, rb.end)
                        }
                        _ => {
                            return Err(self.fatal(
                                val_tok.start,
                                "E_INVALID_ATTR",
                                "attribute value must be a double-quoted string or {...}",
                            ));
                        }
                    };
                    let site_id = self.alloc_site();
                    attrs.push(JsxAttr {
                        name: attr_name,
                        value,
                        span: Span {
                            start: tok.start as u32,
                            end: val_end as u32,
                        },
                        site_id,
                    });
                }
                _ => {
                    return Err(self.fatal(
                        tok.start,
                        "E_INVALID_ATTR",
                        "expected attribute name, '>', or '/>'",
                    ));
                }
            }
        };

        let mut children = Vec::new();
        let mut synthetic_close = false;
        let end_pos = if self_closing {
            self.lexer.pos
        } else {
            let can_synth = allow_synth_close && prim && is_container_primitive(&tag);
            match self.parse_jsx_children(&tag, allow_synth_close, can_synth, &mut children)? {
                ChildBreak::Closed(close_name, close_start, close_end) => {
                    if close_name != tag {
                        return Err(self.fatal(
                            close_start,
                            "E_TAG_MISMATCH",
                            format!("mismatched closing tag </{close_name}> for <{tag}>"),
                        ));
                    }
                    close_end
                }
                ChildBreak::Truncated { start, reason } => {
                    if can_synth {
                        synthetic_close = true;
                        self.synthesized = true;
                        self.diag_synthetic(
                            "E_UNCLOSED_TAG",
                            &format!("auto-closed <{tag}> on provisional frame ({reason})"),
                            start,
                            self.lexer.pos,
                        );
                        self.lexer.pos
                    } else {
                        return Err(PError::Incomplete {
                            start: lt_start,
                            reason,
                        });
                    }
                }
                ChildBreak::Eof => {
                    if can_synth {
                        synthetic_close = true;
                        self.synthesized = true;
                        self.diag_synthetic(
                            "E_UNCLOSED_TAG",
                            &format!("auto-closed <{tag}> at provisional EOF"),
                            self.lexer.pos,
                            self.lexer.pos,
                        );
                        self.lexer.pos
                    } else {
                        return Err(PError::Incomplete {
                            start: lt_start,
                            reason: "unclosed JSX tag",
                        });
                    }
                }
            }
        };

        let mut action_kind: Option<&'static str> = None;
        for attr in &attrs {
            if let AttrValue::Handler(h) = &attr.value {
                for op in &h.ops {
                    match op {
                        HandlerOp::Submit { .. } => action_kind = Some("submit"),
                        HandlerOp::Close { .. } => action_kind = Some("close"),
                        HandlerOp::InvokeTool { .. } => action_kind = Some("invokeTool"),
                        HandlerOp::Local(_) => {}
                    }
                }
            }
        }

        let site_id = self.alloc_site();
        Ok(JsxNode {
            tag,
            is_primitive: prim,
            attrs,
            children,
            action_kind,
            state_binding: None,
            synthetic_close,
            span: Span {
                start: lt_start as u32,
                end: end_pos as u32,
            },
            site_id,
        })
    }

    fn parse_jsx_children(
        &mut self,
        parent_tag: &str,
        allow_synth_close: bool,
        can_synth_parent: bool,
        out: &mut Vec<JsxChild>,
    ) -> Result<ChildBreak, PError> {
        loop {
            let saved = self.lexer.cursor();
            let child_start = self.lexer.pos;
            match self.lexer.next_jsx_child_token() {
                LexOutcome::Error(e) => return Err(PError::Fatal(e)),
                LexOutcome::Incomplete { reason, start } => {
                    if can_synth_parent {
                        self.lexer.restore(saved);
                        return Ok(ChildBreak::Truncated { start, reason });
                    }
                    return Err(PError::Incomplete { start, reason });
                }
                LexOutcome::Token(tok) => match tok.kind {
                    TokenKind::Eof => {
                        return Ok(ChildBreak::Eof);
                    }
                    TokenKind::TagCloseOpen => {
                        let close_start = tok.start;
                        let close_saved = saved;
                        let name_res = self.next_tag();
                        let close_name = match name_res {
                            Ok(Token {
                                kind: TokenKind::Ident(n),
                                ..
                            }) => n,
                            Ok(Token {
                                kind: TokenKind::Eof,
                                ..
                            })
                            | Err(PError::Incomplete { .. }) => {
                                if can_synth_parent {
                                    self.lexer.restore(close_saved);
                                    return Ok(ChildBreak::Truncated {
                                        start: close_start,
                                        reason: "incomplete closing tag",
                                    });
                                }
                                return Err(PError::Incomplete {
                                    start: close_start,
                                    reason: "incomplete closing tag",
                                });
                            }
                            Err(PError::Fatal(e)) => return Err(PError::Fatal(e)),
                            Ok(other) => {
                                return Err(self.fatal(
                                    other.start,
                                    "E_INVALID_TAG",
                                    "expected tag name after '</'",
                                ));
                            }
                        };
                        let gt_res = self.next_tag();
                        let close_end = match gt_res {
                            Ok(Token {
                                kind: TokenKind::Gt,
                                end,
                                ..
                            }) => end,
                            Ok(Token {
                                kind: TokenKind::Eof,
                                ..
                            })
                            | Err(PError::Incomplete { .. }) => {
                                if can_synth_parent {
                                    self.lexer.restore(close_saved);
                                    return Ok(ChildBreak::Truncated {
                                        start: close_start,
                                        reason: "incomplete closing tag",
                                    });
                                }
                                return Err(PError::Incomplete {
                                    start: close_start,
                                    reason: "incomplete closing tag",
                                });
                            }
                            Err(PError::Fatal(e)) => return Err(PError::Fatal(e)),
                            Ok(other) => {
                                return Err(self.fatal(
                                    other.start,
                                    "E_INVALID_TAG",
                                    "expected '>' in closing tag",
                                ));
                            }
                        };
                        return Ok(ChildBreak::Closed(close_name, close_start, close_end));
                    }
                    TokenKind::Lt => match self.parse_jsx_after_lt(tok.start, allow_synth_close) {
                        Ok(child_node) => {
                            let child_synth = child_node.synthetic_close;
                            out.push(JsxChild::Jsx(child_node));
                            if child_synth {
                                return Ok(ChildBreak::Truncated {
                                    start: self.lexer.pos,
                                    reason: "child container auto-closed",
                                });
                            }
                        }
                        Err(PError::Incomplete { start, reason }) if can_synth_parent => {
                            self.lexer.restore(saved);
                            self.diag_synthetic(
                                "E_WITHDRAWN_NODE",
                                &format!("withdrew incomplete element inside <{parent_tag}>"),
                                child_start,
                                self.lexer.pos,
                            );
                            return Ok(ChildBreak::Truncated { start, reason });
                        }
                        Err(e) => return Err(e),
                    },
                    TokenKind::LBrace => {
                        let res = self.parse_jsx_expr_or_map(tok.start);
                        match res {
                            Ok(child) => {
                                let rb_res = self.expect_code(
                                    &TokenKind::RBrace,
                                    "E_INCOMPLETE_EXPR",
                                    "expected '}' closing JSX interpolation",
                                );
                                match rb_res {
                                    Ok(_) => out.push(child),
                                    Err(PError::Incomplete { start, reason })
                                        if can_synth_parent =>
                                    {
                                        self.lexer.restore(saved);
                                        self.diag_synthetic(
                                            "E_WITHDRAWN_EXPR",
                                            "withdrew incomplete interpolation",
                                            child_start,
                                            self.lexer.pos,
                                        );
                                        return Ok(ChildBreak::Truncated { start, reason });
                                    }
                                    Err(e) => return Err(e),
                                }
                            }
                            Err(PError::Incomplete { start, reason }) if can_synth_parent => {
                                self.lexer.restore(saved);
                                self.diag_synthetic(
                                    "E_WITHDRAWN_EXPR",
                                    "withdrew incomplete interpolation",
                                    child_start,
                                    self.lexer.pos,
                                );
                                return Ok(ChildBreak::Truncated { start, reason });
                            }
                            Err(e) => return Err(e),
                        }
                    }
                    TokenKind::Text(text) => {
                        if text.trim().is_empty() {
                            continue;
                        }
                        if parent_tag != "Text" {
                            return Err(self.fatal(
                                tok.start,
                                "E_TEXT_NOT_ALLOWED",
                                format!(
                                    "plain text is only allowed inside <Text>, not <{parent_tag}>"
                                ),
                            ));
                        }
                        let site_id = self.alloc_site();
                        out.push(JsxChild::Text(
                            text,
                            Span {
                                start: tok.start as u32,
                                end: tok.end as u32,
                            },
                            site_id,
                        ));
                    }
                    _ => unreachable!(),
                },
            }
        }
    }

    fn parse_jsx_expr_or_map(&mut self, brace_start: usize) -> Result<JsxChild, PError> {
        let saved = self.lexer.cursor();
        // Parse expression first; if followed by `.map(`, consume keyed map.
        let expr = self.parse_expr_stopping_before_map(true)?;
        // Check if cursor is directly at `.map(`
        let after_saved = self.lexer.cursor();
        if matches!(
            self.peek_code(),
            Ok(Token {
                kind: TokenKind::Dot,
                ..
            })
        ) {
            let _ = self.next_code()?;
            if let Ok(Token {
                kind: TokenKind::Ident(m),
                start: mstart,
                ..
            }) = self.next_code()
            {
                if m == "map" {
                    self.expect_code(&TokenKind::LParen, "E_EXPECTED_TOKEN", "expected '('")?;
                    let (param, _) = self.expect_ident(false)?;
                    self.expect_code(&TokenKind::Arrow, "E_EXPECTED_TOKEN", "expected '=>'")?;
                    let lt = self.next_code()?;
                    if lt.kind == TokenKind::Eof {
                        return Err(PError::Incomplete {
                            start: lt.start,
                            reason: "incomplete map JSX body",
                        });
                    }
                    if lt.kind != TokenKind::Lt {
                        return Err(self.fatal(
                            lt.start,
                            "E_INVALID_MAP",
                            ".map callback must return a JSX element",
                        ));
                    }
                    let body = self.parse_jsx_after_lt(lt.start, false)?;
                    let rp = self.expect_code(
                        &TokenKind::RParen,
                        "E_EXPECTED_TOKEN",
                        "expected ')' closing .map",
                    )?;
                    let site_id = self.alloc_site();
                    return Ok(JsxChild::KeyedMap {
                        array: expr,
                        param,
                        body: Box::new(body),
                        span: Span {
                            start: brace_start as u32,
                            end: rp.end as u32,
                        },
                        site_id,
                    });
                }
                return Err(self.fatal(
                    mstart,
                    "E_FORBIDDEN_SYNTAX",
                    format!("member call \".{m}()\" is forbidden; only controlled .map() allowed"),
                ));
            }
        }
        self.lexer.restore(after_saved);
        let _ = saved;
        Ok(JsxChild::Expr(expr))
    }

    fn parse_handler(&mut self) -> Result<Handler, PError> {
        let start_pos = self.lexer.pos;
        let saved = self.lexer.cursor();
        let first = self.next_code()?;
        match first.kind {
            TokenKind::Eof => Err(PError::Incomplete {
                start: first.start,
                reason: "incomplete handler",
            }),
            TokenKind::LParen => {
                let next = self.peek_code()?;
                let param = match next.kind {
                    TokenKind::RParen => {
                        self.next_code()?;
                        None
                    }
                    TokenKind::Eof => {
                        return Err(PError::Incomplete {
                            start: next.start,
                            reason: "incomplete handler params",
                        });
                    }
                    _ => {
                        let (p, _) = self.expect_ident(false)?;
                        self.expect_code(&TokenKind::RParen, "E_EXPECTED_TOKEN", "expected ')'")?;
                        Some(p)
                    }
                };
                self.expect_code(&TokenKind::Arrow, "E_EXPECTED_TOKEN", "expected '=>'")?;
                let ops = self.parse_handler_body()?;
                let site_id = self.alloc_site();
                Ok(Handler {
                    param,
                    ops,
                    setter_direct: None,
                    span: Span {
                        start: start_pos as u32,
                        end: self.lexer.pos as u32,
                    },
                    site_id,
                })
            }
            TokenKind::Ident(name) => {
                if is_forbidden_ident(&name) {
                    return Err(self.fatal(
                        first.start,
                        "E_FORBIDDEN_SYNTAX",
                        format!("identifier \"{name}\" is forbidden"),
                    ));
                }
                if matches!(
                    self.peek_code()?,
                    Token {
                        kind: TokenKind::Arrow,
                        ..
                    }
                ) {
                    self.next_code()?;
                    let ops = self.parse_handler_body()?;
                    let site_id = self.alloc_site();
                    Ok(Handler {
                        param: Some(name),
                        ops,
                        setter_direct: None,
                        span: Span {
                            start: start_pos as u32,
                            end: self.lexer.pos as u32,
                        },
                        site_id,
                    })
                } else {
                    // Direct setter reference, e.g. onChange={setN}
                    let _ = saved;
                    let site_id = self.alloc_site();
                    Ok(Handler {
                        param: None,
                        ops: Vec::new(),
                        setter_direct: Some(name),
                        span: Span {
                            start: first.start as u32,
                            end: first.end as u32,
                        },
                        site_id,
                    })
                }
            }
            _ => Err(self.fatal(
                first.start,
                "E_INVALID_HANDLER",
                "handler must be an arrow function or direct setter reference",
            )),
        }
    }

    fn parse_handler_body(&mut self) -> Result<Vec<HandlerOp>, PError> {
        let peek = self.peek_code()?;
        if peek.kind == TokenKind::Eof {
            return Err(PError::Incomplete {
                start: peek.start,
                reason: "incomplete handler body",
            });
        }
        if peek.kind == TokenKind::LBrace {
            self.next_code()?;
            let mut ops = Vec::new();
            loop {
                let tok = self.peek_code()?;
                if tok.kind == TokenKind::Eof {
                    return Err(PError::Incomplete {
                        start: tok.start,
                        reason: "incomplete handler block",
                    });
                }
                if tok.kind == TokenKind::RBrace {
                    self.next_code()?;
                    break;
                }
                ops.push(self.parse_handler_op()?);
                self.expect_code(
                    &TokenKind::Semi,
                    "E_EXPECTED_TOKEN",
                    "expected ';' after handler statement",
                )?;
            }
            Ok(ops)
        } else {
            Ok(vec![self.parse_handler_op()?])
        }
    }

    fn parse_handler_op(&mut self) -> Result<HandlerOp, PError> {
        let peek = self.peek_code()?;
        match &peek.kind {
            TokenKind::Ident(s) if s == "submit" => {
                let tok = self.next_code()?;
                self.expect_code(&TokenKind::LParen, "E_EXPECTED_TOKEN", "expected '('")?;
                let rp = self.expect_code(
                    &TokenKind::RParen,
                    "E_SUBMIT_INVALID",
                    "submit() takes no arguments",
                )?;
                let site_id = self.alloc_site();
                Ok(HandlerOp::Submit {
                    span: Span {
                        start: tok.start as u32,
                        end: rp.end as u32,
                    },
                    site_id,
                })
            }
            TokenKind::Ident(s) if s == "close" => {
                let tok = self.next_code()?;
                self.expect_code(&TokenKind::LParen, "E_EXPECTED_TOKEN", "expected '('")?;
                let rp = self.expect_code(
                    &TokenKind::RParen,
                    "E_INVALID_ACTION",
                    "close() takes no arguments",
                )?;
                let site_id = self.alloc_site();
                Ok(HandlerOp::Close {
                    span: Span {
                        start: tok.start as u32,
                        end: rp.end as u32,
                    },
                    site_id,
                })
            }
            TokenKind::Ident(s) if s == "invokeTool" => {
                let tok = self.next_code()?;
                self.expect_code(&TokenKind::LParen, "E_EXPECTED_TOKEN", "expected '('")?;
                let tool_tok = self.next_code()?;
                let tool = match tool_tok.kind {
                    TokenKind::Str(s) => s,
                    TokenKind::Eof => {
                        return Err(PError::Incomplete {
                            start: tool_tok.start,
                            reason: "incomplete invokeTool name",
                        });
                    }
                    _ => {
                        return Err(self.fatal(
                            tool_tok.start,
                            "E_FORBIDDEN_TOOL",
                            "invokeTool name must be a string literal",
                        ));
                    }
                };
                if !ALLOWED_TOOLS.contains(&tool.as_str()) {
                    return Err(self.fatal(
                        tool_tok.start,
                        "E_FORBIDDEN_TOOL",
                        format!("tool \"{tool}\" is not allowed"),
                    ));
                }
                self.expect_code(&TokenKind::Comma, "E_EXPECTED_TOKEN", "expected ','")?;
                self.expect_code(&TokenKind::LBrace, "E_EXPECTED_TOKEN", "expected '{}'")?;
                self.expect_code(
                    &TokenKind::RBrace,
                    "E_INVALID_TOOL_ARGS",
                    "invokeTool args must be empty object {}",
                )?;
                self.expect_code(&TokenKind::Comma, "E_EXPECTED_TOKEN", "expected ','")?;
                let (setter, _) = self.expect_ident(false)?;
                let rp =
                    self.expect_code(&TokenKind::RParen, "E_EXPECTED_TOKEN", "expected ')'")?;
                let site_id = self.alloc_site();
                Ok(HandlerOp::InvokeTool {
                    tool,
                    setter,
                    span: Span {
                        start: tok.start as u32,
                        end: rp.end as u32,
                    },
                    site_id,
                })
            }
            TokenKind::Ident(s)
                if self.provisional
                    && peek.end == self.lexer.source.len()
                    && ("submit".starts_with(s.as_str())
                        || "close".starts_with(s.as_str())
                        || "invokeTool".starts_with(s.as_str())) =>
            {
                Err(PError::Incomplete {
                    start: peek.start,
                    reason: "incomplete action identifier at stream boundary",
                })
            }
            TokenKind::Eof => Err(PError::Incomplete {
                start: peek.start,
                reason: "incomplete handler op",
            }),
            _ => Ok(HandlerOp::Local(self.parse_local_op()?)),
        }
    }

    fn parse_ref_write(&mut self) -> Result<RefWrite, PError> {
        let (ref_name, span) = self.expect_ident(false)?;
        self.expect_code(&TokenKind::Dot, "E_EXPECTED_TOKEN", "expected '.current'")?;
        let cur_tok = self.expect_keyword("current")?;
        let _ = cur_tok;
        self.expect_code(&TokenKind::Assign, "E_EXPECTED_TOKEN", "expected '='")?;
        let value = self.parse_expr(false)?;
        let end = value.span.end;
        let site_id = self.alloc_site();
        Ok(RefWrite {
            ref_name,
            value,
            span: Span {
                start: span.start,
                end,
            },
            site_id,
        })
    }

    fn parse_local_op(&mut self) -> Result<LocalOp, PError> {
        let (target, span) = self.expect_ident(false)?;
        let next = self.peek_code()?;
        match next.kind {
            TokenKind::Dot => {
                self.next_code()?;
                self.expect_keyword("current")?;
                self.expect_code(&TokenKind::Assign, "E_EXPECTED_TOKEN", "expected '='")?;
                let value = self.parse_expr(false)?;
                let end = value.span.end;
                let site_id = self.alloc_site();
                Ok(LocalOp::RefWrite(RefWrite {
                    ref_name: target,
                    value,
                    span: Span {
                        start: span.start,
                        end,
                    },
                    site_id,
                }))
            }
            TokenKind::LParen => {
                self.next_code()?;
                // Check if updater form: `id => Expr`
                let saved = self.lexer.cursor();
                if let Ok(Token {
                    kind: TokenKind::Ident(p),
                    ..
                }) = self.next_code()
                    && matches!(
                        self.peek_code(),
                        Ok(Token {
                            kind: TokenKind::Arrow,
                            ..
                        })
                    )
                {
                    if is_forbidden_ident(&p) {
                        return Err(self.fatal(
                            saved.0,
                            "E_FORBIDDEN_SYNTAX",
                            format!("identifier \"{p}\" is forbidden"),
                        ));
                    }
                    self.next_code()?;
                    let body = self.parse_expr(false)?;
                    let rp =
                        self.expect_code(&TokenKind::RParen, "E_EXPECTED_TOKEN", "expected ')'")?;
                    let site_id = self.alloc_site();
                    return Ok(LocalOp::SetUpdater {
                        setter: target,
                        param: p,
                        body,
                        span: Span {
                            start: span.start,
                            end: rp.end as u32,
                        },
                        site_id,
                    });
                }
                self.lexer.restore(saved);
                let value = self.parse_expr(false)?;
                let rp =
                    self.expect_code(&TokenKind::RParen, "E_EXPECTED_TOKEN", "expected ')'")?;
                let site_id = self.alloc_site();
                Ok(LocalOp::SetValue {
                    setter: target,
                    value,
                    span: Span {
                        start: span.start,
                        end: rp.end as u32,
                    },
                    site_id,
                })
            }
            TokenKind::Eof => Err(PError::Incomplete {
                start: next.start,
                reason: "incomplete local op",
            }),
            _ => Err(self.fatal(
                next.start,
                "E_FORBIDDEN_SYNTAX",
                "local op must be setter(...) or ref.current = ...",
            )),
        }
    }

    fn parse_expr(&mut self, allow_jsx: bool) -> Result<Expr, PError> {
        self.parse_cond(allow_jsx, false)
    }

    fn parse_expr_stopping_before_map(&mut self, allow_jsx: bool) -> Result<Expr, PError> {
        self.parse_cond(allow_jsx, true)
    }

    fn parse_cond(&mut self, allow_jsx: bool, stop_before_map: bool) -> Result<Expr, PError> {
        self.enter_depth(self.lexer.pos)?;
        let res = (|| {
            let test = self.parse_binary(1, allow_jsx, stop_before_map)?;
            if matches!(
                self.peek_code()?,
                Token {
                    kind: TokenKind::Question,
                    ..
                }
            ) {
                self.next_code()?;
                let cons = self.parse_cond(allow_jsx, false)?;
                self.expect_code(&TokenKind::Colon, "E_EXPECTED_TOKEN", "expected ':' in ?:")?;
                let alt = self.parse_cond(allow_jsx, false)?;
                let span = Span {
                    start: test.span.start,
                    end: alt.span.end,
                };
                let site_id = self.alloc_site();
                Ok(Expr {
                    kind: ExprKind::Cond {
                        test: Box::new(test),
                        consequent: Box::new(cons),
                        alternate: Box::new(alt),
                    },
                    span,
                    site_id,
                })
            } else {
                Ok(test)
            }
        })();
        self.exit_depth();
        res
    }

    fn binary_prec(kind: &TokenKind) -> Option<(u8, BinOp)> {
        match kind {
            TokenKind::OrOr => Some((1, BinOp::Or)),
            TokenKind::AndAnd => Some((2, BinOp::And)),
            TokenKind::EqEqEq => Some((3, BinOp::Eq)),
            TokenKind::NotEqEq => Some((3, BinOp::Ne)),
            TokenKind::Lt => Some((4, BinOp::Lt)),
            TokenKind::Le => Some((4, BinOp::Le)),
            TokenKind::Gt => Some((4, BinOp::Gt)),
            TokenKind::Ge => Some((4, BinOp::Ge)),
            TokenKind::Plus => Some((5, BinOp::Add)),
            TokenKind::Minus => Some((5, BinOp::Sub)),
            TokenKind::Star => Some((6, BinOp::Mul)),
            TokenKind::Slash => Some((6, BinOp::Div)),
            TokenKind::Percent => Some((6, BinOp::Mod)),
            _ => None,
        }
    }

    fn parse_binary(
        &mut self,
        min_prec: u8,
        allow_jsx: bool,
        stop_before_map: bool,
    ) -> Result<Expr, PError> {
        let mut lhs = self.parse_unary(allow_jsx, stop_before_map)?;
        let mut chain_depth = 0usize;
        loop {
            let peek = self.peek_code()?;
            let Some((prec, op)) = Self::binary_prec(&peek.kind) else {
                break;
            };
            if prec < min_prec {
                break;
            }
            chain_depth += 1;
            if self.depth + chain_depth > MAX_AST_DEPTH {
                return Err(self.fatal(
                    peek.start,
                    "E_LIMIT_EXCEEDED",
                    format!("AST nesting depth exceeds {MAX_AST_DEPTH}"),
                ));
            }
            self.next_code()?;
            self.enter_depth(peek.start)?;
            let rhs = self.parse_binary(prec + 1, allow_jsx, false);
            self.exit_depth();
            let rhs = rhs?;
            let span = Span {
                start: lhs.span.start,
                end: rhs.span.end,
            };
            let site_id = self.alloc_site();
            lhs = Expr {
                kind: ExprKind::Binary {
                    op,
                    left: Box::new(lhs),
                    right: Box::new(rhs),
                },
                span,
                site_id,
            };
        }
        Ok(lhs)
    }

    fn parse_unary(&mut self, allow_jsx: bool, stop_before_map: bool) -> Result<Expr, PError> {
        let peek = self.peek_code()?;
        match peek.kind {
            TokenKind::Bang => {
                let tok = self.next_code()?;
                self.enter_depth(tok.start)?;
                let arg = self.parse_unary(allow_jsx, false);
                self.exit_depth();
                let arg = arg?;
                let span = Span {
                    start: tok.start as u32,
                    end: arg.span.end,
                };
                let site_id = self.alloc_site();
                Ok(Expr {
                    kind: ExprKind::Unary {
                        op: UnOp::Not,
                        arg: Box::new(arg),
                    },
                    span,
                    site_id,
                })
            }
            TokenKind::Minus => {
                let tok = self.next_code()?;
                self.enter_depth(tok.start)?;
                let arg = self.parse_unary(allow_jsx, false);
                self.exit_depth();
                let arg = arg?;
                let span = Span {
                    start: tok.start as u32,
                    end: arg.span.end,
                };
                let site_id = self.alloc_site();
                Ok(Expr {
                    kind: ExprKind::Unary {
                        op: UnOp::Neg,
                        arg: Box::new(arg),
                    },
                    span,
                    site_id,
                })
            }
            _ => self.parse_postfix(allow_jsx, stop_before_map),
        }
    }

    fn parse_postfix(&mut self, allow_jsx: bool, stop_before_map: bool) -> Result<Expr, PError> {
        let mut expr = self.parse_primary(allow_jsx)?;
        let mut chain_depth = 0usize;
        loop {
            let peek = self.peek_code()?;
            match peek.kind {
                TokenKind::Dot => {
                    chain_depth += 1;
                    if self.depth + chain_depth > MAX_AST_DEPTH {
                        return Err(self.fatal(
                            peek.start,
                            "E_LIMIT_EXCEEDED",
                            format!("AST nesting depth exceeds {MAX_AST_DEPTH}"),
                        ));
                    }
                    if stop_before_map {
                        let saved = self.lexer.cursor();
                        let _ = self.next_code()?;
                        if let Ok(Token {
                            kind: TokenKind::Ident(m),
                            ..
                        }) = self.peek_code()
                            && m == "map"
                        {
                            self.lexer.restore(saved);
                            break;
                        }
                        self.lexer.restore(saved);
                    }
                    self.next_code()?;
                    let ftok = self.next_code()?;
                    let field = match ftok.kind {
                        TokenKind::Ident(s) => s,
                        TokenKind::Eof => {
                            return Err(PError::Incomplete {
                                start: ftok.start,
                                reason: "incomplete member access",
                            });
                        }
                        _ => {
                            return Err(self.fatal(
                                ftok.start,
                                "E_EXPECTED_IDENT",
                                "expected property name after '.'",
                            ));
                        }
                    };
                    self.check_key_name(ftok.start, &field)?;
                    if matches!(
                        self.peek_code()?,
                        Token {
                            kind: TokenKind::LParen,
                            ..
                        }
                    ) {
                        return Err(self.fatal(
                            ftok.start,
                            "E_FORBIDDEN_SYNTAX",
                            format!("method call \".{field}()\" is forbidden"),
                        ));
                    }
                    let span = Span {
                        start: expr.span.start,
                        end: ftok.end as u32,
                    };
                    let site_id = self.alloc_site();
                    expr = Expr {
                        kind: ExprKind::Member {
                            object: Box::new(expr),
                            field,
                        },
                        span,
                        site_id,
                    };
                }
                TokenKind::LBracket => {
                    chain_depth += 1;
                    if self.depth + chain_depth > MAX_AST_DEPTH {
                        return Err(self.fatal(
                            peek.start,
                            "E_LIMIT_EXCEEDED",
                            format!("AST nesting depth exceeds {MAX_AST_DEPTH}"),
                        ));
                    }
                    self.enter_depth(peek.start)?;
                    let res = (|| {
                        self.next_code()?;
                        let index = self.parse_expr(false)?;
                        let rb = self.expect_code(
                            &TokenKind::RBracket,
                            "E_EXPECTED_TOKEN",
                            "expected ']'",
                        )?;
                        let span = Span {
                            start: expr.span.start,
                            end: rb.end as u32,
                        };
                        let site_id = self.alloc_site();
                        Ok(Expr {
                            kind: ExprKind::Index {
                                object: Box::new(expr),
                                index: Box::new(index),
                            },
                            span,
                            site_id,
                        })
                    })();
                    self.exit_depth();
                    expr = res?;
                }
                TokenKind::LParen => {
                    return Err(self.fatal(
                        peek.start,
                        "E_FORBIDDEN_SYNTAX",
                        "arbitrary function calls are forbidden",
                    ));
                }
                _ => break,
            }
        }
        Ok(expr)
    }

    fn parse_primary(&mut self, allow_jsx: bool) -> Result<Expr, PError> {
        let tok = self.next_code()?;
        self.enter_depth(tok.start)?;
        let res = match tok.kind {
            TokenKind::Eof => Err(PError::Incomplete {
                start: tok.start,
                reason: "incomplete expression",
            }),
            TokenKind::Number(n) => {
                let site_id = self.alloc_site();
                Ok(Expr {
                    kind: ExprKind::Number(n),
                    span: Span {
                        start: tok.start as u32,
                        end: tok.end as u32,
                    },
                    site_id,
                })
            }
            TokenKind::Str(s) => {
                let site_id = self.alloc_site();
                Ok(Expr {
                    kind: ExprKind::Str(s),
                    span: Span {
                        start: tok.start as u32,
                        end: tok.end as u32,
                    },
                    site_id,
                })
            }
            TokenKind::LParen => {
                let inner = self.parse_expr(allow_jsx)?;
                self.expect_code(&TokenKind::RParen, "E_EXPECTED_TOKEN", "expected ')'")?;
                Ok(inner)
            }
            TokenKind::LBracket => {
                let mut items = Vec::new();
                if matches!(
                    self.peek_code()?,
                    Token {
                        kind: TokenKind::RBracket,
                        ..
                    }
                ) {
                    let rb = self.next_code()?;
                    let site_id = self.alloc_site();
                    Ok(Expr {
                        kind: ExprKind::Array(items),
                        span: Span {
                            start: tok.start as u32,
                            end: rb.end as u32,
                        },
                        site_id,
                    })
                } else {
                    let end = loop {
                        if matches!(
                            self.peek_code()?,
                            Token {
                                kind: TokenKind::Comma,
                                ..
                            }
                        ) {
                            return Err(self.fatal(
                                self.lexer.pos,
                                "E_FORBIDDEN_SYNTAX",
                                "sparse arrays are forbidden",
                            ));
                        }
                        items.push(self.parse_expr(false)?);
                        let sep = self.next_code()?;
                        match sep.kind {
                            TokenKind::Comma => {
                                if matches!(
                                    self.peek_code()?,
                                    Token {
                                        kind: TokenKind::RBracket,
                                        ..
                                    }
                                ) {
                                    break self.next_code()?.end;
                                }
                            }
                            TokenKind::RBracket => break sep.end,
                            TokenKind::Eof => {
                                return Err(PError::Incomplete {
                                    start: sep.start,
                                    reason: "incomplete array literal",
                                });
                            }
                            _ => {
                                return Err(self.fatal(
                                    sep.start,
                                    "E_EXPECTED_TOKEN",
                                    "expected ',' or ']' in array",
                                ));
                            }
                        }
                    };
                    let site_id = self.alloc_site();
                    Ok(Expr {
                        kind: ExprKind::Array(items),
                        span: Span {
                            start: tok.start as u32,
                            end: end as u32,
                        },
                        site_id,
                    })
                }
            }
            TokenKind::LBrace => {
                let mut entries = Vec::new();
                let mut seen = HashSet::new();
                let end = if matches!(
                    self.peek_code()?,
                    Token {
                        kind: TokenKind::RBrace,
                        ..
                    }
                ) {
                    self.next_code()?.end
                } else {
                    loop {
                        let ktok = self.next_code()?;
                        let key = match ktok.kind {
                            TokenKind::Str(s) | TokenKind::Ident(s) => s,
                            TokenKind::Eof => {
                                return Err(PError::Incomplete {
                                    start: ktok.start,
                                    reason: "incomplete object literal",
                                });
                            }
                            TokenKind::LBracket => {
                                return Err(self.fatal(
                                    ktok.start,
                                    "E_FORBIDDEN_SYNTAX",
                                    "computed object keys are forbidden",
                                ));
                            }
                            _ => {
                                return Err(self.fatal(
                                    ktok.start,
                                    "E_INVALID_OBJECT_KEY",
                                    "object keys must be static identifiers or strings",
                                ));
                            }
                        };
                        self.check_key_name(ktok.start, &key)?;
                        if !seen.insert(key.clone()) {
                            return Err(self.fatal(
                                ktok.start,
                                "E_DUPLICATE_KEY",
                                format!("duplicate object key \"{key}\""),
                            ));
                        }
                        self.expect_code(&TokenKind::Colon, "E_EXPECTED_TOKEN", "expected ':'")?;
                        let val = self.parse_expr(false)?;
                        entries.push((key, val));
                        let sep = self.next_code()?;
                        match sep.kind {
                            TokenKind::Comma => {
                                if matches!(
                                    self.peek_code()?,
                                    Token {
                                        kind: TokenKind::RBrace,
                                        ..
                                    }
                                ) {
                                    break self.next_code()?.end;
                                }
                            }
                            TokenKind::RBrace => break sep.end,
                            TokenKind::Eof => {
                                return Err(PError::Incomplete {
                                    start: sep.start,
                                    reason: "incomplete object literal",
                                });
                            }
                            _ => {
                                return Err(self.fatal(
                                    sep.start,
                                    "E_EXPECTED_TOKEN",
                                    "expected ',' or '}' in object literal",
                                ));
                            }
                        }
                    }
                };
                let site_id = self.alloc_site();
                Ok(Expr {
                    kind: ExprKind::Object(entries),
                    span: Span {
                        start: tok.start as u32,
                        end: end as u32,
                    },
                    site_id,
                })
            }
            TokenKind::Lt => {
                if !allow_jsx {
                    return Err(self.fatal(
                        tok.start,
                        "E_FORBIDDEN_SYNTAX",
                        "JSX is only allowed in return position, JSX children, or conditional branches",
                    ));
                }
                let node = self.parse_jsx_after_lt(tok.start, false)?;
                let span = node.span;
                let site_id = self.alloc_site();
                Ok(Expr {
                    kind: ExprKind::Jsx(Box::new(node)),
                    span,
                    site_id,
                })
            }
            TokenKind::Ident(name) => {
                let site_id = self.alloc_site();
                match name.as_str() {
                    "null" => Ok(Expr {
                        kind: ExprKind::Null,
                        span: Span {
                            start: tok.start as u32,
                            end: tok.end as u32,
                        },
                        site_id,
                    }),
                    "true" => Ok(Expr {
                        kind: ExprKind::Bool(true),
                        span: Span {
                            start: tok.start as u32,
                            end: tok.end as u32,
                        },
                        site_id,
                    }),
                    "false" => Ok(Expr {
                        kind: ExprKind::Bool(false),
                        span: Span {
                            start: tok.start as u32,
                            end: tok.end as u32,
                        },
                        site_id,
                    }),
                    n if is_forbidden_ident(n) => {
                        if self.provisional
                            && tok.end == self.lexer.source.len()
                            && ("invokeTool".starts_with(n)
                                || "submit".starts_with(n)
                                || "close".starts_with(n)
                                || "true".starts_with(n)
                                || "false".starts_with(n)
                                || "null".starts_with(n)
                                || MATH_FNS.iter().any(|m| m.starts_with(n)))
                        {
                            Err(PError::Incomplete {
                                start: tok.start,
                                reason: "incomplete identifier at stream boundary",
                            })
                        } else {
                            Err(self.fatal(
                                tok.start,
                                "E_FORBIDDEN_SYNTAX",
                                format!("identifier \"{n}\" is forbidden"),
                            ))
                        }
                    }
                    n if HOOK_NAMES.contains(&n) || ACTION_NAMES.contains(&n) => Err(self.fatal(
                        tok.start,
                        "E_FORBIDDEN_SYNTAX",
                        format!("\"{n}\" cannot be called inside an expression"),
                    )),
                    n if MATH_FNS.contains(&n) => {
                        self.expect_code(
                            &TokenKind::LParen,
                            "E_EXPECTED_TOKEN",
                            "pure math function must be called",
                        )?;
                        let mut args = Vec::new();
                        if !matches!(
                            self.peek_code()?,
                            Token {
                                kind: TokenKind::RParen,
                                ..
                            }
                        ) {
                            loop {
                                args.push(self.parse_expr(false)?);
                                let sep = self.next_code()?;
                                match sep.kind {
                                    TokenKind::Comma => continue,
                                    TokenKind::RParen => break,
                                    TokenKind::Eof => {
                                        return Err(PError::Incomplete {
                                            start: sep.start,
                                            reason: "incomplete math call",
                                        });
                                    }
                                    _ => {
                                        return Err(self.fatal(
                                            sep.start,
                                            "E_EXPECTED_TOKEN",
                                            "expected ',' or ')' in math call",
                                        ));
                                    }
                                }
                            }
                        } else {
                            self.next_code()?;
                        }
                        let valid_arity = match n {
                            "min" | "max" => args.len() >= 2 && args.len() <= 8,
                            _ => args.len() == 1,
                        };
                        if !valid_arity {
                            return Err(self.fatal(
                                tok.start,
                                "E_INVALID_ARITY",
                                format!("invalid argument count {} for \"{n}\"", args.len()),
                            ));
                        }
                        Ok(Expr {
                            kind: ExprKind::MathCall {
                                name: n.to_owned(),
                                args,
                            },
                            span: Span {
                                start: tok.start as u32,
                                end: self.lexer.pos as u32,
                            },
                            site_id,
                        })
                    }
                    _ => Ok(Expr {
                        kind: ExprKind::Ident(name),
                        span: Span {
                            start: tok.start as u32,
                            end: tok.end as u32,
                        },
                        site_id,
                    }),
                }
            }
            _ => Err(self.fatal(
                tok.start,
                "E_EXPECTED_EXPR",
                "unexpected token in expression",
            )),
        };
        self.exit_depth();
        res
    }
}

pub fn parse_program_with_budget(
    source: &str,
    provisional: bool,
    deadline: Option<Instant>,
    cancelled: Option<Arc<AtomicBool>>,
) -> Result<ParseOutcome, UiFailure> {
    let mut parser = Parser::new(source, provisional, deadline, cancelled);
    match parser.parse_program() {
        Ok(program) => Ok(ParseOutcome::Complete(Box::new(program))),
        Err(PError::Incomplete { start, reason }) => {
            if provisional {
                Ok(ParseOutcome::NeedMore)
            } else {
                let (line, col) = line_col(source, start);
                let code = if reason.contains("unclosed") || reason.contains("closing tag") {
                    "E_UNCLOSED_TAG"
                } else if reason.contains("attribute") {
                    "E_INCOMPLETE_ATTR"
                } else if reason.contains("expr") || reason.contains("interpolation") {
                    "E_INCOMPLETE_EXPR"
                } else {
                    "E_UNEXPECTED_EOF"
                };
                Err(UiFailure::at("ui.parser", code, reason, line, col, None))
            }
        }
        Err(PError::Fatal(err)) => Err(err),
    }
}

// ---------- Static semantic validator ----------

#[derive(Debug, Clone)]
enum BindingKind {
    State {
        setter: String,
        value_kind: String,
    },
    Setter {
        #[allow(dead_code)]
        state: String,
        #[allow(dead_code)]
        value_kind: String,
    },
    Memo,
    Ref,
    Const,
    Props,
    MapParam,
    UpdaterParam,
}

struct SemCtx<'a> {
    source: &'a str,
    components: HashMap<String, ComponentDef>,
    bindings: HashMap<String, BindingKind>,
    nodes_count: usize,
    interactive_count: usize,
    primary_buttons: usize,
    submit_buttons: usize,
    input_keys: HashSet<String>,
    expanding: HashSet<String>,
}

impl<'a> SemCtx<'a> {
    fn err(&self, span: Span, site_id: u32, code: &str, reason: impl Into<String>) -> UiFailure {
        let (line, col) = line_col(self.source, span.start as usize);
        UiFailure::at("ui.semantic", code, reason, line, col, Some(site_id))
    }

    fn declare(
        &mut self,
        name: &str,
        kind: BindingKind,
        span: Span,
        site_id: u32,
    ) -> Result<(), UiFailure> {
        if self.bindings.contains_key(name) {
            return Err(self.err(
                span,
                site_id,
                "E_SHADOWING",
                format!("identifier \"{name}\" is already declared in scope"),
            ));
        }
        self.bindings.insert(name.to_owned(), kind);
        Ok(())
    }
}

fn validate_program_semantics(program: &mut Program, source: &str) -> Result<(), UiFailure> {
    if program.components.len() + 1 > MAX_COMPONENTS {
        return Err(UiFailure::new(
            "ui.semantic",
            "E_LIMIT_EXCEEDED",
            format!("component count (including App) exceeds {MAX_COMPONENTS}"),
        ));
    }
    let mut seen_comps: HashMap<String, ComponentDef> = HashMap::new();
    for comp in &mut program.components {
        let mut ctx = SemCtx {
            source,
            components: seen_comps.clone(),
            bindings: HashMap::new(),
            nodes_count: 0,
            interactive_count: 0,
            primary_buttons: 0,
            submit_buttons: 0,
            input_keys: HashSet::new(),
            expanding: HashSet::new(),
        };
        validate_component(&mut ctx, comp, false, program.provisional)?;
        seen_comps.insert(comp.name.clone(), comp.clone());
    }

    let mut app_ctx = SemCtx {
        source,
        components: seen_comps,
        bindings: HashMap::new(),
        nodes_count: 0,
        interactive_count: 0,
        primary_buttons: 0,
        submit_buttons: 0,
        input_keys: HashSet::new(),
        expanding: HashSet::new(),
    };
    validate_component(&mut app_ctx, &mut program.app, true, program.provisional)?;
    Ok(())
}

fn validate_component(
    ctx: &mut SemCtx<'_>,
    comp: &mut ComponentDef,
    is_app: bool,
    provisional: bool,
) -> Result<(), UiFailure> {
    if let Some(p) = &comp.props_param {
        ctx.declare(p, BindingKind::Props, comp.span, comp.site_id)?;
    }
    for decl in &mut comp.decls {
        match decl {
            Decl::UseState {
                state_name,
                setter_name,
                init,
                value_kind,
                span,
                site_id,
                ..
            } => {
                check_data_val(init, *span, *site_id, ctx)?;
                ctx.declare(
                    state_name,
                    BindingKind::State {
                        setter: setter_name.clone(),
                        value_kind: value_kind.clone(),
                    },
                    *span,
                    *site_id,
                )?;
                ctx.declare(
                    setter_name,
                    BindingKind::Setter {
                        state: state_name.clone(),
                        value_kind: value_kind.clone(),
                    },
                    *span,
                    *site_id,
                )?;
            }
            Decl::UseRef {
                name,
                init,
                span,
                site_id,
                ..
            } => {
                check_data_val(init, *span, *site_id, ctx)?;
                ctx.declare(name, BindingKind::Ref, *span, *site_id)?;
            }
            Decl::UseMemo {
                name,
                expr,
                deps,
                span,
                site_id,
                ..
            } => {
                validate_expr(ctx, expr, false, false)?;
                for d in deps {
                    validate_expr(ctx, d, false, false)?;
                }
                ctx.declare(name, BindingKind::Memo, *span, *site_id)?;
            }
            Decl::Const {
                name,
                expr,
                span,
                site_id,
            } => {
                validate_expr(ctx, expr, false, false)?;
                ctx.declare(name, BindingKind::Const, *span, *site_id)?;
            }
            Decl::UseEffect {
                ops, cleanup, deps, ..
            } => {
                for op in ops.iter_mut() {
                    validate_local_op(ctx, op)?;
                }
                for rw in cleanup.iter_mut() {
                    validate_ref_write(ctx, rw)?;
                }
                for d in deps.iter_mut() {
                    validate_expr(ctx, d, false, false)?;
                }
            }
        }
    }

    if is_app && comp.body.tag != "Panel" {
        return Err(ctx.err(
            comp.body.span,
            comp.body.site_id,
            "E_ROOT_NOT_PANEL",
            "App root must be <Panel>",
        ));
    }

    validate_jsx_node(
        ctx,
        &mut comp.body,
        is_app,
        1,
        1,
        false,
        false,
        false,
        false,
        false,
        is_app,
        provisional,
    )
}

fn check_data_val(
    val: &DataVal,
    span: Span,
    site_id: u32,
    ctx: &SemCtx<'_>,
) -> Result<(), UiFailure> {
    match val {
        DataVal::Number(n) if !n.is_finite() => {
            Err(ctx.err(span, site_id, "E_INVALID_NUMBER", "number must be finite"))
        }
        DataVal::Array(items) => {
            for item in items {
                check_data_val(item, span, site_id, ctx)?;
            }
            Ok(())
        }
        DataVal::Object(entries) => {
            for (k, v) in entries {
                if is_forbidden_key(k) {
                    return Err(ctx.err(
                        span,
                        site_id,
                        "E_PROTO_POLLUTION",
                        format!("forbidden key \"{k}\""),
                    ));
                }
                check_data_val(v, span, site_id, ctx)?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn validate_local_op(ctx: &mut SemCtx<'_>, op: &mut LocalOp) -> Result<(), UiFailure> {
    match op {
        LocalOp::SetValue {
            setter,
            value,
            span,
            site_id,
        } => {
            if !matches!(ctx.bindings.get(setter), Some(BindingKind::Setter { .. })) {
                return Err(ctx.err(
                    *span,
                    *site_id,
                    "E_INVALID_SETTER",
                    format!("\"{setter}\" is not a declared useState setter"),
                ));
            }
            validate_expr(ctx, value, false, false)
        }
        LocalOp::SetUpdater {
            setter,
            param,
            body,
            span,
            site_id,
        } => {
            if !matches!(ctx.bindings.get(setter), Some(BindingKind::Setter { .. })) {
                return Err(ctx.err(
                    *span,
                    *site_id,
                    "E_INVALID_SETTER",
                    format!("\"{setter}\" is not a declared useState setter"),
                ));
            }
            if ctx.bindings.contains_key(param) {
                return Err(ctx.err(
                    *span,
                    *site_id,
                    "E_SHADOWING",
                    format!("updater param \"{param}\" shadows existing binding"),
                ));
            }
            ctx.bindings
                .insert(param.clone(), BindingKind::UpdaterParam);
            let res = validate_expr(ctx, body, false, false);
            ctx.bindings.remove(param);
            res
        }
        LocalOp::RefWrite(rw) => validate_ref_write(ctx, rw),
    }
}

fn validate_ref_write(ctx: &mut SemCtx<'_>, rw: &mut RefWrite) -> Result<(), UiFailure> {
    if !matches!(ctx.bindings.get(&rw.ref_name), Some(BindingKind::Ref)) {
        return Err(ctx.err(
            rw.span,
            rw.site_id,
            "E_INVALID_REF",
            format!("\"{}\" is not a declared useRef", rw.ref_name),
        ));
    }
    validate_expr(ctx, &mut rw.value, false, false)
}

fn validate_expr(
    ctx: &mut SemCtx<'_>,
    expr: &mut Expr,
    allow_jsx: bool,
    in_cond_branch: bool,
) -> Result<(), UiFailure> {
    validate_expr_inner(
        ctx,
        expr,
        allow_jsx,
        in_cond_branch,
        false,
        false,
        false,
        2,
        1,
        false,
        false,
        false,
        0,
    )
}

#[allow(clippy::too_many_arguments)]
fn validate_expr_inner(
    ctx: &mut SemCtx<'_>,
    expr: &mut Expr,
    allow_jsx: bool,
    in_cond_branch: bool,
    allow_actions: bool,
    is_panel_direct: bool,
    is_panel_last_direct: bool,
    jsx_depth: usize,
    call_depth: usize,
    in_card: bool,
    in_list: bool,
    require_explicit_key: bool,
    expr_depth: usize,
) -> Result<(), UiFailure> {
    if expr_depth > MAX_AST_DEPTH {
        return Err(ctx.err(
            expr.span,
            expr.site_id,
            "E_LIMIT_EXCEEDED",
            format!("expression depth exceeds {MAX_AST_DEPTH}"),
        ));
    }
    match &mut expr.kind {
        ExprKind::Null | ExprKind::Bool(_) | ExprKind::Str(_) => Ok(()),
        ExprKind::Number(n) => {
            if !n.is_finite() {
                Err(ctx.err(
                    expr.span,
                    expr.site_id,
                    "E_INVALID_NUMBER",
                    "number must be finite",
                ))
            } else {
                Ok(())
            }
        }
        ExprKind::Ident(name) => match ctx.bindings.get(name.as_str()) {
            Some(BindingKind::Setter { .. }) => Err(ctx.err(
                expr.span,
                expr.site_id,
                "E_INVALID_SETTER",
                format!("setter \"{name}\" cannot be read as a value"),
            )),
            Some(BindingKind::Props) => Err(ctx.err(
                expr.span,
                expr.site_id,
                "E_INVALID_PROPS",
                "props must be accessed as props.field",
            )),
            Some(BindingKind::Ref) => Err(ctx.err(
                expr.span,
                expr.site_id,
                "E_INVALID_REF",
                "ref must be accessed directly as ref.current",
            )),
            Some(_) => Ok(()),
            None => Err(ctx.err(
                expr.span,
                expr.site_id,
                "E_UNKNOWN_IDENT",
                format!("undeclared identifier \"{name}\""),
            )),
        },
        ExprKind::Member { object, field } => {
            if is_forbidden_key(field) {
                return Err(ctx.err(
                    expr.span,
                    expr.site_id,
                    "E_PROTO_POLLUTION",
                    format!("forbidden property \"{field}\""),
                ));
            }
            if let ExprKind::Ident(name) = &object.kind {
                match ctx.bindings.get(name.as_str()) {
                    Some(BindingKind::Props) => return Ok(()),
                    Some(BindingKind::Ref) => {
                        if field != "current" {
                            return Err(ctx.err(
                                expr.span,
                                expr.site_id,
                                "E_INVALID_REF",
                                "only ref.current may be accessed on a ref",
                            ));
                        }
                        return Ok(());
                    }
                    _ => {}
                }
            }
            validate_expr_inner(
                ctx,
                object,
                false,
                false,
                false,
                false,
                false,
                jsx_depth,
                call_depth,
                in_card,
                in_list,
                false,
                expr_depth + 1,
            )
        }
        ExprKind::Index { object, index } => {
            validate_expr_inner(
                ctx,
                object,
                false,
                false,
                false,
                false,
                false,
                jsx_depth,
                call_depth,
                in_card,
                in_list,
                false,
                expr_depth + 1,
            )?;
            // P1-11: Only fixed non-negative integer literal indices allowed.
            match &index.kind {
                ExprKind::Number(n)
                    if n.is_finite() && *n >= 0.0 && n.fract() == 0.0 && *n <= 1024.0 =>
                {
                    Ok(())
                }
                _ => Err(ctx.err(
                    index.span,
                    index.site_id,
                    "E_FORBIDDEN_SYNTAX",
                    "array indexing only accepts non-negative integer literals",
                )),
            }
        }
        ExprKind::Array(items) => {
            for item in items {
                validate_expr_inner(
                    ctx,
                    item,
                    false,
                    false,
                    false,
                    false,
                    false,
                    jsx_depth,
                    call_depth,
                    in_card,
                    in_list,
                    false,
                    expr_depth + 1,
                )?;
            }
            Ok(())
        }
        ExprKind::Object(entries) => {
            for (k, v) in entries {
                if is_forbidden_key(k) {
                    return Err(ctx.err(
                        expr.span,
                        expr.site_id,
                        "E_PROTO_POLLUTION",
                        format!("forbidden key \"{k}\""),
                    ));
                }
                validate_expr_inner(
                    ctx,
                    v,
                    false,
                    false,
                    false,
                    false,
                    false,
                    jsx_depth,
                    call_depth,
                    in_card,
                    in_list,
                    false,
                    expr_depth + 1,
                )?;
            }
            Ok(())
        }
        ExprKind::Unary { arg, .. } => validate_expr_inner(
            ctx,
            arg,
            false,
            false,
            false,
            false,
            false,
            jsx_depth,
            call_depth,
            in_card,
            in_list,
            false,
            expr_depth + 1,
        ),
        ExprKind::Binary { left, right, .. } => {
            validate_expr_inner(
                ctx,
                left,
                false,
                false,
                false,
                false,
                false,
                jsx_depth,
                call_depth,
                in_card,
                in_list,
                false,
                expr_depth + 1,
            )?;
            validate_expr_inner(
                ctx,
                right,
                false,
                false,
                false,
                false,
                false,
                jsx_depth,
                call_depth,
                in_card,
                in_list,
                false,
                expr_depth + 1,
            )
        }
        ExprKind::Cond {
            test,
            consequent,
            alternate,
        } => {
            validate_expr_inner(
                ctx,
                test,
                false,
                false,
                false,
                false,
                false,
                jsx_depth,
                call_depth,
                in_card,
                in_list,
                false,
                expr_depth + 1,
            )?;
            validate_expr_inner(
                ctx,
                consequent,
                allow_jsx,
                true,
                allow_actions,
                is_panel_direct,
                is_panel_last_direct,
                jsx_depth,
                call_depth,
                in_card,
                in_list,
                require_explicit_key,
                expr_depth + 1,
            )?;
            validate_expr_inner(
                ctx,
                alternate,
                allow_jsx,
                true,
                allow_actions,
                is_panel_direct,
                is_panel_last_direct,
                jsx_depth,
                call_depth,
                in_card,
                in_list,
                require_explicit_key,
                expr_depth + 1,
            )
        }
        ExprKind::MathCall { args, .. } => {
            for a in args {
                validate_expr_inner(
                    ctx,
                    a,
                    false,
                    false,
                    false,
                    false,
                    false,
                    jsx_depth,
                    call_depth,
                    in_card,
                    in_list,
                    false,
                    expr_depth + 1,
                )?;
            }
            Ok(())
        }
        ExprKind::Jsx(node) => {
            if !allow_jsx || !in_cond_branch {
                return Err(ctx.err(
                    expr.span,
                    expr.site_id,
                    "E_FORBIDDEN_SYNTAX",
                    "JSX expression is only permitted inside conditional branches",
                ));
            }
            validate_jsx_node(
                ctx,
                node,
                false,
                jsx_depth,
                call_depth,
                in_card,
                in_list,
                require_explicit_key,
                is_panel_direct,
                is_panel_last_direct,
                allow_actions,
                false,
            )
        }
    }
}

fn find_attr<'a>(node: &'a JsxNode, name: &str) -> Option<&'a JsxAttr> {
    node.attrs.iter().find(|a| a.name == name)
}

fn eval_const_number(expr: &Expr) -> Option<f64> {
    match &expr.kind {
        ExprKind::Number(n) => Some(*n),
        ExprKind::Unary { op: UnOp::Neg, arg } => eval_const_number(arg).map(|n| -n),
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn validate_jsx_node(
    ctx: &mut SemCtx<'_>,
    node: &mut JsxNode,
    is_app_root: bool,
    depth: usize,
    call_depth: usize,
    in_card: bool,
    in_list: bool,
    require_explicit_key: bool,
    is_panel_direct: bool,
    is_panel_last_direct: bool,
    allow_actions: bool,
    provisional: bool,
) -> Result<(), UiFailure> {
    if depth > MAX_TREE_DEPTH {
        return Err(ctx.err(
            node.span,
            node.site_id,
            "E_LIMIT_EXCEEDED",
            format!("JSX tree depth exceeds {MAX_TREE_DEPTH}"),
        ));
    }
    if call_depth > MAX_CALL_DEPTH {
        return Err(ctx.err(
            node.span,
            node.site_id,
            "E_LIMIT_EXCEEDED",
            format!("component call depth exceeds {MAX_CALL_DEPTH}"),
        ));
    }
    ctx.nodes_count += 1;
    if ctx.nodes_count > MAX_TREE_NODES {
        return Err(ctx.err(
            node.span,
            node.site_id,
            "E_LIMIT_EXCEEDED",
            format!("JSX node count exceeds {MAX_TREE_NODES}"),
        ));
    }

    if !node.is_primitive {
        // Custom component: must have explicit key, no events or host functions allowed.
        let key_attr = find_attr(node, "key").ok_or_else(|| {
            ctx.err(
                node.span,
                node.site_id,
                "E_MISSING_KEY",
                format!("custom component <{}> requires an explicit key", node.tag),
            )
        })?;
        let key_attr_cloned = key_attr.clone();
        validate_key_attr(ctx, &key_attr_cloned, false)?;
        for attr in &mut node.attrs {
            if attr.name == "key" {
                continue;
            }
            if matches!(attr.value, AttrValue::Handler(_)) {
                return Err(ctx.err(
                    attr.span,
                    attr.site_id,
                    "E_FORBIDDEN_PROP",
                    "cannot pass event handlers or host actions to custom components",
                ));
            }
            if let AttrValue::Expr(e) = &mut attr.value {
                validate_expr(ctx, e, false, false)?;
            }
        }
        if !node.children.is_empty() {
            return Err(ctx.err(
                node.span,
                node.site_id,
                "E_FORBIDDEN_PROP",
                "custom components do not accept children",
            ));
        }
        // Increment call_depth and check component expansion against call depth & node limits.
        if call_depth + 1 > MAX_CALL_DEPTH {
            return Err(ctx.err(
                node.span,
                node.site_id,
                "E_LIMIT_EXCEEDED",
                format!("component call depth exceeds {MAX_CALL_DEPTH}"),
            ));
        }
        if !ctx.expanding.insert(node.tag.clone()) {
            return Err(ctx.err(
                node.span,
                node.site_id,
                "E_CYCLE",
                format!("recursive component cycle involving <{}>", node.tag),
            ));
        }
        if let Some(mut comp_def) = ctx.components.get(&node.tag).cloned() {
            let saved_bindings = std::mem::take(&mut ctx.bindings);
            let res = (|| {
                if let Some(p) = &comp_def.props_param {
                    ctx.declare(p, BindingKind::Props, comp_def.span, comp_def.site_id)?;
                }
                for decl in &mut comp_def.decls {
                    match decl {
                        Decl::UseState {
                            state_name,
                            setter_name,
                            value_kind,
                            span,
                            site_id,
                            ..
                        } => {
                            ctx.declare(
                                state_name,
                                BindingKind::State {
                                    setter: setter_name.clone(),
                                    value_kind: value_kind.clone(),
                                },
                                *span,
                                *site_id,
                            )?;
                            ctx.declare(
                                setter_name,
                                BindingKind::Setter {
                                    state: state_name.clone(),
                                    value_kind: value_kind.clone(),
                                },
                                *span,
                                *site_id,
                            )?;
                        }
                        Decl::UseRef {
                            name,
                            span,
                            site_id,
                            ..
                        } => ctx.declare(name, BindingKind::Ref, *span, *site_id)?,
                        Decl::UseMemo {
                            name,
                            span,
                            site_id,
                            ..
                        } => ctx.declare(name, BindingKind::Memo, *span, *site_id)?,
                        Decl::Const {
                            name,
                            span,
                            site_id,
                            ..
                        } => ctx.declare(name, BindingKind::Const, *span, *site_id)?,
                        Decl::UseEffect { .. } => {}
                    }
                }
                validate_jsx_node(
                    ctx,
                    &mut comp_def.body,
                    false,
                    depth + 1,
                    call_depth + 1,
                    in_card,
                    in_list,
                    false,
                    false,
                    false,
                    false,
                    provisional,
                )
            })();
            ctx.bindings = saved_bindings;
            ctx.expanding.remove(&node.tag);
            res?;
        } else {
            ctx.expanding.remove(&node.tag);
        }
        return Ok(());
    }

    let tag = node.tag.as_str();
    if tag == "Panel" && !is_app_root {
        return Err(ctx.err(
            node.span,
            node.site_id,
            "E_INVALID_PANEL",
            "Panel is only allowed as the unique root of App",
        ));
    }
    if tag == "Card" && in_card {
        return Err(ctx.err(
            node.span,
            node.site_id,
            "E_INVALID_TREE",
            "Card cannot be nested inside Card",
        ));
    }
    if tag == "List" && in_list {
        return Err(ctx.err(
            node.span,
            node.site_id,
            "E_INVALID_TREE",
            "List cannot be nested inside List",
        ));
    }

    let needs_key = require_explicit_key
        || is_interactive_primitive(tag)
        || (is_container_primitive(tag) && tag != "Panel");
    if needs_key {
        let key_attr = find_attr(node, "key").ok_or_else(|| {
            ctx.err(
                node.span,
                node.site_id,
                "E_MISSING_KEY",
                format!("<{tag}> requires an explicit key"),
            )
        })?;
        validate_key_attr(ctx, key_attr, is_input_primitive(tag))?;
    } else if let Some(key_attr) = find_attr(node, "key") {
        validate_key_attr(ctx, key_attr, false)?;
    }

    if node.action_kind == Some("submit") {
        ctx.submit_buttons += 1;
        if ctx.submit_buttons > 1 {
            return Err(ctx.err(
                node.span,
                node.site_id,
                "E_SUBMIT_INVALID",
                "at most one submit Button allowed",
            ));
        }
        if !is_panel_direct || !is_panel_last_direct {
            return Err(ctx.err(
                node.span,
                node.site_id,
                "E_SUBMIT_INVALID",
                "submit Button must be the last direct child of Panel",
            ));
        }
    }

    // Validate attribute whitelist per primitive.
    let allowed_attrs: &[&str] = match tag {
        "Panel" => &["title"],
        "Column" | "Row" => &["key", "gap"],
        "Card" => &["key", "title"],
        "Text" => &["key", "tone", "lines"],
        "Metric" => &["key", "label", "value", "unit", "tone"],
        "Button" => &["key", "label", "variant", "disabled", "onPress"],
        "Slider" => &[
            "key", "label", "min", "max", "step", "value", "unit", "disabled", "onChange",
        ],
        "Switch" => &["key", "label", "checked", "disabled", "onChange"],
        "Segments" => &["key", "label", "options", "value", "onChange"],
        "List" => &["key", "label"],
        "Progress" => &["key", "label", "value"],
        "Bars" => &["key", "label", "values", "labels"],
        "QrCode" => &["key", "url", "label", "description"],
        _ => &[],
    };

    for attr in &mut node.attrs {
        if !allowed_attrs.contains(&attr.name.as_str()) {
            return Err(ctx.err(
                attr.span,
                attr.site_id,
                "E_FORBIDDEN_PROP",
                format!("attribute \"{}\" is not allowed on <{tag}>", attr.name),
            ));
        }
        match &mut attr.value {
            AttrValue::Str(s) => match attr.name.as_str() {
                "title" | "label" => {
                    let len = s.chars().count();
                    if len == 0 || len > MAX_LABEL_SCALARS || s.trim().is_empty() {
                        return Err(ctx.err(
                            attr.span,
                            attr.site_id,
                            "E_INVALID_PROP",
                            format!(
                                "{} must be non-blank 1..={MAX_LABEL_SCALARS} unicode scalars",
                                attr.name
                            ),
                        ));
                    }
                }
                "unit" => {
                    if s.chars().count() > MAX_UNIT_SCALARS {
                        return Err(ctx.err(
                            attr.span,
                            attr.site_id,
                            "E_INVALID_PROP",
                            format!("unit exceeds {MAX_UNIT_SCALARS} unicode scalars"),
                        ));
                    }
                }
                "tone" => {
                    if !matches!(s.as_str(), "normal" | "muted" | "accent") {
                        return Err(ctx.err(
                            attr.span,
                            attr.site_id,
                            "E_INVALID_PROP",
                            "tone must be normal, muted, or accent",
                        ));
                    }
                }
                "variant" if !matches!(s.as_str(), "primary" | "quiet") => {
                    return Err(ctx.err(
                        attr.span,
                        attr.site_id,
                        "E_INVALID_PROP",
                        "Button variant must be primary or quiet",
                    ));
                }
                "url" if tag == "QrCode" => {
                    if let Err(reason) = validate_https_url(s, "QrCode.url") {
                        return Err(ctx.err(attr.span, attr.site_id, "E_INVALID_PROP", reason));
                    }
                }
                "description" if tag == "QrCode" => {
                    let len = s.chars().count();
                    if len == 0 || len > MAX_TEXT_SCALARS || s.trim().is_empty() {
                        return Err(ctx.err(
                            attr.span,
                            attr.site_id,
                            "E_INVALID_PROP",
                            format!(
                                "QrCode.description must be non-blank 1..={MAX_TEXT_SCALARS} unicode scalars"
                            ),
                        ));
                    }
                }
                _ => {}
            },
            AttrValue::Expr(e) => {
                validate_expr(ctx, e, false, false)?;
                if attr.name == "gap" {
                    if let Some(g) = eval_const_number(e)
                        && g != 4.0
                        && g != 8.0
                        && g != 12.0
                    {
                        return Err(ctx.err(
                            attr.span,
                            attr.site_id,
                            "E_INVALID_PROP",
                            "gap must be 4, 8, or 12",
                        ));
                    }
                } else if attr.name == "lines"
                    && let Some(l) = eval_const_number(e)
                    && !matches!(l, 1.0 | 2.0 | 3.0 | 4.0)
                {
                    return Err(ctx.err(
                        attr.span,
                        attr.site_id,
                        "E_INVALID_PROP",
                        "lines must be 1..=4",
                    ));
                }
            }
            AttrValue::Handler(h) => {
                validate_handler(ctx, h, allow_actions, tag)?;
            }
        }
    }

    // Primitive-specific required props and controlled state checks
    match tag {
        "Panel" => {
            if find_attr(node, "title").is_none() {
                return Err(ctx.err(
                    node.span,
                    node.site_id,
                    "E_MISSING_PROP",
                    "Panel requires title",
                ));
            }
        }
        "Metric" => {
            if find_attr(node, "label").is_none() || find_attr(node, "value").is_none() {
                return Err(ctx.err(
                    node.span,
                    node.site_id,
                    "E_MISSING_PROP",
                    "Metric requires label and value",
                ));
            }
        }
        "Progress" => {
            if find_attr(node, "label").is_none() || find_attr(node, "value").is_none() {
                return Err(ctx.err(
                    node.span,
                    node.site_id,
                    "E_MISSING_PROP",
                    "Progress requires label and value",
                ));
            }
        }
        "Bars" => {
            if find_attr(node, "label").is_none()
                || find_attr(node, "values").is_none()
                || find_attr(node, "labels").is_none()
            {
                return Err(ctx.err(
                    node.span,
                    node.site_id,
                    "E_MISSING_PROP",
                    "Bars requires label, values, and labels",
                ));
            }
        }
        "QrCode" => {
            if find_attr(node, "url").is_none() {
                return Err(ctx.err(
                    node.span,
                    node.site_id,
                    "E_MISSING_PROP",
                    "QrCode requires url",
                ));
            }
        }
        "Button" => {
            if find_attr(node, "label").is_none() || find_attr(node, "onPress").is_none() {
                return Err(ctx.err(
                    node.span,
                    node.site_id,
                    "E_MISSING_PROP",
                    "Button requires label and onPress",
                ));
            }
            ctx.interactive_count += 1;
            if let Some(v) = find_attr(node, "variant")
                && matches!(&v.value, AttrValue::Str(s) if s == "primary")
            {
                ctx.primary_buttons += 1;
                if ctx.primary_buttons > 1 {
                    return Err(ctx.err(
                        v.span,
                        v.site_id,
                        "E_INVALID_TREE",
                        "at most one primary Button allowed",
                    ));
                }
            }
        }
        "Slider" => {
            let min_a = find_attr(node, "min");
            let max_a = find_attr(node, "max");
            let step_a = find_attr(node, "step");
            let val_a = find_attr(node, "value");
            let ch_a = find_attr(node, "onChange");
            if find_attr(node, "label").is_none()
                || min_a.is_none()
                || max_a.is_none()
                || step_a.is_none()
                || val_a.is_none()
                || ch_a.is_none()
            {
                return Err(ctx.err(
                    node.span,
                    node.site_id,
                    "E_MISSING_PROP",
                    "Slider requires label, min, max, step, value, and onChange",
                ));
            }
            let mut node_state_binding: Option<(String, String)> = None;
            if let AttrValue::Expr(Expr {
                kind: ExprKind::Ident(s),
                ..
            }) = &val_a.unwrap().value
            {
                node_state_binding = Some((s.clone(), "number".into()));
            }
            check_controlled_binding(ctx, val_a.unwrap(), ch_a.unwrap(), "number", "Slider")?;
            if let (AttrValue::Expr(min_e), AttrValue::Expr(max_e), AttrValue::Expr(step_e)) = (
                &min_a.unwrap().value,
                &max_a.unwrap().value,
                &step_a.unwrap().value,
            ) && let (Some(min), Some(max), Some(step)) = (
                eval_const_number(min_e),
                eval_const_number(max_e),
                eval_const_number(step_e),
            ) {
                if let Err(reason) = validate_slider_alignment(min, max, step, min) {
                    return Err(ctx.err(node.span, node.site_id, "E_INVALID_PROP", reason));
                }
                if (max - min) / step > MAX_SLIDER_STEPS as f64 {
                    return Err(ctx.err(
                        node.span,
                        node.site_id,
                        "E_INVALID_PROP",
                        format!("slider exceeds {MAX_SLIDER_STEPS} steps"),
                    ));
                }
            }
            node.state_binding = node_state_binding;
            ctx.interactive_count += 1;
        }
        "Switch" => {
            let chk_a = find_attr(node, "checked");
            let ch_a = find_attr(node, "onChange");
            if find_attr(node, "label").is_none() || chk_a.is_none() || ch_a.is_none() {
                return Err(ctx.err(
                    node.span,
                    node.site_id,
                    "E_MISSING_PROP",
                    "Switch requires label, checked, and onChange",
                ));
            }
            let mut node_state_binding: Option<(String, String)> = None;
            if let AttrValue::Expr(Expr {
                kind: ExprKind::Ident(s),
                ..
            }) = &chk_a.unwrap().value
            {
                node_state_binding = Some((s.clone(), "boolean".into()));
            }
            check_controlled_binding(ctx, chk_a.unwrap(), ch_a.unwrap(), "boolean", "Switch")?;
            node.state_binding = node_state_binding;
            ctx.interactive_count += 1;
        }
        "Segments" => {
            let opt_a = find_attr(node, "options");
            let val_a = find_attr(node, "value");
            let ch_a = find_attr(node, "onChange");
            if find_attr(node, "label").is_none()
                || opt_a.is_none()
                || val_a.is_none()
                || ch_a.is_none()
            {
                return Err(ctx.err(
                    node.span,
                    node.site_id,
                    "E_MISSING_PROP",
                    "Segments requires label, options, value, and onChange",
                ));
            }
            let mut node_state_binding: Option<(String, String)> = None;
            if let AttrValue::Expr(Expr {
                kind: ExprKind::Ident(s),
                ..
            }) = &val_a.unwrap().value
            {
                node_state_binding = Some((s.clone(), "string".into()));
            }
            check_controlled_binding(ctx, val_a.unwrap(), ch_a.unwrap(), "string", "Segments")?;
            node.state_binding = node_state_binding;
            ctx.interactive_count += 1;
        }
        _ => {}
    }

    if ctx.interactive_count > MAX_INTERACTIVE_NODES {
        return Err(ctx.err(
            node.span,
            node.site_id,
            "E_LIMIT_EXCEEDED",
            format!("interactive nodes exceed {MAX_INTERACTIVE_NODES}"),
        ));
    }

    // Validate children counts & submit placement
    let jsx_count = node.children.len();
    match tag {
        "Panel" => {
            if jsx_count > 8 {
                return Err(ctx.err(
                    node.span,
                    node.site_id,
                    "E_LIMIT_EXCEEDED",
                    "Panel allows at most 8 children",
                ));
            }
            if !provisional && jsx_count == 0 {
                return Err(ctx.err(
                    node.span,
                    node.site_id,
                    "E_EMPTY_PANEL",
                    "Panel must have at least 1 child",
                ));
            }
            for (idx, ch) in node.children.iter().enumerate() {
                if let JsxChild::Jsx(jn) = ch
                    && jn.action_kind == Some("submit")
                    && idx + 1 != node.children.len()
                {
                    return Err(ctx.err(
                        jn.span,
                        jn.site_id,
                        "E_SUBMIT_INVALID",
                        "submit Button must be the last direct child of Panel",
                    ));
                }
            }
        }
        "Column" if jsx_count > 8 => {
            return Err(ctx.err(
                node.span,
                node.site_id,
                "E_LIMIT_EXCEEDED",
                "Column allows <=8 children",
            ));
        }
        "Row" if jsx_count > 2 => {
            return Err(ctx.err(
                node.span,
                node.site_id,
                "E_LIMIT_EXCEEDED",
                "Row allows <=2 children",
            ));
        }
        "Card" if jsx_count > 6 => {
            return Err(ctx.err(
                node.span,
                node.site_id,
                "E_LIMIT_EXCEEDED",
                "Card allows <=6 children",
            ));
        }
        "List" if jsx_count > 16 => {
            return Err(ctx.err(
                node.span,
                node.site_id,
                "E_LIMIT_EXCEEDED",
                "List allows <=16 children",
            ));
        }
        "Text" => {
            for ch in &mut node.children {
                match ch {
                    JsxChild::Text(t, span, sid) => {
                        if t.chars().count() > MAX_TEXT_SCALARS {
                            return Err(ctx.err(
                                *span,
                                *sid,
                                "E_INVALID_PROP",
                                format!("Text exceeds {MAX_TEXT_SCALARS} unicode scalars"),
                            ));
                        }
                    }
                    JsxChild::Expr(e) => validate_expr(ctx, e, false, false)?,
                    _ => {
                        return Err(ctx.err(
                            node.span,
                            node.site_id,
                            "E_INVALID_TREE",
                            "Text may only contain plain text or scalar interpolations",
                        ));
                    }
                }
            }
            return Ok(());
        }
        t if !is_container_primitive(t) && jsx_count > 0 => {
            return Err(ctx.err(
                node.span,
                node.site_id,
                "E_INVALID_TREE",
                format!("<{t}> cannot have children"),
            ));
        }
        _ => {}
    }

    let mut sibling_keys = HashSet::new();
    let total_children = node.children.len();
    for (ch_idx, ch) in node.children.iter_mut().enumerate() {
        let child_is_panel_direct = tag == "Panel";
        let child_is_panel_last = child_is_panel_direct && ch_idx + 1 == total_children;
        match ch {
            JsxChild::Jsx(child_node) => {
                if child_node.action_kind == Some("submit") && !child_is_panel_direct {
                    return Err(ctx.err(
                        child_node.span,
                        child_node.site_id,
                        "E_SUBMIT_INVALID",
                        "submit Button must be a direct child of Panel",
                    ));
                }
                if let Some(ka) = find_attr(child_node, "key")
                    && let AttrValue::Str(k) = &ka.value
                    && !sibling_keys.insert(k.clone())
                {
                    return Err(ctx.err(
                        ka.span,
                        ka.site_id,
                        "E_DUPLICATE_KEY",
                        format!("duplicate sibling key \"{k}\""),
                    ));
                }
                validate_jsx_node(
                    ctx,
                    child_node,
                    false,
                    depth + 1,
                    call_depth,
                    in_card || tag == "Card",
                    in_list || tag == "List",
                    tag == "List",
                    child_is_panel_direct,
                    child_is_panel_last,
                    allow_actions,
                    provisional,
                )?;
            }
            JsxChild::Text(t, span, sid) => {
                if !t.trim().is_empty() {
                    return Err(ctx.err(
                        *span,
                        *sid,
                        "E_TEXT_NOT_ALLOWED",
                        format!("plain text only allowed inside <Text>, not <{tag}>"),
                    ));
                }
            }
            JsxChild::Expr(e) => {
                validate_expr_inner(
                    ctx,
                    e,
                    true,
                    false,
                    allow_actions,
                    child_is_panel_direct,
                    child_is_panel_last,
                    depth + 1,
                    call_depth,
                    in_card || tag == "Card",
                    in_list || tag == "List",
                    tag == "List",
                    0,
                )?;
            }
            JsxChild::KeyedMap {
                array,
                param,
                body,
                span,
                site_id,
            } => {
                validate_expr(ctx, array, false, false)?;
                if ctx.bindings.contains_key(param) {
                    return Err(ctx.err(
                        *span,
                        *site_id,
                        "E_SHADOWING",
                        format!("map param \"{param}\" shadows existing binding"),
                    ));
                }
                ctx.bindings.insert(param.clone(), BindingKind::MapParam);
                let res = validate_jsx_node(
                    ctx,
                    body,
                    false,
                    depth + 1,
                    call_depth,
                    in_card || tag == "Card",
                    in_list || tag == "List",
                    true,
                    false,
                    false,
                    false,
                    provisional,
                );
                ctx.bindings.remove(param);
                res?;
            }
        }
    }
    Ok(())
}

fn eval_static_key_expr(expr: &Expr) -> Option<String> {
    match &expr.kind {
        ExprKind::Str(s) => Some(s.clone()),
        ExprKind::Binary {
            op: BinOp::Add,
            left,
            right,
        } => {
            let a = eval_static_key_expr(left)?;
            let b = eval_static_key_expr(right)?;
            Some(format!("{a}{b}"))
        }
        ExprKind::Cond {
            test,
            consequent,
            alternate,
        } => match &test.kind {
            ExprKind::Bool(true) => eval_static_key_expr(consequent),
            ExprKind::Bool(false) => eval_static_key_expr(alternate),
            _ => {
                let a = eval_static_key_expr(consequent)?;
                let b = eval_static_key_expr(alternate)?;
                if a == b { Some(a) } else { None }
            }
        },
        _ => None,
    }
}

fn validate_key_attr(
    ctx: &mut SemCtx<'_>,
    attr: &JsxAttr,
    is_input: bool,
) -> Result<(), UiFailure> {
    match &attr.value {
        AttrValue::Str(s) => {
            if !is_valid_key(s) {
                return Err(ctx.err(
                    attr.span,
                    attr.site_id,
                    "E_INVALID_KEY",
                    format!("invalid key \"{s}\" (must match [A-Za-z0-9_-]{{1,32}})"),
                ));
            }
            if is_input && !ctx.input_keys.insert(s.clone()) {
                return Err(ctx.err(
                    attr.span,
                    attr.site_id,
                    "E_DUPLICATE_KEY",
                    format!("duplicate input key \"{s}\""),
                ));
            }
            Ok(())
        }
        AttrValue::Expr(e) => {
            let mut cloned = e.clone();
            validate_expr(ctx, &mut cloned, false, false)?;
            // P0-1 (Round 5): Apply the same input-key uniqueness check to statically resolvable
            // key expressions (e.g. `key={"s"}`, `key={"s"+""}`, `key={y?"s":"s"}`).
            if let Some(s) = eval_static_key_expr(&cloned) {
                if !is_valid_key(&s) {
                    return Err(ctx.err(
                        attr.span,
                        attr.site_id,
                        "E_INVALID_KEY",
                        format!("invalid key \"{s}\" (must match [A-Za-z0-9_-]{{1,32}})"),
                    ));
                }
                if is_input && !ctx.input_keys.insert(s.clone()) {
                    return Err(ctx.err(
                        attr.span,
                        attr.site_id,
                        "E_DUPLICATE_KEY",
                        format!("duplicate input key \"{s}\""),
                    ));
                }
            }
            Ok(())
        }
        AttrValue::Handler(_) => Err(ctx.err(
            attr.span,
            attr.site_id,
            "E_INVALID_KEY",
            "key cannot be a handler",
        )),
    }
}

fn check_controlled_binding(
    ctx: &SemCtx<'_>,
    val_attr: &JsxAttr,
    on_change_attr: &JsxAttr,
    expected_kind: &str,
    tag: &str,
) -> Result<(), UiFailure> {
    let state_name = match &val_attr.value {
        AttrValue::Expr(Expr {
            kind: ExprKind::Ident(name),
            ..
        }) => name,
        _ => {
            return Err(ctx.err(
                val_attr.span,
                val_attr.site_id,
                "E_UNCONTROLLED_INPUT",
                format!("{tag} value/checked must directly reference a useState variable"),
            ));
        }
    };
    let Some(BindingKind::State { setter, value_kind }) = ctx.bindings.get(state_name) else {
        return Err(ctx.err(
            val_attr.span,
            val_attr.site_id,
            "E_UNCONTROLLED_INPUT",
            format!("{tag} value/checked \"{state_name}\" is not a useState variable"),
        ));
    };
    if value_kind != expected_kind {
        return Err(ctx.err(
            val_attr.span,
            val_attr.site_id,
            "E_TYPE_MISMATCH",
            format!("{tag} expects useState<{expected_kind}>, got {value_kind}"),
        ));
    }
    match &on_change_attr.value {
        AttrValue::Handler(h) => {
            if let Some(direct) = &h.setter_direct {
                if direct != setter {
                    return Err(ctx.err(
                        on_change_attr.span,
                        on_change_attr.site_id,
                        "E_UNCONTROLLED_INPUT",
                        format!("{tag} onChange must match setter \"{setter}\""),
                    ));
                }
                Ok(())
            } else {
                Err(ctx.err(
                    on_change_attr.span,
                    on_change_attr.site_id,
                    "E_UNCONTROLLED_INPUT",
                    format!("{tag} onChange must directly pass setter \"{setter}\""),
                ))
            }
        }
        _ => Err(ctx.err(
            on_change_attr.span,
            on_change_attr.site_id,
            "E_UNCONTROLLED_INPUT",
            format!("{tag} onChange must be setter \"{setter}\""),
        )),
    }
}

fn validate_handler(
    ctx: &mut SemCtx<'_>,
    handler: &mut Handler,
    allow_actions: bool,
    tag: &str,
) -> Result<(), UiFailure> {
    if let Some(direct) = &handler.setter_direct {
        if !matches!(ctx.bindings.get(direct), Some(BindingKind::Setter { .. })) {
            return Err(ctx.err(
                handler.span,
                handler.site_id,
                "E_INVALID_SETTER",
                format!("\"{direct}\" is not a declared useState setter"),
            ));
        }
        return Ok(());
    }
    if let Some(p) = &handler.param {
        if ctx.bindings.contains_key(p) {
            return Err(ctx.err(
                handler.span,
                handler.site_id,
                "E_SHADOWING",
                format!("handler param \"{p}\" shadows existing binding"),
            ));
        }
        ctx.bindings.insert(p.clone(), BindingKind::UpdaterParam);
    }
    let mut external_actions = 0usize;
    let mut local_ops = 0usize;
    let res = (|| {
        for op in &mut handler.ops {
            match op {
                HandlerOp::Local(lop) => {
                    validate_local_op(ctx, lop)?;
                    local_ops += 1;
                }
                HandlerOp::Submit { span, site_id } => {
                    if !allow_actions || tag != "Button" {
                        return Err(ctx.err(
                            *span,
                            *site_id,
                            "E_SUBMIT_INVALID",
                            "submit() is only allowed on an App Button onPress",
                        ));
                    }
                    external_actions += 1;
                }
                HandlerOp::Close { span, site_id } => {
                    if !allow_actions || tag != "Button" {
                        return Err(ctx.err(
                            *span,
                            *site_id,
                            "E_INVALID_ACTION",
                            "close() is only allowed on an App Button onPress",
                        ));
                    }
                    external_actions += 1;
                }
                HandlerOp::InvokeTool {
                    setter,
                    span,
                    site_id,
                    ..
                } => {
                    if !allow_actions || tag != "Button" {
                        return Err(ctx.err(
                            *span,
                            *site_id,
                            "E_FORBIDDEN_TOOL",
                            "invokeTool() is only allowed on an App Button onPress",
                        ));
                    }
                    match ctx.bindings.get(setter) {
                        Some(BindingKind::Setter { value_kind, .. }) => {
                            if value_kind != "number" {
                                return Err(ctx.err(
                                    *span,
                                    *site_id,
                                    "E_TYPE_MISMATCH",
                                    format!(
                                        "invokeTool(\"facts.summary\") requires useState<number> setter, got {value_kind}"
                                    ),
                                ));
                            }
                        }
                        _ => {
                            return Err(ctx.err(
                                *span,
                                *site_id,
                                "E_INVALID_SETTER",
                                format!(
                                    "invokeTool setter \"{setter}\" is not a declared useState setter"
                                ),
                            ));
                        }
                    }
                    external_actions += 1;
                }
            }
        }
        if external_actions > 1 {
            return Err(ctx.err(
                handler.span,
                handler.site_id,
                "E_MULTIPLE_ACTIONS",
                "a single press handler may execute at most one external action",
            ));
        }
        if external_actions > 0 && local_ops > 0 {
            return Err(ctx.err(
                handler.span,
                handler.site_id,
                "E_MIXED_ACTION",
                "external actions (submit/close/invokeTool) cannot be mixed with local writes",
            ));
        }
        Ok(())
    })();
    if let Some(p) = &handler.param {
        ctx.bindings.remove(p);
    }
    res
}
