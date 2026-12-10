package inference

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"

	"ucloud.dk/pkg/integrations/k8s/filesystem"
	"ucloud.dk/shared/pkg/log"
	"ucloud.dk/shared/pkg/util"
)

const (
	playgroundThreadIndexFileName       = "threads.idx"
	playgroundThreadIndexMagic          = "UCTI"
	playgroundThreadIndexVersion        = 1
	playgroundThreadIndexFlagDirty      = 1
	playgroundThreadIndexChecksumBytes  = sha256.Size
	playgroundThreadIndexMaxBytes       = 64 * 1024 * 1024
	playgroundThreadIndexMaxEntries     = 250_000
	playgroundThreadIndexMinRecordBytes = 16
	playgroundThreadIndexMaxIdBytes     = 128
	playgroundThreadIndexMaxTitleBytes  = 4096
	playgroundThreadIndexMaxPathBytes   = 4096
	playgroundThreadIndexMaxStateBytes  = 64

	playgroundThreadInitialPage = 25
	playgroundThreadPageMax     = 200
	playgroundThreadPageDefault = 50
)

type playgroundThreadIndexEntry struct {
	Id                  string
	Title               string
	CreatedAt           int64
	UpdatedAt           int64
	Revision            int64
	RunState            string
	WorkbenchId         string
	WorkspaceJobId      string
	WorkspaceProviderId string
	WorkspaceWorkDir    string
	WorkspaceFolderPath string
	WorkspaceFolder     string
	StoragePath         string
	FileSize            int64
	FileModTime         int64
}

type playgroundThreadIndexStore struct {
	mu         sync.Mutex
	root       string
	path       string
	entries    []playgroundThreadIndexEntry
	byId       map[string]int
	removedIds map[string]bool
	loaded     bool
	complete   bool
	forceDirty bool
}

var playgroundThreadIndexRegistry = struct {
	sync.Mutex
	stores map[string]*playgroundThreadIndexStore
}{
	stores: map[string]*playgroundThreadIndexStore{},
}

func playgroundThreadIndexStoreFor(owner string, project util.Option[string]) (*playgroundThreadIndexStore, *util.HttpError) {
	basePath, _, err := filesystem.InitializeMemberFiles(owner, project)
	if err != nil {
		return nil, err
	}
	root := playgroundChatsRoot(basePath)
	if createErr := filesystem.DoCreateFolder(root); createErr != nil {
		return nil, createErr
	}

	playgroundThreadIndexRegistry.Lock()
	defer playgroundThreadIndexRegistry.Unlock()
	store, ok := playgroundThreadIndexRegistry.stores[root]
	if !ok {
		store = &playgroundThreadIndexStore{
			root:       root,
			path:       filepath.Join(root, playgroundThreadIndexFileName),
			byId:       map[string]int{},
			removedIds: map[string]bool{},
		}
		playgroundThreadIndexRegistry.stores[root] = store
	}
	return store, nil
}

func (s *playgroundThreadIndexStore) Entries(owner string, project util.Option[string]) []playgroundThreadIndexEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked(owner, project)
	return append([]playgroundThreadIndexEntry(nil), s.entries...)
}

func (s *playgroundThreadIndexStore) Lookup(owner string, project util.Option[string], threadId string) (playgroundThreadIndexEntry, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked(owner, project)
	idx, ok := s.byId[threadId]
	if !ok {
		return playgroundThreadIndexEntry{}, false
	}
	return s.entries[idx], true
}

func (s *playgroundThreadIndexStore) Page(owner string, project util.Option[string], workbenchId *string, next string, itemsPerPage int) ([]playgroundThreadIndexEntry, string, int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked(owner, project)

	limit := playgroundThreadPageLimit(itemsPerPage)
	total := 0
	for _, entry := range s.entries {
		if workbenchId == nil || entry.WorkbenchId == *workbenchId {
			total++
		}
	}

	start := 0
	if cursorUpdatedAt, cursorId, ok := playgroundThreadPageParseKey(next); ok {
		for start < len(s.entries) {
			entry := s.entries[start]
			if entry.UpdatedAt < cursorUpdatedAt || (entry.UpdatedAt == cursorUpdatedAt && entry.Id > cursorId) {
				break
			}
			start++
		}
	}

	result := make([]playgroundThreadIndexEntry, 0, limit)
	nextOut := ""
	for i := start; i < len(s.entries); i++ {
		entry := s.entries[i]
		if workbenchId != nil && entry.WorkbenchId != *workbenchId {
			continue
		}
		result = append(result, entry)
		if len(result) == limit+1 {
			last := result[limit-1]
			nextOut = playgroundThreadPageKey(last.UpdatedAt, last.Id)
			result = result[:limit]
			break
		}
	}
	return result, nextOut, total
}

