package accounting

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"

	lru "github.com/hashicorp/golang-lru/v2/expirable"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
	"ucloud.dk/core/pkg/coreutil"
	accapi "ucloud.dk/shared/pkg/accounting"
	db "ucloud.dk/shared/pkg/database"
	fndapi "ucloud.dk/shared/pkg/foundation"
	"ucloud.dk/shared/pkg/log"
	"ucloud.dk/shared/pkg/rpc"
	"ucloud.dk/shared/pkg/util"
)

func initAccounting() {
	accountingLoad()
	go accountingProcessTasks()

	accapi.RootAllocate.Handler(
		func(info rpc.RequestInfo, request fndapi.BulkRequest[accapi.RootAllocateRequest]) (fndapi.BulkResponse[fndapi.FindByStringId], *util.HttpError) {
			var result []fndapi.FindByStringId
			for _, reqItem := range request.Items {
				id, err := RootAllocate(info.Actor, reqItem)
				if err != nil {
					return fndapi.BulkResponse[fndapi.FindByStringId]{}, err
				} else {
					result = append(result, fndapi.FindByStringId{Id: id})
				}
			}
			return fndapi.BulkResponse[fndapi.FindByStringId]{Responses: result}, nil
		},
	)

	accapi.UpdateAllocation.Handler(func(info rpc.RequestInfo, request fndapi.BulkRequest[accapi.UpdateAllocationRequest]) (util.Empty, *util.HttpError) {
		return UpdateAllocation(info.Actor, request.Items)
	})

	accapi.ReportUsage.Handler(func(info rpc.RequestInfo, request fndapi.BulkRequest[accapi.ReportUsageRequest]) (fndapi.BulkResponse[bool], *util.HttpError) {
		var result []bool
		for _, reqItem := range request.Items {
			resp, err := ReportUsage(info.Actor, reqItem)
			if err != nil {
				return fndapi.BulkResponse[bool]{}, err
			} else {
				result = append(result, resp)
			}
		}
		return fndapi.BulkResponse[bool]{Responses: result}, nil
	})

	accapi.WalletsBrowse.Handler(func(info rpc.RequestInfo, request accapi.WalletsBrowseRequest) (fndapi.PageV2[accapi.WalletV2], *util.HttpError) {
		return WalletsBrowse(info.Actor, request), nil
	})
	accapi.AllocationRecipientsRetrieve.Handler(func(info rpc.RequestInfo, request accapi.AllocationRecipientsRequest) (accapi.AllocationRecipientsResponse, *util.HttpError) {
		if err := coreutil.FeatureIsEnabled(info.Actor, fndapi.FeatureAllocationsV2); err != nil {
			return accapi.AllocationRecipientsResponse{}, err
		}
		return accountingAllocationRecipients(info.Actor, request.Query)
	})

	accapi.WalletsBrowseInternal.Handler(
		func(info rpc.RequestInfo, request accapi.WalletsBrowseInternalRequest) (accapi.WalletsBrowseInternalResponse, *util.HttpError) {
			if !validateOwner(request.Owner) {
				return accapi.WalletsBrowseInternalResponse{}, util.HttpErr(http.StatusNotFound, "unknown owner")
			} else {
				wallets := internalRetrieveWallets(time.Now(), request.Owner.Reference(), walletFilter{
					RequireActive: false,
				})

				return accapi.WalletsBrowseInternalResponse{Wallets: wallets}, nil
			}
		},
	)

	accapi.CheckProviderUsable.Handler(
		func(
			info rpc.RequestInfo,
			request fndapi.BulkRequest[accapi.CheckProviderUsableRequest],
		) (fndapi.BulkResponse[accapi.CheckProviderUsableResponse], *util.HttpError) {
			now := time.Now()

			providerId, ok := strings.CutPrefix(info.Actor.Username, fndapi.ProviderSubjectPrefix)
			if !ok {
				return fndapi.BulkResponse[accapi.CheckProviderUsableResponse]{}, util.HttpErr(http.StatusForbidden, "forbidden")
			}

			var result []accapi.CheckProviderUsableResponse

			for _, reqItem := range request.Items {
				ok = reqItem.Category.Provider == providerId && validateOwner(reqItem.Owner)
				wallet := AccWalletId(0)
				maxUsable := int64(0)

				if ok {
					wallet, ok = internalWalletByReferenceAndCategory(now, reqItem.Owner.Reference(), reqItem.Category)
				}

				if ok {
					maxUsable, ok = internalMaxUsable(now, wallet)
				}

				if ok {
					result = append(result, accapi.CheckProviderUsableResponse{MaxUsable: maxUsable})
				} else {
					return fndapi.BulkResponse[accapi.CheckProviderUsableResponse]{}, util.HttpErr(http.StatusBadRequest, "invalid request")
				}
			}

			return fndapi.BulkResponse[accapi.CheckProviderUsableResponse]{Responses: result}, nil
		},
	)

	accapi.FindRelevantProviders.Handler(
		func(
			info rpc.RequestInfo,
			request fndapi.BulkRequest[accapi.FindRelevantProvidersRequest],
		) (fndapi.BulkResponse[accapi.FindRelevantProvidersResponse], *util.HttpError) {
			now := time.Now()

			var result []accapi.FindRelevantProvidersResponse

			for _, reqItem := range request.Items {
				var owners []accapi.WalletOwner

				if reqItem.UseProject {
					owner := accapi.WalletOwnerUser(reqItem.Username)
					if reqItem.Project.Present {
						owner = accapi.WalletOwnerProject(reqItem.Project.Value)
					}

					owners = append(owners, owner)
				} else {
					owners = append(owners, accapi.WalletOwnerUser(reqItem.Username))
					actor, ok := rpc.LookupActor(reqItem.Username)
					if ok {
						for project := range actor.Membership {
							owners = append(owners, accapi.WalletOwnerProject(string(project)))
						}
					}
				}

				providers := map[string]util.Empty{}

				for _, owner := range owners {
					if validateOwner(owner) {
						wallets := internalRetrieveWallets(now, owner.Reference(), walletFilter{
							ProductType:   reqItem.FilterProductType,
							RequireActive: true,
						})

						// TODO free to use

						for _, w := range wallets {
							providers[w.PaysFor.Provider] = util.Empty{}
						}

					} else {
						return fndapi.BulkResponse[accapi.FindRelevantProvidersResponse]{}, util.HttpErr(http.StatusBadRequest, "bad owner supplied")
					}
				}

				var providerArr []string
				for providerId := range providers {
					providerArr = append(providerArr, providerId)
				}

				result = append(result, accapi.FindRelevantProvidersResponse{Providers: providerArr})
			}

			return fndapi.BulkResponse[accapi.FindRelevantProvidersResponse]{Responses: result}, nil
		},
	)

	accapi.FindAllProviders.Handler(
		func(
			info rpc.RequestInfo,
			request fndapi.BulkRequest[accapi.FindAllProvidersRequest],
		) (fndapi.BulkResponse[accapi.FindAllProvidersResponse], *util.HttpError) {
			return findAllProviders(request), nil
		},
	)

	accapi.WalletsAdminDebug.Handler(func(info rpc.RequestInfo, request accapi.WalletDebugRequest) (accapi.WalletDebugResponse, *util.HttpError) {
		graph, _ := internalGetMermaidGraph(time.Now(), AccWalletId(request.WalletId))
		return accapi.WalletDebugResponse{
			MermaidGraph: graph,
			StateDump:    json.RawMessage("{}"),
		}, nil
	})
}

