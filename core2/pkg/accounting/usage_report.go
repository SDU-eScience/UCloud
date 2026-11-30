package accounting

import (
	"encoding/json"
	"math"
	"slices"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/exp/maps"
	accapi "ucloud.dk/shared/pkg/accounting"
	db "ucloud.dk/shared/pkg/database"
	"ucloud.dk/shared/pkg/log"
	"ucloud.dk/shared/pkg/util"
)

// Most reports will have a size of around 128 bytes. Some are likely to go up to around 16K in size.
// For a single day, this means that we will use around 4MB storing these with hourly snapshots when we don't account
// for space saved from collapsing reports. Once collapsed, we are likely to only store around 500K a day.

const (
	usageReportFormatV1 = 1
	usageReportFormatV2 = 2
)

type internalUsageReport struct {
	Format        int
	Wallet        AccWalletId
	ValidFrom     time.Time
	ValidUntil    util.Option[time.Time]
	Kpis          internalUsageReportKpis
	UsageOverTime internalUsageOverTime

	Dirty bool
}

type internalUsageReportKpis struct {
	QuotaAtStart           int64
	ActiveQuotaAtStart     int64
	QuotaAtEnd             int64
	ActiveQuotaAtEnd       int64
	ActiveUsageAtStart     int64
	ActiveUsageAtEnd       int64
	RetiredUsageAtStart    int64
	RetiredUsageAtEnd      int64
	ActiveAllocatedAtStart int64
	ActiveAllocatedAtEnd   int64

	MaxUsableAtStart  int64
	MaxUsableAtEnd    int64
	LocalUsageAtStart int64
	LocalUsageAtEnd   int64
	TotalUsageAtStart int64
	TotalUsageAtEnd   int64

	TotalAllocatedAtStart int64
	TotalAllocatedAtEnd   int64

	NextMeaningfulExpiration util.Option[time.Time]
}

type internalUsageOverTimeDeltaDataPoint struct {
	Timestamp time.Time
	Child     util.Option[AccWalletId]
	Change    int64
}

type UsageReportChild struct {
	Key    string
	Wallet AccWalletId
}

func walletToUsageReportChild(child AccWalletId) (UsageReportChild, bool) {
	// Negative wallet IDs are synthetic IDs used for aggregated values,
	// such as the "Other" bucket.
	if child < 0 {
		return UsageReportChild{
			Key:    "Other",
			Wallet: child,
		}, true
	}

	// Resolve the wallet.
	bucket, wallet, ok := internalWalletById(child)
	if !ok {
		return UsageReportChild{}, false
	}

	// Get the owner of the wallet.
	bucket.Mu.RLock()
	ownerId := wallet.OwnedBy
	bucket.Mu.RUnlock()

	// Resolve the owner reference.
	accGlobals.Mu.RLock()
	owner, ok := accGlobals.OwnersById[ownerId]
	accGlobals.Mu.RUnlock()

	if !ok {
		return UsageReportChild{}, false
	}

	if owner.Reference == "" {
		return UsageReportChild{}, false
	}

	return UsageReportChild{
		Key:    owner.Reference,
		Wallet: child,
	}, true
}

type internalUsageOverTimeAbsoluteChildrenDataPoint struct {
	Timestamp time.Time
	Usage     int64
	Child     util.Option[AccWalletId]
}

type internalUsageOverTimeAbsoluteDataPoint struct {
	Timestamp time.Time
	Usage     int64
	Quota     int64
}

func (d *internalUsageOverTimeAbsoluteDataPoint) UnmarshalJSON(data []byte) error {
	var aux struct {
		Timestamp             time.Time
		Usage                 int64
		Quota                 *int64   `json:"Quota"`
		UtilizationPercent100 *float64 `json:"UtilizationPercent100"`
	}

	if err := json.Unmarshal(data, &aux); err != nil {
		return err
	}

	d.Timestamp = aux.Timestamp
	d.Usage = aux.Usage

	switch {
	case aux.Quota != nil:
		d.Quota = *aux.Quota

	case aux.UtilizationPercent100 != nil:
		if *aux.UtilizationPercent100 <= 0 || aux.Usage <= 0 {
			d.Quota = 0
			break
		}
		d.Quota = int64(math.Round(float64(aux.Usage) * 100.0 / *aux.UtilizationPercent100))

	default:
		d.Quota = 0
	}

	return nil
}

type internalUsageWalletSample struct {
	Timestamp        time.Time
	TotalUsage       int64
	LocalUsage       int64
	ActiveUsage      int64
	RetiredUsage     int64
	Quota            int64
	ActiveQuota      int64
	MaxUsable        int64
	ActiveAllocated  int64
	TotalAllocated   *int64 `json:",omitempty"`
	UsageChange      int64  `json:",omitempty"`
	LocalUsageChange int64  `json:",omitempty"`
	FlowShift        int64  `json:",omitempty"`
}

type internalUsageChildDelta struct {
	Timestamp   time.Time
	Child       util.Option[AccWalletId]
	UsageChange int64
	FlowShift   int64
}

type internalUsageChildDaySnapshot struct {
	TreeUsage     int64
	ActiveUsage   int64
	PeakUsage     int64 `json:",omitempty"`
	ActiveQuota   int64
	Quota         int64 `json:",omitempty"`
	QuotaRecorded bool  `json:",omitempty"`
	RetiredUsage  int64
}

type internalUsageOverTime struct {
	Delta            []internalUsageOverTimeDeltaDataPoint            `json:",omitempty"`
	Absolute         []internalUsageOverTimeAbsoluteDataPoint         `json:",omitempty"`
	ChildrenAbsolute []internalUsageOverTimeAbsoluteChildrenDataPoint `json:",omitempty"`
	WalletSeries     []internalUsageWalletSample                      `json:",omitempty"`
	ChildEvents      []internalUsageChildDelta                        `json:",omitempty"`
	ChildDayEnd      map[AccWalletId]internalUsageChildDaySnapshot    `json:",omitempty"`
}

