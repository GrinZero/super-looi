//! Native signed `.nshpkg` plugin runtime loader for Runtime VM #2.
//! Verifies packages directly via `nsh_package::TrustStore` and extracts `runtime.mjs`
//! so VM #2 never depends on UI engine chunk interception or UI-only NSH modules.

use rquickjs::{Ctx, Function, prelude::Async};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

fn validate_plugin_identity(plugin: &str, hash: &str) -> Result<(), String> {
    let valid_plugin = (2..=48).contains(&plugin.len())
        && !plugin.starts_with('-')
        && plugin
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && plugin != "vision-person-tracker";
    let valid_hash = hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit());
    if !valid_plugin || !valid_hash {
        return Err(format!("plugin.module.name: {plugin}-{hash}"));
    }
    Ok(())
}

pub(crate) fn verify_and_extract_asset(
    data_dir: &Path,
    plugin: &str,
    hash: &str,
    asset_name: &str,
) -> Result<String, String> {
    validate_plugin_identity(plugin, hash)?;
    let root = option_env!("LOOI_PLUGIN_PUBLIC_KEY").unwrap_or("");
    let key = nsh_package::PublicKey::from_base64(root)
        .map_err(|e| format!("plugin.module.trust: {e}"))?;
    let file = data_dir
        .join("node-compat/files/home/plugin-packages")
        .join(format!("{hash}.nshpkg"));
    let bytes =
        std::fs::read(&file).map_err(|e| format!("plugin.module.read {}: {e}", file.display()))?;
    let mut trust = nsh_package::TrustStore::new();
    trust.add_root(key);
    let verified = trust
        .verify(&bytes, "")
        .map_err(|e| format!("plugin.module.verify: {e}"))?;
    // The catalog hashes the stored bytes. NSH's verified.sha256 identifies the raw encoding.
    let digest: String = Sha256::digest(&bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    if digest != hash || verified.app.id != format!("com.superlooi.plugin.{plugin}") {
        return Err(format!("plugin.module.identity: {plugin}-{hash}"));
    }
    let (_, module) = verified
        .assets
        .into_iter()
        .find(|(name, _)| name == asset_name)
        .ok_or_else(|| format!("plugin.module.read: signed package lacks {asset_name}"))?;
    String::from_utf8(module).map_err(|e| format!("plugin.module.decode: {e}"))
}

pub(crate) fn install(ctx: &Ctx<'_>, data_dir: PathBuf) -> rquickjs::Result<()> {
    ctx.globals().set(
        "__looi_load_plugin_runtime",
        Function::new(
            ctx.clone(),
            Async(move |raw: String| {
                let data_dir = data_dir.clone();
                async move {
                    let outcome = async {
                        let v: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
                        let plugin = v["plugin"].as_str().ok_or("missing plugin id")?.to_owned();
                        let hash = v["digest"]
                            .as_str()
                            .ok_or("missing plugin digest")?
                            .to_owned();
                        tokio::task::spawn_blocking(move || {
                            verify_and_extract_asset(&data_dir, &plugin, &hash, "runtime.mjs")
                        })
                        .await
                        .map_err(|e| format!("plugin.module.join: {e}"))?
                    }
                    .await;
                    match outcome {
                        Ok(source) => json!({ "value": source }).to_string(),
                        Err(error) => json!({ "error": error }).to_string(),
                    }
                }
            }),
        )?,
    )?;
    Ok(())
}