func findAllProviders(request fndapi.BulkRequest[accapi.FindAllProvidersRequest]) fndapi.BulkResponse[accapi.FindAllProvidersResponse] {
	result := make([]accapi.FindAllProvidersResponse, 0, len(request.Items))
	for _, reqItem := range request.Items {
		providers := map[string]util.Empty{}
		for _, cat := range ProductCategories() {
			if !cat.FreeToUse || reqItem.IncludeFreeToUse.GetOrDefault(false) {
				if !reqItem.FilterProductType.Present || reqItem.FilterProductType.Value == cat.ProductType {
					providers[cat.Provider] = util.Empty{}
				}
			}
		}

		var resp accapi.FindAllProvidersResponse
		for provider := range providers {
			resp.Providers = append(resp.Providers, provider)
		}
		slices.Sort(resp.Providers)
		result = append(result, resp)
	}
	return fndapi.BulkResponse[accapi.FindAllProvidersResponse]{Responses: result}
}

func RootAllocate(actor rpc.Actor, request accapi.RootAllocateRequest) (string, *util.HttpError) {
	if actor.Role&rpc.RolesEndUser == 0 {
		return "", util.HttpErr(http.StatusForbidden, "You are not allowed to create a root allocation!")
	}

	if !actor.Project.Present || actor.Project.Value == "" {
		return "", util.HttpErr(http.StatusForbidden, "Cannot perform a root allocation in a personal workspace!")
	}

	projectId, ok := actor.ProviderProjects[rpc.ProviderId(request.Category.Provider)]

	if !ok || projectId != actor.Project.Value {
		return "", util.HttpErr(http.StatusForbidden, "You are not allowed to create a root allocation!")
	}

	role := fndapi.ProjectRole(actor.Membership[projectId])
	if !role.Satisfies(fndapi.ProjectRoleAdmin) {
		return "", util.HttpErr(http.StatusForbidden, "You are not allowed to create a root allocation!")
	}

	category, err := ProductCategoryRetrieve(actor, request.Category.Name, request.Category.Provider)

	if err != nil {
		return "", util.HttpErr(http.StatusForbidden, "This category does not exist")
	}

	now := time.Now()

	bucket := internalBucketOrInit(category)
	recipientOwner := internalOwnerByReference(string(actor.Project.Value))
	recipient := internalWalletByOwner(bucket, now, recipientOwner.Id)

	id, err := internalAllocateNoCommit(
		now,
		bucket,
		request.Start.Time(),
		request.End.Time(),
		request.Quota,
		recipient,
		internalGraphRoot,
		util.OptNone[accGrantId](),
	)

	internalCommitAllocation(bucket, now, id)

	return fmt.Sprint(id), err
}

func UpdateAllocation(actor rpc.Actor, requests []accapi.UpdateAllocationRequest) (util.Empty, *util.HttpError) {
	now := time.Now()
	for _, request := range requests {
		if !actor.Membership[actor.Project.Value].Satisfies(rpc.ProjectRoleAdmin) {
			return util.Empty{}, util.HttpErr(http.StatusForbidden, "You need admin privileges in your project to perform this action")
		}

		if request.Retire && (request.NewQuota.Present || request.NewStart.Present || request.NewEnd.Present) {
			return util.Empty{}, util.HttpErr(http.StatusBadRequest, "Retirement cannot be combined with other allocation changes")
		}

		bucket, _, ok := internalWalletByAllocationId(accAllocId(request.AllocationId))
		// If wallet cannot be found just skip
		if !ok {
			continue
		}

		reference := actor.Username
		if actor.Project.Present && actor.Project.Value != "" {
			reference = string(actor.Project.Value)
		}
		iOwner := internalOwnerByReference(reference)

		grantedIn, comment, err := internalUpdateAllocation(
			iOwner,
			now,
			bucket,
			accAllocId(request.AllocationId),
			request.NewQuota,
			request.NewStart,
			request.NewEnd,
			request.Reason,
			request.Retire,
		)

		// If update failed will break the update
		if err != nil {
			return util.Empty{}, err
		}

		if grantedIn != accGrantId(0) {
			_, commentErr := GrantsPostComment(
				actor,
				accapi.GrantsPostCommentRequest{
					ApplicationId: fmt.Sprint(grantedIn),
					Comment:       comment,
				},
			)
			if commentErr != nil {
				// Should not fail the update that we cannot post a comment
				log.Warn("Error posting comment: %s", err)
			}
		}
	}
	return util.Empty{}, nil
}

func ReportUsage(actor rpc.Actor, request accapi.ReportUsageRequest) (bool, *util.HttpError) {
	if !actor.IsSystem() {
		providerId, ok := strings.CutPrefix(actor.Username, fndapi.ProviderSubjectPrefix)
		if !ok {
			return false, util.HttpErr(http.StatusForbidden, "You cannot report usage")
		}

		if providerId != request.CategoryIdV2.Provider {
			return false, util.HttpErr(http.StatusForbidden, "You cannot report usage for this product")
		}
	}

	_, err := ProductCategoryRetrieve(actor, request.CategoryIdV2.Name, request.CategoryIdV2.Provider)

	if err != nil {
		return false, util.HttpErr(http.StatusForbidden, "This category does not exist")
	}

	if !validateOwner(request.Owner) {
		return false, util.HttpErr(http.StatusForbidden, "This user/project does not exist")
	}

	if !request.IsDeltaCharge && request.Usage < 0 {
		return false, util.HttpErr(http.StatusForbidden, "Absolute usage cannot be negative")
	}

	category, err := ProductCategoryRetrieve(actor, request.CategoryIdV2.Name, request.CategoryIdV2.Provider)
	if err == nil {
		if category.FreeToUse {
			return true, nil
		}

		internalBucketOrInit(category)
		success, err := internalReportUsage(time.Now(), request)
		return success, err
	} else {
		return false, err
	}
}

var validatedOwners = lru.NewLRU[string, util.Empty](1024*4, nil, 10*time.Minute)