func (s *playgroundThreadIndexStore) FlushThreads(owner string, project util.Option[string], threads []playgroundChatThread, deletedPaths []string) (map[string]string, *util.HttpError) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked(owner, project)
	threads = slices.DeleteFunc(threads, func(thread playgroundChatThread) bool {
		return s.removedIds[thread.Id]
	})

	hasFileMutation := false
	for _, thread := range threads {
		if thread.Dirty && len(thread.Messages) > 0 && playgroundSafeId(thread.Id) {
			hasFileMutation = true
			break
		}
	}
	if !hasFileMutation {
		for _, path := range deletedPaths {
			if path != "" {
				hasFileMutation = true
				break
			}
		}
	}
	if hasFileMutation {
		_ = s.writeLocked(nil, true)
	}

	writtenPaths, deletedPathsDone, firstErr := inferencePlaygroundThreadsFlush(owner, project, threads, deletedPaths)
	for _, thread := range threads {
		if !thread.Dirty {
			continue
		}
		if path, written := writtenPaths[thread.Id]; written {
			entry := playgroundThreadIndexEntryFromThread(thread, s.root, path)
			if info, statErr := filesystem.Stat(path); statErr == nil {
				playgroundThreadIndexEntryApplyFileInfo(&entry, info)
			}
			s.upsertLocked(entry)
		} else if len(thread.Messages) == 0 {
			s.updateMetadataLocked(thread)
		}
	}
	deletedSet := map[string]bool{}
	for _, path := range deletedPathsDone {
		deletedSet[path] = true
	}
	for _, path := range deletedPaths {
		if !deletedSet[path] {
			log.Warn("Could not delete inference thread file %s", path)
			continue
		}
		s.removeByPathLocked(path)
	}
	s.sortLocked()
	_ = s.writeLocked(s.entries, false)
	return writtenPaths, firstErr
}

func (s *playgroundThreadIndexStore) RemoveThreads(owner string, project util.Option[string], ids []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked(owner, project)

	changed := false
	for _, id := range ids {
		if s.removeByIdLocked(id) {
			changed = true
		}
	}
	if changed {
		s.sortLocked()
	}
	if changed || s.forceDirty {
		s.forceDirty = false
		_ = s.writeLocked(s.entries, false)
	}
}

func (s *playgroundThreadIndexStore) ForgetThreads(owner string, project util.Option[string], ids []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked(owner, project)

	for _, id := range ids {
		_ = s.removeByIdLocked(id)
	}
	s.sortLocked()
	s.complete = false
	_ = s.writeLocked(nil, true)
}

func (s *playgroundThreadIndexStore) MarkDirty(owner string, project util.Option[string]) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked(owner, project)
	s.forceDirty = true
	_ = s.writeLocked(nil, true)
}

func (s *playgroundThreadIndexStore) RepairFileInfo(owner string, project util.Option[string], id string, size int64, modTime int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked(owner, project)
	idx, ok := s.byId[id]
	if !ok {
		return
	}
	s.entries[idx].FileSize = size
	s.entries[idx].FileModTime = modTime
	_ = s.writeLocked(s.entries, false)
}

func (s *playgroundThreadIndexStore) ensureLoadedLocked(owner string, project util.Option[string]) {
	if s.loaded {
		return
	}
	s.loaded = true
	if err := s.readLocked(); err == nil {
		return
	}
	s.rebuildLocked(owner, project)
}

func (s *playgroundThreadIndexStore) readLocked() error {
	data, err := filesystem.ReadFile(s.path, playgroundThreadIndexMaxBytes)
	if err != nil {
		return err.AsError()
	}
	entries, dirty, decodeErr := playgroundThreadIndexDecode(data)
	if decodeErr != nil {
		return decodeErr
	}
	if dirty {
		return fmt.Errorf("thread index is dirty")
	}
	s.entries = entries
	s.reindexLocked()
	s.complete = true
	return nil
}

