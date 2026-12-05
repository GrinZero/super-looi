use nsh_core::{
    Points,
    geometry::{point, size},
    platform::Locale,
};
use nsh_engine::EngineConfig;
use nsh_testing::{Headless, MemoryStorage, compile_tsx};
use std::{path::Path, sync::Arc, time::Duration};

fn open_app(
    data_dir: &Path,
    storage: Arc<MemoryStorage>,
    locale: &str,
) -> Result<Headless, String> {
    let sets = vec![nsh_base::registry(), nsh_app_nsh::registry()];
    let bundle = compile_tsx(Path::new(env!("CARGO_MANIFEST_DIR")).join("App.tsx"), &sets)?;
    let mut config = EngineConfig::new(bundle.with_app_id(Some("com.superlooi.app-ui-test")));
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
fn face_and_management_spaces_work_with_private_app_storage() -> Result<(), String> {
    let data = tempfile::tempdir().map_err(|error| error.to_string())?;
    let mut app = open_app(data.path(), MemoryStorage::new([]), "zh-CN")?;
    app.wait_for("陪伴待机")?;
    assert!(!app.shows("LIVE 对话"));

    app.press("connection-settings")?;
    for label in [
        "文本模型",
        "语音模型",
        "决策模型",
        "主模型（Main）",
        "子模型（Subagent）",
        "小模型（Small）",
        "模型",
        "底座",
        "家居",
        "任务",
        "设置",
    ] {
        app.wait_for(label)?;
    }
    // Clean install shows only built-in custom compatible endpoint and install entry under Connections.
    app.press("models-subtab-providers")?;
    app.wait_for("brand-custom")?;
    app.wait_for("install-provider-plugin-rail-btn")?;
    assert!(
        !app.shows("brand-zai"),
        "clean install must not bundle vendor providers"
    );
    assert!(
        !app.shows("brand-openai"),
        "clean install must not bundle openai provider"
    );
    app.wait_for("连接成功后加载可用模型")?;
    for hidden in ["gpt-5.4", "外观: 自动", "EN"] {
        assert!(!app.shows(hidden), "unexpected model-page text: {hidden}");
    }
    app.press("brand-custom")?;
    for label in [
        "OpenAI Completions",
        "OpenAI Responses",
        "Anthropic Messages",
    ] {
        app.wait_for(label)?;
    }

    app.press("model-tab-voice")?;
    app.wait_for("语音服务")?;
    app.wait_for("音色")?;
    app.wait_for("试听")?;
    for hidden in [
        "当前状态",
        "待机监听唤醒词（本地离线 KWS）",
        "待机（未占用麦克风）",
        "试听后留在当前页",
    ] {
        assert!(!app.shows(hidden), "unexpected voice-page text: {hidden}");
    }
    app.scroll("voice-configuration", Points(320.0))?;
    app.press("wake-toggle")?;
    app.wait_for("Hey LOOI 自动唤醒")?;

    app.press("nav-body")?;
    for label in [
        "蓝牙底座",
        "模拟体验",
        "扫描附近底座",
        "扫描后选择要连接的底座",
        "自动重连上次底座",
        "方向轮盘",
        "拖动摇杆无极变向 · 松手即停",
        "速度 0 · 转向 0",
        "急停",
        "抬头",
        "低头",
        "55°",
        "补光灯 · 已关闭",
        "0%",
    ] {
        app.wait_for(label)?;
    }
    app.press("body-mode-sim")?;
    app.wait_for("已吸合就绪")?;
    app.wait_for("LOOI 桌面底座")?;
    app.wait_for("100%")?;
    app.wait_for("外接供电")?;
    app.wait_for("其他可用底座")?;
    app.wait_for("卧室的 LOOI")?;
    app.press("body-sim-dock-switch")?;
    app.wait_for("已连接 · 未吸合")?;
    app.wait_for("电池供电")?;
    app.press("body-power-refresh")?;
    app.press("body-head-up")?;
    app.wait_for("85°")?;
    app.press("body-sim-dock-switch")?;
    app.wait_for("外接供电")?;
    app.press("body-head-down")?;
    app.wait_for("25°")?;
    app.press("back-to-face")?;
    app.wait_for("底座已吸合就绪")?;
    app.press("connection-settings")?;
    app.wait_for("底座")?;
    app.press("nav-body")?;
    app.wait_for("方向轮盘")?;
    app.press("body-light-toggle")?;
    app.wait_for("补光灯 · 已开启")?;
    app.wait_for("50%")?;
    app.drag(
        "body-wheel-joystick",
        point(Points(2.0), Points(2.0)),
        Default::default(),
    )?;
    app.wait_for("速度 0 · 转向 0")?;
    app.drag_and_hold(
        "body-wheel-joystick",
        point(Points(-28.0), Points(-32.0)),
        Default::default(),
    )?;
    app.wait_until(
        "stepless diagonal vector active",
        Duration::from_secs(3),
        |screen| {
            screen
                .texts()
                .iter()
                .any(|text| text.starts_with("速度 +") && text.contains("转向 +"))
        },
    )?;
    app.drop_held()?;
    app.wait_for("速度 0 · 转向 0")?;
    app.press("body-wheel-stop")?;

    app.press("nav-home")?;
    app.wait_for("我的设备")?;
    app.wait_for("服务绑定")?;
    app.wait_for("尚未开启家居设备源")?;
    app.press("home-empty-enable-sim")?;
    app.wait_for("大厅")?;
    app.wait_for("大厅监控")?;
    app.wait_for("扫地机器人")?;
    app.wait_for("基站待命 · 电量 100% · 上次 16㎡")?;
    app.wait_for("电饭煲")?;
    app.wait_for("大厅空调")?;
    // Open Camera dedicated full page and return
    app.press("id:home-card-simulation:sim_hall_camera")?;
    app.wait_for("画面与存储设置")?;
    app.wait_for("夜视模式")?;
    app.press("home-detail-back")?;
    // Open Robot Vacuum dedicated full page and return
    app.press("id:home-card-simulation:sim_robot_vacuum")?;
    app.wait_for("耗材寿命与维护")?;
    app.wait_for("拖地水量档位")?;
    app.press("home-detail-back")?;
    // Open Rice Cooker dedicated full page and return
    app.press("id:home-card-simulation:sim_rice_cooker")?;
    app.wait_for("工序阶段进度")?;
    app.wait_for("快煮饭")?;
    app.press("home-detail-back")?;
    // Enter per-room layout editing mode and test edge-resize + swap controls
    app.press("id:home-room-edit-大厅")?;
    app.wait_for("完成布局")?;
    assert!(!app.shows("2x2"));
    app.press("id:home-resize-right-simulation:sim_hall_ac")?;
    assert!(!app.shows("1x1"));
    app.press("id:home-card-simulation:sim_hall_camera")?;
    app.press("id:home-card-simulation:sim_hall_ac")?;
    assert!(!app.shows("home-detail-back"));
    app.press("id:home-room-edit-大厅")?;
    app.press("home-tab-services")?;
    app.wait_for("米家直连")?;
    app.press("home-service-tab-direct_miot")?;
    app.press("home-miot-region")?;
    app.press("新加坡")?;
    app.wait_for("新加坡")?;
    app.press("nav-tasks")?;
    app.wait_for("tasks-tab-checklist")?;
    app.press("tasks-tab-sessions")?;
    app.wait_for("任务记录")?;
    app.press("nav-plugins")?;
    for label in [
        "让 LOOI 连接更多能力",
        "全部",
        "开发工具",
        "Codex",
        "代码编写、任务委派与云端执行",
    ] {
        app.wait_for(label)?;
    }
    app.type_text("plugin-search", "no-such-plugin")?;
    app.wait_for("未找到匹配的插件")?;
    app.press("plugin-search-clear")?;
    app.wait_for("Codex")?;
    app.press("plugin-category-productivity")?;
    app.wait_for("Codex")?;
    app.press("plugin-codex")?;
    for label in [
        "插件列表",
        "账号连接",
        "ChatGPT 账号",
        "可用能力",
        "任务委派",
        "云端任务",
        "云端默认设置",
        "登录 ChatGPT 后可读取云端环境。",
        "执行详情",
    ] {
        app.wait_for(label)?;
    }
    assert!(!app.shows("id:plugin-environment"));
    assert!(!app.shows("id:plugin-branch"));
    assert!(!app.shows("back-btn"));
    app.press("plugin-back-to-list")?;
    app.wait_for("让 LOOI 连接更多能力")?;
    app.press("plugin-codex")?;
    app.wait_for("账号连接")?;
    app.press("nav-plugins")?;
    app.wait_for("让 LOOI 连接更多能力")?;
    app.press("plugin-codex")?;
    app.wait_for("账号连接")?;
    app.back()?;
    app.wait_for("让 LOOI 连接更多能力")?;
    app.press("nav-settings")?;
    app.wait_for("通用设置")?;
    app.press("appearance-light")?;
    app.wait_for("当前生效：浅色")?;
    app.press("appearance-dark")?;
    app.wait_for("当前生效：深色")?;
    app.press("appearance-system")?;
    app.wait_for("当前生效：浅色")?;
    app.press("back-to-face")?;
    app.press("compose")?;
    app.type_text("message-input", "查看当前目录")?;
    app.wait_for("发送")?;
    app.press("compose")?;
    app.wait_for_gone("发送", Duration::from_secs(5))?;
    Ok(())
}

#[test]
fn language_and_appearance_preferences_survive_reopening() -> Result<(), String> {
    let data = tempfile::tempdir().map_err(|error| error.to_string())?;
    let storage = MemoryStorage::new([]);
    let mut app = open_app(data.path(), storage.clone(), "en-GB")?;
    app.wait_for("Standing by")?;
    app.press("connection-settings")?;
    app.wait_for("Role Slots")?;
    app.press("nav-settings")?;
    app.wait_for("General settings")?;
    app.press("appearance-dark")?;
    app.wait_for("Active: Dark")?;
    app.press("language-select")?;
    app.press("简体中文")?;
    app.wait_for("当前生效：简体中文")?;
    app.wait_until("preferences saved", Duration::from_secs(5), |_| {
        let entries = storage.entries();
        entries.get("language-preference").map(String::as_str) == Some("zh-CN")
            && entries.get("appearance-preference").map(String::as_str) == Some("dark")
    })?;
    drop(app);

    let mut restored = open_app(data.path(), storage, "en-US")?;
    restored.wait_for("陪伴待机")?;
    restored.press("connection-settings")?;
    restored.wait_for("角色分配")?;
    restored.press("nav-settings")?;
    restored.wait_for("当前生效：深色")?;
    restored.press("language-select")?;
    restored.press("跟随系统")?;
    restored.wait_for("General settings")?;
    restored.press("nav-models")?;
    restored.press("model-tab-voice")?;
    restored.wait_for("Voice service")?;
    restored.press("nav-body")?;
    restored.wait_for("Directional Wheel")?;
    restored.wait_for("Speed 0 · Turn 0")?;
    restored.wait_for("Fill Light · Off")?;
    restored.press("nav-home")?;
    restored.wait_for("My Devices")?;
    restored.press("home-tab-services")?;
    restored.wait_for("Sign in to Xiaomi Home")?;
    restored.press("nav-tasks")?;
    restored.wait_for("Checklist")?;
    restored.press("tasks-tab-sessions")?;
    restored.wait_for("Sessions")?;
    Ok(())
}

#[test]
fn navigation_preserves_model_draft_and_selection() -> Result<(), String> {
    for (width, height, reduced) in [(844.0, 390.0, false), (844.0, 390.0, true)] {
        let data = tempfile::tempdir().map_err(|error| error.to_string())?;
        let mut app = open_app(data.path(), MemoryStorage::new([]), "zh-CN")?;
        app.set_viewport(size(Points(width), Points(height)))?;
        app.set_environment("reduce motion", |env| env.reduce_motion = reduced)?;
        app.press("connection-settings")?;
        app.wait_for("models-subtab-providers")?;
        app.press("models-subtab-providers")?;
        app.wait_for("brand-custom")?;
        app.press("brand-custom")?;
        app.wait_for("custom-model-id")?;
        app.type_text("custom-model-id", "navigation-draft")?;
        let draft = app
            .screen()
            .input_text("custom-model-id")?
            .unwrap()
            .to_owned();
        app.press("model-tab-voice")?;
        app.wait_for("edit-voice-id")?;
        assert!(!app.shows("custom-model-id"));
        app.press("model-tab-decision")?;
        app.wait_for("decision-provider-custom")?;
        app.press("model-tab-text")?;
        app.wait_for("custom-model-id")?;
        assert_eq!(
            app.screen().input_text("custom-model-id")?,
            Some(draft.as_str())
        );
        app.press("back-btn")?;
        app.wait_for("connection-settings")?;
        assert!(!app.shows("nav-models"));
        app.press("connection-settings")?;
        app.wait_for("custom-model-id")?;
        assert_eq!(
            app.screen().input_text("custom-model-id")?,
            Some(draft.as_str())
        );
    }
    Ok(())
}

#[test]
fn back_traverses_home_subpages_before_leaving_management() -> Result<(), String> {
    let data = tempfile::tempdir().map_err(|error| error.to_string())?;
    let mut app = open_app(data.path(), MemoryStorage::new([]), "zh-CN")?;
    app.press("connection-settings")?;
    app.wait_for("nav-home")?;
    app.press("nav-home")?;
    app.wait_for("home-tab-services")?;
    app.press("home-tab-services")?;
    app.wait_for("home-service-tab-simulation")?;
    app.press("back-btn")?;
    app.wait_for("home-empty-enable-sim")?;
    app.press("home-empty-enable-sim")?;
    app.wait_for("id:home-card-simulation:sim_hall_camera")?;
    app.press("id:home-card-simulation:sim_hall_camera")?;
    app.wait_for("home-detail-back")?;
    app.back()?;
    app.wait_for("id:home-card-simulation:sim_hall_camera")?;
    assert!(!app.shows("home-detail-back"));
    app.back()?;
    app.wait_for("connection-settings")?;
    app.press("connection-settings")?;
    app.wait_for("model-tab-voice")?;
    app.press("model-tab-voice")?;
    app.wait_for("edit-voice-id")?;
    app.back()?;
    app.wait_for("connection-settings")?;
    Ok(())
}

#[test]
fn werewolf_stage_resilience_reentry_and_controls_work_in_landscape() -> Result<(), String> {
    let data = tempfile::tempdir().map_err(|error| error.to_string())?;
    let mut app = open_app(data.path(), MemoryStorage::new([]), "zh-CN")?;
    app.set_viewport(size(Points(844.0), Points(390.0)))?;

    app.press("connection-settings")?;
    app.wait_for("nav-plugins")?;
    app.press("nav-plugins")?;
    app.wait_for("plugin-werewolf-judge")?;
    app.press("plugin-werewolf-judge")?;
    app.wait_for("werewolf-launch-stage-btn")?;
    app.press("werewolf-launch-stage-btn")?;
    app.wait_for("werewolf-start-dealing-btn")?;
    app.press("werewolf-start-dealing-btn")?;
    app.wait_for("werewolf-dealing-panel")?;

    // Capsule voice controls: status + mute toggle
    app.wait_for("werewolf-capsule-voice-status")?;
    app.wait_for("werewolf-mute-speech-btn")?;
    app.press("werewolf-mute-speech-btn")?;
    app.wait_for("已静音")?;
    app.wait_for("取消静音")?;

    // Deal confirmation and step_back_deal rewind
    app.press("werewolf-deal-confirm-btn")?;
    app.wait_for("werewolf-step-back-deal-btn")?;
    app.press("werewolf-step-back-deal-btn")?;
    app.wait_until("stepped back to seat 1", Duration::from_secs(3), |screen| {
        screen.shows("1号玩家")
            && screen.shows("你的身份已遮蔽")
            && screen.shows("记住了，下一位")
            && !screen.shows("上一位")
    })?;

    // Double-back exit confirmation preserves match and shows home resumable pill
    app.back()?;
    app.wait_for("再按一次返回收起舞台（对局进度已自动保存）")?;
    assert!(app.shows("记住了，下一位"));
    app.back()?;
    app.wait_for("stage-resumable-pill")?;
    assert!(!app.shows("记住了，下一位"));

    // One-tap resume restores active dealing stage
    app.press("stage-resumable-pill")?;
    app.wait_for("werewolf-dealing-panel")?;

    // Settings resumable banner and double-tap reset confirmation
    app.press("connection-settings")?;
    app.wait_for("nav-plugins")?;
    app.press("nav-plugins")?;
    app.wait_until(
        "werewolf settings or plugin card",
        Duration::from_secs(5),
        |screen| {
            screen.matches("werewolf-settings-resumable-banner") == Ok(true)
                || screen.matches("plugin-werewolf-judge") == Ok(true)
        },
    )?;
    if app.screen().matches("plugin-werewolf-judge") == Ok(true) {
        app.press("plugin-werewolf-judge")?;
    }
    app.wait_for("werewolf-settings-resumable-banner")?;
    app.wait_for("werewolf-exit-idle-btn")?;
    app.press("werewolf-exit-idle-btn")?;
    app.wait_for("再点确认结束对局")?;
    app.press("werewolf-exit-idle-btn")?;
    app.wait_for("登上首屏开局")?;

    app.press("werewolf-launch-stage-btn")?;
    app.wait_for("werewolf-start-dealing-btn")?;
    app.press("werewolf-start-dealing-btn")?;
    for seat in 1..=9 {
        app.wait_for(&format!("{seat}号玩家"))?;
        app.press("werewolf-deal-confirm-btn")?;
    }
    app.wait_for("werewolf-first-night-countdown")?;
    app.wait_for("秒后进入首夜")?;
    app.wait_for("说「开始游戏」可提前入夜")?;
    assert!(!app.shows("天黑请闭眼 · 进入首夜"));
    Ok(())
}