func validateOwner(owner accapi.WalletOwner) bool {
	_, valid := validatedOwners.Get(owner.Reference())
	if valid {
		return true
	}

	result := false
	switch owner.Type {
	case accapi.WalletOwnerTypeUser:
		_, ok := rpc.LookupActor(owner.Username)
		result = ok

	case accapi.WalletOwnerTypeProject:
		_, err := fndapi.ProjectRetrieveMetadata.Invoke(fndapi.FindByStringId{
			Id: owner.ProjectId,
		})
		result = err == nil
	}

	if result {
		validatedOwners.Add(owner.Reference(), util.Empty{})
	}

	return result
}

func WalletV2ByAllocationID(actor rpc.Actor, allocationId int) (AccWalletId, accapi.WalletV2, bool) {
	if actor.Username == rpc.ActorSystem.Username {
		walletId, wallet, found := internalRetrieveWalletByAllocationId(time.Now(), allocationId)
		if found {
			return walletId, wallet, true
		}
	}
	return AccWalletId(-1), accapi.WalletV2{}, false
}

func accountingAllocationRecipients(actor rpc.Actor, query string) (accapi.AllocationRecipientsResponse, *util.HttpError) {
	admin := actor.Role == rpc.RoleAdmin
	if !admin && (!actor.Project.Present || !actor.Membership[actor.Project.Value].Satisfies(rpc.ProjectRoleAdmin)) {
		return accapi.AllocationRecipientsResponse{}, util.HttpErr(http.StatusForbidden, "You need admin privileges in your project to list allocation recipients")
	}
	query = strings.TrimSpace(query)
	if len(query) > 256 {
		return accapi.AllocationRecipientsResponse{}, util.HttpErr(http.StatusBadRequest, "Recipient search is too long")
	}
	chars := []string{}
	for _, char := range strings.ToLower(query) {
		if unicode.IsLetter(char) || unicode.IsNumber(char) {
			chars = append(chars, string(char))
		}
	}
	needle := strings.Join(chars, "")
	fuzzy := ""
	if len(chars) >= 4 {
		fuzzy = strings.Join(chars, ".{0,2}")
	}
	const limit = 50
	result := db.NewTx(func(tx *db.Transaction) accapi.AllocationRecipientsResponse {
		canSearchCatalog := admin
		if !canSearchCatalog {
			_, canSearchCatalog = db.Get[fndapi.FindByStringId](
				tx,
				`select project_id as id from "grant".is_enabled where project_id = :parent`,
				db.Params{
					"parent": actor.Project.Value,
				},
			)
		}
		rows := db.Select[accapi.AllocationRecipient](
			tx,
			`
				with funded as (
					select distinct recipient.project_id
					from
						accounting.wallet_owner owner
						join accounting.wallets_v2 parent_wallet on parent_wallet.wallet_owner = owner.id
						join accounting.allocation_groups g on g.parent_wallet = parent_wallet.id
						join accounting.wallets_v2 child_wallet on child_wallet.id = g.associated_wallet
						join accounting.wallet_owner recipient on recipient.id = child_wallet.wallet_owner
					where
						owner.project_id = :parent
						and recipient.project_id is not null
						and exists (
							select 1 from accounting.wallet_allocations_v2 a where a.associated_allocation_group = g.id
						)
				), candidates as (
					select
						p.id, 'project' as type, p.title,
						(p.parent = :parent or f.project_id is not null) is true as is_local,
						p.title as search_title
					from
						project.projects p
						left join funded f on f.project_id = p.id
					where
						p.id <> :parent
						and not p.archived
						and p.provider_project_for is null
						and (:catalog or p.parent = :parent or f.project_id is not null)
					union all
					select
						u.id, 'user', coalesce(nullif(trim(concat_ws(' ', u.first_names, u.last_name)), ''), u.id),
						false, concat_ws(' ', u.first_names, u.last_name)
					from auth.principals u
					where :catalog and u.dtype = 'PERSON'
				), normalized as (
					select
						c.*,
						regexp_replace(lower(c.id), E'\\W|_', '', 'g') as search_id,
						regexp_replace(lower(c.search_title), E'\\W|_', '', 'g') as search_name
					from candidates c
				), ranked as (
					select
						n.*,
						case
							when :empty_search then 0
							when search_id = :needle or search_name = :needle then 0
							when starts_with(search_id, :needle) or starts_with(search_name, :needle) then 1
							when strpos(search_id, :needle) > 0 or strpos(search_name, :needle) > 0 then 2
							when :fuzzy <> '' and (search_id ~ :fuzzy or search_name ~ :fuzzy) then 3
						end as rank
					from normalized n
					where :empty_search or :needle <> ''
				), results as (
					select *
					from ranked
					where rank is not null
					order by rank, is_local desc, lower(title), id, type
					limit :limit
				)
				select
					r.id, r.type, r.title,
					case when r.type = 'user' then r.id else coalesce(pi.username, '') end as pi_username
				from
					results r
					left join lateral (
						select min(m.username) as username
						from project.project_members m
						where r.type = 'project' and m.project_id = r.id and m.role = 'PI'
					) pi on true
				order by r.rank, r.is_local desc, lower(r.title), r.id, r.type
			`,
			db.Params{
				"parent":       actor.Project.Value,
				"catalog":      canSearchCatalog && len(chars) >= 2,
				"empty_search": query == "",
				"needle":       needle,
				"fuzzy":        fuzzy,
				"limit":        limit + 1,
			},
		)
		return accapi.AllocationRecipientsResponse{
			Items:            util.NonNilSlice(rows[:min(len(rows), limit)]),
			CanSearchCatalog: canSearchCatalog,
			HasMore:          len(rows) > limit,
		}
	})
	return result, nil
}

func WalletsBrowse(actor rpc.Actor, request accapi.WalletsBrowseRequest) fndapi.PageV2[accapi.WalletV2] {
	reference := actor.Username
	if actor.Project.Present {
		reference = string(actor.Project.Value)
	}
	allWallets := internalRetrieveWallets(time.Now(), reference, walletFilter{
		RequireActive:                  false,
		IncludeChildren:                request.IncludeChildren,
		FilterChildrenByIdleTimeInDays: request.FilterChildrenByIdleTimeInDays,
	})

	result := fndapi.PageV2[accapi.WalletV2]{}

	for _, item := range allWallets {
		if request.FilterType.Present {
			if item.PaysFor.ProductType != request.FilterType.Value {
				continue
			}
		}

		if !request.IncludeChildren {
			item.Children = nil
		}

		result.Items = append(result.Items, item)
	}

	result.ItemsPerPage = len(result.Items)
	result.Items = util.NonNilSlice(result.Items)
	return result
}

func AccountingGraphRetrieval(walletId AccWalletId) (string, bool) {
	return internalGetMermaidGraph(time.Now(), walletId)
}