func (s *playgroundThreadIndexStore) rebuildLocked(owner string, project util.Option[string]) {
	paths, complete := playgroundThreadPaths(s.root, playgroundThreadIndexMaxEntries)

	byId := map[string]playgroundThreadIndexEntry{}
	for _, path := range paths {
		thread, info, ok := playgroundThreadReadMetadata(path)
		if !ok {
			if info != nil && !info.Mode().IsRegular() {
				continue
			}
			thread, ok = playgroundThreadRead(path)
			if !ok {
				complete = false
				continue
			}
			if len(thread.Messages) == 0 {
				continue
			}
		}
		if info == nil {
			var statErr *util.HttpError
			info, statErr = filesystem.Stat(path)
			if statErr != nil {
				complete = false
				continue
			}
		}
		if !playgroundSafeId(thread.Id) {
			complete = false
			continue
		}
		entry := playgroundThreadIndexEntryFromThread(thread, s.root, path)
		playgroundThreadIndexEntryApplyFileInfo(&entry, info)
		if entry.CreatedAt <= 0 || entry.UpdatedAt <= 0 || entry.Revision < 0 || entry.FileSize < 0 || entry.FileModTime < 0 {
			complete = false
			continue
		}
		if current, seen := byId[entry.Id]; seen && !playgroundThreadIndexEntryNewer(entry, current) {
			continue
		}
		byId[entry.Id] = entry
	}

	s.entries = make([]playgroundThreadIndexEntry, 0, len(byId))
	for _, entry := range byId {
		s.entries = append(s.entries, entry)
	}
	s.sortLocked()
	s.complete = complete
	if !complete {
		_ = s.writeLocked(nil, true)
		return
	}
	if writeErr := s.writeLocked(s.entries, false); writeErr != nil {
		log.Warn("Could not write inference thread index %s: %v", s.path, writeErr)
	}
}

func (s *playgroundThreadIndexStore) writeLocked(entries []playgroundThreadIndexEntry, dirty bool) error {
	if !s.complete || s.forceDirty {
		dirty = true
	}
	data := playgroundThreadIndexEncode(entries, dirty)
	if err := filesystem.WriteFileAtomic(s.path, data, 0o660); err != nil {
		return err.AsError()
	}
	return nil
}

func (s *playgroundThreadIndexStore) upsertLocked(entry playgroundThreadIndexEntry) {
	if !playgroundSafeId(entry.Id) || !playgroundThreadIndexStoragePathValid(entry.StoragePath, entry.Id) {
		return
	}
	if s.removedIds[entry.Id] {
		return
	}
	if entry.CreatedAt <= 0 || entry.UpdatedAt <= 0 || entry.Revision < 0 {
		return
	}
	if idx, ok := s.byId[entry.Id]; ok {
		s.entries[idx] = entry
		return
	}
	s.entries = append(s.entries, entry)
}

func (s *playgroundThreadIndexStore) updateMetadataLocked(thread playgroundChatThread) {
	idx, ok := s.byId[thread.Id]
	if !ok {
		return
	}
	entry := &s.entries[idx]
	playgroundThreadIndexEntryApplyThreadMetadata(entry, thread)
}

func (s *playgroundThreadIndexStore) removeByIdLocked(id string) bool {
	idx, ok := s.byId[id]
	if !ok {
		return false
	}
	s.entries = append(s.entries[:idx], s.entries[idx+1:]...)
	s.removedIds[id] = true
	return true
}

func (s *playgroundThreadIndexStore) removeByPathLocked(path string) {
	if path == "" {
		return
	}
	rel, err := filepath.Rel(s.root, path)
	if err != nil {
		return
	}
	rel = filepath.ToSlash(rel)
	for i := 0; i < len(s.entries); i++ {
		if s.entries[i].StoragePath == rel {
			s.removedIds[s.entries[i].Id] = true
			s.entries = append(s.entries[:i], s.entries[i+1:]...)
			return
		}
	}
}

func (s *playgroundThreadIndexStore) sortLocked() {
	sort.SliceStable(s.entries, func(i, j int) bool {
		return playgroundThreadIndexEntryLess(s.entries[i], s.entries[j])
	})
	s.reindexLocked()
}

func (s *playgroundThreadIndexStore) reindexLocked() {
	s.byId = make(map[string]int, len(s.entries))
	for i := range s.entries {
		s.byId[s.entries[i].Id] = i
	}
}

