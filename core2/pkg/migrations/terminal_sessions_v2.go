package migrations

import db "ucloud.dk/shared/pkg/database"

func terminalSessionsV2() db.MigrationScript {
	return db.MigrationScript{
		Id: "terminalSessionsV2",
		Execute: func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					alter table terminal.sessions
					add column if not exists state jsonb not null default '{"tabs": []}'::jsonb
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					update terminal.sessions s
					set state = jsonb_build_object(
						'activeTabId', coalesce(s.active_tab_id, ''),
						'tabs', coalesce(
							(
								select jsonb_agg(
									jsonb_build_object(
										'id', t.id,
										'title', t.title,
										'titlePinned', t.title_pinned,
										'position', t.position,
										'activePaneId', coalesce(t.active_pane_id, ''),
										'layout', t.layout,
										'panes', coalesce(
											(
												select jsonb_agg(
													jsonb_build_object(
														'id', p.id,
														'tabId', p.tab_id,
														'rank', p.rank,
														'title', p.title,
														'titlePinned', p.title_pinned,
														'backendHandle', p.backend_handle,
														'createdAt', (extract(epoch from p.created_at) * 1000)::bigint
													)
													order by p.created_at asc, p.id asc
												)
												from terminal.panes p
												where p.tab_id = t.id
											),
											'[]'::jsonb
										)
									)
									order by t.position asc, t.id asc
								)
								from terminal.tabs t
								where t.session_id = s.id
							),
							'[]'::jsonb
						)
					)
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					drop table if exists terminal.panes
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					drop table if exists terminal.tabs
				`,
				db.Params{},
			)
			db.Exec(
				tx,
				`
					alter table terminal.sessions
					drop column if exists active_tab_id
				`,
				db.Params{},
			)
		},
	}
}