type internalWalletSnapshot struct {
	Id        AccWalletId
	Timestamp time.Time
	Category  accapi.ProductCategory

	Quota           int64
	ActiveQuota     int64
	ActiveUsage     int64
	RetiredUsage    int64
	MaxUsable       int64
	LocalUsage      int64
	TotalUsage      int64
	TotalAllocated  int64
	ActiveAllocated int64

	UsageByParent             map[AccWalletId]int64
	ActiveUsageByParent       map[AccWalletId]int64
	RetiredUsageByParent      map[AccWalletId]int64
	QuotaByParentActive       map[AccWalletId]int64
	QuotaByParentContributing map[AccWalletId]int64

	NextMeaningfulExpiration util.Option[time.Time]
}

type internalSnapshotComparison struct {
	Previous internalWalletSnapshot
	Current  internalWalletSnapshot
}

var reportGlobals struct {
	Ready                       atomic.Bool
	SampleMu                    sync.Mutex
	Mu                          sync.RWMutex
	Reports                     map[AccWalletId]*internalUsageReport
	Snapshots                   map[AccWalletId]internalWalletSnapshot
	HistoricCache               []reportCacheEntry
	HistoricCacheSlotsAvailable int
	HistoricCacheLastEmptySlot  int
	HistoricCacheIndex          map[time.Time]map[AccWalletId]int
	HistoricCheckedDays         map[AccWalletId]map[time.Time]util.Empty
}

type reportCacheEntry struct {
	InUse      bool
	LastUsedAt atomic.Pointer[time.Time]
	Report     internalUsageReport
}

func initUsageReports() {
	g := &reportGlobals
	g.Reports = map[AccWalletId]*internalUsageReport{}
	g.Snapshots = map[AccWalletId]internalWalletSnapshot{}
	g.HistoricCache = make([]reportCacheEntry, 1024*128)
	g.HistoricCacheIndex = map[time.Time]map[AccWalletId]int{}
	g.HistoricCheckedDays = map[AccWalletId]map[time.Time]util.Empty{}
	g.HistoricCacheSlotsAvailable = len(reportGlobals.HistoricCache)

	if !accGlobals.TestingEnabled {
		snapshots := db.NewTx(func(tx *db.Transaction) []internalWalletSnapshot {
			rows := db.Select[struct {
				Id       int64
				Snapshot string
			}](
				tx,
				`
					select id, snapshot
					from accounting.wallet_snapshots
			    `,
				db.Params{},
			)

			var result []internalWalletSnapshot
			for _, row := range rows {
				var item internalWalletSnapshot
				err := json.Unmarshal([]byte(row.Snapshot), &item)
				if err == nil {
					result = append(result, item)
				}
			}
			return result
		})

		for _, snapshot := range snapshots {
			g.Snapshots[snapshot.Id] = snapshot
		}

		usageInitV1Handlers()
		usageInitV2Handlers()
	}

	reportGlobals.Ready.Store(true)
}

func usageRetrieveHistoricReports(from time.Time, until time.Time, wallet AccWalletId) []internalUsageReport {
	now := time.Now()
	nowTrunc := util.StartOfDayUTC(now)
	earliestFromTime := now.Add(-100 * 365 * 24 * time.Hour)
	if from.Before(earliestFromTime) {
		from = earliestFromTime
	}

	from = util.StartOfDayUTC(from)
	until = util.StartOfDayUTC(until)

	if until.Before(from) {
		return nil
	}

	historicEnd := until
	if historicEnd.After(nowTrunc) {
		historicEnd = nowTrunc
	}

	g := &reportGlobals
	if from.Before(historicEnd) && !accGlobals.TestingEnabled {
		var firstMissing time.Time
		var lastMissing time.Time
		hasMissing := false

		g.Mu.RLock()
		checked := g.HistoricCheckedDays[wallet]
		for cur := from; cur.Before(historicEnd); cur = cur.AddDate(0, 0, 1) {
			dictOnDay, hasDay := g.HistoricCacheIndex[cur]
			inCache := false
			if hasDay {
				if slot, hasSlot := dictOnDay[wallet]; hasSlot && g.HistoricCache[slot].InUse {
					inCache = true
				}
			}
			isChecked := false
			if checked != nil {
				_, isChecked = checked[cur]
			}
			if !inCache && !isChecked {
				if !hasMissing {
					firstMissing = cur
					hasMissing = true
				}
				lastMissing = cur
			}
		}
		g.Mu.RUnlock()

		if hasMissing {
			fetchFrom := firstMissing.AddDate(0, 0, -30)
			fetchUntil := lastMissing.AddDate(0, 0, 31)
			if fetchUntil.After(nowTrunc) {
				fetchUntil = nowTrunc
			}

			reports := db.NewTx(func(tx *db.Transaction) []internalUsageReport {
				rows := db.Select[struct {
					ReportFormat int
					ReportData   string
				}](
					tx,
					`
						select
							report_format,
							report_data
						from
							accounting.usage_report
						where
							wallet_id = :wallet
							and valid_from >= :fetch_from
							and valid_from < :fetch_until
						order by valid_from
					`,
					db.Params{
						"wallet":      int64(wallet),
						"fetch_from":  fetchFrom,
						"fetch_until": fetchUntil,
					},
				)

				result := make([]internalUsageReport, 0, len(rows))
				for _, row := range rows {
					if report, valid := usageDecodeReport(row.ReportData, row.ReportFormat); valid {
						result = append(result, report)
					}
				}
				return result
			})

			g.Mu.Lock()
			for i := range reports {
				lUsageCacheReport(&reports[i])
			}
			checkedMap := g.HistoricCheckedDays[wallet]
			if checkedMap == nil {
				checkedMap = map[time.Time]util.Empty{}
				g.HistoricCheckedDays[wallet] = checkedMap
			}
			for cur := fetchFrom; cur.Before(fetchUntil); cur = cur.AddDate(0, 0, 1) {
				checkedMap[cur] = util.Empty{}
			}
			g.Mu.Unlock()
		}
	}

	var result []internalUsageReport
	nowPtr := util.Pointer(time.Now())

	g.Mu.RLock()
	for cur := from; cur.Before(historicEnd); cur = cur.AddDate(0, 0, 1) {
		dictOnDay, hasDay := g.HistoricCacheIndex[cur]
		if !hasDay {
			continue
		}
		slot, hasSlot := dictOnDay[wallet]
		if !hasSlot {
			continue
		}
		entry := &g.HistoricCache[slot]
		if !entry.InUse {
			continue
		}
		entry.LastUsedAt.Store(nowPtr)
		result = append(result, entry.Report)
	}

	if nowTrunc == until || until.After(nowTrunc) {
		currentReport, ok := g.Reports[wallet]
		if ok {
			result = append(result, accountingCloneUsageReport(currentReport))
		}
	}
	g.Mu.RUnlock()

	return result
}