func playgroundThreadIndexEncode(entries []playgroundThreadIndexEntry, dirty bool) []byte {
	payload := util.NewBuffer(bytes.NewBuffer(make([]byte, 0, len(entries)*160)))
	for _, entry := range entries {
		payload.WriteStringVarint(entry.Id)
		payload.WriteStringVarint(entry.Title)
		payload.WriteUvarint(uint64(entry.CreatedAt))
		payload.WriteUvarint(uint64(entry.UpdatedAt))
		payload.WriteUvarint(uint64(entry.Revision))
		payload.WriteStringVarint(entry.RunState)
		payload.WriteStringVarint(entry.WorkbenchId)
		payload.WriteStringVarint(entry.WorkspaceJobId)
		payload.WriteStringVarint(entry.WorkspaceProviderId)
		payload.WriteStringVarint(entry.WorkspaceWorkDir)
		payload.WriteStringVarint(entry.WorkspaceFolderPath)
		payload.WriteStringVarint(entry.WorkspaceFolder)
		payload.WriteStringVarint(entry.StoragePath)
		payload.WriteUvarint(uint64(entry.FileSize))
		payload.WriteUvarint(uint64(entry.FileModTime))
	}
	payloadBytes := payload.Bytes()

	flags := uint64(0)
	if dirty {
		flags |= playgroundThreadIndexFlagDirty
	}

	data := make([]byte, 0, 4+5*10+len(payloadBytes)+playgroundThreadIndexChecksumBytes)
	data = append(data, playgroundThreadIndexMagic...)
	data = binary.AppendUvarint(data, playgroundThreadIndexVersion)
	data = binary.AppendUvarint(data, flags)
	data = binary.AppendUvarint(data, uint64(len(entries)))
	data = binary.AppendUvarint(data, uint64(len(payloadBytes)))
	data = append(data, payloadBytes...)
	sum := sha256.Sum256(data)
	data = append(data, sum[:]...)
	return data
}

