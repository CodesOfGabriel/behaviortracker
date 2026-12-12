mod colab;
mod database;
mod local_tracking;
mod local_behavior;
mod oauth;
mod training;
mod validation;
mod video;
use tauri_plugin_opener::OpenerExt;

fn background_command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
    let mut command = std::process::Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    command
}

#[tauri::command]
fn open_legal_page(app: tauri::AppHandle, page: String) -> Result<(), String> {
    let url = match page.as_str() {
        "privacy" => "https://behavior.usetars.com/privacy",
        "terms" => "https://behavior.usetars.com/terms",
        _ => return Err("Página legal desconhecida.".into()),
    };
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|_| "Não foi possível abrir o navegador padrão.".to_string())
}

#[tauri::command]
fn open_colab_home(app: tauri::AppHandle) -> Result<(), String> {
    app.opener()
        .open_url("https://colab.research.google.com/", None::<&str>)
        .map_err(|_| "Não foi possível abrir o navegador padrão.".to_string())
}

#[derive(serde::Serialize)]
struct AppInfo {
    app_version: &'static str,
    schema_version: &'static str,
    analysis_method_version: &'static str,
}

#[tauri::command]
fn app_info() -> AppInfo {
    AppInfo {
        app_version: env!("CARGO_PKG_VERSION"),
        schema_version: "1.0",
        analysis_method_version: "oft-0.2",
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(validation::ValidationVideoHash::default())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            colab::recover_interrupted_jobs(&app.handle()).map_err(std::io::Error::other)?;
            local_tracking::initialize_queue(&app.handle()).map_err(std::io::Error::other)?;
            local_behavior::recover(&app.handle()).map_err(std::io::Error::other)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            open_legal_page,
            open_colab_home,
            local_tracking::get_local_tracking_result,
            local_tracking::prepare_wistar_lab,
            local_tracking::prepare_oft_resnet50_d,
            local_behavior::get_behavior_model_status,
            local_behavior::setup_behavior_environment,
            local_behavior::download_behavior_model,
            local_behavior::cancel_behavior_model_download,
            local_behavior::start_local_behavior_analysis,
            local_behavior::get_local_behavior_status,
            local_behavior::get_local_behavior_result,
            local_behavior::list_local_behavior_jobs,
            local_behavior::cancel_local_behavior_analysis,
            local_behavior::get_behavior_annotation_context,
            local_behavior::list_behavior_annotations,
            local_behavior::append_behavior_annotation,
            local_behavior::review_behavior_proposal,
            local_behavior::list_behavior_review_events,
            local_behavior::append_behavior_review_event,
            local_behavior::render_behavior_audit_video,
            local_behavior::export_behavior_training_package,
            local_behavior::export_behavior_results,
            local_behavior::export_behavior_annotations,
            local_behavior::reveal_behavior_export,
            local_behavior::preview_local_rearing_peaks,
            local_behavior::preview_local_rearing_geometry,
            local_behavior::get_local_rearing_preview,
            local_behavior::install_local_rearing_apex_model,
            local_tracking::get_local_audit_video,
            local_tracking::list_ram_review_events,
            local_tracking::assess_saved_ram_rewards,
            local_tracking::append_ram_review_event,
            local_tracking::get_local_tracking_environment,
            local_tracking::setup_local_tracking_environment,
            local_tracking::start_local_tracking,
            local_tracking::start_local_wistar,
            local_tracking::get_local_wistar_result,
            local_tracking::list_local_tracking_jobs,
            local_tracking::list_local_analysis_queue,
            local_tracking::cancel_local_tracking,
            local_tracking::start_local_fst,
            local_tracking::get_local_fst_result,
            validation::save_validation_annotation,
            validation::review_validation_annotation,
            validation::list_validation_annotations,
            validation::list_approved_validation_collection,
            validation::list_validation_annotation_history,
            validation::hash_validation_video_block,
            validation::cancel_validation_video_hash,
            oauth::get_google_oauth_config,
            oauth::save_google_oauth_config,
            oauth::start_google_auth,
            oauth::restore_legacy_google_session,
            oauth::check_colab_eligibility,
            oauth::disconnect_google_account,
            oauth::delete_google_oauth_config,
            colab::begin_video_staging,
            colab::append_video_staging_chunk,
            colab::append_video_staging_raw,
            colab::finish_video_staging,
            colab::get_video_staging_sha256,
            colab::get_staged_video_path,
            video::prepare_analysis_video,
            video::get_colab_job_preparation,
            video::check_video_staging,
            video::get_staged_analysis_video,
            video::get_verified_validation_video,
            video::get_result_video_thumbnail,
            video::reveal_result_video,
            colab::start_colab_analysis,
            colab::hybrid_bundle_status,
            colab::hybrid_bundle_available,
            colab::import_hybrid_bundle,
            colab::get_colab_job,
            colab::get_colab_job_log,
            colab::get_colab_job_result,
            colab::get_colab_rearing_proposals,
            colab::get_fst_job_artifacts,
            colab::get_ram_job_artifacts,
            colab::get_fst_job_manifest,
            colab::get_colab_job_video,
            colab::rebuild_colab_activity_video,
            colab::get_latest_colab_job,
            colab::list_colab_jobs
        ])
        .run(tauri::generate_context!())
        .expect("error while running Behavior Tracker");
}
