use super::{
    environment, folder, oft_landmark_region_pin, oft_resnet_d_pose_pin, open_database,
    prepare_resnet, prepare_wistar, read_json, root, run_fst, run_tracking, run_wistar,
    setup_environment, wistar_lab_manifest, AnalysisArena, AppHandle, CommandResult, Manager,
    OFT_LANDMARK_REGION, OFT_RESNET_D, WISTAR_LAB,
};
use crate::{
    background_command,
    colab::{hybrid_bundle_files, new_uuid_v4, validate_local_id},
    video,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    ffi::OsStr,
    fs::{self, File, OpenOptions},
    path::Path,
    process::Stdio,
    sync::{
        mpsc::{self, SyncSender},
        Mutex,
    },
    time::Duration,
};

pub(super) static PREPARATION: Mutex<()> = Mutex::new(());
const DB_ERROR: &str = "Estado da fila local indisponível";
const CANCELLED: &str = "Análise local cancelada.";

struct Dispatcher {
    wake: SyncSender<()>,
    _owner: File,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind")]
pub(super) enum Submission {
    TrackingV1 {
        optimize_video: bool,
        ram_fallback: Option<Value>,
    },
    WistarV1 {
        width: u32,
        height: u32,
        arena: AnalysisArena,
        model_bundle_id: String,
    },
    FstV1,
}

struct Job {
    id: String,
    experiment: String,
    upload: String,
    digest: String,
    config: String,
    submission: String,
}

fn lock_file(path: &Path) -> CommandResult<File> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .map_err(|_| "Bloqueio do motor local indisponível".into())
}

pub(crate) fn initialize(app: &AppHandle) -> CommandResult<()> {
    let owner = lock_file(&root(app)?.join("dispatcher.lock"))?;
    owner
        .try_lock()
        .map_err(|_| "O BehaviorTracker já está aberto para estes dados locais.")?;
    super::recover(app)?;
    let (wake, receiver) = mpsc::sync_channel(1);
    app.manage(Dispatcher {
        wake,
        _owner: owner,
    });
    let app = app.clone();
    std::thread::Builder::new()
        .name("local-analysis-queue".into())
        .spawn(move || loop {
            match dispatch_next(&app) {
                Ok(true) => continue,
                Ok(false) => {}
                Err(error) => eprintln!("Fila local: {error}"),
            }
            // The timeout also retries a temporarily unavailable database.
            if matches!(
                receiver.recv_timeout(Duration::from_secs(2)),
                Err(mpsc::RecvTimeoutError::Disconnected)
            ) {
                break;
            }
        })
        .map_err(|_| "Não foi possível iniciar a fila local")?;
    Ok(())
}

fn wake(app: &AppHandle) {
    if let Some(dispatcher) = app.try_state::<Dispatcher>() {
        let _ = dispatcher.wake.try_send(());
    }
}

fn model_pins(config: &Value, submission: &Submission) -> CommandResult<Value> {
    if let Submission::WistarV1 {
        model_bundle_id, ..
    } = submission
    {
        let hashes = hybrid_bundle_files(model_bundle_id)?
            .into_iter()
            .map(|(name, _, digest)| (name, digest))
            .collect::<std::collections::BTreeMap<_, _>>();
        return Ok(json!(hashes));
    }
    if config["anatomyMode"] == WISTAR_LAB {
        return Ok(wistar_lab_manifest()?["files"]["pose.onnx"]["sha256"].clone());
    }
    if config["anatomyMode"] == OFT_RESNET_D {
        return Ok(json!({
            "pose":oft_resnet_d_pose_pin()?["sha256"],
            "localizer":if config["poseCropSource"] == OFT_LANDMARK_REGION { oft_landmark_region_pin()?["sha256"].clone() } else { Value::Null },
        }));
    }
    Ok(Value::Null)
}

pub(super) fn idle_engine(app: &AppHandle) -> CommandResult<File> {
    let running: bool = open_database(app)?
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM local_tracking_jobs WHERE state='running')",
            [],
            |row| row.get(0),
        )
        .map_err(|_| DB_ERROR)?;
    if running {
        return Err("Aguarde a análise local antes de preparar o ambiente.".into());
    }
    let engine = lock_file(&root(app)?.join("engine.lock"))?;
    engine
        .try_lock()
        .map_err(|_| "Aguarde o encerramento do motor local.")?;
    Ok(engine)
}