func playgroundThreadIndexDecode(data []byte) ([]playgroundThreadIndexEntry, bool, error) {
	minimum := 4 + playgroundThreadIndexChecksumBytes
	if len(data) < minimum {
		return nil, false, fmt.Errorf("thread index is too small")
	}
	if len(data) > playgroundThreadIndexMaxBytes {
		return nil, false, fmt.Errorf("thread index exceeds maximum size")
	}
	if string(data[:4]) != playgroundThreadIndexMagic {
		return nil, false, fmt.Errorf("thread index has invalid magic")
	}

	pos := 4
	version, count := binary.Uvarint(data[pos:])
	if count <= 0 {
		return nil, false, fmt.Errorf("thread index has invalid version")
	}
	pos += count
	if version != playgroundThreadIndexVersion {
		return nil, false, fmt.Errorf("thread index has unsupported version %d", version)
	}

	flags, count := binary.Uvarint(data[pos:])
	if count <= 0 {
		return nil, false, fmt.Errorf("thread index has invalid flags")
	}
	pos += count
	if flags&^uint64(playgroundThreadIndexFlagDirty) != 0 {
		return nil, false, fmt.Errorf("thread index has unsupported flags")
	}

	entryCount, count := binary.Uvarint(data[pos:])
	if count <= 0 {
		return nil, false, fmt.Errorf("thread index has invalid entry count")
	}
	pos += count

	payloadBytes, count := binary.Uvarint(data[pos:])
	if count <= 0 {
		return nil, false, fmt.Errorf("thread index has invalid payload size")
	}
	pos += count

	if payloadBytes != uint64(len(data)-pos-playgroundThreadIndexChecksumBytes) {
		return nil, false, fmt.Errorf("thread index has invalid payload size")
	}
	if entryCount > playgroundThreadIndexMaxEntries {
		return nil, false, fmt.Errorf("thread index has too many entries")
	}
	if entryCount > uint64(payloadBytes/playgroundThreadIndexMinRecordBytes) {
		return nil, false, fmt.Errorf("thread index entry count exceeds payload")
	}

	payloadEnd := pos + int(payloadBytes)
	expected := sha256.Sum256(data[:payloadEnd])
	if !bytes.Equal(expected[:], data[payloadEnd:]) {
		return nil, false, fmt.Errorf("thread index checksum mismatch")
	}
	if flags&playgroundThreadIndexFlagDirty != 0 {
		return nil, true, nil
	}

	decoder := util.NewBufferBytes(data[pos:payloadEnd])
	entries := make([]playgroundThreadIndexEntry, 0, int(entryCount))
	seen := make(map[string]bool, int(entryCount))
	for i := uint64(0); i < entryCount; i++ {
		id := decoder.ReadStringVarintLimited(playgroundThreadIndexMaxIdBytes)
		title := decoder.ReadStringVarintLimited(playgroundThreadIndexMaxTitleBytes)
		createdAtRaw := decoder.ReadUvarint()
		updatedAtRaw := decoder.ReadUvarint()
		revisionRaw := decoder.ReadUvarint()
		runState := decoder.ReadStringVarintLimited(playgroundThreadIndexMaxStateBytes)
		workbenchId := decoder.ReadStringVarintLimited(playgroundThreadIndexMaxIdBytes)
		workspaceJobId := decoder.ReadStringVarintLimited(playgroundThreadIndexMaxIdBytes)
		workspaceProviderId := decoder.ReadStringVarintLimited(playgroundThreadIndexMaxIdBytes)
		workspaceWorkDir := decoder.ReadStringVarintLimited(playgroundThreadIndexMaxPathBytes)
		workspaceFolderPath := decoder.ReadStringVarintLimited(playgroundThreadIndexMaxPathBytes)
		workspaceFolder := decoder.ReadStringVarintLimited(playgroundThreadIndexMaxPathBytes)
		storagePath := decoder.ReadStringVarintLimited(playgroundThreadIndexMaxPathBytes)
		fileSizeRaw := decoder.ReadUvarint()
		fileModTimeRaw := decoder.ReadUvarint()
		if decoder.Error != nil {
			return nil, false, fmt.Errorf("thread index contains an invalid record: %w", decoder.Error)
		}
		createdAt, ok := playgroundThreadIndexUint64ToInt64(createdAtRaw)
		if !ok {
			return nil, false, fmt.Errorf("thread index contains an invalid creation time")
		}
		updatedAt, ok := playgroundThreadIndexUint64ToInt64(updatedAtRaw)
		if !ok {
			return nil, false, fmt.Errorf("thread index contains an invalid update time")
		}
		revision, ok := playgroundThreadIndexUint64ToInt64(revisionRaw)
		if !ok {
			return nil, false, fmt.Errorf("thread index contains an invalid revision")
		}
		fileSize, ok := playgroundThreadIndexUint64ToInt64(fileSizeRaw)
		if !ok {
			return nil, false, fmt.Errorf("thread index contains an invalid file size")
		}
		fileModTime, ok := playgroundThreadIndexUint64ToInt64(fileModTimeRaw)
		if !ok {
			return nil, false, fmt.Errorf("thread index contains an invalid file modification time")
		}
		entry := playgroundThreadIndexEntry{
			Id:                  id,
			Title:               title,
			CreatedAt:           createdAt,
			UpdatedAt:           updatedAt,
			Revision:            revision,
			RunState:            runState,
			WorkbenchId:         workbenchId,
			WorkspaceJobId:      workspaceJobId,
			WorkspaceProviderId: workspaceProviderId,
			WorkspaceWorkDir:    workspaceWorkDir,
			WorkspaceFolderPath: workspaceFolderPath,
			WorkspaceFolder:     workspaceFolder,
			StoragePath:         storagePath,
			FileSize:            fileSize,
			FileModTime:         fileModTime,
		}
		if !playgroundSafeId(entry.Id) || seen[entry.Id] {
			return nil, false, fmt.Errorf("thread index contains an invalid thread id")
		}
		if entry.Title == "" {
			entry.Title = "New thread"
		}
		if entry.CreatedAt <= 0 || entry.UpdatedAt <= 0 || entry.Revision < 0 {
			return nil, false, fmt.Errorf("thread index contains an invalid timestamp or revision")
		}
		if entry.FileSize < 0 || entry.FileModTime < 0 {
			return nil, false, fmt.Errorf("thread index contains an invalid file fingerprint")
		}
		if entry.WorkbenchId != "" && !playgroundSafeId(entry.WorkbenchId) {
			return nil, false, fmt.Errorf("thread index contains an invalid workbench id")
		}
		if !playgroundThreadIndexStoragePathValid(entry.StoragePath, entry.Id) {
			return nil, false, fmt.Errorf("thread index contains an invalid storage path")
		}
		seen[entry.Id] = true
		entries = append(entries, entry)
	}
	if decoder.Error != nil {
		return nil, false, fmt.Errorf("thread index contains an invalid record: %w", decoder.Error)
	}
	if len(decoder.ReadRemainingBytes()) != 0 {
		return nil, false, fmt.Errorf("thread index has trailing payload bytes")
	}
	return entries, false, nil
}