func accountingCloneUsageReport(report *internalUsageReport) internalUsageReport {
	result := *report
	result.UsageOverTime.Delta = slices.Clone(report.UsageOverTime.Delta)
	result.UsageOverTime.Absolute = slices.Clone(report.UsageOverTime.Absolute)
	result.UsageOverTime.ChildrenAbsolute = slices.Clone(report.UsageOverTime.ChildrenAbsolute)
	result.UsageOverTime.WalletSeries = slices.Clone(report.UsageOverTime.WalletSeries)
	result.UsageOverTime.ChildEvents = slices.Clone(report.UsageOverTime.ChildEvents)
	if report.UsageOverTime.ChildDayEnd != nil {
		result.UsageOverTime.ChildDayEnd = maps.Clone(report.UsageOverTime.ChildDayEnd)
	}
	return result
}

func usageDecodeReport(data string, format int) (internalUsageReport, bool) {
	var report internalUsageReport
	if err := json.Unmarshal([]byte(data), &report); err != nil {
		return report, false
	}
	if report.Format == 0 {
		report.Format = max(usageReportFormatV1, format)
	}
	return report, true
}

func lUsageCacheReport(report *internalUsageReport) {
	g := &reportGlobals

	if dictOnDay, ok := g.HistoricCacheIndex[report.ValidFrom]; ok {
		if existingSlot, exists := dictOnDay[report.Wallet]; exists {
			entry := &g.HistoricCache[existingSlot]
			if entry.InUse {
				entry.LastUsedAt.Store(util.Pointer(time.Now()))
				entry.Report = *report
				return
			}
		}
	}

	lUsageEvictHistoricCache()

	slot := -1

	for iteration := 0; iteration < len(g.HistoricCache); iteration++ {
		i := (iteration + g.HistoricCacheLastEmptySlot) % len(g.HistoricCache)
		entry := &g.HistoricCache[i]
		if !entry.InUse {
			slot = i
			entry.InUse = true
			entry.LastUsedAt.Store(util.Pointer(time.Now()))
			entry.Report = *report
			g.HistoricCacheSlotsAvailable--
			g.HistoricCacheLastEmptySlot = i
			break
		}
	}

	if slot == -1 {
		log.Warn("failed to cache usage report: no space in cache")
		return
	}

	dictOnDay, ok := g.HistoricCacheIndex[report.ValidFrom]
	if !ok {
		dictOnDay = map[AccWalletId]int{}
		g.HistoricCacheIndex[report.ValidFrom] = dictOnDay
	}

	dictOnDay[report.Wallet] = slot
}

func lUsageEvictHistoricCacheEntry(slot int) {
	g := &reportGlobals
	entry := &g.HistoricCache[slot]
	idx, ok := g.HistoricCacheIndex[entry.Report.ValidFrom]
	if ok {
		delete(idx, entry.Report.Wallet)
	}
	if checked, hasChecked := g.HistoricCheckedDays[entry.Report.Wallet]; hasChecked {
		delete(checked, entry.Report.ValidFrom)
	}

	entry.InUse = false
	entry.Report = internalUsageReport{}
	entry.LastUsedAt.Store(util.Pointer(time.Now()))
	g.HistoricCacheSlotsAvailable++
}

func lUsageEvictHistoricCache() {
	g := &reportGlobals

	if g.HistoricCacheSlotsAvailable != 0 {
		return
	}

	oldestEntry := time.Now()
	oldestSlot := -1
	for i := range g.HistoricCache {
		entry := &g.HistoricCache[i]
		if entry.InUse {
			usedAt := *entry.LastUsedAt.Load()
			if usedAt.Before(oldestEntry) {
				oldestEntry = usedAt
				oldestSlot = i
			}
		}
	}

	evictBefore := oldestEntry.Add(60 * time.Minute)
	evicted := false
	for i := range g.HistoricCache {
		entry := &g.HistoricCache[i]
		if entry.InUse && entry.LastUsedAt.Load().Before(evictBefore) {
			lUsageEvictHistoricCacheEntry(i)
			evicted = true
		}
	}

	if !evicted && oldestSlot >= 0 {
		lUsageEvictHistoricCacheEntry(oldestSlot)
	}
}