pub(super) async fn submit(
    app: AppHandle,
    experiment: String,
    upload: String,
    config: Value,
    expected: Option<String>,
    submission: Submission,
) -> CommandResult<Value> {
    validate_local_id(&experiment, "Experimento")?;
    validate_local_id(&upload, "Upload")?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut db = open_database(&app)?;
        let original = match &submission {
            Submission::WistarV1 { .. } => video::original_upload_id(&db, &upload)?,
            Submission::TrackingV1 { optimize_video, .. }
                if *optimize_video || config["anatomyMode"] == WISTAR_LAB || config["anatomyMode"] == OFT_RESNET_D =>
                    video::original_upload_id(&db, &upload)?,
            _ => upload.clone(),
        };
        let digest: String = db.query_row(
            "SELECT sha256 FROM video_staging WHERE upload_id=?1 AND experiment_id=?2 AND ready=1",
            params![original, experiment], |row| row.get(0),
        ).map_err(|_| "Selecione o vídeo original deste experimento.")?;
        if expected.is_some_and(|expected| expected != digest) {
            return Err("O SHA-256 não corresponde ao vídeo do experimento.".into());
        }
        let id = new_uuid_v4();
        let payload = json!({"job": submission, "requestedUploadId": upload, "modelPins": model_pins(&config, &submission)?});
        let created = enqueue(&mut db, &id, &experiment, &original, &digest, &config, &payload)?;
        wake(&app);
        Ok(json!({"jobId":id,"state":"queued","config":config,"videoSha256":digest,
            "experimentId":experiment,"createdAt":created,"uploadId":original,"error":null,"report":{}}))
    }).await.map_err(|_| "Envio à fila local interrompido".to_string())?
}

fn enqueue(
    db: &mut Connection,
    id: &str,
    experiment: &str,
    upload: &str,
    digest: &str,
    config: &Value,
    submission: &Value,
) -> CommandResult<String> {
    let transaction = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| DB_ERROR)?;
    let active: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM local_tracking_jobs WHERE experiment_id=?1 AND state IN ('queued','running'))",
        [experiment], |row| row.get(0),
    ).map_err(|_| DB_ERROR)?;
    if active {
        return Err("Este experimento já tem uma análise local na fila ou em andamento.".into());
    }
    let created = transaction.query_row(
        "INSERT INTO local_tracking_jobs(job_id,experiment_id,upload_id,video_sha256,config_json,state,submission_json)
         VALUES (?1,?2,?3,?4,?5,'queued',?6) RETURNING created_at",
        params![id, experiment, upload, digest, config.to_string(), submission.to_string()], |row| row.get(0),
    ).map_err(|_| DB_ERROR)?;
    transaction.commit().map_err(|_| DB_ERROR)?;
    Ok(created)
}

fn claim(db: &Connection) -> CommandResult<Option<Job>> {
    db.query_row(
        "UPDATE local_tracking_jobs SET state='running',started_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE rowid=(SELECT rowid FROM local_tracking_jobs WHERE state='queued' AND submission_json IS NOT NULL ORDER BY rowid LIMIT 1)
           AND NOT EXISTS(SELECT 1 FROM local_tracking_jobs WHERE state='running')
         RETURNING job_id,experiment_id,upload_id,video_sha256,config_json,submission_json",
        [], |row| Ok(Job {
            id: row.get(0)?, experiment: row.get(1)?, upload: row.get(2)?,
            digest: row.get(3)?, config: row.get(4)?, submission: row.get(5)?,
        }),
    ).optional().map_err(|_| DB_ERROR.into())
}

fn finish(db: &Connection, id: &str, state: &str, error: Option<&str>) -> CommandResult<()> {
    db.execute(
        "UPDATE local_tracking_jobs SET state=?2,error=?3 WHERE job_id=?1 AND state='running'",
        params![id, state, error],
    )
    .map_err(|_| DB_ERROR)?;
    Ok(())
}

fn dispatch_next(app: &AppHandle) -> CommandResult<bool> {
    let db = open_database(app)?;
    let Some(job) = claim(&db)? else {
        return Ok(false);
    };
    let result = execute(app, &job);
    let directory = folder(app, &job.id).ok();
    let report = directory
        .as_ref()
        .and_then(|path| read_json(&path.join("status.json")))
        .unwrap_or_default();
    let state = report["state"]
        .as_str()
        .filter(|state| ["succeeded", "cancelled", "failed"].contains(state));
    let (state, error) = match (result, state) {
        (Ok(()), Some(state)) => (state, report["error"].as_str().map(str::to_owned)),
        (_, _) if directory.is_some_and(|path| path.join("cancel").exists()) => {
            ("cancelled", Some(CANCELLED.into()))
        }
        (Err(error), _) => ("failed", Some(error)),
        _ => (
            "failed",
            Some("Motor local terminou sem confirmar resultado.".into()),
        ),
    };
    // Keep the slot occupied until the terminal state has been durably recorded.
    while let Err(error) = finish(&db, &job.id, state, error.as_deref()) {
        eprintln!("Fila local: {error}");
        std::thread::sleep(Duration::from_secs(2));
    }
    Ok(true)
}

