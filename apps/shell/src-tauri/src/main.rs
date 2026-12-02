//! helix 桌面壳入口（薄监督者；架构决策与契约已退役入 kg：TR-96「三进程形态
//! 与 tauri 壳薄监督者」/ AD-4）。
//!
//! 职责仅限：窗口 + sidecar 进程看护（lib.rs）+ bundle 资源定位。
//! 零业务逻辑；与 daemon 的全部交互 = spawn 参数 + stdout ready 行 + 信号
//! （kg TR-96 契约面）。前端一律 WS 连 daemon（TR-AD-12），
//! 壳不传任何业务数据。

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use helix_shell::{
    run_supervisor, ReadyInfo, SidecarSpec, SupervisorConfig, SupervisorExit, SupervisorHooks,
};
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

/// sidecar 二进制名（externalBin 落位带 target-triple 后缀，前缀匹配）。
const SIDECAR_BIN_PREFIX: &str = "helix-daemon";

/// 调试诊断门控（W3 #2.38）：窗口底色/读回验证类 eprintln 仅在设
/// HELIX_SHELL_DEBUG 时输出——release 构建默认不刷 stderr（W6k 诊断沉淀降级）。
fn debug_enabled() -> bool {
    std::env::var_os("HELIX_SHELL_DEBUG").is_some()
}

/// 外链放行判定（on_new_window 处理面）：只放 http/https——壳只承载本地
/// 应用页，其余 scheme（file/javascript/自定义）一律交 tauri 缺省 Deny。
fn is_external_link(url: &tauri::Url) -> bool {
    url.scheme() == "http" || url.scheme() == "https"
}

/// 外链交系统默认浏览器（on_new_window 处理面）。argv 与 daemon
/// `infrastructure/open-url.ts` 同形：darwin `open` / linux `xdg-open` /
/// win32 `cmd.exe /d /s /c start "" "<url>"`。
///
/// 同步等退出（open/xdg-open 即返；不留僵尸子进程）；非零退出转 Err。
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn open_external(url: &str) -> std::io::Result<()> {
    let (program, args) = external_open_argv(url);
    let status = std::process::Command::new(program).args(args).status()?;
    exit_status_to_result(status)
}

/// darwin/linux 档 argv：`open <url>` / `xdg-open <url>`，url 作单一独立参数
/// 直传（exec 语义，不经 shell 重解析，元字符无需转义）。
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn external_open_argv(url: &str) -> (&'static str, Vec<String>) {
    let program = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    (program, vec![url.to_string()])
}

/// win32 档：`start` 是 cmd 内建（非可执行映像），须经 cmd.exe 包装；首参 `""`
/// 是 start 的窗口标题占位；url 整体加引号（& 等元字符否则被 cmd 当命令分隔符
/// 腰斩），内部引号按 cmd 规则翻倍。raw_arg 绕过 MSVC 重转义（argv 已是最终形态）。
#[cfg(target_os = "windows")]
fn open_external(url: &str) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    let status = std::process::Command::new("cmd.exe")
        .raw_arg(win32_open_raw_arg(url))
        .status()?;
    exit_status_to_result(status)
}

/// win32 档 raw_arg 终态字串（与 daemon open-url.ts 的 quoteCmdArg 同形：
/// 内部引号翻倍后整体加引号）。
#[cfg(target_os = "windows")]
fn win32_open_raw_arg(url: &str) -> String {
    let quoted = format!("\"{}\"", url.replace('"', "\"\""));
    format!("/d /s /c start \"\" {quoted}")
}

fn exit_status_to_result(status: std::process::ExitStatus) -> std::io::Result<()> {
    if status.success() {
        Ok(())
    } else {
        Err(std::io::Error::other(format!("exit status {status}")))
    }
}

/// W6a 原生目录选择注入脚本（F3 裁决：壳唯一原生 UX 能力面）。
///
/// 挂 `window.helixPickDirectory`：调 tauri-plugin-dialog 的 open（directory+
/// 单选），选中返回平台原生路径字符串（Windows 反斜杠等形态一律透传，
/// 零业务解析）；取消/空串 → null。`initial`（可选 defaultPath 提示位）由
/// 前端传入当前输入——相对/无效由对话框自身忽略，壳不预校验。
///
/// 注：`__TAURI_INTERNALS__` 字样只允许出现在本 Rust 字符串里（AG-17
/// FORM_BRANCH_RE 只扫 apps/shell/src 与 scripts/——前端零该字样，经
/// shared/api/native-capability.ts seam 受控访问 globalThis 挂载点）。
const PICK_DIRECTORY_INIT_SCRIPT: &str = r#"
window.helixPickDirectory = (initial) =>
  window.__TAURI_INTERNALS__.invoke('plugin:dialog|open', {
    // 参数必须包在 options 键里（命令签名 options: OpenDialogOptions；
    // W6j 实证：顶层平铺 → invalid args "missing required key options"）
    options: {
      directory: true,
      multiple: false,
      ...(initial ? { defaultPath: initial } : {}),
    },
  }).then((r) => (typeof r === 'string' && r.length > 0 ? r : null));