func usageSample(now time.Time) {
	usageSampleCycle(now, nil, !accGlobals.TestingEnabled)
}

func usageSampleEx(now time.Time, bucketFilter func(cat accapi.ProductCategory) bool) {
	usageSampleCycle(now, bucketFilter, false)
}

func usageSampleCycle(now time.Time, bucketFilter func(cat accapi.ProductCategory) bool, useCaptureTime bool) {
	reportGlobals.SampleMu.Lock()
	defer reportGlobals.SampleMu.Unlock()
	inProgress := accountingPhaseStarted.WithLabelValues("sample")
	inProgress.SetToCurrentTime()
	defer inProgress.Set(0)

	type categorySample struct {
		bucket    *internalBucket
		timestamp time.Time
	}
	var captures []categorySample
	var firstCapture, lastCapture time.Time
	for _, b := range accountingBuckets() {
		if bucketFilter == nil || bucketFilter(b.Category) {
			captured, capturedAt := usageCaptureBucket(b)
			lastCapture = capturedAt
			if firstCapture.IsZero() {
				firstCapture = lastCapture
			}
			timestamp := now
			if useCaptureTime {
				timestamp = capturedAt
			}
			captures = append(captures, categorySample{bucket: captured, timestamp: timestamp})
		}
	}
	if !firstCapture.IsZero() {
		accountingPhaseDuration.WithLabelValues("sample", "capture_spread").Observe(lastCapture.Sub(firstCapture).Seconds())
	}
	for i, capture := range captures {
		captures[i].bucket = nil
		usageSampleBucket(capture.timestamp, capture.bucket)
	}
}

func usageCaptureBucket(b *internalBucket) (*internalBucket, time.Time) {
	started := time.Now()
	b.Mu.RLock()
	acquired := time.Now()
	captured := &internalBucket{
		Category:        b.Category,
		WalletsById:     make(map[AccWalletId]*internalWallet, len(b.WalletsById)),
		AllocationsById: make(map[accAllocId]*internalAllocation, len(b.AllocationsById)),
	}
	for id, allocation := range b.AllocationsById {
		cloned := *allocation
		captured.AllocationsById[id] = &cloned
	}
	for id, wallet := range b.WalletsById {
		cloned := *wallet
		cloned.ScopedUsage = nil
		cloned.ChildrenUsage = nil
		if len(wallet.ChildrenUsage) > 0 {
			cloned.ChildrenUsage = maps.Clone(wallet.ChildrenUsage)
		}
		cloned.AllocationsByParent = nil
		if len(wallet.AllocationsByParent) > 0 {
			cloned.AllocationsByParent = make(map[AccWalletId]*internalGroup, len(wallet.AllocationsByParent))
			for parent, group := range wallet.AllocationsByParent {
				clonedGroup := *group
				clonedGroup.Allocations = maps.Clone(group.Allocations)
				cloned.AllocationsByParent[parent] = &clonedGroup
			}
		}
		captured.WalletsById[id] = &cloned
	}
	b.Mu.RUnlock()
	accountingPhaseDuration.WithLabelValues("sample", "bucket_lock_wait").Observe(acquired.Sub(started).Seconds())
	accountingPhaseDuration.WithLabelValues("sample", "bucket_lock_hold").Observe(time.Since(acquired).Seconds())
	return captured, acquired
}

func usageSampleBucket(now time.Time, b *internalBucket) {
	started := time.Now()
	walletIds := make([]AccWalletId, 0, len(b.WalletsById))
	for id := range b.WalletsById {
		walletIds = append(walletIds, id)
	}
	if len(walletIds) == 0 {
		return
	}
	slices.Sort(walletIds)

	snapshots := make([]internalSnapshotComparison, len(walletIds))
	reports := make(map[AccWalletId]*internalUsageReport, len(walletIds))
	g := &reportGlobals
	g.Mu.RLock()
	for i, id := range walletIds {
		snapshots[i].Previous = g.Snapshots[id]
		if report := g.Reports[id]; report != nil {
			reports[id] = report
		}
	}
	g.Mu.RUnlock()

	for id, report := range reports {
		clone := accountingCloneUsageReport(report)
		clone.Dirty = false
		reports[id] = &clone
	}
	if !accGlobals.TestingEnabled {
		usageRestoreSampleReports(now, walletIds, snapshots, reports)
	}

	var retired []*internalUsageReport
	for i, id := range walletIds {
		cmp := lSnapshotWallet(now, b, b.WalletsById[id], snapshots[i].Previous)
		snapshots[i] = cmp
		lUsageSampleEnsureReport(now, cmp, reports, &retired)
	}
	for _, cmp := range snapshots {
		lUsageSampleWallet(now, cmp, reports)
	}

	dirty := slices.Clone(retired)
	for _, id := range walletIds {
		report := reports[id]
		if report.Dirty {
			dirty = append(dirty, report)
		}
	}
	accountingPhaseDuration.WithLabelValues("sample", "compute").Observe(time.Since(started).Seconds())

	if !accGlobals.TestingEnabled {
		usagePersistSample(snapshots, dirty)
	}

	g.Mu.Lock()
	for i, id := range walletIds {
		g.Snapshots[id] = snapshots[i].Current
		g.Reports[id] = reports[id]
	}
	for _, report := range retired {
		delete(g.HistoricCheckedDays[report.Wallet], report.ValidFrom)
		if _, cached := g.HistoricCacheIndex[report.ValidFrom][report.Wallet]; cached || accGlobals.TestingEnabled {
			lUsageCacheReport(report)
		}
	}
	g.Mu.Unlock()
}