func RetrieveAncestors(now time.Time, category accapi.ProductCategoryIdV2, owner accapi.WalletOwner) []accapi.WalletV2 {
	return internalRetrieveAncestors(now, category, owner)
}

type accountingLoadTimes struct {
	WalletOwners     time.Duration
	ScopedUsage      time.Duration
	Wallets          time.Duration
	AllocationGroups time.Duration
	Allocations      time.Duration
}

type accountingAllocationRow struct {
	Id                  int
	WalletId            int
	ParentWallet        int
	GrantedIn           int
	AllocationPackage   bool
	AllocGroup          int
	Quota               int64
	AllocationStartTime time.Time
	AllocationEndTime   time.Time
	Retired             bool
	RetiredUsage        int64
	RetiredQuota        int64
}

func accountingSelectAllocations(tx *db.Transaction) []accountingAllocationRow {
	return db.Select[accountingAllocationRow](
		tx,
		`
			select
				alloc.id,
				ag.associated_wallet as wallet_id,
				coalesce(ag.parent_wallet, 0) as parent_wallet,
				coalesce(alloc.granted_in, 0) as granted_in,
				alloc.allocation_package,
				alloc.associated_allocation_group as alloc_group,
				alloc.quota,
				alloc.allocation_start_time,
				alloc.allocation_end_time,
				alloc.retired,
				alloc.retired_usage,
				alloc.retired_quota
			from
				accounting.wallet_allocations_v2 alloc
				join accounting.allocation_groups ag on alloc.associated_allocation_group = ag.id
			order by alloc.id
		`,
		db.Params{},
	)
}

func accountingLoad() {
	loadTimes := db.NewTx(func(tx *db.Transaction) accountingLoadTimes {
		return accountingLoadFromTx(tx, time.Now(), nil)
	})

	log.Info(
		"Accounting system is ready."+
			"\n\tLoad times:"+
			"\n\t\tWallet owners: %v"+
			"\n\t\tScoped usage: %v"+
			"\n\t\tWallets: %v"+
			"\n\t\tAllocation groups: %v"+
			"\n\t\tAllocations: %v",
		loadTimes.WalletOwners, loadTimes.ScopedUsage, loadTimes.Wallets, loadTimes.AllocationGroups,
		loadTimes.Allocations,
	)
}

func accountingLoadFromTx(tx *db.Transaction, now time.Time, onLoadError func(string)) accountingLoadTimes {
	return accountingLoadWithAllocationsFromTx(tx, now, onLoadError, accountingSelectAllocations)
}