// W6e：主题提示回写（挂载时+主题变更时；壳侧缓存为下次启动窗口底色）
window.helixThemeHint = (theme) =>
  window.__TAURI_INTERNALS__.invoke('theme_hint', { theme });

"#;

/// B4 全局组合键注入脚本（W6a 同形态：挂 `window.helixHotkeyRegister` /
/// `window.helixHotkeyUnregister`）。
///
/// 扩面论证（对照 W6a 先例，F3「壳原生 UX 能力族」延伸）：全局快捷键属
/// 窗口/原生 UX 能力族——OS 级热键监听只能由壳侧持有（webview 无全局键盘
/// 钩子），且注册面零业务数据（accel 字符串进、触发事件出，不触 daemon、
/// 不读 ~/.helix/ 任何文件），与 tauri-plugin-dialog 目录选择同类边界。
///
/// 调 tauri-plugin-global-shortcut 自带命令面（plugin:global-shortcut|
/// register/unregister）+ ShortcutJsEvent 通道。通道线格式（`__CHANNEL__:<id>`
/// + transformCallback/unregisterCallback）是 tauri IPC 公开契约
/// （@tauri-apps/api Channel 同构实现）——照 W6a dialog|open 先例在注入面
/// 直调插件命令，前端零 Tauri 内部形态词（AG-17：该字样只许在本 Rust 字符串
/// 里，消费面经 shared/api/native-capability.ts seam 受控访问）。触发回调仅在
/// 按下（Pressed）时投递（松开帧忽略——toggle 语义只需要按下）。
const HOTKEY_INIT_SCRIPT: &str = r#"
window.helixHotkeyRegister = (accel, onFire) => {
  const id = window.__TAURI_INTERNALS__.transformCallback((raw) => {
    const ev = raw && raw.message;
    if (ev && ev.state === 'Pressed') onFire();
  });
  window.__helixHotkeyCbId = id;
  return window.__TAURI_INTERNALS__.invoke('plugin:global-shortcut|register', {
    shortcuts: [accel],
    handler: '__CHANNEL__:' + id,
  });
};
window.helixHotkeyUnregister = (accel) =>
  window.__TAURI_INTERNALS__.invoke('plugin:global-shortcut|unregister', { shortcuts: [accel] })
    .finally(() => {
      // 回调槽单点回收（注册/注销配对；热更新差分由前端 wake-hotkey 面收敛）
      if (typeof window.__helixHotkeyCbId === 'number') {
        window.__TAURI_INTERNALS__.unregisterCallback(window.__helixHotkeyCbId);
        window.__helixHotkeyCbId = undefined;
      }
    });

"#;

// ── 系统通知投递注入脚本（W6a/B4 同形态：挂 `window.helixNotify`）──
//
// 扩面论证（F3「壳原生 UX 能力族」第三次套用，与 dialog/global-shortcut 同类
// 边界）：OS 系统通知只能由壳侧发（webview 无通知中心 API），投递面零业务数据
// ——title/body 文本进、OS 通知出，不触 daemon、不读 ~/.helix/ 任何文件。
// 调 tauri-plugin-notification 自带命令面（plugin:notification|notify，参数必须
// 包在 options 键内——同 W6a dialog 的 options 包层实证）。
// sound 可选第三参（"default"=系统默认提示音，缺席则静音投递）——声音批
// 扩入；携带与否由前端「通知声音」设置项决定，壳不掺业务判断。
//
// 授权面不在注入范围（spike + P0 联测实证）：桌面面插件的 permission_state /
// request_permission 是恒 Granted 的常量 stub（capabilities 另授 allow-is-
// permission-granted 仅为插件自带 init 探测面，避免未捕获拒绝噪音）；macOS
// 对未授权身份的投递是静默丢弃（不自动弹授权框，P0 联测实证）——dev 裸
// binary 借启动父进程身份，需父 app 在系统设置里允许通知；产线 bundle
// 形态首次投递拉起授权框。前端不做授权门控，故不暴露查询面。
const NOTIFY_INIT_SCRIPT: &str = r#"
window.helixNotify = (title, body, sound) =>
  window.__TAURI_INTERNALS__.invoke('plugin:notification|notify', {
    options: sound ? { title, body, sound } : { title, body },
  });