func usageRestoreSampleReports(
	now time.Time,
	walletIds []AccWalletId,
	snapshots []internalSnapshotComparison,
	reports map[AccWalletId]*internalUsageReport,
) {
	day := util.StartOfDayUTC(now)
	var missing []int64
	for i, id := range walletIds {
		if reports[id] == nil && util.StartOfDayUTC(snapshots[i].Previous.Timestamp).Equal(day) {
			missing = append(missing, int64(id))
		}
	}
	if len(missing) == 0 {
		return
	}
	started := time.Now()
	recovered := db.NewTx(func(tx *db.Transaction) []struct {
		ReportFormat int
		ReportData   string
	} {
		return db.Select[struct {
			ReportFormat int
			ReportData   string
		}](
			tx,
			`
				select report_format, report_data
				from accounting.usage_report
				where valid_from = :day and wallet_id = any(cast(:wallets as int8[]))
			`,
			db.Params{
				"day":     day,
				"wallets": missing,
			},
		)
	})
	for _, row := range recovered {
		if report, valid := usageDecodeReport(row.ReportData, row.ReportFormat); valid {
			report.Dirty = false
			reports[report.Wallet] = &report
		}
	}
	accountingPhaseDuration.WithLabelValues("sample", "restore").Observe(time.Since(started).Seconds())
}

func usagePersistSample(snapshots []internalSnapshotComparison, reports []*internalUsageReport) {
	const maxBatchRows = 1024
	started := time.Now()
	type reportRow struct {
		ValidFrom time.Time            `json:"valid_from"`
		Format    int                  `json:"report_format"`
		Report    *internalUsageReport `json:"report_data"`
	}
	reportsByWallet := make(map[AccWalletId][]reportRow, len(reports))
	for _, report := range reports {
		reportsByWallet[report.Wallet] = append(reportsByWallet[report.Wallet], reportRow{
			ValidFrom: report.ValidFrom,
			Format:    report.Format,
			Report:    report,
		})
	}
	batch := db.BatchNewDeferred()
	for chunk := range slices.Chunk(snapshots, maxBatchRows) {
		ids := make([]int64, 0, len(chunk))
		snapshotData := make([]string, 0, len(chunk))
		reportData := make([]string, 0, len(chunk))
		for _, cmp := range chunk {
			encoded, err := json.Marshal(cmp.Current)
			if err != nil {
				log.Fatal("Unable to encode accounting snapshot for wallet %d: %v", cmp.Current.Id, err)
			}
			ids = append(ids, int64(cmp.Current.Id))
			snapshotData = append(snapshotData, string(encoded))

			payload := "[]"
			if rows := reportsByWallet[cmp.Current.Id]; len(rows) > 0 {
				encoded, err := json.Marshal(rows)
				if err != nil {
					log.Fatal("Unable to encode accounting reports for wallet %d: %v", cmp.Current.Id, err)
				}
				payload = string(encoded)
			}
			reportData = append(reportData, payload)
		}
		db.BatchExec(
			batch,
			`
				with eligible as (
					select sample.id, sample.snapshot, sample.reports
					from
						unnest(
							cast(:ids as int8[]),
							cast(:snapshots as text[]),
							cast(:reports as text[])
						) as sample(id, snapshot, reports)
						join accounting.wallets_v2 wallet on wallet.id = sample.id
					for key share of wallet
				),
				written_snapshots as (
					insert into accounting.wallet_snapshots(id, snapshot)
					select id, cast(snapshot as jsonb)
					from eligible
					on conflict (id) do update set
						snapshot = excluded.snapshot,
						created_at = now()
					returning id
				)
				insert into accounting.usage_report(wallet_id, valid_from, report_format, report_data)
				select cast(sample.id as int4), report.valid_from, report.report_format, report.report_data
				from
					eligible sample
					join written_snapshots snapshot on snapshot.id = sample.id
					cross join lateral jsonb_to_recordset(cast(sample.reports as jsonb))
						as report(valid_from timestamptz, report_format int4, report_data jsonb)
				on conflict (wallet_id, valid_from) do update set
					report_format = excluded.report_format,
					report_data = excluded.report_data
			`,
			db.Params{
				"ids":       ids,
				"snapshots": snapshotData,
				"reports":   reportData,
			},
		)
	}
	accountingPhaseDuration.WithLabelValues("sample", "encode").Observe(time.Since(started).Seconds())

	started = time.Now()
	db.NewTx0(func(tx *db.Transaction) {
		db.BatchSendDeferred(tx, batch)
	})
	accountingPhaseDuration.WithLabelValues("sample", "database").Observe(time.Since(started).Seconds())
}

func lUsageAllocGrantedQuota(b *internalBucket, alloc *internalAllocation) int64 {
	if !b.IsCapacityBased() && alloc.Retired && alloc.RetiredQuota > 0 {
		return alloc.RetiredQuota
	}
	return alloc.Quota
}

func lUsageGroupTotalGrantedQuota(b *internalBucket, group *internalGroup) int64 {
	retiredContributes := !b.IsCapacityBased()
	sum := int64(0)
	for allocId := range group.Allocations {
		alloc := b.AllocationsById[allocId]
		if alloc != nil && alloc.Committed && alloc.Active && (retiredContributes || !alloc.Retired) {
			sum += lUsageAllocGrantedQuota(b, alloc)
		}
	}
	return sum
}

func lUsageWalletTotalGrantedQuota(b *internalBucket, w *internalWallet) int64 {
	sum := int64(0)
	for _, group := range w.AllocationsByParent {
		sum += lUsageGroupTotalGrantedQuota(b, group)
	}
	return sum
}

