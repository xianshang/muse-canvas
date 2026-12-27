import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";

export class StudioDatabase {
    readonly db: DatabaseSync;
    readonly dbPath: string;

    private constructor(dbPath: string) {
        this.dbPath = dbPath;
        mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
        this.db = new DatabaseSync(dbPath);
        this.db.exec("PRAGMA journal_mode = WAL;");
        this.db.exec("PRAGMA foreign_keys = ON;");
        this.db.exec("PRAGMA busy_timeout = 5000;");
        this.migrate();
    }

    static open(dataDirectory: string): StudioDatabase {
        return new StudioDatabase(path.join(dataDirectory, "studio.sqlite"));
    }

    private migrate() {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS storage_records (
                collection TEXT NOT NULL,
                key TEXT NOT NULL,
                value_json TEXT,
                updated_at TEXT NOT NULL,
                deleted_at TEXT,
                PRIMARY KEY (collection, key)
            );

            CREATE TABLE IF NOT EXISTS cas_blobs (
                sha256 TEXT PRIMARY KEY,
                mime_type TEXT NOT NULL,
                ext TEXT NOT NULL,
                size_bytes INTEGER NOT NULL,
                ref_count INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS studio_projects (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                canvas_project_id TEXT NOT NULL UNIQUE,
                logline TEXT NOT NULL DEFAULT '',
                aspect_ratio TEXT NOT NULL DEFAULT '9:16',
                status TEXT NOT NULL DEFAULT 'draft',
                memory_json TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS storyboard_shots (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                canvas_project_id TEXT NOT NULL,
                canvas_node_id TEXT NOT NULL,
                episode INTEGER NOT NULL DEFAULT 1,
                scene INTEGER NOT NULL DEFAULT 1,
                shot INTEGER NOT NULL DEFAULT 1,
                title TEXT NOT NULL,
                prompt TEXT NOT NULL DEFAULT '',
                dialogue TEXT NOT NULL DEFAULT '',
                camera TEXT NOT NULL DEFAULT '中景',
                duration_sec REAL NOT NULL DEFAULT 5,
                aspect_ratio TEXT NOT NULL DEFAULT '9:16',
                character_asset_ids_json TEXT NOT NULL DEFAULT '[]',
                scene_asset_id TEXT,
                reference_tags_json TEXT NOT NULL DEFAULT '[]',
                image_asset_id TEXT,
                first_frame_asset_id TEXT,
                last_frame_asset_id TEXT,
                video_mode TEXT DEFAULT 'standard',
                continue_from_shot_id TEXT,
                continuation_mode TEXT DEFAULT 'none',
                video_asset_id TEXT,
                audio_asset_id TEXT,
                status TEXT NOT NULL DEFAULT 'pending',
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY (project_id) REFERENCES studio_projects(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_storyboard_project_order
                ON storyboard_shots(project_id, episode, scene, sort_order, shot);

            CREATE TABLE IF NOT EXISTS shot_qc_records (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                shot_id TEXT NOT NULL,
                attempt_no INTEGER NOT NULL DEFAULT 1,
                generation_kind TEXT NOT NULL DEFAULT 'generate',
                video_asset_id TEXT,
                task_id TEXT,
                prompt_used TEXT NOT NULL DEFAULT '',
                feedback TEXT NOT NULL DEFAULT '',
                metrics_json TEXT NOT NULL DEFAULT '{}',
                issues_json TEXT NOT NULL DEFAULT '[]',
                passed INTEGER NOT NULL DEFAULT 0,
                duration_sec REAL NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_shot_qc_shot ON shot_qc_records(shot_id, created_at);
            CREATE INDEX IF NOT EXISTS idx_shot_qc_project ON shot_qc_records(project_id, created_at);

            CREATE TABLE IF NOT EXISTS character_versions (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                character_name TEXT NOT NULL,
                version_no INTEGER NOT NULL,
                asset_id TEXT NOT NULL,
                view_angle TEXT NOT NULL DEFAULT 'front',
                profile_snapshot_json TEXT NOT NULL DEFAULT '{}',
                prompt_used TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'candidate',
                is_main INTEGER NOT NULL DEFAULT 0,
                source_task_id TEXT,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_char_versions_project
                ON character_versions(project_id, character_name, version_no);

            CREATE TABLE IF NOT EXISTS studio_assets (
                id TEXT PRIMARY KEY,
                category TEXT NOT NULL,
                name TEXT NOT NULL,
                sha256 TEXT NOT NULL,
                mime_type TEXT NOT NULL,
                size_bytes INTEGER NOT NULL,
                tags_json TEXT NOT NULL DEFAULT '[]',
                version INTEGER NOT NULL DEFAULT 1,
                lineage_id TEXT NOT NULL,
                parent_asset_id TEXT,
                locked INTEGER NOT NULL DEFAULT 0,
                locked_at TEXT,
                source_task_id TEXT,
                prompt TEXT NOT NULL DEFAULT '',
                references_json TEXT NOT NULL DEFAULT '[]',
                license_status TEXT NOT NULL DEFAULT 'self_owned',
                source_note TEXT NOT NULL DEFAULT '',
                metadata_json TEXT NOT NULL DEFAULT '{}',
                workspace_collection TEXT,
                workspace_key TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_studio_assets_category ON studio_assets(category);
            CREATE INDEX IF NOT EXISTS idx_studio_assets_sha256 ON studio_assets(sha256);
            CREATE INDEX IF NOT EXISTS idx_studio_assets_lineage ON studio_assets(lineage_id, version);

            CREATE TABLE IF NOT EXISTS prompt_library (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                category TEXT NOT NULL DEFAULT '剧情',
                scene_name TEXT NOT NULL DEFAULT '',
                duration_label TEXT NOT NULL DEFAULT '5s',
                tags_json TEXT NOT NULL DEFAULT '[]',
                prompt_text TEXT NOT NULL,
                requires_reference INTEGER NOT NULL DEFAULT 0,
                models_json TEXT NOT NULL DEFAULT '[]',
                duration_sec REAL NOT NULL DEFAULT 5,
                aspect_ratio TEXT NOT NULL DEFAULT '9:16',
                source_url TEXT NOT NULL DEFAULT '',
                notes TEXT NOT NULL DEFAULT '',
                test_records_json TEXT NOT NULL DEFAULT '[]',
                sample_asset_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                external_id TEXT NOT NULL DEFAULT '',
                origin_type TEXT NOT NULL DEFAULT 'muse_space',
                author_name TEXT NOT NULL DEFAULT '',
                author_url TEXT NOT NULL DEFAULT '',
                original_url TEXT NOT NULL DEFAULT '',
                source_repo TEXT NOT NULL DEFAULT '',
                poster_url TEXT NOT NULL DEFAULT '',
                video_url TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS idx_prompt_library_category ON prompt_library(category);

            CREATE TABLE IF NOT EXISTS generation_tasks (
                id TEXT PRIMARY KEY,
                idempotency_key TEXT NOT NULL UNIQUE,
                project_id TEXT,
                canvas_project_id TEXT,
                node_id TEXT,
                shot_id TEXT,
                kind TEXT NOT NULL,
                provider_id TEXT NOT NULL,
                model TEXT NOT NULL,
                prompt TEXT NOT NULL,
                params_json TEXT NOT NULL DEFAULT '{}',
                reference_asset_ids_json TEXT NOT NULL DEFAULT '[]',
                status TEXT NOT NULL DEFAULT 'queued',
                error_category TEXT,
                error_message TEXT,
                degradations_json TEXT NOT NULL DEFAULT '[]',
                upstream_task_id TEXT,
                result_asset_ids_json TEXT NOT NULL DEFAULT '[]',
                result_json TEXT,
                attempts INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                completed_at TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_generation_tasks_status ON generation_tasks(status, created_at);
            CREATE INDEX IF NOT EXISTS idx_generation_tasks_project ON generation_tasks(project_id, created_at);

            CREATE TABLE IF NOT EXISTS agent_pipelines (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                canvas_project_id TEXT NOT NULL,
                episode_number INTEGER NOT NULL DEFAULT 1,
                parent_pipeline_id TEXT,
                idea TEXT NOT NULL,
                stage TEXT NOT NULL DEFAULT 'script_draft',
                gates_json TEXT NOT NULL DEFAULT '{}',
                script_json TEXT,
                asset_plan_json TEXT,
                storyboard_json TEXT,
                task_ids_json TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY (project_id) REFERENCES studio_projects(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS video_export_jobs (
                id TEXT PRIMARY KEY,
                project_id TEXT,
                title TEXT NOT NULL,
                status TEXT NOT NULL,
                progress INTEGER NOT NULL DEFAULT 0,
                stage TEXT NOT NULL DEFAULT '',
                preset_id TEXT,
                payload_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                completed_at TEXT
            );

            CREATE TABLE IF NOT EXISTS audio_tracks (
                id TEXT PRIMARY KEY,
                project_id TEXT,
                title TEXT NOT NULL,
                asset_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                mood TEXT NOT NULL DEFAULT '',
                scene_tag TEXT NOT NULL DEFAULT '',
                license_status TEXT NOT NULL DEFAULT 'royalty_free',
                source_attribution TEXT NOT NULL DEFAULT '',
                duration_sec REAL NOT NULL DEFAULT 0,
                metadata_json TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS audio_mix_jobs (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                status TEXT NOT NULL,
                output_asset_id TEXT,
                output_url TEXT,
                payload_json TEXT NOT NULL,
                error TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS provider_settings (
                id TEXT PRIMARY KEY,
                active_provider_id TEXT NOT NULL DEFAULT 'mock',
                encrypted_payload TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS assistant_sessions (
                conversation_key TEXT PRIMARY KEY,
                project_id TEXT,
                pipeline_id TEXT,
                brief_json TEXT NOT NULL DEFAULT '{}',
                pending_json TEXT,
                history_json TEXT NOT NULL DEFAULT '[]',
                updated_at TEXT NOT NULL
            );
        `);

        // 兼容旧库：为已存在的 storyboard_shots 表补齐可选首/尾帧与 video_mode 列
        const shotColumns = new Set(
            (this.db.prepare("PRAGMA table_info(storyboard_shots)").all() as Array<{ name?: string }>).map((c) => String(c.name || "")),
        );
        const shotColumnMigrations: Array<[string, string]> = [
            ["first_frame_asset_id", "TEXT"],
            ["last_frame_asset_id", "TEXT"],
            ["video_mode", "TEXT DEFAULT 'standard'"],
            ["continue_from_shot_id", "TEXT"],
            ["continuation_mode", "TEXT DEFAULT 'none'"],
        ];
        for (const [column, definition] of shotColumnMigrations) {
            if (!shotColumns.has(column)) {
                this.db.exec(`ALTER TABLE storyboard_shots ADD COLUMN ${column} ${definition};`);
            }
        }
        // 兼容旧库：提示词库独立来源（awesome-muse-video-2-prompts）与署名元数据
        const promptColumns = new Set(
            (this.db.prepare("PRAGMA table_info(prompt_library)").all() as Array<{ name?: string }>).map((c) => String(c.name || "")),
        );
        const promptColumnMigrations: Array<[string, string]> = [
            ["external_id", "TEXT NOT NULL DEFAULT ''"],
            ["origin_type", "TEXT NOT NULL DEFAULT 'muse_space'"],
            ["author_name", "TEXT NOT NULL DEFAULT ''"],
            ["author_url", "TEXT NOT NULL DEFAULT ''"],
            ["original_url", "TEXT NOT NULL DEFAULT ''"],
            ["source_repo", "TEXT NOT NULL DEFAULT ''"],
            ["poster_url", "TEXT NOT NULL DEFAULT ''"],
            ["video_url", "TEXT NOT NULL DEFAULT ''"],
        ];
        for (const [column, definition] of promptColumnMigrations) {
            if (!promptColumns.has(column)) {
                this.db.exec(`ALTER TABLE prompt_library ADD COLUMN ${column} ${definition};`);
            }
        }
        this.db.exec(
            "CREATE INDEX IF NOT EXISTS idx_prompt_library_origin ON prompt_library(origin_type);" +
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_prompt_library_external ON prompt_library(origin_type, external_id) WHERE external_id <> '';",
        );
    }

    getStats() {
        const count = (table: string) => {
            const row = this.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number };
            return Number(row?.c ?? 0);
        };
        return {
            dbPath: this.dbPath,
            storageRecords: count("storage_records"),
            casBlobs: count("cas_blobs"),
            projects: count("studio_projects"),
            shots: count("storyboard_shots"),
            assets: count("studio_assets"),
            prompts: count("prompt_library"),
            tasks: count("generation_tasks"),
            pipelines: count("agent_pipelines"),
            videoExports: count("video_export_jobs"),
            audioTracks: count("audio_tracks"),
            qcRecords: count("shot_qc_records"),
            characterVersions: count("character_versions"),
        };
    }

    close() {
        this.db.close();
    }
}