fn execute(app: &AppHandle, job: &Job) -> CommandResult<()> {
    let payload: Value =
        serde_json::from_str(&job.submission).map_err(|_| "Solicitação local inválida.")?;
    let request: Submission = serde_json::from_value(payload["job"].clone())
        .map_err(|_| "Versão da solicitação local indisponível.")?;
    let upload = payload["requestedUploadId"]
        .as_str()
        .ok_or("Vídeo da fila indisponível.")?;
    let mut config: Value =
        serde_json::from_str(&job.config).map_err(|_| "Configuração local inválida.")?;
    if model_pins(&config, &request)? != payload["modelPins"] {
        return Err("O modelo local mudou desde o envio à fila. Envie a análise novamente.".into());
    }
    let directory = folder(app, &job.id)?;
    fs::create_dir_all(&directory).map_err(|_| "Pasta da execução indisponível.")?;
    let progress = |value: Value| {
        let _ = fs::write(directory.join("queue-progress.json"), value.to_string());
    };
    progress(json!({"message":"Preparando análise local"}));
    let engine = lock_file(&root(app)?.join("engine.lock"))?;
    engine
        .lock()
        .map_err(|_| "A execução local anterior ainda está encerrando.")?;
    if directory.join("cancel").exists() {
        return Err(CANCELLED.into());
    }
    {
        let _preparation = PREPARATION.lock().map_err(|_| DB_ERROR)?;
        if !matches!(request, Submission::WistarV1 { .. }) && environment(app)?["ready"] != true {
            progress(json!({"message":"Preparando OpenCV local"}));
            if setup_environment(app)?["ready"] != true {
                return Err("Não foi possível preparar OpenCV local.".into());
            }
        }
        if let Submission::TrackingV1 { ram_fallback, .. } = &request {
            let model_progress = |value: Value| {
                let message = match value["phase"].as_str() {
                    Some("weights") => "Preparando pesos do modelo local",
                    Some("accelerators") => "Preparando aceleração gráfica",
                    _ => "Preparando o runtime ONNX",
                };
                progress(json!({"message":message,"percent":value["percent"]}));
            };
            if config["anatomyMode"] == WISTAR_LAB {
                if let Err(error) = prepare_wistar(app, &model_progress) {
                    let Some(fallback) = ram_fallback else {
                        return Err(error);
                    };
                    config = fallback.clone();
                    config["anatomyFallback"] = json!(format!("Análise realizada com OpenCV. A escala corporal ficou indisponível. {error}"));
                }
            } else if config["anatomyMode"] == OFT_RESNET_D {
                prepare_resnet(
                    app,
                    config["poseCropSource"] == OFT_LANDMARK_REGION,
                    &model_progress,
                )?;
            }
        }
    }
    // The Python entry point takes over the lock before entering the engine.
    drop(engine);
    if directory.join("cancel").exists() {
        return Err(CANCELLED.into());
    }
    progress(json!({"message":"Verificando vídeo e configurações"}));
    match request {
        Submission::TrackingV1 { optimize_video, .. } => run_tracking(
            app,
            &job.id,
            &job.experiment,
            upload.to_owned(),
            config,
            optimize_video,
            job.digest.clone(),
        ),
        Submission::WistarV1 {
            width,
            height,
            arena,
            model_bundle_id,
        } => run_wistar(
            app,
            &job.id,
            &job.experiment,
            upload,
            job.digest.clone(),
            width,
            height,
            arena,
            model_bundle_id,
        ),
        Submission::FstV1 => run_fst(
            app,
            &job.id,
            &job.experiment,
            &job.upload,
            config,
            job.digest.clone(),
        ),
    }
}

pub(super) fn save_config(app: &AppHandle, id: &str, config: &Value) -> CommandResult<()> {
    open_database(app)?
        .execute(
            "UPDATE local_tracking_jobs SET config_json=?2 WHERE job_id=?1",
            params![id, config.to_string()],
        )
        .map_err(|_| DB_ERROR)?;
    Ok(())
}