func lUsageWalletTotalGrantedAllocated(b *internalBucket, w *internalWallet) int64 {
	retiredContributes := !b.IsCapacityBased()
	sum := int64(0)
	for childId := range w.ChildrenUsage {
		child := b.WalletsById[childId]
		if child == nil {
			continue
		}
		childGroup := child.AllocationsByParent[w.Id]
		if childGroup == nil {
			continue
		}
		for allocId := range childGroup.Allocations {
			childAlloc := b.AllocationsById[allocId]
			if childAlloc != nil && childAlloc.Committed && childAlloc.Active && (retiredContributes || !childAlloc.Retired) {
				sum += lUsageAllocGrantedQuota(b, childAlloc)
			}
		}
	}
	return sum
}

func lUsageWalletActiveAllocated(b *internalBucket, w *internalWallet) int64 {
	sum := int64(0)
	for childId := range w.ChildrenUsage {
		child := b.WalletsById[childId]
		if child == nil {
			continue
		}
		childGroup := child.AllocationsByParent[w.Id]
		if childGroup == nil {
			continue
		}
		for allocId := range childGroup.Allocations {
			childAlloc := b.AllocationsById[allocId]
			if childAlloc != nil && childAlloc.Committed && childAlloc.Active && !childAlloc.Retired {
				sum += childAlloc.Quota
			}
		}
	}
	return sum
}

func lSnapshotWallet(now time.Time, b *internalBucket, w *internalWallet, prev internalWalletSnapshot) internalSnapshotComparison {
	if prev.Timestamp.IsZero() {
		prev = internalWalletSnapshot{
			Id:                        w.Id,
			Timestamp:                 now.AddDate(0, 0, -1),
			Quota:                     0,
			ActiveQuota:               0,
			ActiveUsage:               0,
			RetiredUsage:              0,
			MaxUsable:                 0,
			LocalUsage:                0,
			TotalUsage:                0,
			TotalAllocated:            0,
			ActiveAllocated:           0,
			UsageByParent:             map[AccWalletId]int64{},
			ActiveUsageByParent:       map[AccWalletId]int64{},
			RetiredUsageByParent:      map[AccWalletId]int64{},
			QuotaByParentActive:       map[AccWalletId]int64{},
			QuotaByParentContributing: map[AccWalletId]int64{},
			Category:                  b.Category,
			NextMeaningfulExpiration:  util.OptNone[time.Time](),
		}
	}

	totalUsage := lInternalWalletTotalUsageInNode(b, w)
	retiredTotal := int64(0)
	if !b.IsCapacityBased() {
		for _, group := range w.AllocationsByParent {
			retiredTotal += lInternalGroupTotalRetired(b, group)
		}
	}
	activeUsageTotal := max(int64(0), totalUsage-retiredTotal)
	if b.IsCapacityBased() {
		activeUsageTotal = totalUsage
	}

	current := internalWalletSnapshot{
		Id:                        w.Id,
		Timestamp:                 now,
		Quota:                     lUsageWalletTotalGrantedQuota(b, w),
		ActiveQuota:               lInternalWalletTotalQuotaFromActiveAllocations(b, w),
		ActiveUsage:               activeUsageTotal,
		RetiredUsage:              retiredTotal,
		MaxUsable:                 lInternalMaxUsable(b, now, w),
		LocalUsage:                w.LocalUsage,
		TotalUsage:                totalUsage,
		TotalAllocated:            lUsageWalletTotalGrantedAllocated(b, w),
		ActiveAllocated:           lUsageWalletActiveAllocated(b, w),
		UsageByParent:             map[AccWalletId]int64{},
		ActiveUsageByParent:       map[AccWalletId]int64{},
		RetiredUsageByParent:      map[AccWalletId]int64{},
		QuotaByParentActive:       map[AccWalletId]int64{},
		QuotaByParentContributing: map[AccWalletId]int64{},
		Category:                  b.Category,
	}

	minimumMeaningfulQuota := int64(float64(current.ActiveQuota) * 0.1)
	earliestExpiration := util.OptNone[time.Time]()

	for parent, group := range w.AllocationsByParent {
		current.UsageByParent[parent] = group.TreeUsage
		contributingQuota := lUsageGroupTotalGrantedQuota(b, group)
		activeQuota := lInternalGroupTotalQuotaFromActiveAllocations(b, group)
		retiredUsage := int64(0)
		if !b.IsCapacityBased() {
			retiredUsage = lInternalGroupTotalRetired(b, group)
		}
		activeUsage := max(int64(0), group.TreeUsage-retiredUsage)
		if b.IsCapacityBased() {
			activeUsage = group.TreeUsage
		}

		current.ActiveUsageByParent[parent] = activeUsage
		current.RetiredUsageByParent[parent] = retiredUsage
		current.QuotaByParentContributing[parent] = contributingQuota
		current.QuotaByParentActive[parent] = activeQuota

		for allocId := range group.Allocations {
			alloc := b.AllocationsById[allocId]
			if alloc.Committed && alloc.Active && !alloc.Retired && alloc.Quota > minimumMeaningfulQuota {
				if !earliestExpiration.Present || alloc.End.Before(earliestExpiration.Value) {
					earliestExpiration.Set(alloc.End)
				}
			}
		}

	}

	current.NextMeaningfulExpiration = earliestExpiration

	return internalSnapshotComparison{
		Previous: prev,
		Current:  current,
	}
}