func playgroundThreadIndexEntryFromThread(thread playgroundChatThread, root string, path string) playgroundThreadIndexEntry {
	entry := playgroundThreadIndexEntry{
		Id:              thread.Id,
		Title:           thread.Title,
		CreatedAt:       thread.CreatedAt,
		UpdatedAt:       thread.UpdatedAt,
		Revision:        thread.Revision,
		RunState:        thread.RunState,
		WorkbenchId:     thread.WorkbenchId,
		WorkspaceFolder: thread.WorkspaceFolder,
	}
	playgroundThreadIndexEntryApplyThreadMetadata(&entry, thread)
	if path != "" {
		if rel, err := filepath.Rel(root, path); err == nil {
			rel = filepath.ToSlash(rel)
			if playgroundThreadIndexStoragePathValid(rel, thread.Id) {
				entry.StoragePath = rel
			}
		}
	}
	return entry
}

func playgroundThreadIndexEntryApplyThreadMetadata(entry *playgroundThreadIndexEntry, thread playgroundChatThread) {
	title := thread.Title
	if len(title) > playgroundThreadIndexMaxTitleBytes {
		title = title[:playgroundThreadIndexMaxTitleBytes]
	}
	entry.Title = title
	entry.CreatedAt = thread.CreatedAt
	entry.UpdatedAt = thread.UpdatedAt
	entry.Revision = thread.Revision
	entry.RunState = thread.RunState
	if len(entry.RunState) > playgroundThreadIndexMaxStateBytes {
		entry.RunState = entry.RunState[:playgroundThreadIndexMaxStateBytes]
	}
	entry.WorkbenchId = strings.TrimSpace(thread.WorkbenchId)
	if entry.WorkbenchId != "" && !playgroundSafeId(entry.WorkbenchId) {
		entry.WorkbenchId = ""
	}
	entry.WorkspaceFolder = playgroundThreadIndexClampString(thread.WorkspaceFolder, playgroundThreadIndexMaxPathBytes)
	entry.WorkspaceJobId = playgroundThreadIndexClampString(thread.WorkspaceJobId, playgroundThreadIndexMaxIdBytes)
	entry.WorkspaceProviderId = ""
	entry.WorkspaceWorkDir = ""
	entry.WorkspaceFolderPath = ""
	if thread.Workspace != nil {
		entry.WorkspaceJobId = playgroundThreadIndexClampString(thread.Workspace.JobId, playgroundThreadIndexMaxIdBytes)
		entry.WorkspaceProviderId = playgroundThreadIndexClampString(thread.Workspace.ProviderId, playgroundThreadIndexMaxIdBytes)
		entry.WorkspaceWorkDir = playgroundThreadIndexClampString(thread.Workspace.WorkDir, playgroundThreadIndexMaxPathBytes)
		entry.WorkspaceFolderPath = playgroundThreadIndexClampString(thread.Workspace.FolderPath, playgroundThreadIndexMaxPathBytes)
	}
}

func playgroundThreadIndexClampString(value string, maxBytes int) string {
	if len(value) > maxBytes {
		return value[:maxBytes]
	}
	return value
}

func playgroundThreadIndexEntryApplyFileInfo(entry *playgroundThreadIndexEntry, info os.FileInfo) {
	entry.FileSize = info.Size()
	entry.FileModTime = info.ModTime().UnixNano()
}

func playgroundThreadIndexEntryNewer(candidate playgroundThreadIndexEntry, current playgroundThreadIndexEntry) bool {
	if candidate.UpdatedAt != current.UpdatedAt {
		return candidate.UpdatedAt > current.UpdatedAt
	}
	return candidate.Revision > current.Revision
}

func playgroundThreadIndexEntryLess(a playgroundThreadIndexEntry, b playgroundThreadIndexEntry) bool {
	if a.UpdatedAt != b.UpdatedAt {
		return a.UpdatedAt > b.UpdatedAt
	}
	return a.Id < b.Id
}