func accountingLoadWithAllocationsFromTx(
	tx *db.Transaction,
	now time.Time,
	onLoadError func(string),
	loadAllocations func(*db.Transaction) []accountingAllocationRow,
) accountingLoadTimes {
	var loadTimes accountingLoadTimes
	{
		timer := util.NewTimer()
		accGlobals.OwnersByReference = map[string]*internalOwner{}
		accGlobals.OwnersById = map[accOwnerId]*internalOwner{}
		accGlobals.BucketsByCategory = map[accapi.ProductCategoryIdV2]*internalBucket{}

		// Wallet owners
		// -------------------------------------------------------------------------------------------------------------
		timer.Mark()
		walletOwners := db.Select[struct {
			Id        int
			Username  sql.NullString
			ProjectId sql.NullString
		}](
			tx,
			`
				select id, username, project_id
				from accounting.wallet_owner wo
		    `,
			db.Params{},
		)

		for _, row := range walletOwners {
			owner := &internalOwner{
				Id:    accOwnerId(row.Id),
				Dirty: false,
			}

			if row.Username.Valid {
				owner.Reference = row.Username.String
			} else if row.ProjectId.Valid {
				owner.Reference = row.ProjectId.String
			}

			accGlobals.OwnersByReference[owner.Reference] = owner
			accGlobals.OwnersById[owner.Id] = owner

			if int64(owner.Id) > accGlobals.OwnerIdAcc.Load() {
				accGlobals.OwnerIdAcc.Store(int64(owner.Id))
			}
		}

		loadTimes.WalletOwners = timer.Mark()

		// Wallets
		// -------------------------------------------------------------------------------------------------------------
		walletRows := db.Select[struct {
			Id                      int
			WalletOwner             int
			CatName                 string
			CatProvider             string
			LocalUsage              int64
			LocalRetiredUsage       int64
			WasLocked               bool
			LastSignificantUpdateAt time.Time
		}](
			tx,
			`
				select
					w.id, w.wallet_owner, 
					pc.category as cat_name, pc.provider as cat_provider,
					w.local_usage, w.local_retired_usage, w.was_locked, w.last_significant_update_at
				from
					accounting.wallets_v2 w
					join accounting.product_categories pc on w.product_category = pc.id
				order by w.id
		    `,
			db.Params{},
		)

		for _, row := range walletRows {
			if int64(row.Id) > accGlobals.WalletIdAcc.Load() {
				accGlobals.WalletIdAcc.Store(int64(row.Id))
			}
			category, err := ProductCategoryRetrieve(rpc.ActorSystem, row.CatName, row.CatProvider)
			if err != nil {
				if onLoadError != nil {
					onLoadError(fmt.Sprintf("could not load wallet %d in category %s/%s", row.Id, row.CatProvider, row.CatName))
				} else {
					log.Warn("Could not load wallet with id=%v in category %v/%v", row.Id, row.CatName, row.CatProvider)
				}
				continue
			}

			b := internalBucketOrInit(category)

			wallet := &internalWallet{
				Id:                    AccWalletId(row.Id),
				OwnedBy:               accOwnerId(row.WalletOwner),
				LocalUsage:            row.LocalUsage,
				LocalRetiredUsage:     row.LocalRetiredUsage,
				ScopedUsage:           make(map[string]*scopedUsage),
				AllocationsByParent:   make(map[AccWalletId]*internalGroup),
				ChildrenUsage:         make(map[AccWalletId]int64),
				Dirty:                 false,
				WasLocked:             row.WasLocked,
				LastSignificantUpdate: row.LastSignificantUpdateAt,
			}

			if existing := b.WalletsByOwner[wallet.OwnedBy]; existing != nil {
				message := fmt.Sprintf(
					"duplicate accounting wallets %d and %d for owner %d in %s/%s",
					existing.Id,
					wallet.Id,
					wallet.OwnedBy,
					b.Category.Provider,
					b.Category.Name,
				)
				if onLoadError == nil {
					panic(message)
				}
				onLoadError(message)
				continue
			}
			b.WalletsById[wallet.Id] = wallet
			b.WalletsByOwner[wallet.OwnedBy] = wallet

			if wallet.LastSignificantUpdate.After(b.SignificantUpdateAt) {
				b.SignificantUpdateAt = wallet.LastSignificantUpdate
			}

		}

		loadTimes.Wallets = timer.Mark()

		// Scoped usage
		// -------------------------------------------------------------------------------------------------------------
		usageRows := db.Select[struct {
			WalletId      int
			Key           string
			Usage         int64
			LastUpdatedAt time.Time
		}](
			tx,
			`
				select wallet_id, key, usage, last_updated_at
				from accounting.scoped_usage
				order by wallet_id, key
		    `,
			db.Params{},
		)

		for _, row := range usageRows {
			_, wallet, ok := internalWalletById(AccWalletId(row.WalletId))
			if !ok {
				message := fmt.Sprintf("accounting scoped usage %q references unavailable wallet %d", row.Key, row.WalletId)
				if onLoadError != nil {
					onLoadError(message)
				} else {
					log.Warn("%s", message)
				}
				continue
			}
			wallet.ScopedUsage[row.Key] = &scopedUsage{
				Key:           row.Key,
				Usage:         row.Usage,
				LastUpdatedAt: row.LastUpdatedAt,
			}
		}

		loadTimes.ScopedUsage = timer.Mark()

		// Allocation groups
		// -------------------------------------------------------------------------------------------------------------
		allocationGroups := db.Select[struct {
			Id               int
			ParentWallet     int
			AssociatedWallet int
			TreeUsage        int64
		}](
			tx,
			`
				select ag.id, coalesce(ag.parent_wallet, 0) as parent_wallet, ag.associated_wallet, ag.tree_usage
				from accounting.allocation_groups ag
				order by ag.id
		    `,
			db.Params{},
		)

		for _, row := range allocationGroups {
			group := &internalGroup{
				Id:               accGroupId(row.Id),
				AssociatedWallet: AccWalletId(row.AssociatedWallet),
				ParentWallet:     AccWalletId(row.ParentWallet),
				TreeUsage:        row.TreeUsage,
				Allocations:      make(map[accAllocId]util.Empty),
				Dirty:            false,
			}

			_, associatedWallet, ok := internalWalletById(group.AssociatedWallet)
			_, parentWallet, hasParent := internalWalletById(group.ParentWallet)
			if ok {
				if existing := associatedWallet.AllocationsByParent[group.ParentWallet]; existing != nil {
					message := fmt.Sprintf(
						"duplicate accounting allocation groups %d and %d for wallet %d and parent %d",
						existing.Id,
						group.Id,
						group.AssociatedWallet,
						group.ParentWallet,
					)
					if onLoadError == nil {
						panic(message)
					}
					onLoadError(message)
					continue
				}
				associatedWallet.AllocationsByParent[group.ParentWallet] = group
				if hasParent {
					parentWallet.ChildrenUsage[group.AssociatedWallet] = group.TreeUsage
				}
			} else if onLoadError != nil {
				onLoadError(fmt.Sprintf("accounting allocation group %d references unavailable wallet %d", group.Id, group.AssociatedWallet))
			}

			if int64(row.Id) > accGlobals.GroupIdAcc.Load() {
				accGlobals.GroupIdAcc.Store(int64(row.Id))
			}
		}

		loadTimes.AllocationGroups = timer.Mark()

		// Allocations
		// -------------------------------------------------------------------------------------------------------------
		allocations := loadAllocations(tx)

		for _, row := range allocations {
			b, wallet, ok := internalWalletById(AccWalletId(row.WalletId))

			if ok {
				ag, ok := wallet.AllocationsByParent[AccWalletId(row.ParentWallet)]
				if !ok || ag.Id != accGroupId(row.AllocGroup) {
					message := fmt.Sprintf("inconsistent DB or load alloc = %v", row.Id)
					if onLoadError == nil {
						panic(message)
					}
					onLoadError(message)
					continue
				}

				ag.Allocations[accAllocId(row.Id)] = util.Empty{}

				alloc := &internalAllocation{
					Id:                accAllocId(row.Id),
					BelongsTo:         wallet.Id,
					Parent:            AccWalletId(row.ParentWallet),
					Group:             accGroupId(row.AllocGroup),
					Quota:             row.Quota,
					Start:             row.AllocationStartTime,
					End:               row.AllocationEndTime,
					Retired:           row.Retired,
					RetiredUsage:      row.RetiredUsage,
					RetiredQuota:      row.RetiredQuota,
					AllocationPackage: row.AllocationPackage,
					Active:            !now.Before(row.AllocationStartTime), // TODO we don't know if it was activated
					Dirty:             false,
					Committed:         true,
				}

				if row.GrantedIn != 0 {
					alloc.GrantedIn.Set(accGrantId(row.GrantedIn))
				}

				b.AllocationsById[accAllocId(row.Id)] = alloc
			} else if onLoadError != nil {
				onLoadError(fmt.Sprintf("accounting allocation %d references unavailable wallet %d", row.Id, row.WalletId))
			}

			if int64(row.Id) > accGlobals.AllocIdAcc.Load() {
				accGlobals.AllocIdAcc.Store(int64(row.Id))
			}
		}

		loadTimes.Allocations = timer.Mark()
	}
	return loadTimes
}

var accountingScansDisabled = atomic.Bool{}

var accountingProcessMutex = sync.Mutex{}
var accountingProcessTasksWake = make(chan util.Empty, 1)
var accountingScheduledSampleRunning atomic.Bool
var accountingScanUsageReportCanResumeAt = time.Now().Add(10 * time.Minute)
var usageReportSamplingHours = []int{0, 4, 8, 12, 16, 20}

func accountingProcessTasksNow(now time.Time, filter func(b *internalBucket) bool) {
	accountingProcessMutex.Lock()
	defer accountingProcessMutex.Unlock()
	inProgress := accountingPhaseStarted.WithLabelValues("scan")
	inProgress.SetToCurrentTime()
	defer inProgress.Set(0)

	timer := util.NewTimer()
	buckets := accountingBuckets()
	if filter != nil {
		buckets = slices.DeleteFunc(buckets, func(b *internalBucket) bool { return !filter(b) })
	}
	accountingPersistChanges(now, buckets, nil)
	accountingPersistGrants(now, filter)

	accountingScansDuration.Observe(timer.Mark().Seconds())
	accountingScheduleUsageSample(filter == nil)
}

func accountingBuckets() []*internalBucket {
	accGlobals.Mu.RLock()
	buckets := make([]*internalBucket, 0, len(accGlobals.BucketsByCategory))
	for _, b := range accGlobals.BucketsByCategory {
		buckets = append(buckets, b)
	}
	accGlobals.Mu.RUnlock()
	accountingSortBuckets(buckets)
	return buckets
}

func accountingSortBuckets(buckets []*internalBucket) {
	slices.SortFunc(buckets, func(a, b *internalBucket) int {
		if result := strings.Compare(a.Category.Provider, b.Category.Provider); result != 0 {
			return result
		}
		return strings.Compare(a.Category.Name, b.Category.Name)
	})
}