func lUsageSampleEnsureReport(now time.Time, cmp internalSnapshotComparison, reports map[AccWalletId]*internalUsageReport, retired *[]*internalUsageReport) {
	startOfDay := util.StartOfDayUTC(now)

	prevWallet := cmp.Previous
	currWallet := cmp.Current

	report, ok := reports[currWallet.Id]
	if !ok || report.ValidFrom.Before(startOfDay) {
		if ok && report.ValidFrom.Before(startOfDay) {
			*retired = append(*retired, report)
		}

		report = &internalUsageReport{
			Format:     usageReportFormatV2,
			Wallet:     currWallet.Id,
			ValidFrom:  startOfDay,
			ValidUntil: util.Option[time.Time]{},

			Kpis: internalUsageReportKpis{
				QuotaAtStart:           prevWallet.Quota,
				ActiveQuotaAtStart:     prevWallet.ActiveQuota,
				ActiveUsageAtStart:     prevWallet.ActiveUsage,
				RetiredUsageAtStart:    prevWallet.RetiredUsage,
				ActiveAllocatedAtStart: prevWallet.ActiveAllocated,
				MaxUsableAtStart:       prevWallet.MaxUsable,
				LocalUsageAtStart:      prevWallet.LocalUsage,
				TotalUsageAtStart:      prevWallet.TotalUsage,
				TotalAllocatedAtStart:  prevWallet.TotalAllocated,
			},

			UsageOverTime: internalUsageOverTime{
				ChildDayEnd: map[AccWalletId]internalUsageChildDaySnapshot{},
			},
		}

		reports[currWallet.Id] = report
	}

	if report.Format < usageReportFormatV2 {
		report.Format = usageReportFormatV2
	}
	if report.UsageOverTime.ChildDayEnd == nil {
		report.UsageOverTime.ChildDayEnd = map[AccWalletId]internalUsageChildDaySnapshot{}
	}

}

func lUsageAppendOrReplaceWalletSeries(
	points *[]internalUsageWalletSample,
	point internalUsageWalletSample,
) {
	for i := range *points {
		if (*points)[i].Timestamp.Equal(point.Timestamp) {
			point.UsageChange += (*points)[i].UsageChange
			point.LocalUsageChange += (*points)[i].LocalUsageChange
			point.FlowShift += (*points)[i].FlowShift
			(*points)[i] = point
			return
		}
	}

	*points = append(*points, point)

	sort.Slice(*points, func(i, j int) bool {
		return (*points)[i].Timestamp.Before((*points)[j].Timestamp)
	})
}

func lUsageRecordWalletChange(
	report *internalUsageReport,
	now time.Time,
	usageChange int64,
	localUsageChange int64,
	flowShift int64,
) {
	if usageChange == 0 && localUsageChange == 0 && flowShift == 0 {
		return
	}
	for i := len(report.UsageOverTime.WalletSeries) - 1; i >= 0; i-- {
		if report.UsageOverTime.WalletSeries[i].Timestamp.Equal(now) {
			report.UsageOverTime.WalletSeries[i].UsageChange += usageChange
			report.UsageOverTime.WalletSeries[i].LocalUsageChange += localUsageChange
			report.UsageOverTime.WalletSeries[i].FlowShift += flowShift
			return
		}
	}
	report.UsageOverTime.WalletSeries = append(report.UsageOverTime.WalletSeries, internalUsageWalletSample{
		Timestamp:        now,
		TotalUsage:       report.Kpis.TotalUsageAtEnd,
		LocalUsage:       report.Kpis.LocalUsageAtEnd,
		ActiveUsage:      report.Kpis.ActiveUsageAtEnd,
		RetiredUsage:     report.Kpis.RetiredUsageAtEnd,
		Quota:            report.Kpis.QuotaAtEnd,
		ActiveQuota:      report.Kpis.ActiveQuotaAtEnd,
		MaxUsable:        report.Kpis.MaxUsableAtEnd,
		ActiveAllocated:  report.Kpis.ActiveAllocatedAtEnd,
		TotalAllocated:   util.Pointer(report.Kpis.TotalAllocatedAtEnd),
		UsageChange:      usageChange,
		LocalUsageChange: localUsageChange,
		FlowShift:        flowShift,
	})
	sort.Slice(report.UsageOverTime.WalletSeries, func(i, j int) bool {
		return report.UsageOverTime.WalletSeries[i].Timestamp.Before(report.UsageOverTime.WalletSeries[j].Timestamp)
	})
}

func lUsageSplitChildEdgeDelta(
	isCapacity bool,
	prevWallet internalWalletSnapshot,
	currWallet internalWalletSnapshot,
) map[AccWalletId][2]int64 {
	result := map[AccWalletId][2]int64{}

	allParents := map[AccWalletId]util.Empty{}
	for parent := range prevWallet.UsageByParent {
		if parent != 0 {
			allParents[parent] = util.Empty{}
		}
	}
	for parent := range currWallet.UsageByParent {
		if parent != 0 {
			allParents[parent] = util.Empty{}
		}
	}

	if isCapacity {
		for parent := range allParents {
			edgeDelta := currWallet.UsageByParent[parent] - prevWallet.UsageByParent[parent]
			result[parent] = [2]int64{edgeDelta, 0}
		}
		return result
	}

	edgeDeltas := map[AccWalletId]int64{}
	shiftedOut := int64(0)
	sumPos := int64(0)
	for parent := range allParents {
		edgeDelta := currWallet.UsageByParent[parent] - prevWallet.UsageByParent[parent]
		edgeDeltas[parent] = edgeDelta
		if edgeDelta < 0 {
			shiftedOut += -edgeDelta
		} else if edgeDelta > 0 {
			sumPos += edgeDelta
		}
	}

	childTrueDelta := max(int64(0), currWallet.TotalUsage-prevWallet.TotalUsage)
	totalPosShift := int64(0)
	if shiftedOut > 0 && sumPos > childTrueDelta {
		totalPosShift = min(shiftedOut, sumPos-childTrueDelta)
	}

	for parent, edgeDelta := range edgeDeltas {
		if edgeDelta < 0 {
			result[parent] = [2]int64{0, edgeDelta}
		} else if edgeDelta > 0 && totalPosShift > 0 && sumPos > 0 {
			shift := int64(math.Round(float64(edgeDelta) * float64(totalPosShift) / float64(sumPos)))
			if shift > edgeDelta {
				shift = edgeDelta
			}
			result[parent] = [2]int64{edgeDelta - shift, shift}
		} else {
			result[parent] = [2]int64{edgeDelta, 0}
		}
	}

	return result
}