"#;

// ── 窗口底色主题感知（W6e：先导页方案退役后的简化方案）──────────
// webview 冷启动首帧前只能显示背景色（WebKit 无 pre-document 内容面）；
// 先导页时间窗口过短不可靠（用户实证），改为让底色与当前主题一致。
// 壳读不到 webview localStorage → 前端经 theme_hint 命令回写提示到
// <app_config_dir>/theme-hint（窗口域能力，非业务解析）；缺失/读失败
// → 暗色缺省（应用主题缺省即暗）。

/// 主题提示缓存文件路径（app_config_dir 随 tauri 标识位派生）。
fn theme_hint_path(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("theme-hint"))
}

/// 窗口底色常量（单点维护：改色只动这里）。light → #F4F2EC（boot-light
/// 同值），dark → #060910（--void，应用主题缺省即暗）。
const LIGHT_BG: tauri::utils::config::Color = tauri::utils::config::Color(244, 242, 236, 255);
const DARK_BG: tauri::utils::config::Color = tauri::utils::config::Color(6, 9, 16, 255);

/// 暗色底色判定（标题栏外观 DarkAqua/Aqua 跟随的单点判据）——避免
/// matches! 字面量散落多处，改色漏改导致标题栏外观与底色错配。
fn is_dark_background(color: tauri::utils::config::Color) -> bool {
    let tauri::utils::config::Color(r, g, b, _a) = color;
    (r, g, b) == (6, 9, 16)
}