func accountingLockBucket(b *internalBucket, operation string) time.Time {
	started := time.Now()
	b.Mu.Lock()
	acquired := time.Now()
	accountingPhaseDuration.WithLabelValues(operation, "bucket_lock_wait").Observe(acquired.Sub(started).Seconds())
	return acquired
}

func accountingPersistGrants(now time.Time, filter func(b *internalBucket) bool) {
	accGlobals.Mu.Lock()

	var handlers, remaining []internalOnPersistHandler
	bucketSet := map[*internalBucket]util.Empty{}
	for _, handler := range accGlobals.OnPersistHandlers {
		include := true
		for b := range handler.Allocations {
			if filter != nil && !filter(b) {
				include = false
				break
			}
		}
		if !include {
			remaining = append(remaining, handler)
			continue
		}
		handlers = append(handlers, handler)
		for b := range handler.Allocations {
			bucketSet[b] = util.Empty{}
		}
	}
	if len(handlers) == 0 {
		accGlobals.Mu.Unlock()
		return
	}
	acquired := time.Now()

	buckets := make([]*internalBucket, 0, len(bucketSet))
	for b := range bucketSet {
		buckets = append(buckets, b)
	}
	accountingSortBuckets(buckets)
	for _, b := range buckets {
		b.Mu.Lock()
	}
	accountingPersistChanges(now, buckets, handlers)
	accGlobals.OnPersistHandlers = remaining
	for _, b := range buckets {
		b.Mu.Unlock()
	}
	accGlobals.Mu.Unlock()
	accountingPhaseDuration.WithLabelValues("grant", "global_lock_hold").Observe(time.Since(acquired).Seconds())
}

