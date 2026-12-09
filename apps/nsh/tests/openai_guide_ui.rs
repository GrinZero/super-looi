use nsh_core::{
    Points,
    geometry::size,
    platform::{Locale, Os},
};
use nsh_engine::EngineConfig;
use nsh_testing::{Headless, MemoryStorage, compile_tsx};
use std::{path::Path, sync::Arc, time::Duration};

fn open_app(
    data_dir: &Path,
    storage: Arc<MemoryStorage>,
    locale: &str,
    entry: &str,
) -> Result<Headless, String> {
    let sets = vec![nsh_base::registry(), nsh_app_nsh::registry()];
    let bundle = compile_tsx(Path::new(env!("CARGO_MANIFEST_DIR")).join(entry), &sets)?;
    let mut config =
        EngineConfig::new(bundle.with_app_id(Some("com.superlooi.openai-guide-ui-test")));
    config.ui_sets = sets;
    config.data_dir = Some(data_dir.to_owned());
    config.storage = Some(storage);
    config.environment.locale = Locale::parse(locale).ok_or("Invalid test locale")?;
    let mut app = Headless::start(config).map_err(|error| error.to_string())?;
    app.wait_until("app ready", Duration::from_secs(10), |screen| {
        screen.enabled("voice-toggle") == Ok(true)
    })?;
    Ok(app)
}

#[test]
fn clean_install_hides_openai_setup_guide_without_plugin() -> Result<(), String> {
    let data = tempfile::tempdir().map_err(|error| error.to_string())?;
    let mut app = open_app(data.path(), MemoryStorage::new([]), "zh-CN", "App.tsx")?;
    app.set_viewport(size(Points(844.0), Points(390.0)))?;
    app.press("connection-settings")?;
    app.wait_for("tier-slot-main")?;
    assert!(!app.shows("open-openai-guide-btn"));
    assert!(!app.shows("models-openai-guide-btn"));
    Ok(())
}

#[test]
fn openai_setup_guide_walks_through_oauth_and_api_key_steps_in_landscape() -> Result<(), String> {
    for reduced in [false, true] {
        let data = tempfile::tempdir().map_err(|error| error.to_string())?;
        let sets = vec![nsh_base::registry(), nsh_app_nsh::registry()];
        let bundle = compile_tsx(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("ModelsTieredProbe.tsx"),
            &sets,
        )?;
        let mut config = EngineConfig::new(
            bundle
                .with_app_id(Some("com.superlooi.openai-guide-ui-test"))
                .with_capabilities_json(Some(r#"{"openUrl":{"schemes":["https"]}}"#))?,
        );
        config.ui_sets = sets;
        config.data_dir = Some(data.path().to_owned());
        config.storage = Some(MemoryStorage::new([]));
        config.environment.locale = Locale::parse("zh-CN").ok_or("Invalid test locale")?;
        config.environment.os = Os::Android;
        let mut app = Headless::start(config).map_err(|error| error.to_string())?;
        app.set_viewport(size(Points(844.0), Points(390.0)))?;
        app.set_environment("reduce motion", |env| env.reduce_motion = reduced)?;

        app.wait_for("open-openai-guide-btn")?;
        app.wait_for("models-openai-guide-btn")?;

        app.press("models-openai-guide-btn")?;
        app.wait_for("1. 登录 ChatGPT 订阅")?;
        app.wait_for("guide-oauth-start-btn")?;
        app.wait_for("openai-guide-skip-step1")?;

        let authorize_url = "https://auth.openai.com/api/accounts/authorize";
        app.fail_open_urls(authorize_url)?;
        app.press("guide-oauth-start-btn")?;
        app.wait_for("系统无法打开浏览器验证页")?;
        assert_eq!(app.screen().opened_urls(), [authorize_url]);
        app.press("guide-oauth-open-signin")?;
        app.wait_for("系统无法打开浏览器验证页")?;
        assert_eq!(app.screen().opened_urls(), [authorize_url, authorize_url]);
        app.press("guide-oauth-cancel")?;
        app.wait_for("guide-oauth-start-btn")?;

        app.press("openai-guide-skip-step1")?;
        app.wait_for("openai-guide-billing-link")?;
        app.wait_for("openai-guide-apikeys-link")?;
        app.wait_for("openai-guide-api-key")?;
        app.wait_for("openai-guide-toggle-voice")?;
        app.wait_for("openai-guide-toggle-decision")?;
        assert_eq!(app.screen().enabled("openai-guide-apply-btn"), Ok(false));

        app.type_text("openai-guide-api-key", "sk-test-1234")?;
        app.wait_until(
            "apply button enabled after key entry",
            Duration::from_secs(3),
            |screen| screen.enabled("openai-guide-apply-btn") == Ok(true),
        )?;

        // Unchecking both downstream targets disables apply; re-checking one restores it.
        app.press("openai-guide-toggle-voice")?;
        app.press("openai-guide-toggle-decision")?;
        app.wait_until(
            "apply button disabled when no target selected",
            Duration::from_secs(3),
            |screen| screen.enabled("openai-guide-apply-btn") == Ok(false),
        )?;
        app.press("openai-guide-toggle-decision")?;
        app.wait_until(
            "apply button re-enabled for single decision target",
            Duration::from_secs(3),
            |screen| screen.enabled("openai-guide-apply-btn") == Ok(true),
        )?;

        app.press("openai-guide-prev-step")?;
        app.wait_for("guide-oauth-start-btn")?;

        app.press("openai-guide-close")?;
        app.wait_for_gone("openai-guide-close", Duration::from_secs(5))?;
        app.wait_for("open-openai-guide-btn")?;
    }
    Ok(())
}
