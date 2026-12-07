package migrations

import db "ucloud.dk/shared/pkg/database"

func inferenceV1() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV1",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`create table inference_api_keys(api_key text primary key, owner text not null)`,
				db.Params{},
			)
		},
	}
}

func inferenceV2() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV2",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					drop table if exists inference_api_keys
			    `,
				db.Params{},
			)

			db.Exec(
				tx,
				`
				create table inference_api_keys (
				    token_id text primary key,
				    owner text not null,
				    token_hash bytea not null,
				    token_salt bytea not null,
				    expires_at timestamptz not null,
				    last_used_at timestamptz not null default now()
				)
			    `,
				db.Params{},
			)
		},
	}
}

func inferenceV3() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV3",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					create table inference_model(
						name text primary key,
						title text not null,
						capabilities jsonb not null,
						price_cached_input int not null,
						price_input int not null,
						price_output int not null,
						inference_endpoint_path text not null,
						inference_endpoint_model text not null,
						public bool not null,
						available_to jsonb not null
					)
				`,
				db.Params{},
			)
		},
	}
}

func inferenceV4() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV4",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					alter table inference_model add column context_window int
				`,
				db.Params{},
			)
		},
	}
}

func inferenceV5() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV5",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					alter table inference_model add column temperature double precision not null default 0.8
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					alter table inference_model add column top_p double precision not null default 0.1
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					alter table inference_model add column max_completion_tokens int not null default 65536
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					alter table inference_model add column system_prompt text
				`,
				db.Params{},
			)
		},
	}
}

func inferenceV6() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV6",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					create table inference_playground_thread(
						id text primary key,
						owner_username text not null,
						title text not null,
						created_at timestamptz not null,
						updated_at timestamptz not null
					)
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					create index inference_playground_thread_owner_idx on inference_playground_thread(owner_username, updated_at desc)
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					create table inference_playground_message(
						thread_id text not null references inference_playground_thread(id) on delete cascade,
						message_index int not null,
						role text not null,
						content text not null,
						generated_at timestamptz not null,
						primary key(thread_id, message_index)
					)
				`,
				db.Params{},
			)
		},
	}
}

func inferenceV7() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV7",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					alter table inference_model add column title_model_name text
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					update inference_model set title_model_name = name where title_model_name is null
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					alter table inference_model alter column title_model_name set not null
				`,
				db.Params{},
			)
		},
	}
}

func inferenceV8() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV8",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					alter table inference_playground_message add column reasoning text not null default ''
				`,
				db.Params{},
			)
		},
	}
}

func inferenceV9() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV9",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					alter table inference_playground_message add column reasoning_title text not null default ''
				`,
				db.Params{},
			)
		},
	}
}

func inferenceV10() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV10",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					alter table inference_playground_message add column model_name text not null default ''
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					alter table inference_playground_message add column started_at timestamptz
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					alter table inference_playground_message add column first_token_at timestamptz
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					alter table inference_playground_message add column finished_at timestamptz
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					alter table inference_playground_message add column output_tokens bigint not null default 0
				`,
				db.Params{},
			)
		},
	}
}

func inferenceV11() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV11",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					alter table inference_model add column page_metadata jsonb
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					create table inference_benchmark(
						id text primary key,
						title text not null,
						description text not null default '',
						higher_is_better bool not null default true,
						model_names jsonb not null
					)
				`,
				db.Params{},
			)
		},
	}
}

func inferenceV12() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV12",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					create table k8s.inference_attachments(
						id text primary key,
						created_by text not null,
						project_id text null,
						created_at timestamptz not null default now()
					)
				`,
				db.Params{},
			)
		},
	}
}

func inferenceV13() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV13",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`alter table k8s.inference_attachments add column filename text not null default ''`,
				db.Params{},
			)
		},
	}
}

func inferenceV14() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV14",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`alter table k8s.inference_attachments add column markdown_attachment_id text null`,
				db.Params{},
			)
		},
	}
}

func inferenceV15() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV15",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`drop table inference_playground_message`,
				db.Params{},
			)
			db.Exec(
				tx,
				`drop table inference_playground_thread`,
				db.Params{},
			)
		},
	}
}

func inferenceV16() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV16",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					create table inference_usage (
						owner text primary key,
						scope text not null,
						usage bigint not null default 0 check (usage >= 0),
						reported_usage bigint not null default 0 check (reported_usage >= 0),
						updated_at timestamptz not null default now()
					)
				`,
				db.Params{},
			)
		},
	}
}

func inferenceV17() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV17",
		Execute: func(tx *db.Transaction) {
			db.Exec(tx, `alter table inference_model add column disable_tools bool not null default false`, db.Params{})
		},
	}
}