pub(super) fn run_engine(
    app: &AppHandle,
    directory: &Path,
    program: impl AsRef<OsStr>,
    script: &str,
    args: &[&str],
    utf8: bool,
) -> CommandResult<()> {
    if directory.join("cancel").exists() {
        return Err(CANCELLED.into());
    }
    let wrapper = directory.join("local_queue_worker.py");
    fs::write(&wrapper, include_str!("../python/local_queue_worker.py"))
        .map_err(|_| "Motor da fila indisponível.")?;
    let log = File::create(directory.join("engine.log")).map_err(|_| "Log indisponível")?;
    let mut command = background_command(program);
    if utf8 {
        command.args(["-X", "utf8"]);
    }
    let status = command
        .arg("-u")
        .arg(wrapper)
        .arg(root(app)?.join("engine.lock"))
        .arg(directory.join(script))
        .arg(directory.join("request.json"))
        .args(args)
        .stdout(Stdio::from(
            log.try_clone().map_err(|_| "Log indisponível")?,
        ))
        .stderr(Stdio::from(log))
        .status()
        .map_err(|_| "Não foi possível iniciar o motor local.")?;
    if !status.success()
        && read_json(&directory.join("status.json")).is_none_or(|r| r["state"] != "failed")
    {
        return Err("Motor local interrompido. Consulte engine.log.".into());
    }
    Ok(())
}

fn cancel_waiting(db: &Connection, job: &str) -> CommandResult<bool> {
    db.execute("UPDATE local_tracking_jobs SET state='cancelled',error=?2 WHERE job_id=?1 AND state='queued'",
        params![job, CANCELLED]).map(|count| count != 0).map_err(|_| DB_ERROR.into())
}

pub(super) fn cancel(app: &AppHandle, job: &str) -> CommandResult<()> {
    validate_local_id(job, "Execução")?;
    let db = open_database(app)?;
    if cancel_waiting(&db, job)? {
        wake(app);
        return Ok(());
    }
    let state: String = db
        .query_row(
            "SELECT state FROM local_tracking_jobs WHERE job_id=?1",
            [job],
            |row| row.get(0),
        )
        .map_err(|_| "Execução local não encontrada.")?;
    if state == "running" {
        let directory = folder(app, job)?;
        fs::create_dir_all(&directory)
            .and_then(|()| fs::write(directory.join("cancel"), b"cancel"))
            .map_err(|_| "Não foi possível solicitar cancelamento")?;
    }
    Ok(())
}

pub(super) fn job_report(directory: &Path) -> Value {
    read_json(&directory.join("status.json")).unwrap_or_else(|| {
        let progress = read_json(&directory.join("queue-progress.json")).unwrap_or_default();
        json!({"queueMessage":progress["message"],"queuePercent":progress["percent"]})
    })
}

