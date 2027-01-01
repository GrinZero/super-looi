//! Offline evaluation stdio NDJSON bridge for the real Rust `IntelligentUiHost`
//! (`Supervisor` + QuickJS `StreamingCompiler` + `reconciler.js` + tree/frame/action validators).

use std::io::{self, BufRead, Write};

use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Open {
        id: u64,
        #[serde(rename = "requestJson")]
        request_json: String,
    },
    Step {
        id: u64,
        #[serde(rename = "requestJson")]
        request_json: String,
    },
    Close {
        id: u64,
        sid: String,
        epoch: String,
        reason: String,
    },
}

#[derive(Serialize)]
struct Response {
    id: u64,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn main() {
    let owner = format!("eval-cli-{}", uuid::Uuid::new_v4());
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());

    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<Request>(trimmed) {
            Ok(Request::Open { id, request_json }) => {
                match nsh_app_nsh::intelligent_ui::cli_open(&owner, &request_json) {
                    Ok(result) => Response {
                        id,
                        ok: true,
                        result: Some(result),
                        error: None,
                    },
                    Err(error) => Response {
                        id,
                        ok: false,
                        result: None,
                        error: Some(error),
                    },
                }
            }
            Ok(Request::Step { id, request_json }) => {
                let result = nsh_app_nsh::intelligent_ui::cli_step_blocking(&owner, &request_json);
                Response {
                    id,
                    ok: true,
                    result: Some(result),
                    error: None,
                }
            }
            Ok(Request::Close {
                id,
                sid,
                epoch,
                reason,
            }) => {
                nsh_app_nsh::intelligent_ui::cli_close(&owner, &sid, &epoch, &reason);
                Response {
                    id,
                    ok: true,
                    result: None,
                    error: None,
                }
            }
            Err(err) => Response {
                id: 0,
                ok: false,
                result: None,
                error: Some(format!("invalid bridge request: {err}")),
            },
        };
        if serde_json::to_writer(&mut out, &resp).is_err() {
            break;
        }
        if writeln!(out).is_err() || out.flush().is_err() {
            break;
        }
    }

    nsh_app_nsh::intelligent_ui::cli_release_owner(&owner);
}