func accountingPersistChanges(now time.Time, buckets []*internalBucket, handlers []internalOnPersistHandler) {
	commitGrants := len(handlers) > 0
	operation := "scan"
	if commitGrants {
		operation = "grant"
	}
	captureStarted := time.Now()

	grantAllocations := map[*internalBucket][]accAllocId{}
	for _, handler := range handlers {
		for b, ids := range handler.Allocations {
			grantAllocations[b] = append(grantAllocations[b], ids...)
		}
	}

	ownerRequest := struct {
		Id        []int64
		Username  []string
		ProjectId []string
	}{}

	walletRequest := struct {
		Id                      []int64
		WalletOwner             []int64
		CategoryName            []string
		CategoryProvider        []string
		LocalUsage              []int64
		WasLocked               []bool
		LastSignificantUpdateAt []int64
	}{}

	usageRequests := struct {
		WalletId      []int64
		Key           []string
		Usage         []int64
		LastUpdatedAt []int64
	}{}

	allocationRequests := struct {
		Id                []int64
		AllocationGroup   []int64
		GrantedIn         []int64 // 0 -> null
		AllocationPackage []bool
		Quota             []int64
		Start             []int64
		End               []int64
		Retired           []bool
		RetiredUsage      []int64
		RetiredQuota      []int64
	}{}

	groupRequests := struct {
		Id        []int64
		Parent    []int64 // 0 -> null
		Wallet    []int64
		TreeUsage []int64
	}{}

	for _, b := range buckets {
		var acquired time.Time
		if !commitGrants {
			acquired = accountingLockBucket(b, "scan")
		}
		started := time.Now()
		if !commitGrants {
			lInternalScanAllocations(b, now)
			lCheckAccountingOperation("complete scan", b, now, nil, nil)
		} else {
			var committedAllocations []*internalAllocation
			for _, id := range grantAllocations[b] {
				allocation := b.AllocationsById[id]
				allocation.Committed = true
				allocation.Dirty = true
				wallet := b.WalletsById[allocation.BelongsTo]
				wallet.AllocationsByParent[allocation.Parent].Dirty = true
				committedAllocations = append(committedAllocations, allocation)
			}
			lInternalTransitionAllocationSet(b, now, false, committedAllocations)
		}
		accountingPhaseDuration.WithLabelValues(operation, "lifecycle").Observe(time.Since(started).Seconds())
		for _, wallet := range b.WalletsById {
			if wallet.Dirty {
				walletRequest.Id = append(walletRequest.Id, int64(wallet.Id))
				walletRequest.WalletOwner = append(walletRequest.WalletOwner, int64(wallet.OwnedBy))
				walletRequest.CategoryName = append(walletRequest.CategoryName, b.Category.Name)
				walletRequest.CategoryProvider = append(walletRequest.CategoryProvider, b.Category.Provider)
				walletRequest.LocalUsage = append(walletRequest.LocalUsage, wallet.LocalUsage)
				walletRequest.WasLocked = append(walletRequest.WasLocked, wallet.WasLocked)
				walletRequest.LastSignificantUpdateAt = append(walletRequest.LastSignificantUpdateAt, wallet.LastSignificantUpdate.UnixMilli())
				wallet.Dirty = false
			}
			for _, scope := range wallet.ScopedUsage {
				if scope.Dirty {
					usageRequests.WalletId = append(usageRequests.WalletId, int64(wallet.Id))
					usageRequests.Key = append(usageRequests.Key, scope.Key)
					usageRequests.Usage = append(usageRequests.Usage, scope.Usage)
					usageRequests.LastUpdatedAt = append(usageRequests.LastUpdatedAt, scope.LastUpdatedAt.UnixMilli())
					scope.Dirty = false
				}
			}
			for _, ag := range wallet.AllocationsByParent {
				if ag.Dirty && lInternalGroupHasCommittedAllocation(b, ag) {
					groupRequests.Id = append(groupRequests.Id, int64(ag.Id))
					groupRequests.Parent = append(groupRequests.Parent, int64(ag.ParentWallet))
					groupRequests.Wallet = append(groupRequests.Wallet, int64(ag.AssociatedWallet))
					groupRequests.TreeUsage = append(groupRequests.TreeUsage, ag.TreeUsage)
					ag.Dirty = false
				}
			}
		}
		for _, alloc := range b.AllocationsById {
			if alloc.Dirty && alloc.Committed {
				allocationRequests.Id = append(allocationRequests.Id, int64(alloc.Id))
				allocationRequests.AllocationGroup = append(allocationRequests.AllocationGroup, int64(alloc.Group))
				allocationRequests.GrantedIn = append(allocationRequests.GrantedIn, int64(alloc.GrantedIn.GetOrDefault(0)))
				allocationRequests.AllocationPackage = append(allocationRequests.AllocationPackage, alloc.AllocationPackage)
				allocationRequests.Quota = append(allocationRequests.Quota, alloc.Quota)
				allocationRequests.Start = append(allocationRequests.Start, alloc.Start.UnixMilli())
				allocationRequests.End = append(allocationRequests.End, alloc.End.UnixMilli())
				allocationRequests.Retired = append(allocationRequests.Retired, alloc.Retired)
				allocationRequests.RetiredUsage = append(allocationRequests.RetiredUsage, alloc.RetiredUsage)
				allocationRequests.RetiredQuota = append(allocationRequests.RetiredQuota, alloc.RetiredQuota)
				alloc.Dirty = false
			}
		}
		lCheckAccountingOperation("capture accounting state", b, now, nil, nil)
		if !commitGrants {
			b.Mu.Unlock()
			accountingPhaseDuration.WithLabelValues("scan", "bucket_lock_hold").Observe(time.Since(acquired).Seconds())
		}
	}

	if !commitGrants {
		accGlobals.Mu.Lock()
	}
	for _, owner := range accGlobals.OwnersById {
		if owner.Dirty {
			ownerRequest.Id = append(ownerRequest.Id, int64(owner.Id))
			wo := owner.WalletOwner()
			if wo.Type == accapi.WalletOwnerTypeUser {
				ownerRequest.Username = append(ownerRequest.Username, wo.Username)
				ownerRequest.ProjectId = append(ownerRequest.ProjectId, "")
			} else {
				ownerRequest.ProjectId = append(ownerRequest.ProjectId, wo.ProjectId)
				ownerRequest.Username = append(ownerRequest.Username, "")
			}
			owner.Dirty = false
		}
	}

	if !commitGrants {
		accGlobals.Mu.Unlock()
	}
	accountingPhaseDuration.WithLabelValues(operation, "capture").Observe(time.Since(captureStarted).Seconds())

	accountingWalletsUpdated.Add(float64(len(walletRequest.Id)))
	accountingAllocationsUpdated.Add(float64(len(allocationRequests.Id)))

	if len(ownerRequest.Id)+len(walletRequest.Id)+len(groupRequests.Id)+len(allocationRequests.Id)+len(usageRequests.Key)+len(handlers) == 0 {
		return
	}
	writeStarted := time.Now()
	db.NewTx0(func(tx *db.Transaction) {
		if len(ownerRequest.Id) > 0 {
			db.Exec(
				tx,
				`
							with data as (
								select
									unnest(cast(:id as int8[])) as id,
									unnest(cast(:project as text[])) as project,
									unnest(cast(:username as text[])) as username
							)
							insert into accounting.wallet_owner(id, username, project_id) 
							select
								d.id,
								case
									when d.username = '' then null
									else d.username
								end,
								case
									when d.project = '' then null
									else d.project
								end
							from
								data d
							on conflict do nothing
						`,
				db.Params{
					"id":       ownerRequest.Id,
					"project":  ownerRequest.ProjectId,
					"username": ownerRequest.Username,
				},
			)
		}

		if len(walletRequest.Id) > 0 {
			db.Exec(
				tx,
				`
							with data as (
								select
									unnest(cast(:id as int8[])) as id,
									unnest(cast(:wallet_owner as int8[])) as wallet_owner,
									unnest(cast(:category_name as text[])) as category_name,
									unnest(cast(:category_provider as text[])) as category_provider,
									unnest(cast(:local_usage as int8[])) as local_usage,
									unnest(cast(:was_locked as bool[])) as was_locked,
									unnest(cast(:last_significant_update_at as int8[])) as last_significant_update_at
							)
							insert into accounting.wallets_v2
								(id, wallet_owner, product_category, local_usage, local_retired_usage, excess_usage, 
								total_allocated, total_retired_allocated, was_locked, last_significant_update_at) 
							select
								d.id,
								d.wallet_owner,
								pc.id,
								d.local_usage,
								0,
								0,
								0,
								0,
								d.was_locked,
								to_timestamp(d.last_significant_update_at / 1000.0)
							from
								data d
								join accounting.product_categories pc on 
									pc.category = d.category_name
									and pc.provider = d.category_provider
							on conflict (id) do update set
								local_usage = excluded.local_usage,
								was_locked = excluded.was_locked,
								last_significant_update_at = excluded.last_significant_update_at
							where
								wallets_v2.wallet_owner = excluded.wallet_owner
								and wallets_v2.product_category = excluded.product_category
						`,
				db.Params{
					"id":                         walletRequest.Id,
					"wallet_owner":               walletRequest.WalletOwner,
					"category_name":              walletRequest.CategoryName,
					"category_provider":          walletRequest.CategoryProvider,
					"local_usage":                walletRequest.LocalUsage,
					"was_locked":                 walletRequest.WasLocked,
					"last_significant_update_at": walletRequest.LastSignificantUpdateAt,
				},
			)
		}

		if len(groupRequests.Id) > 0 {
			db.Exec(
				tx,
				`
							with data as (
								select
									unnest(cast(:id as int8[])) as id,
									unnest(cast(:parent as int8[])) as parent,
									unnest(cast(:wallet as int8[])) as wallet,
									unnest(cast(:tree_usage as int8[])) as tree_usage
							)
							insert into accounting.allocation_groups(id, parent_wallet, associated_wallet, tree_usage, 
								retired_tree_usage) 
							select
								d.id,
								case
									when d.parent = 0 then null
									else d.parent
								end,
								d.wallet,
								d.tree_usage,
								0
							from
								data d
							on conflict (id) do update set
								tree_usage = excluded.tree_usage
							where
								allocation_groups.associated_wallet = excluded.associated_wallet
								and allocation_groups.parent_wallet is not distinct from excluded.parent_wallet
						`,
				db.Params{
					"id":         groupRequests.Id,
					"parent":     groupRequests.Parent,
					"wallet":     groupRequests.Wallet,
					"tree_usage": groupRequests.TreeUsage,
				},
			)
		}

		if len(allocationRequests.Id) > 0 {
			log.Info("Synchronizing %v allocations", len(allocationRequests.Id))
			db.Exec(
				tx,
				`
							with data as (
								select
									unnest(cast(:id as int8[])) as id,
									unnest(cast(:allocation_group as int8[])) as allocation_group,
									unnest(cast(:granted_in as int8[])) as granted_in,
									unnest(cast(:allocation_package as bool[])) as allocation_package,
									unnest(cast(:quota as int8[])) as quota,
									unnest(cast(:start as int8[])) as start_time,
									unnest(cast(:end as int8[])) as end_time,
									unnest(cast(:retired as bool[])) as retired,
									unnest(cast(:retired_usage as int8[])) as retired_usage,
									unnest(cast(:retired_quota as int8[])) as retired_quota
							)
							insert into accounting.wallet_allocations_v2
								(id, associated_allocation_group, granted_in, quota, allocation_start_time, 
									allocation_end_time, retired, retired_usage, retired_quota, allocation_package)
							select
								d.id,
								d.allocation_group,
								case
									when d.granted_in = 0 then null
									else d.granted_in
								end,
								d.quota,
								to_timestamp(d.start_time / 1000.0),
								to_timestamp(d.end_time / 1000.0),
								d.retired,
								d.retired_usage,
								d.retired_quota,
								d.allocation_package
							from
								data d
							on conflict (id) do update set
								granted_in = excluded.granted_in,
								allocation_package = excluded.allocation_package,
								quota = excluded.quota,
								allocation_start_time = excluded.allocation_start_time,
								allocation_end_time = excluded.allocation_end_time,
								retired = excluded.retired,
								retired_usage = excluded.retired_usage,
								retired_quota = excluded.retired_quota
							where wallet_allocations_v2.associated_allocation_group = excluded.associated_allocation_group
						`,
				db.Params{
					"id":                 allocationRequests.Id,
					"allocation_group":   allocationRequests.AllocationGroup,
					"granted_in":         allocationRequests.GrantedIn,
					"allocation_package": allocationRequests.AllocationPackage,
					"quota":              allocationRequests.Quota,
					"start":              allocationRequests.Start,
					"end":                allocationRequests.End,
					"retired":            allocationRequests.Retired,
					"retired_usage":      allocationRequests.RetiredUsage,
					"retired_quota":      allocationRequests.RetiredQuota,
				},
			)
		}

		if len(usageRequests.Key) > 0 {
			db.Exec(
				tx,
				`
						with data as (
							select
								unnest(cast(:wallet_id as int8[])) as wallet_id,
								unnest(cast(:key as text[])) as key,
								unnest(cast(:usage as int8[])) as usage,
								unnest(cast(:last_updated_at as int8[])) as last_updated_at
						)
						insert into accounting.scoped_usage(wallet_id, key, usage, last_updated_at)
						select
							wallet_id,
							key,
							usage,
							to_timestamp(last_updated_at / 1000.0)
						from
							data d
						on conflict (wallet_id, key) do update set
							usage = excluded.usage,
							last_updated_at = excluded.last_updated_at
					`,
				db.Params{
					"wallet_id":       usageRequests.WalletId,
					"key":             usageRequests.Key,
					"usage":           usageRequests.Usage,
					"last_updated_at": usageRequests.LastUpdatedAt,
				},
			)
		}

		for _, handler := range handlers {
			handler.OnPersist(tx)
		}
	})
	accountingPhaseDuration.WithLabelValues(operation, "database").Observe(time.Since(writeStarted).Seconds())
}