/// 窗口底色：light → LIGHT_BG，否则 DARK_BG（缺失/读失败 → 暗色缺省）。
fn theme_window_background(app: &tauri::AppHandle) -> tauri::utils::config::Color {
    let light = theme_hint_path(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .map(|s| s.trim() == "light")
        .unwrap_or(false);
    if debug_enabled() {
        eprintln!("[helix-shell] 窗口底色主题感知：{}", if light { "light #F4F2EC" } else { "dark #060910" });
    }
    if light { LIGHT_BG } else { DARK_BG }
}

/// 前端回写主题提示（挂载时 + 主题变更时调用；写失败静默——缓存仅影响
/// 下次启动的窗口底色，不影响本次应用主题）。W6f：同时**运行时立即**刷新
/// NSWindow 底色与标题栏外观（本窗口即刻跟随，不必等下次启动）。
#[tauri::command]
fn theme_hint(app: tauri::AppHandle, theme: String) {
    let Some(dir) = app.path().app_config_dir().ok() else { return };
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(dir.join("theme-hint"), &theme);
    let light = theme.trim() == "light";
    let color = if light { LIGHT_BG } else { DARK_BG };
    // webview 层（underPageBackgroundColor/越界回弹；Windows 的主机制）
    if let Some(wv) = app.get_webview_window("main") {
        let _ = wv.set_background_color(Some(color));
    }
    // NSWindow 层（macOS 空窗期透出色）+ 标题栏外观
    set_native_window_background(&app, "main", color);
    set_native_window_appearance(&app, "main", is_dark_background(color));
}

// ── 原生窗口底色/外观（W6f：v1 desk window_workspace.rs 同款投携）──
// 关键实证（v1 注释同源）：wry/Tauri 的 background_color 只写 WKWebView 的
// underPageBackgroundColor（页面越界回弹区域），**空窗期透出的是 NSWindow
// 的 backgroundColor——必须经原生 API 设置**。NSWindow 是 MainThreadOnly，
// 切主线程执行；指针经 usize 转递避开 Send 界限（v1 同款）。

/// 设置窗口空窗期真正显示的颜色（macOS；非 macOS no-op，Windows 由
/// tauri set_background_color 覆盖）。
#[cfg(target_os = "macos")]
fn set_native_window_background(app: &tauri::AppHandle, label: &str, color: tauri::utils::config::Color) {
    use tauri::Manager;
    let Some(window) = app.get_webview_window(label) else { return };
    let Ok(ptr) = window.ns_window() else { return };
    let addr = ptr as usize;
    let tauri::utils::config::Color(r, g, b, _a) = color;
    let _ = app.run_on_main_thread(move || unsafe {
        use objc2_app_kit::{NSColor, NSWindow};
        let ns_window = &*(addr as *const NSWindow);
        let ns_color = NSColor::colorWithSRGBRed_green_blue_alpha(
            r as f64 / 255.0,
            g as f64 / 255.0,
            b as f64 / 255.0,
            1.0,
        );
        ns_window.setBackgroundColor(Some(&ns_color));
        if debug_enabled() {
            // 常驻读回验证（W6k 诊断沉淀：set 后确认生效，空窗期色源可观测）
            // ——仅 HELIX_SHELL_DEBUG 门控（W3 #2.38），release 默认不刷 stderr
            let rb = ns_window.backgroundColor();
            eprintln!(
                "[helix-shell] NSWindow bg set=RGB({r},{g},{b}) read-back=RGB({:.0},{:.0},{:.0})",
                rb.redComponent() * 255.0,
                rb.greenComponent() * 255.0,
                rb.blueComponent() * 255.0
            );
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn set_native_window_background(_app: &tauri::AppHandle, _label: &str, _color: tauri::utils::config::Color) {}

/// 设置窗口外观（macOS）：标题栏文字/控件配色跟随应用主题而非系统主题
/// （应用主题与系统不一致时标题文字色不错配）。dark=true → DarkAqua。
#[cfg(target_os = "macos")]
fn set_native_window_appearance(app: &tauri::AppHandle, label: &str, dark: bool) {
    use tauri::Manager;
    let Some(window) = app.get_webview_window(label) else { return };
    let Ok(ptr) = window.ns_window() else { return };
    let addr = ptr as usize;
    let _ = app.run_on_main_thread(move || unsafe {
        use objc2_app_kit::{
            NSAppearance, NSAppearanceCustomization, NSAppearanceNameAqua,
            NSAppearanceNameDarkAqua, NSWindow,
        };
        let ns_window = &*(addr as *const NSWindow);
        let name = if dark { NSAppearanceNameDarkAqua } else { NSAppearanceNameAqua };
        if let Some(appearance) = NSAppearance::appearanceNamed(name) {
            ns_window.setAppearance(Some(&appearance));
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn set_native_window_appearance(_app: &tauri::AppHandle, _label: &str, _dark: bool) {}

/// 主窗口创建单点（setup 首建 + on_ready 幂等兜底共用）：builder 五链 +
/// 原生底色/标题栏外观。窗口已存在 → 直接返回（幂等，覆盖 sidecar 重启而
/// 窗口已在的场景）。
///
/// W6e：先导页方案退役（时间窗口不可靠，用户实证）——首导航直接指向应用，
/// 底色主题感知（theme-hint 回写缓存）。W6f：builder background_color 只到
/// webview 层，空窗期透出的 NSWindow 底色/标题栏外观须原生 API 同步设置。
fn build_main_window(app: &AppHandle) {
    if app.get_webview_window("main").is_some() {
        return;
    }
    let bg = theme_window_background(app);
    let _ = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("helix")
        .inner_size(1280.0, 800.0)
        // webview 层（underPageBackgroundColor/越界回弹）主题感知
        .background_color(bg)
        // W6a：页面脚本加载前注入 helixPickDirectory；W6e 追加 helixThemeHint
        // （前端挂载时+主题变更时回写提示；纯浏览器 dev 无挂载点 → 浏览钮
        // 不渲染，输入框仍可用）
        .initialization_script(PICK_DIRECTORY_INIT_SCRIPT)
        // B4：追加全局组合键挂载点（纯浏览器 dev 无挂载点 → 注册面休眠）
        .initialization_script(HOTKEY_INIT_SCRIPT)
        // 系统通知 P0：追加通知投递挂载点（纯浏览器 dev 无挂载点 → 分流桥休眠）
        .initialization_script(NOTIFY_INIT_SCRIPT)
        // 登录可用性修复批（2026-11-24）：target=_blank 链接交系统默认浏览器。
        // 壳只承载本地应用页（无远程内容），链接面全部来自应用自身——订阅登录
        // 授权/设备码验证链接、文档链接等。此前无处理：WKWebView 不自行开新窗，
        // 点了没反应（事故形态「设备码登录只显示 code、打不开浏览器」）。
        .on_new_window(|url, _features| {
            if is_external_link(&url) {
                if let Err(err) = open_external(url.as_str()) {
                    // 失败留痕只记主机名（授权 url 含 state 查询串，不整串进日志）
                    eprintln!(
                        "helix-shell: 外链拉起系统浏览器失败（host={}）：{}",
                        url.host_str().unwrap_or(""),
                        err
                    );
                }
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .build();
    set_native_window_background(app, "main", bg);
    set_native_window_appearance(app, "main", is_dark_background(bg));
}

fn main() {
    let shutdown = Arc::new(AtomicBool::new(false));
    // 放弃路径退出码（0 = 运行中/正常关停；1 = Fatal 后用户关窗）
    let exit_code = Arc::new(AtomicI32::new(0));
    let supervisor_handle: Arc<Mutex<Option<JoinHandle<()>>>> = Arc::new(Mutex::new(None));

    let app = tauri::Builder::default()
        // W6a 原生目录选择：官方三平台对话框插件（能力面见 capabilities/default.json）
        .plugin(tauri_plugin_dialog::init())
        // B4 全局组合键：官方 global-shortcut 插件（扩面论证见 HOTKEY_INIT_SCRIPT
        // 注释；能力面 = capabilities/default.json 的 register/unregister 两条；
        // 插件无 init() 快捷面——Builder 形态，触发回调逐注册走命令面 Channel）
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        // 系统通知 P0：官方 notification 插件（扩面论证见 NOTIFY_INIT_SCRIPT
        // 注释；能力面 = capabilities/default.json 的 notification:allow-notify
        // 一条——投递面零业务数据，授权面不授予（桌面 permission 面是 stub））
        .plugin(tauri_plugin_notification::init())
        // W6e：主题提示回写命令（前端挂载时+主题变更时调用；缓存下次启动的窗口底色）
        .invoke_handler(tauri::generate_handler![theme_hint])
        .setup({
            let shutdown = Arc::clone(&shutdown);
            let exit_code = Arc::clone(&exit_code);
            let supervisor_handle = Arc::clone(&supervisor_handle);
            move |app| {
                let handle = app.handle().clone();
                // 主窗口提前到应用启动即建（W6c：不候 sidecar ready）——终端
                // 启动屏（index.html 纯 CSS）即启动屏，覆盖 daemon 启动等待；
                // 前端以 WS 重连退避（TR-AD-12）+ connecting 屏消化 daemon
                // 未就绪窗口（端口静态解析：前端 env 通路缺省 7333，与
                // ready 行无关）。AF-3：壳侧源码禁出现前端连接参数键名
                // （tauri-conf.test.ts 全文扫描守护），故注释不引键名。原"ready 后建窗"会留下启动等待期无窗/黑屏
                // （用户实证）；on_ready 保留幂等兜底（重启场景窗口已在）。
                build_main_window(&handle);

                let spec = resolve_sidecar_spec();
                let join = std::thread::spawn(move || {
                    let mut hooks = ShellHooks {
                        handle: handle.clone(),
                    };
                    let exit = match spec {
                        Ok(spec) => {
                            run_supervisor(&spec, &SupervisorConfig::default(), &shutdown, &mut hooks)
                        }
                        Err(e) => SupervisorExit::Fatal(e),
                    };
                    match exit {
                        SupervisorExit::Shutdown => handle.exit(0),
                        SupervisorExit::Fatal(message) => {
                            exit_code.store(1, Ordering::SeqCst);
                            show_error_window(&handle, &message);
                        }
                    }
                });
                *supervisor_handle.lock().unwrap() = Some(join);
                Ok(())
            }
        })
        .build(tauri::generate_context!())
        .unwrap_or_else(|e| {
            // W3 #2.38：release profile panic="abort" 下 expect 会直接 abort 且
            // 无用户可见错误面（shell-error.html 放弃路径覆盖不到该层）——
            // 行为等价（非零退出）但先打 stderr 诊断（启动脚本/排障可观测）
            eprintln!("[helix-shell] 壳初始化失败：{e}");
            std::process::exit(1);
        });

    app.run(move |handle, event| {
        if let RunEvent::ExitRequested { code, api, .. } = event {
            // 程序化退出（看护线程收尾 handle.exit / fatal 非零退出）直接放行，
            // 避免重复进入回收逻辑（看护线程自 join 会死锁）。
            if code.is_some() {
                return;
            }
            let fatal_code = exit_code.load(Ordering::SeqCst);
            if fatal_code != 0 {
                // 放弃路径：错误窗口已展示，用户关窗 → 非零退出（契约 §3）
                handle.exit(fatal_code);
                return;
            }
            // 用户关窗的正常关停：拦下默认退出，先回收 sidecar（优雅关停
            // → 等待窗 → 强制兑底，平台等价物见 lib.rs stop_child）
            api.prevent_exit();
            shutdown.store(true, Ordering::SeqCst);
            let join = supervisor_handle.lock().unwrap().take();
            if let Some(join) = join {
                let _ = join.join(); // 看护线程内 graceful stop 有 5s+SIGKILL 兑底
            }
            handle.exit(0);
        }
    });
}

/// 壳事件回口：ready → 加载主窗口（打包 = frontendDist 静态产物；dev =
/// devUrl——同一 WebviewUrl::App 代码路径，双形态不分支）；日志转发到壳 stdout。
struct ShellHooks {
    handle: AppHandle,
}

impl SupervisorHooks for ShellHooks {
    fn on_ready(&mut self, ready: &ReadyInfo) {
        eprintln!("[helix-shell] sidecar ready：port={}（token 经 ready 行持有，不落壳日志）", ready.port);
        // 幂等兜底：主窗口已在应用启动即建（W6c 提前，见 setup）；此处仅
        // 覆盖窗口被用户关闭后的 sidecar 重启场景（前端经 WS 重连退避恢复，
        // TR-AD-12，壳不干预连接）。
        let handle = self.handle.clone();
        let handle2 = handle.clone();
        let _ = handle.run_on_main_thread(move || build_main_window(&handle2));
    }

    fn on_log(&mut self, line: String) {
        eprintln!("[helix-shell][sidecar] {line}");
    }
}

/// bundle 资源定位（壳职责面第 4 条，TR-96）：只定位壳自身包内资源，
/// 不解析任何业务路径。
///
/// sidecar 解析序：
/// 1. `HELIX_SIDECAR_PATH` env 覆盖（dev 编排注入位；dev 形态 daemon 由
///    bun 直跑源码，scripts/dev-desktop 负责生成该指向，见 architecture §4.6）；
/// 2. 打包形态：当前 exe 同目录的 externalBin（`helix-daemon-<target-triple>`）。
///
/// rg 注入接线位（契约 §1）：包内资源存在 → 经 env `HELIX_RG_PATH` 注入；
/// dev 形态无该资源 → 自然不注入（rg 二进制 T3.1 落位）。
/// codegraph 同理：包内 codegraph launcher 存在 → 经 env
/// `HELIX_CODEGRAPH_PATH` 注入（bundle 目录树，tauri resources 整目录映射）。
///
/// 包内资源布局按平台分档（TR-95 双档，resources 声明在
/// tauri.macos/windows.conf.json 平台档 map 形式，目标位显式固定）：
/// - macOS bundle：<app>/Contents/MacOS/exe → <app>/Contents/Resources/
///   {bin/rg, codegraph/bin/codegraph}；
/// - Windows NSIS：资源落 exe 同目录（resource dir = exe dir）→
///   {bin/rg.exe, codegraph/bin/codegraph.cmd}。launcher 在 win 档是
///   .cmd 脚本（非可执行映像），spawn 包装由 daemon 侧 cliSpawnCmd 负责
///   （CodegraphEngineAdapter，TR-95 兼容面）——壳只定位不解析。
/// exe 父目录（TR-95 重构抽出位，语义同原内联 current_exe + parent）。
fn exe_parent_dir() -> Option<PathBuf> {
    std::env::current_exe().ok()?.parent().map(|p| p.to_path_buf())
}

/// sidecar 二进制名精确判定（W3 #2.38）：
/// - **bundle 形态 = 裸名**——tauri 打包时 externalBin 去掉 target triple
///   （实测产物 `<app>/Contents/MacOS/helix-daemon` 裸名；win 侧裸名带 `.exe`，
///   命中 `Some(".exe")` 分支）；
/// - **binaries/ 下的 triple 后缀**（如 `helix-daemon-aarch64-apple-darwin`）
///   是编译产物/本地产物（externalBin 源位，不进包）；
/// - dev 形态不走本判定（分由 `HELIX_SIDECAR_PATH` env 直指 bun 直跑入口）。
/// 排除 `helix-daemon.bak` 等带点后缀备份，防 read_dir 无序首中即返选中错误
/// 二进制（后缀一律不得含点）。
fn is_sidecar_binary_name(name: &str) -> bool {
    match name.strip_prefix(SIDECAR_BIN_PREFIX) {
        Some("") | Some(".exe") => true,
        Some(rest) => rest.starts_with('-') && !rest.contains('.'),
        None => false,
    }
}

fn resolve_sidecar_spec() -> Result<SidecarSpec, String> {
    let mut rg_path = None;
    let mut codegraph_path = None;
    let mut vec0_path = None;
    if let Some(exe_dir) = exe_parent_dir() {
        #[cfg(target_os = "macos")]
        {
            let rg_candidate = exe_dir.join("../Resources/bin/rg");
            if rg_candidate.is_file() {
                rg_path = rg_candidate.canonicalize().ok();
            }
            let cg_candidate = exe_dir.join("../Resources/codegraph/bin/codegraph");
            if cg_candidate.is_file() {
                codegraph_path = cg_candidate.canonicalize().ok();
            }
            let vec0_candidate = exe_dir.join("../Resources/bin/vec0.dylib");
            if vec0_candidate.is_file() {
                vec0_path = vec0_candidate.canonicalize().ok();
            }
        }
        #[cfg(target_os = "windows")]
        {
            let rg_candidate = exe_dir.join("bin/rg.exe");
            if rg_candidate.is_file() {
                rg_path = rg_candidate.canonicalize().ok();
            }
            let cg_candidate = exe_dir.join("codegraph/bin/codegraph.cmd");
            if cg_candidate.is_file() {
                codegraph_path = cg_candidate.canonicalize().ok();
            }
            let vec0_candidate = exe_dir.join("bin/vec0.dll");
            if vec0_candidate.is_file() {
                vec0_path = vec0_candidate.canonicalize().ok();
            }
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            // 非 packaging 目标平台（linux dev 等）：无包内资源面，env 注入位
            // 留空走 dev 形态（HELIX_RG_PATH/HELIX_SIDECAR_PATH 外部注入）。
            let _ = exe_dir;
        }
    }

    if let Ok(path) = std::env::var("HELIX_SIDECAR_PATH") {
        return Ok(SidecarSpec {
            program: PathBuf::from(path),
            args: vec!["--sidecar".into()],
            rg_path,
            codegraph_path,
            vec0_path,
        });
    }

    let exe = std::env::current_exe().map_err(|e| format!("定位壳 exe 失败：{e}"))?;
    let exe_dir = exe
        .parent()
        .ok_or_else(|| "壳 exe 无父目录".to_string())?;
    let entries = std::fs::read_dir(exe_dir).map_err(|e| format!("枚举 externalBin 目录失败：{e}"))?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if is_sidecar_binary_name(&name) && entry.path().is_file() {
            return Ok(SidecarSpec {
                program: entry.path(),
                args: vec!["--sidecar".into()],
                rg_path,
                codegraph_path,
                vec0_path,
            });
        }
    }
    Err(format!(
        "未找到 daemon sidecar 二进制（{} 同目录前缀 {}*）；dev 形态请经 HELIX_SIDECAR_PATH 注入",
        exe_dir.display(),
        SIDECAR_BIN_PREFIX,
    ))
}

/// 放弃路径：窗口内明确错误提示（非静默挂死，契约 §3）。
/// 错误页 = shell 静态资产 shell-error.html（dev = vite public 伺服；
/// 打包 = frontendDist 产物），消息经 query param 传递。
fn show_error_window(handle: &AppHandle, message: &str) {
    let url = WebviewUrl::App(format!("shell-error.html?message={}", percent_encode(message)).into());
    let handle2 = handle.clone();
    let _ = handle.run_on_main_thread(move || {
        // 已加载主窗口则先关（窗口关闭不触发退出——error 窗口随后补上）
        if let Some(window) = handle2.get_webview_window("main") {
            let _ = window.close();
        }
        let _ = WebviewWindowBuilder::new(&handle2, "error", url)
            .title("helix — 启动失败")
            .inner_size(720.0, 480.0)
            .build();
    });
}

/// 最小 percent-encode（错误消息进 query param；非 ASCII 与控制字符全编码；
/// write! 复用单一缓冲——W3 #2.38 消循环内 format! 逐字节堆分配）。
fn percent_encode(input: &str) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => {
                let _ = write!(out, "%{byte:02X}");
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 暗色判定_只认暗色底色() {
        assert!(is_dark_background(DARK_BG));
        assert!(!is_dark_background(LIGHT_BG));
        // 任一亮色不误判
        assert!(!is_dark_background(tauri::utils::config::Color(255, 255, 255, 255)));
    }

    #[test]
    fn percent_encode_保留字原样_其余全编码() {
        assert_eq!(percent_encode("abc-XYZ_09.~"), "abc-XYZ_09.~");
        assert_eq!(percent_encode("a b&c"), "a%20b%26c");
        // 非 ASCII 按 UTF-8 字节逐字节编码
        assert_eq!(percent_encode("错"), "%E9%94%99");
    }

    // ── 评审 F5 #4：sidecar 名判定注释与打包现实对齐（源码定式断言）──
    // 注释曾把 triple 后缀标为 bundle 形态、裸名标为 dev 形态；实测 tauri
    // 打包去 triple（helix.app/Contents/MacOS/helix-daemon 裸名；win 侧裸名
    // 带 .exe 后缀），triple 后缀只存在于 binaries/ 编译产物。
    #[test]
    fn sidecar_name_comment_matches_bundle_reality() {
        let src = include_str!("main.rs");
        assert!(
            src.contains("bundle 形态 = 裸名"),
            "注释须记 bundle 形态 = 裸名（tauri 打包去 triple）"
        );
        assert!(
            src.contains("binaries/ 下的 triple 后缀"),
            "注释须记 triple 后缀属 binaries/ 编译产物（不进包）"
        );
        // 反向口径断言：待禁字符串自身不得完整出现在源码里（注释 + 本断言），
        // 分片拼接避免 include_str! 自指误判。
        let stale = concat!("裸名（dev 形态", " bun 产物）");
        assert!(
            !src.contains(stale),
            "不得回潮「裸名 = dev 形态」的反向口径"
        );
    }

    // 行为面回归钉（判定逻辑本身正确，评审只指出注释失实）：
    // 裸名 / .exe / 单 triple 后缀接受；带点后缀备份拒绝。
    #[test]
    fn sidecar_binary_name_matrix() {
        assert!(is_sidecar_binary_name("helix-daemon"));
        assert!(is_sidecar_binary_name("helix-daemon.exe"));
        assert!(is_sidecar_binary_name("helix-daemon-aarch64-apple-darwin"));
        assert!(is_sidecar_binary_name("helix-daemon-x86_64-pc-windows-msvc"));
        assert!(!is_sidecar_binary_name("helix-daemon.bak"));
        assert!(!is_sidecar_binary_name("helix-daemon-aarch64-apple-darwin.bak"));
        assert!(!is_sidecar_binary_name("helix-shell"));
        // 判定面是「前缀 + 连字符 + 无点后缀」：双 triple 拼接名（无点）现行
        // 仍被接受——属 read_dir 无序首中风险的已知边界（评审 F5 #4 只裁注释，
        // 不改判定面；若后续收紧按 dot 规则外的形状校验）
        assert!(is_sidecar_binary_name("helix-daemon-x86_64-apple-darwin-aarch64-apple-darwin"));
    }

    // 外链放行矩阵（on_new_window 处理面）：只放 http/https；壳只承载本地应用页，
    // file/javascript/自定义 scheme（含 helix:// 深链）一律交 tauri 缺省 Deny。
    #[test]
    fn external_link_scheme_matrix() {
        for ok in ["https://example.com/a?b=1", "http://127.0.0.1:5173/"] {
            assert!(is_external_link(&ok.parse().unwrap()), "{ok}");
        }
        for deny in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "helix://auth/callback",
            "mailto:a@b.c",
        ] {
            assert!(!is_external_link(&deny.parse().unwrap()), "{deny}");
        }
    }

    // darwin/linux 档 argv 形态：url 作单一独立参数直传（exec 语义不经 shell，
    // 元字符无需转义也不得被拆分）——与 daemon open-url.ts 同形契约。
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn external_open_argv_unix_shape() {
        let url = "https://example.com/a?x=1&y=2";
        let (program, args) = external_open_argv(url);
        assert_eq!(program, if cfg!(target_os = "macos") { "open" } else { "xdg-open" });
        assert_eq!(args, vec![url.to_string()]);
    }

    // win32 档 raw_arg 终态：首参 "" 是 start 标题占位；url 整体加引号；内部引号
    // 按 cmd 规则翻倍——与 daemon open-url.ts quoteCmdArg 同形契约。
    #[cfg(target_os = "windows")]
    #[test]
    fn win32_open_raw_arg_shape() {
        assert_eq!(
            win32_open_raw_arg("https://example.com/a?x=1&y=2"),
            "/d /s /c start \"\" \"https://example.com/a?x=1&y=2\""
        );
        assert_eq!(
            win32_open_raw_arg("https://example.com/?q=\"hi\""),
            "/d /s /c start \"\" \"https://example.com/?q=\"\"hi\"\"\""
        );
    }
}