func inferenceV18() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV18",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					alter table inference_usage
						add column remainder int not null default 0 check (remainder >= 0 and remainder < 1000)
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					create table inference_usage_by_model (
						owner text not null,
						model text not null,
						usage_day date not null,
						cached_input_tokens bigint not null default 0 check (cached_input_tokens >= 0),
						input_tokens bigint not null default 0 check (input_tokens >= 0),
						output_tokens bigint not null default 0 check (output_tokens >= 0),
						updated_at timestamptz not null default now(),
						primary key (owner, model, usage_day)
					)
				`,
				db.Params{},
			)
		},
	}
}

func inferenceV19() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV19",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`alter table inference_model rename column price_cached_input to price_per_million_cached_input`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_model rename column price_input to price_per_million_input`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_model rename column price_output to price_per_million_output`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_model alter column price_per_million_cached_input type bigint`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_model alter column price_per_million_input type bigint`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_model alter column price_per_million_output type bigint`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_usage drop constraint inference_usage_remainder_check`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_usage alter column remainder type bigint`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_usage add constraint inference_usage_remainder_check check (remainder >= 0 and remainder < 1000000)`,
				db.Params{},
			)
		},
	}
}

func inferenceV20() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV20",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`alter table inference_model add column reasoning_efforts jsonb not null default '[]'::jsonb`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_model add column default_reasoning_effort text null`,
				db.Params{},
			)
		},
	}
}

func inferenceV21() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV21",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`alter table inference_model drop column title_model_name`,
				db.Params{},
			)
		},
	}
}

func inferenceV22() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV22",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					create table inference_user_activity (
						username text primary key,
						first_used_at timestamptz not null,
						last_used_at timestamptz not null
					)
				`,
				db.Params{},
			)
		},
	}
}

func inferenceV23() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV23",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`alter table inference_usage_by_model add column username text not null default '_ucloud'`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_usage_by_model drop constraint inference_usage_by_model_pkey`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_usage_by_model add primary key (owner, username, model, usage_day)`,
				db.Params{},
			)
		},
	}
}

func inferenceV24() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV24",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`alter table inference_model add column price_per_megapixel bigint not null default 0`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_model add column price_per_audio_minute bigint not null default 0`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_model add column file_url_root text not null default ''`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_usage_by_model add column image_count bigint not null default 0 check (image_count >= 0)`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_usage_by_model add column image_pixels bigint not null default 0 check (image_pixels >= 0)`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_usage_by_model add column audio_milliseconds bigint not null default 0 check (audio_milliseconds >= 0)`,
				db.Params{},
			)
		},
	}
}

func inferenceV27() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV27",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					create table inference_video_job(
						id text primary key,
						owner text not null,
						username text not null,
						model text not null,
						backend_id text not null,
						status text not null default 'queued',
						video_tier text not null default '',
						video_seconds bigint not null default 0 check (video_seconds >= 0),
						created_at timestamptz not null default now(),
						updated_at timestamptz not null default now(),
						last_polled_at timestamptz not null default now(),
						settled_at timestamptz,
						billed_at timestamptz,
						deleted_at timestamptz
					)
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					create index inference_video_job_created_idx on inference_video_job(created_at)
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					create index inference_video_job_active_owner_idx on inference_video_job(owner) where settled_at is null
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					create index inference_video_job_poll_idx on inference_video_job(last_polled_at) where settled_at is null
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					create index inference_video_job_cleanup_idx on inference_video_job(settled_at) where settled_at is not null
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_model add column price_per_video_second jsonb not null default '{}'::jsonb`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_model add column video_resolutions jsonb not null default '[]'::jsonb`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_model add column default_video_tier text not null default ''`,
				db.Params{},
			)
			db.Exec(
				tx,
				`alter table inference_usage_by_model add column video_seconds bigint not null default 0 check (video_seconds >= 0)`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					create unique index inference_default_text_to_video on inference_model ((default_for ? 'TextToVideo')) where default_for ? 'TextToVideo'
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					create unique index inference_default_image_to_video on inference_model ((default_for ? 'ImageToVideo')) where default_for ? 'ImageToVideo'
				`,
				db.Params{},
			)
		},
	}
}

func inferenceV28() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV28",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					create index inference_usage_by_model_owner_day_idx
					on inference_usage_by_model (owner, usage_day)
				`,
				db.Params{},
			)
		},
	}
}

func inferenceV29() db.MigrationScript {
	return db.MigrationScript{
		Id: "inferenceV29",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					create table k8s.inference_agent_leases (
						thread_id text primary key,
						job_id text not null,
						owner_user text not null,
						owner_project text not null default '',
						token_hash text not null,
						run_state text not null default 'idle',
						revision bigint not null default 0,
						pending_approval jsonb null,
						updated_at timestamptz not null default now()
					)
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					create index inference_agent_leases_owner_idx
					on k8s.inference_agent_leases (owner_user, owner_project)
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					create index inference_agent_leases_job_idx
					on k8s.inference_agent_leases (job_id)
				`,
				db.Params{},
			)
		},
	}
}