func playgroundThreadIndexStoragePathValid(path string, id string) bool {
	if path == "" || filepath.IsAbs(path) {
		return false
	}
	slashed := filepath.ToSlash(path)
	cleaned := filepath.ToSlash(filepath.Clean(filepath.FromSlash(slashed)))
	if cleaned != slashed || cleaned == "." || strings.HasPrefix(cleaned, "../") {
		return false
	}
	parts := strings.Split(cleaned, "/")
	if len(parts) != 4 {
		return false
	}
	if !playgroundIsDigits(parts[0], 4) || !playgroundIsDigits(parts[1], 2) || !playgroundIsDigits(parts[2], 2) {
		return false
	}
	return strings.HasSuffix(parts[len(parts)-1], "-"+id+".json")
}

func playgroundThreadIndexResolvePath(root string, path string, id string) (string, bool) {
	if !playgroundThreadIndexStoragePathValid(path, id) {
		return "", false
	}
	full := filepath.Join(root, filepath.FromSlash(path))
	rel, err := filepath.Rel(root, full)
	if err != nil || filepath.ToSlash(rel) != filepath.ToSlash(path) {
		return "", false
	}
	return full, true
}

func playgroundPathWithinRoot(root string, path string) (string, bool) {
	if root == "" || path == "" || !filepath.IsAbs(path) {
		return "", false
	}
	cleaned := filepath.Clean(path)
	rel, err := filepath.Rel(root, cleaned)
	if err != nil || rel == "." || rel == ".." || filepath.IsAbs(rel) ||
		strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return cleaned, true
}

func playgroundThreadPathWithinRoot(root string, path string, id string) (string, bool) {
	cleaned, ok := playgroundPathWithinRoot(root, path)
	if !ok {
		return "", false
	}
	rel, err := filepath.Rel(root, cleaned)
	if err != nil {
		return "", false
	}
	return playgroundThreadIndexResolvePath(root, filepath.ToSlash(rel), id)
}

func (entry playgroundThreadIndexEntry) thread() playgroundChatThread {
	thread := playgroundChatThread{
		Id:              entry.Id,
		Title:           entry.Title,
		CreatedAt:       entry.CreatedAt,
		UpdatedAt:       entry.UpdatedAt,
		Revision:        entry.Revision,
		RunState:        entry.RunState,
		WorkbenchId:     entry.WorkbenchId,
		WorkspaceFolder: entry.WorkspaceFolder,
		StoragePath:     "",
	}
	if entry.WorkspaceJobId != "" || entry.WorkspaceProviderId != "" || entry.WorkspaceWorkDir != "" || entry.WorkspaceFolderPath != "" {
		thread.Workspace = &playgroundWorkspaceRef{
			JobId:      entry.WorkspaceJobId,
			ProviderId: entry.WorkspaceProviderId,
			WorkDir:    entry.WorkspaceWorkDir,
			FolderPath: entry.WorkspaceFolderPath,
		}
	}
	thread.WorkspaceJobId = entry.WorkspaceJobId
	return thread
}

func playgroundThreadPageLimit(itemsPerPage int) int {
	if itemsPerPage <= 0 {
		return playgroundThreadPageDefault
	}
	if itemsPerPage > playgroundThreadPageMax {
		return playgroundThreadPageMax
	}
	return itemsPerPage
}

func playgroundThreadPageKey(updatedAt int64, id string) string {
	return strconv.FormatInt(updatedAt, 10) + ":" + id
}

func playgroundThreadPageParseKey(key string) (int64, string, bool) {
	updatedRaw, id, ok := strings.Cut(key, ":")
	if !ok || !playgroundSafeId(id) {
		return 0, "", false
	}
	updatedAt, err := strconv.ParseInt(updatedRaw, 10, 64)
	if err != nil || updatedAt <= 0 {
		return 0, "", false
	}
	return updatedAt, id, true
}

func playgroundThreadPageLess(a playgroundChatThread, b playgroundChatThread) bool {
	if a.UpdatedAt != b.UpdatedAt {
		return a.UpdatedAt > b.UpdatedAt
	}
	return a.Id < b.Id
}

func playgroundThreadIndexUint64ToInt64(value uint64) (int64, bool) {
	if value > math.MaxInt64 {
		return 0, false
	}
	return int64(value), true
}