pub(super) fn snapshot(app: &AppHandle, watched: &[String]) -> CommandResult<Vec<Value>> {
    let db = open_database(app)?;
    let watched = serde_json::to_string(watched).map_err(|_| DB_ERROR)?;
    let mut statement = db.prepare(
        "SELECT job_id,state,error,video_sha256,config_json,created_at,experiment_id,upload_id,started_at
         FROM local_tracking_jobs WHERE state IN ('queued','running') OR job_id IN (SELECT value FROM json_each(?1))
         ORDER BY CASE state WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, rowid",
    ).map_err(|_| DB_ERROR)?;
    let mut rows = statement.query([watched]).map_err(|_| DB_ERROR)?;
    let mut jobs = Vec::new();
    while let Some(row) = rows.next().map_err(|_| DB_ERROR)? {
        let id: String = row.get(0).map_err(|_| DB_ERROR)?;
        let config: String = row.get(4).map_err(|_| DB_ERROR)?;
        jobs.push(
            json!({"jobId":id, "state":row.get::<_,String>(1).map_err(|_| DB_ERROR)?,
            "error":row.get::<_,Option<String>>(2).map_err(|_| DB_ERROR)?,
            "videoSha256":row.get::<_,String>(3).map_err(|_| DB_ERROR)?,
            "config":serde_json::from_str::<Value>(&config).unwrap_or_default(),
            "createdAt":row.get::<_,String>(5).map_err(|_| DB_ERROR)?,
            "experimentId":row.get::<_,String>(6).map_err(|_| DB_ERROR)?,
            "uploadId":row.get::<_,String>(7).map_err(|_| DB_ERROR)?,
            "startedAt":row.get::<_,Option<String>>(8).map_err(|_| DB_ERROR)?,
            "report":job_report(&folder(app, &id)?)}),
        );
    }
    Ok(jobs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    fn add(
        db: &mut Connection,
        id: &str,
        experiment: &str,
        protocol: &str,
    ) -> CommandResult<String> {
        enqueue(
            db,
            id,
            experiment,
            "video",
            "digest",
            &json!({"protocol":protocol}),
            &json!({"test":true}),
        )
    }

    #[test]
    fn claims_one_job_in_submission_order_across_protocols_and_continues_after_failure() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::database::migrate(&mut db).unwrap();
        add(&mut db, "z-first", "oft", "open_field").unwrap();
        add(&mut db, "a-second", "ram", "radial_arm_maze").unwrap();
        add(&mut db, "m-third", "fst", "forced_swim").unwrap();
        assert_eq!(claim(&db).unwrap().unwrap().id, "z-first");
        let started: Vec<Option<String>> = db
            .prepare("SELECT started_at FROM local_tracking_jobs ORDER BY rowid")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(started[0].is_some() && started[1..].iter().all(Option::is_none));
        assert!(claim(&db).unwrap().is_none());
        finish(&db, "z-first", "failed", Some("test error")).unwrap();
        assert_eq!(claim(&db).unwrap().unwrap().id, "a-second");
        assert!(cancel_waiting(&db, "m-third").unwrap());
        assert!(!cancel_waiting(&db, "a-second").unwrap());
        finish(&db, "a-second", "cancelled", Some(CANCELLED)).unwrap();
        assert!(claim(&db).unwrap().is_none());
        add(&mut db, "new", "fst", "forced_swim").unwrap();
        assert_eq!(claim(&db).unwrap().unwrap().id, "new");
    }

    #[test]
    fn duplicate_submission_is_atomic_across_connections() {
        let directory = std::env::temp_dir().join(new_uuid_v4());
        fs::create_dir(&directory).unwrap();
        let path = directory.join("test.sqlite");
        crate::database::migrate(&mut Connection::open(&path).unwrap()).unwrap();
        let barrier = Arc::new(Barrier::new(2));
        let tasks: Vec<_> = ["one", "two"]
            .into_iter()
            .map(|id| {
                let path = path.clone();
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    let mut db = Connection::open(path).unwrap();
                    barrier.wait();
                    add(&mut db, id, "same-exp", "open_field")
                })
            })
            .collect();
        let results: Vec<_> = tasks
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect();
        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
        assert!(results
            .iter()
            .any(|result| result.as_ref().is_err_and(|error| error.contains("já tem"))));
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn reopening_resumes_waiting_jobs_and_recovers_only_interrupted_or_legacy_active_rows() {
        let directory = std::env::temp_dir().join(new_uuid_v4());
        fs::create_dir(&directory).unwrap();
        let path = directory.join("test.sqlite");
        {
            let mut db = Connection::open(&path).unwrap();
            crate::database::migrate(&mut db).unwrap();
            for (job, state) in [
                ("old-success", "succeeded"),
                ("old-pending", "queued"),
                ("reported", "running"),
            ] {
                db.execute("INSERT INTO local_tracking_jobs(job_id,experiment_id,upload_id,video_sha256,config_json,state)
                    VALUES (?1,?1,'video','digest','{}',?2)", params![job, state]).unwrap();
            }
            fs::create_dir(directory.join("reported")).unwrap();
            fs::write(
                directory.join("reported/status.json"),
                r#"{"state":"succeeded"}"#,
            )
            .unwrap();
            super::super::recover_interrupted(&db, &directory).unwrap();
            add(&mut db, "interrupted", "a", "open_field").unwrap();
            fs::create_dir(directory.join("interrupted")).unwrap();
            add(&mut db, "pending", "b", "forced_swim").unwrap();
            assert_eq!(claim(&db).unwrap().unwrap().id, "interrupted");
        }
        {
            let db = Connection::open(&path).unwrap();
            super::super::recover_interrupted(&db, &directory).unwrap();
            for (id, expected) in [
                ("old-success", "succeeded"),
                ("reported", "succeeded"),
                ("old-pending", "failed"),
                ("interrupted", "failed"),
            ] {
                let state: String = db
                    .query_row(
                        "SELECT state FROM local_tracking_jobs WHERE job_id=?1",
                        [id],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert_eq!(state, expected);
            }
            assert!(directory.join("interrupted/cancel").exists());
            assert_eq!(claim(&db).unwrap().unwrap().id, "pending");
        }
        fs::remove_dir_all(directory).unwrap();
    }
}
