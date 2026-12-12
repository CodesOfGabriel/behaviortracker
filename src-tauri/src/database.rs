use rusqlite::{Connection, TransactionBehavior};

use crate::oauth::{migrate_credential_state, CommandResult};

const MIGRATIONS: [&str; 6] = [
    include_str!("../migrations/001_initial.sql"),
    include_str!("../migrations/002_validation_annotations.sql"),
    include_str!("../migrations/003_ram_review_events.sql"),
    include_str!("../migrations/004_oft_behavior.sql"),
    include_str!("../migrations/005_local_analysis_queue.sql"),
    include_str!("../migrations/006_local_queue_started_at.sql"),
];

fn schema_version(connection: &Connection) -> CommandResult<i64> {
    connection
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|_| "Não foi possível ler a versão do banco local.".to_string())
}

pub(crate) fn migrate(connection: &mut Connection) -> CommandResult<()> {
    let current_version = schema_version(connection)?;
    if current_version > MIGRATIONS.len() as i64 {
        return Err(
            "Este banco local foi criado por uma versão mais recente do aplicativo.".into(),
        );
    }

    for (index, sql) in MIGRATIONS.iter().enumerate() {
        let version = (index + 1) as i64;
        if current_version >= version {
            continue;
        }
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| "Não foi possível iniciar a atualização do banco local.".to_string())?;
        if schema_version(&transaction)? >= version {
            continue;
        }
        let apply_error =
            || format!("Não foi possível aplicar a migration {version} do banco local.");
        // Early version 5 databases recorded the queue schema without started_at.
        let has_queue_timestamp = version == 6
            && transaction
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM pragma_table_info('local_tracking_jobs') WHERE name='started_at')",
                    [],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(|_| apply_error())?;
        if !has_queue_timestamp {
            transaction.execute_batch(sql).map_err(|_| apply_error())?;
        }
        if version == 1 {
            // Instalações antigas não tinham user_version nem todas as colunas OAuth.
            migrate_credential_state(&transaction)?;
        }
        transaction
            .pragma_update(None, "user_version", version)
            .map_err(|_| {
                format!("Não foi possível registrar a migration {version} do banco local.")
            })?;
        transaction.commit().map_err(|_| {
            format!("Não foi possível concluir a migration {version} do banco local.")
        })?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    fn version(connection: &Connection) -> i64 {
        connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap()
    }

    #[test]
    fn fresh_database_creates_all_tables_and_rejects_orphan_rows() {
        let mut connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch("PRAGMA foreign_keys = ON")
            .unwrap();
        migrate(&mut connection).unwrap();
        assert_eq!(version(&connection), 6);

        let names: Vec<String> = connection
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(
            names,
            [
                "behavior_annotations",
                "behavior_jobs",
                "behavior_review_events",
                "colab_job_artifacts",
                "colab_job_diagnostics",
                "colab_job_events",
                "colab_job_geometry",
                "colab_jobs",
                "custom_analysis_models",
                "google_oauth_profiles",
                "local_tracking_jobs",
                "ram_review_events",
                "training_frames",
                "training_intervals",
                "training_runs",
                "training_selection",
                "validation_annotation_history",
                "validation_annotations",
                "video_preparations",
                "video_staging",
            ]
        );
        assert!(connection.execute(
            "INSERT INTO colab_job_events (job_id, stage, status, progress, message) VALUES ('missing', 'upload', 'running', 1, 'test')",
            [],
        ).is_err());
    }

    #[test]
    fn upgrades_unversioned_database_without_losing_existing_rows() {
        let mut connection = Connection::open_in_memory().unwrap();
        connection.execute_batch(
            "CREATE TABLE google_oauth_profiles (
               profile_id TEXT PRIMARY KEY NOT NULL, google_client_id TEXT NOT NULL,
               account_email TEXT, subscription_tier TEXT,
               eligible_runtime_count INTEGER NOT NULL DEFAULT 0,
               eligible_gpu_count INTEGER NOT NULL DEFAULT 0,
               provider_error TEXT, connected_at TEXT, updated_at TEXT
             );
             CREATE TABLE colab_jobs (
               job_id TEXT PRIMARY KEY NOT NULL, profile_id TEXT NOT NULL,
               experiment_id TEXT NOT NULL, upload_id TEXT NOT NULL,
               status TEXT NOT NULL, stage TEXT NOT NULL, progress INTEGER NOT NULL,
               message TEXT NOT NULL, runtime_name TEXT, session_name TEXT,
               result_path TEXT, error TEXT,
               created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
               updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
             );
             INSERT INTO google_oauth_profiles (profile_id, google_client_id, account_email)
             VALUES ('local-default', 'client.apps.googleusercontent.com', 'old@example.com');
             INSERT INTO colab_jobs (job_id, profile_id, experiment_id, upload_id, status, stage, progress, message)
             VALUES ('job-1', 'local-default', 'exp-1', 'video-1', 'succeeded', 'done', 100, 'Concluído');"
        ).unwrap();

        migrate(&mut connection).unwrap();
        migrate(&mut connection).unwrap();
        assert_eq!(version(&connection), 6);
        let (client, has_token, email): (String, bool, Option<String>) = connection.query_row(
            "SELECT google_client_id, has_refresh_token, account_email FROM google_oauth_profiles WHERE profile_id = ?1",
            params!["local-default"],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).unwrap();
        assert_eq!(client, "client.apps.googleusercontent.com");
        assert!(!has_token);
        assert_eq!(email, None);
        let job_count: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM colab_jobs WHERE job_id = 'job-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(job_count, 1);
        let index_count: i64 = connection.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_colab_jobs_experiment'",
            [], |row| row.get(0),
        ).unwrap();
        assert_eq!(index_count, 1);
    }

    #[test]
    fn failed_migration_rolls_back_and_leaves_version_unchanged() {
        let mut connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch("CREATE TABLE colab_jobs (job_id TEXT PRIMARY KEY)")
            .unwrap();
        assert!(migrate(&mut connection).is_err());
        assert_eq!(version(&connection), 0);
        let oauth_table_count: i64 = connection.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='google_oauth_profiles'",
            [], |row| row.get(0),
        ).unwrap();
        assert_eq!(oauth_table_count, 0);
    }

    #[test]
    fn upgrades_v1_to_validation_schema_without_touching_jobs() {
        let mut connection = Connection::open_in_memory().unwrap();
        connection.execute_batch(include_str!("../migrations/001_initial.sql")).unwrap();
        connection.execute_batch("PRAGMA user_version = 1").unwrap();
        connection.execute(
            "INSERT INTO google_oauth_profiles (profile_id, google_client_id) VALUES ('local-default', 'client')",
            [],
        ).unwrap();
        migrate(&mut connection).unwrap();
        assert_eq!(version(&connection), 6);
        let count: i64 = connection.query_row(
            "SELECT COUNT(*) FROM google_oauth_profiles WHERE profile_id='local-default'", [], |row| row.get(0)
        ).unwrap();
        assert_eq!(count, 1);
        let table: i64 = connection.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='validation_annotations'", [], |row| row.get(0)
        ).unwrap();
        assert_eq!(table, 1);
    }

    #[test]
    fn upgrades_v2_preserving_annotation_history_and_local_jobs() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(MIGRATIONS[0]).unwrap();
        db.execute_batch(MIGRATIONS[1]).unwrap();
        db.execute_batch("PRAGMA user_version=2; INSERT INTO local_tracking_jobs(job_id,experiment_id,upload_id,video_sha256,config_json,state) VALUES ('old','exp','upload','digest','{}','succeeded')").unwrap();
        migrate(&mut db).unwrap();
        migrate(&mut db).unwrap();
        assert_eq!(version(&db),6);
        assert_eq!(db.query_row("SELECT count(*) FROM local_tracking_jobs WHERE job_id='old'",[],|r|r.get::<_,i64>(0)).unwrap(),1);
        assert_eq!(db.query_row("SELECT count(*) FROM ram_review_events",[],|r|r.get::<_,i64>(0)).unwrap(),0);
    }

    #[test]
    fn behavior_migration_preserves_v3_jobs_and_cascades_reviews() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
        for sql in &MIGRATIONS[..3] { db.execute_batch(sql).unwrap(); }
        db.execute_batch("PRAGMA user_version=3; INSERT INTO local_tracking_jobs(job_id,experiment_id,upload_id,video_sha256,config_json,state) VALUES ('tracking','experiment','upload','digest','{}','succeeded')").unwrap();
        migrate(&mut db).unwrap();
        let digest="a".repeat(64);
        db.execute("INSERT INTO behavior_jobs(job_id,experiment_id,tracking_job_id,video_sha256,model_id,model_version,config_json,state) VALUES ('behavior','experiment','tracking',?1,'oft_rearing_v1','test','{}','succeeded')",[&digest]).unwrap();
        db.execute("INSERT INTO behavior_annotations(id,tracking_job_id,video_sha256,annotation_json) VALUES ('annotation','tracking',?1,'{}')",[&digest]).unwrap();
        db.execute("INSERT INTO behavior_review_events(id,job_id,event_json) VALUES ('review','behavior','{}')",[]).unwrap();
        assert!(db.execute("INSERT INTO behavior_review_events(id,job_id,event_json) VALUES ('orphan','other','{}')",[]).is_err());
        assert_eq!(db.query_row("SELECT state FROM local_tracking_jobs WHERE job_id='tracking'",[],|r|r.get::<_,String>(0)).unwrap(),"succeeded");
        db.execute("DELETE FROM local_tracking_jobs WHERE job_id='tracking'",[]).unwrap();
        for table in ["behavior_jobs","behavior_annotations","behavior_review_events"] {
            assert_eq!(db.query_row(&format!("SELECT count(*) FROM {table}"),[],|r|r.get::<_,i64>(0)).unwrap(),0);
        }
    }

    #[test]
    fn repairs_early_v5_queue_schema_without_losing_jobs() {
        let mut db = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..4] {
            db.execute_batch(sql).unwrap();
        }
        db.execute_batch(
            "ALTER TABLE local_tracking_jobs ADD COLUMN submission_json TEXT;
             CREATE INDEX idx_local_tracking_pending ON local_tracking_jobs(state, experiment_id);
             INSERT INTO local_tracking_jobs
                 (job_id,experiment_id,upload_id,video_sha256,config_json,state,submission_json)
             VALUES ('job','experiment','upload','digest','{}','queued','{}');
             PRAGMA user_version=5;",
        )
        .unwrap();

        migrate(&mut db).unwrap();
        migrate(&mut db).unwrap();

        let job: (String, String, Option<String>) = db
            .query_row(
                "SELECT state, submission_json, started_at FROM local_tracking_jobs WHERE job_id='job'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(job, ("queued".into(), "{}".into(), None));
        assert_eq!(version(&db), 6);
    }

    #[test]
    fn refuses_database_from_newer_app_without_changes() {
        let mut connection = Connection::open_in_memory().unwrap();
        connection.execute_batch("PRAGMA user_version = 7").unwrap();
        assert!(migrate(&mut connection).is_err());
        assert_eq!(version(&connection), 7);
    }
}