func accountingScheduleUsageSample(enabled bool) {
	if !enabled || !reportGlobals.Ready.Load() {
		return
	}
	// NOTE(Dan): This is a very simple version of a reliable cron-job which runs in our code and does not require
	// anything special at all. This only works because it is perfectly safe to sample too many times. This code does
	// reasonable protection against sampling too many times, but if the Core ends up crashing at the right time, then
	// multiple samples may occur. This is not a problem necessarily and may even be the correct thing to do, in the
	// case that the crash occurred mid-sampling.
	forceUsageReport := false
	if util.DevelopmentModeEnabled() {
		_, err := os.Stat("/tmp/usage_report_now")
		if err == nil {
			err = os.Remove("/tmp/usage_report_now")
			if err != nil {
				log.Info("Unlink err: %s", err)
			}
			forceUsageReport = true
		}
	}

	now := time.Now()
	if !forceUsageReport && (!now.After(accountingScanUsageReportCanResumeAt) ||
		!slices.Contains(usageReportSamplingHours, now.Hour()) || now.Minute() >= 10) {
		return
	}
	if !accountingScheduledSampleRunning.CompareAndSwap(false, true) {
		return
	}
	accountingScanUsageReportCanResumeAt = now.Add(15 * time.Minute)
	go func() {
		defer accountingScheduledSampleRunning.Store(false)
		started := time.Now()
		usageSample(now)
		accountingSampleDuration.Observe(time.Since(started).Seconds())
	}()
}

func accountingProcessTasks() {
	for {
		if !accountingScansDisabled.Load() {
			accountingProcessTasksNow(time.Now(), nil)
		}

		select {
		case <-accountingProcessTasksWake:
		case <-time.After(30 * time.Second):
		}
	}
}

func accountingWakeProcessTasks() {
	select {
	case accountingProcessTasksWake <- util.Empty{}:
	default:
	}
}

var (
	accountingCapacityRerouteWallets = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Namespace: "ucloud",
		Subsystem: "accounting",
		Name:      "capacity_reroute_wallets",
		Help:      "Number of wallets rebuilt during a capacity reroute",
		Buckets:   prometheus.ExponentialBuckets(1, 3, 13),
	}, []string{"provider", "category"})

	accountingPhaseStarted = promauto.NewGaugeVec(prometheus.GaugeOpts{
		Namespace: "ucloud",
		Subsystem: "accounting",
		Name:      "background_job_started_timestamp_seconds",
		Help:      "Unix timestamp of the current accounting background job, or zero when idle",
	}, []string{"operation"})

	accountingPhaseDuration = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Namespace: "ucloud",
		Subsystem: "accounting",
		Name:      "phase_duration_seconds",
		Help:      "Duration of accounting background work by operation and phase",
		Buckets:   prometheus.ExponentialBuckets(0.001, 2, 20),
	}, []string{"operation", "phase"})

	accountingAllocationsUpdated = promauto.NewCounter(prometheus.CounterOpts{
		Namespace: "ucloud",
		Subsystem: "accounting",
		Name:      "allocations_updated_total",
		Help:      "Number of total allocations updated in the persistence layer",
	})

	accountingWalletsUpdated = promauto.NewCounter(prometheus.CounterOpts{
		Namespace: "ucloud",
		Subsystem: "accounting",
		Name:      "wallets_updated_total",
		Help:      "Number of total wallets updated in the persistence layer",
	})

	accountingScansDuration = promauto.NewSummary(prometheus.SummaryOpts{
		Namespace: "ucloud",
		Subsystem: "accounting",
		Name:      "scan_duration_seconds",
		Help:      "Summary of the duration (in seconds) it takes to complete a scan",
		Objectives: map[float64]float64{
			0.5:  0.01,
			0.75: 0.01,
			0.95: 0.01,
			0.99: 0.01,
		},
	})

	accountingSampleDuration = promauto.NewSummary(prometheus.SummaryOpts{
		Namespace: "ucloud",
		Subsystem: "accounting",
		Name:      "sample_duration_seconds",
		Help:      "Summary of the duration (in seconds) it takes to complete a usage sampling cycle",
		Objectives: map[float64]float64{
			0.5:  0.01,
			0.75: 0.01,
			0.95: 0.01,
			0.99: 0.01,
		},
	})
)