func lUsageSampleWallet(now time.Time, cmp internalSnapshotComparison, reports map[AccWalletId]*internalUsageReport) {
	prevWallet := cmp.Previous
	currWallet := cmp.Current

	report := reports[currWallet.Id]

	kpis := &report.Kpis
	kpis.QuotaAtEnd = currWallet.Quota
	kpis.ActiveQuotaAtEnd = currWallet.ActiveQuota
	kpis.ActiveUsageAtEnd = currWallet.ActiveUsage
	kpis.RetiredUsageAtEnd = currWallet.RetiredUsage
	kpis.ActiveAllocatedAtEnd = currWallet.ActiveAllocated
	kpis.MaxUsableAtEnd = currWallet.MaxUsable
	kpis.LocalUsageAtEnd = currWallet.LocalUsage
	kpis.TotalUsageAtEnd = currWallet.TotalUsage
	kpis.TotalAllocatedAtEnd = currWallet.TotalAllocated
	kpis.NextMeaningfulExpiration = currWallet.NextMeaningfulExpiration

	isCapacity := currWallet.Category.AccountingModel == accapi.AccountingModelCapacity

	{
		prevUsage := prevWallet.LocalUsage
		currUsage := currWallet.LocalUsage
		delta := currUsage - prevUsage

		if delta != 0 {
			report.UsageOverTime.ChildEvents = append(report.UsageOverTime.ChildEvents, internalUsageChildDelta{
				Timestamp:   now,
				Child:       util.Option[AccWalletId]{},
				UsageChange: delta,
				FlowShift:   0,
			})

			report.Dirty = true
		}

		walletChanged := prevWallet.LocalUsage != currWallet.LocalUsage ||
			prevWallet.TotalUsage != currWallet.TotalUsage ||
			prevWallet.Quota != currWallet.Quota ||
			prevWallet.ActiveQuota != currWallet.ActiveQuota ||
			prevWallet.ActiveUsage != currWallet.ActiveUsage ||
			prevWallet.MaxUsable != currWallet.MaxUsable ||
			prevWallet.ActiveAllocated != currWallet.ActiveAllocated ||
			prevWallet.TotalAllocated != currWallet.TotalAllocated ||
			len(report.UsageOverTime.WalletSeries) == 0

		if walletChanged || delta != 0 {
			lUsageAppendOrReplaceWalletSeries(
				&report.UsageOverTime.WalletSeries,
				internalUsageWalletSample{
					Timestamp:        now,
					TotalUsage:       currWallet.TotalUsage,
					LocalUsage:       currWallet.LocalUsage,
					ActiveUsage:      currWallet.ActiveUsage,
					RetiredUsage:     currWallet.RetiredUsage,
					Quota:            currWallet.Quota,
					ActiveQuota:      currWallet.ActiveQuota,
					MaxUsable:        currWallet.MaxUsable,
					ActiveAllocated:  currWallet.ActiveAllocated,
					TotalAllocated:   util.Pointer(currWallet.TotalAllocated),
					UsageChange:      delta,
					LocalUsageChange: delta,
					FlowShift:        0,
				},
			)
			report.Dirty = true
		}
	}

	splitDeltas := lUsageSplitChildEdgeDelta(isCapacity, prevWallet, currWallet)

	for parent, usage := range currWallet.UsageByParent {
		if parent == 0 {
			continue
		}
		split := splitDeltas[parent]
		usageChange := split[0]
		flowShift := split[1]

		parentReport := reports[parent]
		if parentReport == nil {
			continue
		}
		if parentReport.UsageOverTime.ChildDayEnd == nil {
			parentReport.UsageOverTime.ChildDayEnd = map[AccWalletId]internalUsageChildDaySnapshot{}
		}

		parentReport.Dirty = true

		childActiveUsage := currWallet.ActiveUsageByParent[parent]
		childPeakUsage := childActiveUsage
		prevChildSnap, hasPrevChildSnap := parentReport.UsageOverTime.ChildDayEnd[currWallet.Id]
		if hasPrevChildSnap {
			prevPeak := max(prevChildSnap.PeakUsage, prevChildSnap.ActiveUsage)
			if prevPeak > childPeakUsage {
				childPeakUsage = prevPeak
			}
		}

		parentReport.UsageOverTime.ChildDayEnd[currWallet.Id] = internalUsageChildDaySnapshot{
			TreeUsage:     usage,
			ActiveUsage:   childActiveUsage,
			PeakUsage:     childPeakUsage,
			ActiveQuota:   currWallet.QuotaByParentActive[parent],
			Quota:         currWallet.QuotaByParentContributing[parent],
			QuotaRecorded: true,
			RetiredUsage:  currWallet.RetiredUsageByParent[parent],
		}

		if usageChange != 0 || flowShift != 0 {
			parentReport.UsageOverTime.ChildEvents = append(
				parentReport.UsageOverTime.ChildEvents,
				internalUsageChildDelta{
					Timestamp:   now,
					Child:       util.OptValue(currWallet.Id),
					UsageChange: usageChange,
					FlowShift:   flowShift,
				},
			)
			lUsageRecordWalletChange(parentReport, now, usageChange, 0, flowShift)
		}
	}
}
