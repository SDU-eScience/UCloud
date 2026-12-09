package inference

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"

	ctrl "ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/filesystem"
	"ucloud.dk/pkg/integrations/k8s/inference/agentloop"
	"ucloud.dk/shared/pkg/util"
)

type playgroundCachedFile struct {
	ModTimeNano int64
	Size        int64
	Mode        os.FileMode
	Content     []byte
}

type playgroundCachedSkill struct {
	ModTimeNano int64
	Size        int64
	Valid       bool
	Summary     agentloop.AgentSkillSummary
	Body        string
}

var (
	playgroundInstructionsCacheMu sync.RWMutex
	playgroundFileCache           = map[string]playgroundCachedFile{}
	playgroundSkillParseCache     = map[string]playgroundCachedSkill{}
)

type playgroundSkillRecord struct {
	Summary             agentloop.AgentSkillSummary
	InternalDir         string
	SkillFilePath       string
	RelDirFromWorkbench string
}

type playgroundResolvedContext struct {
	Instructions []agentloop.AgentInstructionEntry
	Skills       []playgroundSkillRecord
}

func playgroundReadRegularCachedNoFollow(internalPath string, maxBytes int64) ([]byte, os.FileMode, bool) {
	info, err := filesystem.Stat(internalPath)
	if err != nil || info == nil || !info.Mode().IsRegular() {
		playgroundInstructionsCacheMu.Lock()
		delete(playgroundFileCache, internalPath)
		playgroundInstructionsCacheMu.Unlock()
		return nil, 0, false
	}
	if maxBytes > 0 && info.Size() > maxBytes {
		return nil, 0, false
	}
	modNano := info.ModTime().UnixNano()
	size := info.Size()

	playgroundInstructionsCacheMu.RLock()
	cached, ok := playgroundFileCache[internalPath]
	playgroundInstructionsCacheMu.RUnlock()
	if ok && cached.ModTimeNano == modNano && cached.Size == size && cached.Mode == info.Mode() {
		return cached.Content, cached.Mode, true
	}

	data, readErr := filesystem.ReadFile(internalPath, maxBytes)
	if readErr != nil {
		return nil, 0, false
	}

	playgroundInstructionsCacheMu.Lock()
	if len(playgroundFileCache) > 2048 {
		playgroundFileCache = map[string]playgroundCachedFile{}
	}
	playgroundFileCache[internalPath] = playgroundCachedFile{
		ModTimeNano: modNano,
		Size:        size,
		Mode:        info.Mode(),
		Content:     data,
	}
	playgroundInstructionsCacheMu.Unlock()
	return data, info.Mode(), true
}

func playgroundParseSkillFileCachedNoFollow(skillFilePath string, fallbackName string) (agentloop.AgentSkillSummary, string, bool) {
	info, err := filesystem.Stat(skillFilePath)
	if err != nil || info == nil || !info.Mode().IsRegular() {
		playgroundInstructionsCacheMu.Lock()
		delete(playgroundSkillParseCache, skillFilePath)
		playgroundInstructionsCacheMu.Unlock()
		return agentloop.AgentSkillSummary{}, "", false
	}
	if info.Size() > agentloop.AgentSkillMaxFileBytes {
		return agentloop.AgentSkillSummary{}, "", false
	}
	modNano := info.ModTime().UnixNano()
	size := info.Size()

	playgroundInstructionsCacheMu.RLock()
	cached, ok := playgroundSkillParseCache[skillFilePath]
	playgroundInstructionsCacheMu.RUnlock()
	if ok && cached.ModTimeNano == modNano && cached.Size == size {
		return cached.Summary, cached.Body, cached.Valid
	}

	data, _, readOk := playgroundReadRegularCachedNoFollow(skillFilePath, agentloop.AgentSkillMaxFileBytes)
	if !readOk {
		return agentloop.AgentSkillSummary{}, "", false
	}
	summary, body, valid := agentloop.AgentParseSkillMarkdown(string(data), fallbackName)

	playgroundInstructionsCacheMu.Lock()
	if len(playgroundSkillParseCache) > 2048 {
		playgroundSkillParseCache = map[string]playgroundCachedSkill{}
	}
	playgroundSkillParseCache[skillFilePath] = playgroundCachedSkill{
		ModTimeNano: modNano,
		Size:        size,
		Valid:       valid,
		Summary:     summary,
		Body:        body,
	}
	playgroundInstructionsCacheMu.Unlock()
	return summary, body, valid
}

func playgroundReadScopeInstruction(rootDir string, scope string, labelPrefix string) (agentloop.AgentInstructionEntry, bool) {
	if strings.TrimSpace(rootDir) == "" {
		return agentloop.AgentInstructionEntry{}, false
	}
	for _, filename := range []string{"AGENTS.md", "CLAUDE.md"} {
		candidate := filepath.Join(rootDir, filename)
		data, _, ok := playgroundReadRegularCachedNoFollow(candidate, agentloop.AgentInstructionsMaxFileBytes)
		if !ok {
			continue
		}
		text := strings.TrimSpace(string(data))
		if text == "" {
			continue
		}
		return agentloop.AgentInstructionEntry{
			Scope:   scope,
			Label:   fmt.Sprintf("%s (%s)", labelPrefix, filename),
			Content: text,
		}, true
	}
	return agentloop.AgentInstructionEntry{}, false
}

func playgroundScanSkillsDir(
	baseRoot string,
	relSkillsDir string,
	scope string,
	isWorkbench bool,
	workDir string,
	byName map[string]playgroundSkillRecord,
) {
	if strings.TrimSpace(baseRoot) == "" {
		return
	}
	skillsDir := filepath.Join(baseRoot, filepath.FromSlash(relSkillsDir))
	info, err := filesystem.Stat(skillsDir)
	if err != nil || info == nil || !info.IsDir() {
		return
	}
	names, listErr := filesystem.ListDirNames(skillsDir)
	if listErr != nil || len(names) == 0 {
		return
	}
	sort.Strings(names)
	for _, entryName := range names {
		if strings.HasPrefix(entryName, ".") || strings.Contains(entryName, "/") {
			continue
		}
		entryPath := filepath.Join(skillsDir, entryName)
		entryInfo, statErr := filesystem.Stat(entryPath)
		if statErr != nil || entryInfo == nil || !entryInfo.IsDir() {
			continue
		}
		skillFilePath := filepath.Join(entryPath, "SKILL.md")
		summary, _, ok := playgroundParseSkillFileCachedNoFollow(skillFilePath, entryName)
		if !ok {
			continue
		}
		summary.Scope = scope
		relFromWorkbench := ""
		if isWorkbench {
			relFromWorkbench = filepath.ToSlash(filepath.Join(relSkillsDir, entryName))
			if strings.TrimSpace(workDir) != "" {
				summary.ContainerPath = filepath.Join(workDir, filepath.FromSlash(relFromWorkbench))
			}
		}
		byName[summary.Name] = playgroundSkillRecord{
			Summary:             summary,
			InternalDir:         entryPath,
			SkillFilePath:       skillFilePath,
			RelDirFromWorkbench: relFromWorkbench,
		}
	}
}

func playgroundResolveInstructionsAndSkills(
	owner string,
	project util.Option[string],
	workbenchFolderPath string,
	workDir string,
) playgroundResolvedContext {
	personalInferenceRoot := ""
	if personalBase, _, err := filesystem.InitializeMemberFiles(owner, util.OptNone[string]()); err == nil && personalBase != "" {
		personalInferenceRoot = filepath.Join(personalBase, "Inference")
	}

	sessionInferenceRoot := ""
	if project.Present {
		if sessionBase, _, err := filesystem.InitializeMemberFiles(owner, project); err == nil && sessionBase != "" {
			candidate := filepath.Join(sessionBase, "Inference")
			if candidate != personalInferenceRoot {
				sessionInferenceRoot = candidate
			}
		}
	}

	workbenchRoot := ""
	if strings.TrimSpace(workbenchFolderPath) != "" {
		if internalPath, ok, _ := filesystem.UCloudToInternal(strings.TrimSpace(workbenchFolderPath)); ok && internalPath != "" {
			if info, statErr := filesystem.Stat(internalPath); statErr == nil && info != nil && info.IsDir() {
				workbenchRoot = internalPath
			}
		}
	}

	type rawInst struct {
		entry agentloop.AgentInstructionEntry
		ok    bool
	}
	personalInst, personalOk := playgroundReadScopeInstruction(personalInferenceRoot, "personal", "personal workspace Inference")
	sessionInst, sessionOk := playgroundReadScopeInstruction(sessionInferenceRoot, "session", "project Inference")
	workbenchInst, workbenchOk := playgroundReadScopeInstruction(workbenchRoot, "workbench", "workbench")

	orderedHighestFirst := []rawInst{
		{workbenchInst, workbenchOk},
		{sessionInst, sessionOk},
		{personalInst, personalOk},
	}
	remaining := agentloop.AgentInstructionsMaxTotalBytes
	keptHighestFirst := make([]agentloop.AgentInstructionEntry, 0, 3)
	for _, item := range orderedHighestFirst {
		if !item.ok || remaining <= 0 {
			continue
		}
		content := item.entry.Content
		if len(content) > remaining {
			content = strings.TrimSpace(content[:remaining])
		}
		if content == "" {
			continue
		}
		item.entry.Content = content
		remaining -= len(content)
		keptHighestFirst = append(keptHighestFirst, item.entry)
	}
	instructions := make([]agentloop.AgentInstructionEntry, 0, len(keptHighestFirst))
	for i := len(keptHighestFirst) - 1; i >= 0; i-- {
		instructions = append(instructions, keptHighestFirst[i])
	}

	byName := map[string]playgroundSkillRecord{}
	playgroundScanSkillsDir(personalInferenceRoot, "skills", "personal", false, "", byName)
	playgroundScanSkillsDir(personalInferenceRoot, ".agents/skills", "personal", false, "", byName)
	playgroundScanSkillsDir(sessionInferenceRoot, "skills", "session", false, "", byName)
	playgroundScanSkillsDir(sessionInferenceRoot, ".agents/skills", "session", false, "", byName)
	playgroundScanSkillsDir(workbenchRoot, ".claude/skills", "workbench", true, workDir, byName)
	playgroundScanSkillsDir(workbenchRoot, ".agents/skills", "workbench", true, workDir, byName)

	skills := make([]playgroundSkillRecord, 0, len(byName))
	for _, rec := range byName {
		skills = append(skills, rec)
	}
	sort.Slice(skills, func(i, j int) bool {
		return skills[i].Summary.Name < skills[j].Summary.Name
	})

	return playgroundResolvedContext{
		Instructions: instructions,
		Skills:       skills,
	}
}

func playgroundSkillSummaries(records []playgroundSkillRecord) []agentloop.AgentSkillSummary {
	if len(records) == 0 {
		return nil
	}
	out := make([]agentloop.AgentSkillSummary, 0, len(records))
	for _, rec := range records {
		out = append(out, rec.Summary)
	}
	return out
}

func playgroundHasModelInvocableSkills(skills []agentloop.AgentSkillSummary) bool {
	for _, s := range skills {
		if !s.DisableModelInvocation {
			return true
		}
	}
	return false
}

func playgroundListSkillCompanionFiles(
	skillRoot string,
	includeContent bool,
) ([]string, []agentloop.AgentSkillFile) {
	var paths []string
	var stageFiles []agentloop.AgentSkillFile
	var totalBytes int64

	var walk func(relPrefix string, depth int)
	walk = func(relPrefix string, depth int) {
		if depth > 4 || len(paths) >= agentloop.AgentSkillMaxStageFiles {
			return
		}
		dirPath := skillRoot
		if relPrefix != "" {
			dirPath = filepath.Join(skillRoot, filepath.FromSlash(relPrefix))
		}
		names, err := filesystem.ListDirNames(dirPath)
		if err != nil {
			return
		}
		sort.Strings(names)
		for _, name := range names {
			if len(paths) >= agentloop.AgentSkillMaxStageFiles {
				return
			}
			if name == "" || name == "." || name == ".." || strings.HasPrefix(name, ".") {
				continue
			}
			if relPrefix == "" && name == "SKILL.md" {
				continue
			}
			childRel := name
			if relPrefix != "" {
				childRel = relPrefix + "/" + name
			}
			childPath := filepath.Join(dirPath, name)
			info, statErr := filesystem.Stat(childPath)
			if statErr != nil || info == nil {
				continue
			}
			if info.IsDir() {
				walk(childRel, depth+1)
				continue
			}
			if !info.Mode().IsRegular() {
				continue
			}
			paths = append(paths, childRel)
			if includeContent && totalBytes+info.Size() <= agentloop.AgentSkillMaxStageTotalBytes {
				data, mode, ok := playgroundReadRegularCachedNoFollow(childPath, agentloop.AgentSkillMaxStageTotalBytes-totalBytes)
				if ok {
					totalBytes += int64(len(data))
					stageFiles = append(stageFiles, agentloop.AgentSkillFile{
						RelPath: childRel,
						Mode:    uint32(mode.Perm()),
						Content: data,
					})
				}
			}
		}
	}

	walk("", 0)
	return paths, stageFiles
}

func playgroundLoadSkillForThread(
	owner string,
	project util.Option[string],
	workbenchFolderPath string,
	workDir string,
	skillName string,
	companionFile string,
	includeStageFiles bool,
) (agentloop.AgentSkillLoaded, string, string) {
	name := strings.ToLower(strings.TrimSpace(skillName))
	if !agentloop.AgentSkillNameValid(name) {
		return agentloop.AgentSkillLoaded{}, "", fmt.Sprintf("invalid skill name %q", skillName)
	}
	resolved := playgroundResolveInstructionsAndSkills(owner, project, workbenchFolderPath, workDir)
	var match *playgroundSkillRecord
	for i := range resolved.Skills {
		if resolved.Skills[i].Summary.Name == name {
			match = &resolved.Skills[i]
			break
		}
	}
	if match == nil {
		return agentloop.AgentSkillLoaded{}, "", fmt.Sprintf("skill %q not found", name)
	}

	if strings.TrimSpace(companionFile) != "" {
		cleanRel, ok := agentloop.AgentCleanSkillRelPath(companionFile)
		if !ok {
			return agentloop.AgentSkillLoaded{}, "", fmt.Sprintf("invalid skill file path %q", companionFile)
		}
		targetPath := filepath.Join(match.InternalDir, filepath.FromSlash(cleanRel))
		data, _, readOk := playgroundReadRegularCachedNoFollow(targetPath, agentloop.AgentSkillMaxFileBytes)
		if !readOk {
			return agentloop.AgentSkillLoaded{}, "", fmt.Sprintf("could not read skill file %q in skill %q", cleanRel, name)
		}
		return agentloop.AgentSkillLoaded{}, string(data), ""
	}

	summary, body, ok := playgroundParseSkillFileCachedNoFollow(match.SkillFilePath, name)
	if !ok {
		return agentloop.AgentSkillLoaded{}, "", fmt.Sprintf("skill %q could not be parsed", name)
	}
	summary.Scope = match.Summary.Scope

	shouldStage := includeStageFiles && match.Summary.Scope != "workbench"
	files, stageFiles := playgroundListSkillCompanionFiles(match.InternalDir, shouldStage)

	baseDir := ""
	if match.Summary.Scope == "workbench" && strings.TrimSpace(workDir) != "" && match.RelDirFromWorkbench != "" {
		baseDir = filepath.Join(workDir, filepath.FromSlash(match.RelDirFromWorkbench))
	}

	return agentloop.AgentSkillLoaded{
		Name:        summary.Name,
		Description: summary.Description,
		Scope:       summary.Scope,
		Body:        body,
		BaseDir:     baseDir,
		Files:       files,
		StageFiles:  stageFiles,
	}, "", ""
}

func (app *InferencePlaygroundApp) playgroundResolveSkillWorkDirLocked(
	threadId string,
	wsRef *agentloop.AgentWorkspaceRef,
	hasWorkspaceJob bool,
) string {
	if !hasWorkspaceJob || wsRef == nil {
		return ""
	}
	if strings.TrimSpace(wsRef.WorkDir) != "" {
		return strings.TrimSpace(wsRef.WorkDir)
	}
	if strings.TrimSpace(wsRef.JobId) != "" {
		if job, ok := ctrl.JobRetrieve(wsRef.JobId); ok && job != nil {
			wsCopy := *wsRef
			if strings.TrimSpace(wsCopy.FolderPath) == "" {
				wsCopy.FolderPath = app.playgroundThreadWorkbenchFolderLocked(threadId)
			}
			wsCtx := inferenceAgentBuildWorkspaceContext(job, threadId, &wsCopy)
			if strings.TrimSpace(wsCtx.WorkDir) != "" {
				return strings.TrimSpace(wsCtx.WorkDir)
			}
		}
	}
	return agentloop.AgentDefaultWorkspaceDir
}

func (app *InferencePlaygroundApp) playgroundThreadWorkbenchFolderLocked(threadId string) string {
	if app == nil {
		return ""
	}
	thread, ok := app.threadByIdLocked(threadId)
	if !ok || thread == nil {
		return ""
	}
	if strings.TrimSpace(thread.WorkbenchId) != "" {
		if wb, hasWb := app.workbenchByIdLocked(thread.WorkbenchId); hasWb && strings.TrimSpace(wb.FolderPath) != "" {
			return strings.TrimSpace(wb.FolderPath)
		}
	}
	if strings.TrimSpace(thread.WorkspaceFolder) != "" {
		return strings.TrimSpace(thread.WorkspaceFolder)
	}
	if thread.Workspace != nil && strings.TrimSpace(thread.Workspace.FolderPath) != "" {
		return strings.TrimSpace(thread.Workspace.FolderPath)
	}
	return ""
}

func playgroundParseSkillSlashCommand(rawPrompt string, skills []playgroundSkillRecord) (string, string, bool) {
	trimmed := strings.TrimSpace(rawPrompt)
	if !strings.HasPrefix(trimmed, "/") {
		return "", "", false
	}
	cmd, rest, _ := strings.Cut(trimmed, " ")
	cmdName := strings.ToLower(strings.TrimPrefix(cmd, "/"))
	rest = strings.TrimSpace(rest)

	if cmdName == "skill" {
		if rest == "" {
			return "", "", false
		}
		skillName, trailing, _ := strings.Cut(rest, " ")
		skillName = strings.ToLower(strings.TrimSpace(skillName))
		for _, rec := range skills {
			if rec.Summary.Name == skillName {
				return skillName, strings.TrimSpace(trailing), true
			}
		}
		return "", "", false
	}

	for _, rec := range skills {
		if rec.Summary.Name == cmdName {
			return cmdName, rest, true
		}
	}
	return "", "", false
}

func playgroundFormatInvokedSkillPrompt(loaded agentloop.AgentSkillLoaded, trailingPrompt string) string {
	var b strings.Builder
	b.WriteString(fmt.Sprintf("<skill name=%q scope=%q", loaded.Name, loaded.Scope))
	if strings.TrimSpace(loaded.BaseDir) != "" {
		b.WriteString(fmt.Sprintf(" base_dir=%q", loaded.BaseDir))
	}
	b.WriteString(">\n")
	b.WriteString(loaded.Body)
	if len(loaded.Files) > 0 {
		b.WriteString("\n\nCompanion files: ")
		b.WriteString(strings.Join(loaded.Files, ", "))
	}
	b.WriteString("\n</skill>")
	if strings.TrimSpace(trailingPrompt) != "" {
		b.WriteString("\n\n")
		b.WriteString(strings.TrimSpace(trailingPrompt))
	}
	return b.String()
}

type playgroundCustomizationInstruction struct {
	Scope         string `json:"scope"`
	Label         string `json:"label"`
	Available     bool   `json:"available"`
	Exists        bool   `json:"exists"`
	Filename      string `json:"filename"`
	UCloudPath    string `json:"ucloudPath"`
	Bytes         int    `json:"bytes"`
	Active        bool   `json:"active"`
	Truncated     bool   `json:"truncated"`
	UsingFallback bool   `json:"usingFallback"`
}

type playgroundCustomizationSkill struct {
	Name                   string   `json:"name"`
	Description            string   `json:"description"`
	Scope                  string   `json:"scope"`
	ScopeLabel             string   `json:"scopeLabel"`
	UCloudPath             string   `json:"ucloudPath"`
	DirUCloudPath          string   `json:"dirUCloudPath"`
	DisableModelInvocation bool     `json:"disableModelInvocation"`
	CompanionFiles         []string `json:"companionFiles"`
	OverriddenBy           string   `json:"overriddenBy"`
}

type playgroundCustomizationOverview struct {
	WorkbenchId   string                               `json:"workbenchId"`
	WorkbenchName string                               `json:"workbenchName"`
	HasProject    bool                                 `json:"hasProject"`
	TotalBytes    int                                  `json:"totalBytes"`
	MaxFileBytes  int                                  `json:"maxFileBytes"`
	MaxTotalBytes int                                  `json:"maxTotalBytes"`
	Instructions  []playgroundCustomizationInstruction `json:"instructions"`
	Skills        []playgroundCustomizationSkill       `json:"skills"`
}

type playgroundCustomizationScopeRoots struct {
	Scope        string
	Label        string
	Available    bool
	InternalRoot string
	UCloudRoot   string
	Locked       bool
}

func playgroundCustomizationJoinUCloud(base string, parts ...string) string {
	cleaned := strings.TrimRight(strings.TrimSpace(base), "/")
	if cleaned == "" {
		return ""
	}
	for _, p := range parts {
		p = strings.Trim(strings.TrimSpace(p), "/")
		if p != "" {
			cleaned += "/" + p
		}
	}
	return cleaned
}

func (app *InferencePlaygroundApp) playgroundCustomizationRoots(workbenchId string) (string, string, map[string]playgroundCustomizationScopeRoots) {
	workbenchId = strings.TrimSpace(workbenchId)
	wbName := ""
	wbFolder := ""
	app.mu.Lock()
	if workbenchId != "" {
		if wb, ok := app.workbenchByIdLocked(workbenchId); ok {
			wbName = wb.Name
			wbFolder = strings.TrimSpace(wb.FolderPath)
		}
	}
	owner := app.Owner.CreatedBy
	project := app.Owner.Project
	app.mu.Unlock()

	roots := map[string]playgroundCustomizationScopeRoots{}

	personalRoot := playgroundCustomizationScopeRoots{
		Scope: "personal",
		Label: "Personal workspace",
	}
	if basePath, drive, err := filesystem.InitializeMemberFiles(owner, util.OptNone[string]()); err == nil && basePath != "" && drive != nil {
		personalRoot.Available = true
		personalRoot.InternalRoot = filepath.Join(basePath, "Inference")
		personalRoot.UCloudRoot = "/" + drive.Id + "/Inference"
		personalRoot.Locked = ctrl.ResourceIsLocked(drive.Resource, drive.Specification.Product)
	}
	roots["personal"] = personalRoot

	if project.Present && strings.TrimSpace(project.Value) != "" {
		sessionRoot := playgroundCustomizationScopeRoots{
			Scope: "session",
			Label: "Project Inference",
		}
		if basePath, drive, err := filesystem.InitializeMemberFiles(owner, project); err == nil && basePath != "" && drive != nil {
			candidate := filepath.Join(basePath, "Inference")
			if candidate != personalRoot.InternalRoot {
				sessionRoot.Available = true
				sessionRoot.InternalRoot = candidate
				sessionRoot.UCloudRoot = "/" + drive.Id + "/Inference"
				sessionRoot.Locked = ctrl.ResourceIsLocked(drive.Resource, drive.Specification.Product)
			}
		}
		if sessionRoot.Available {
			roots["session"] = sessionRoot
		}
	}

	wbRoot := playgroundCustomizationScopeRoots{
		Scope: "workbench",
		Label: "Workbench",
	}
	if wbName != "" {
		wbRoot.Label = wbName
	}
	if wbFolder != "" {
		if internalPath, ok, _ := filesystem.UCloudToInternal(wbFolder); ok && internalPath != "" {
			if info, statErr := filesystem.Stat(internalPath); statErr == nil && info != nil && info.IsDir() {
				wbRoot.Available = true
				wbRoot.InternalRoot = internalPath
				wbRoot.UCloudRoot = strings.TrimRight(wbFolder, "/")
			}
		}
	}
	roots["workbench"] = wbRoot

	return workbenchId, wbName, roots
}

func playgroundCustomizationScanScopeSkills(
	root playgroundCustomizationScopeRoots,
	relSkillsDir string,
	out *[]playgroundCustomizationSkill,
	seenInScope map[string]int,
) {
	if !root.Available || root.InternalRoot == "" {
		return
	}
	skillsDir := filepath.Join(root.InternalRoot, filepath.FromSlash(relSkillsDir))
	info, err := filesystem.Stat(skillsDir)
	if err != nil || info == nil || !info.IsDir() {
		return
	}
	names, listErr := filesystem.ListDirNames(skillsDir)
	if listErr != nil || len(names) == 0 {
		return
	}
	sort.Strings(names)
	for _, entryName := range names {
		if strings.HasPrefix(entryName, ".") || strings.Contains(entryName, "/") {
			continue
		}
		entryPath := filepath.Join(skillsDir, entryName)
		entryInfo, statErr := filesystem.Stat(entryPath)
		if statErr != nil || entryInfo == nil || !entryInfo.IsDir() {
			continue
		}
		skillFilePath := filepath.Join(entryPath, "SKILL.md")
		summary, _, ok := playgroundParseSkillFileCachedNoFollow(skillFilePath, entryName)
		if !ok {
			continue
		}
		companions, _ := playgroundListSkillCompanionFiles(entryPath, false)
		if companions == nil {
			companions = []string{}
		}
		item := playgroundCustomizationSkill{
			Name:                   summary.Name,
			Description:            summary.Description,
			Scope:                  root.Scope,
			ScopeLabel:             root.Label,
			UCloudPath:             playgroundCustomizationJoinUCloud(root.UCloudRoot, relSkillsDir, entryName, "SKILL.md"),
			DirUCloudPath:          playgroundCustomizationJoinUCloud(root.UCloudRoot, relSkillsDir, entryName),
			DisableModelInvocation: summary.DisableModelInvocation,
			CompanionFiles:         companions,
		}
		if prevIdx, exists := seenInScope[summary.Name]; exists {
			(*out)[prevIdx] = item
		} else {
			seenInScope[summary.Name] = len(*out)
			*out = append(*out, item)
		}
	}
}

func (app *InferencePlaygroundApp) playgroundCustomizationListRpc(workbenchId string) (string, error) {
	wbId, wbName, roots := app.playgroundCustomizationRoots(workbenchId)
	_, hasProject := roots["session"]

	scopeOrder := []string{"workbench"}
	if hasProject {
		scopeOrder = append(scopeOrder, "session")
	}
	scopeOrder = append(scopeOrder, "personal")

	remaining := agentloop.AgentInstructionsMaxTotalBytes
	totalBytes := 0
	instructions := make([]playgroundCustomizationInstruction, 0, len(scopeOrder))
	for _, scope := range scopeOrder {
		root := roots[scope]
		entry := playgroundCustomizationInstruction{
			Scope:      scope,
			Label:      root.Label,
			Available:  root.Available,
			Filename:   "AGENTS.md",
			UCloudPath: playgroundCustomizationJoinUCloud(root.UCloudRoot, "AGENTS.md"),
		}
		if root.Available {
			for _, candidate := range []string{"AGENTS.md", "CLAUDE.md"} {
				p := filepath.Join(root.InternalRoot, candidate)
				data, _, ok := playgroundReadRegularCachedNoFollow(p, agentloop.AgentInstructionsMaxFileBytes)
				if !ok {
					continue
				}
				trimmed := strings.TrimSpace(string(data))
				entry.Exists = true
				entry.Filename = candidate
				entry.UCloudPath = playgroundCustomizationJoinUCloud(root.UCloudRoot, candidate)
				entry.UsingFallback = candidate != "AGENTS.md"
				entry.Bytes = len(trimmed)
				if trimmed != "" && remaining > 0 {
					entry.Active = true
					if len(trimmed) > remaining {
						entry.Truncated = true
						totalBytes += remaining
						remaining = 0
					} else {
						totalBytes += len(trimmed)
						remaining -= len(trimmed)
					}
				}
				break
			}
		}
		instructions = append(instructions, entry)
	}

	var allSkills []playgroundCustomizationSkill
	winningScope := map[string]string{}

	scanOrder := []struct {
		scope string
		dirs  []string
	}{
		{scope: "workbench", dirs: []string{".claude/skills", ".agents/skills"}},
		{scope: "session", dirs: []string{"skills", ".agents/skills"}},
		{scope: "personal", dirs: []string{"skills", ".agents/skills"}},
	}
	for _, group := range scanOrder {
		root, ok := roots[group.scope]
		if !ok || !root.Available {
			continue
		}
		var scopeItems []playgroundCustomizationSkill
		seenInScope := map[string]int{}
		for _, dir := range group.dirs {
			playgroundCustomizationScanScopeSkills(root, dir, &scopeItems, seenInScope)
		}
		for i := range scopeItems {
			if winner, shadowed := winningScope[scopeItems[i].Name]; shadowed {
				scopeItems[i].OverriddenBy = winner
			} else {
				winningScope[scopeItems[i].Name] = root.Label
			}
		}
		allSkills = append(allSkills, scopeItems...)
	}

	scopeRank := func(scope string) int {
		switch scope {
		case "workbench":
			return 0
		case "session":
			return 1
		default:
			return 2
		}
	}
	sort.Slice(allSkills, func(i, j int) bool {
		if allSkills[i].Name != allSkills[j].Name {
			return allSkills[i].Name < allSkills[j].Name
		}
		return scopeRank(allSkills[i].Scope) < scopeRank(allSkills[j].Scope)
	})

	overview := playgroundCustomizationOverview{
		WorkbenchId:   wbId,
		WorkbenchName: wbName,
		HasProject:    hasProject,
		TotalBytes:    totalBytes,
		MaxFileBytes:  agentloop.AgentInstructionsMaxFileBytes,
		MaxTotalBytes: agentloop.AgentInstructionsMaxTotalBytes,
		Instructions:  instructions,
		Skills:        allSkills,
	}
	if overview.Skills == nil {
		overview.Skills = []playgroundCustomizationSkill{}
	}
	encoded, err := json.Marshal(overview)
	if err != nil {
		return "", err
	}
	return string(encoded), nil
}

func playgroundCustomizationFindExistingSkillPath(root playgroundCustomizationScopeRoots, skillName string) (string, string, string, bool) {
	dirs := []string{".agents/skills", "skills"}
	if root.Scope == "workbench" {
		dirs = []string{".agents/skills", ".claude/skills"}
	}
	for _, relDir := range dirs {
		skillsDir := filepath.Join(root.InternalRoot, filepath.FromSlash(relDir))
		names, err := filesystem.ListDirNames(skillsDir)
		if err != nil {
			continue
		}
		sort.Strings(names)
		for _, entryName := range names {
			if strings.HasPrefix(entryName, ".") || strings.Contains(entryName, "/") {
				continue
			}
			entryPath := filepath.Join(skillsDir, entryName)
			info, statErr := filesystem.Stat(entryPath)
			if statErr != nil || info == nil || !info.IsDir() {
				continue
			}
			skillFile := filepath.Join(entryPath, "SKILL.md")
			summary, _, ok := playgroundParseSkillFileCachedNoFollow(skillFile, entryName)
			if ok && summary.Name == skillName {
				return skillFile, entryPath, playgroundCustomizationJoinUCloud(root.UCloudRoot, relDir, entryName, "SKILL.md"), true
			}
		}
	}
	return "", "", "", false
}

func playgroundCustomizationResolveTarget(
	roots map[string]playgroundCustomizationScopeRoots,
	scope string,
	kind string,
	skillName string,
	forWrite bool,
) (string, string, string, string, error) {
	scope = strings.ToLower(strings.TrimSpace(scope))
	kind = strings.ToLower(strings.TrimSpace(kind))
	root, ok := roots[scope]
	if !ok || !root.Available {
		return "", "", "", "", fmt.Errorf("scope %q is not available", scope)
	}
	if forWrite && root.Locked {
		return "", "", "", "", fmt.Errorf("storage for %s is locked", root.Label)
	}

	switch kind {
	case "instruction":
		for _, candidate := range []string{"AGENTS.md", "CLAUDE.md"} {
			p := filepath.Join(root.InternalRoot, candidate)
			if info, err := filesystem.Stat(p); err == nil && info != nil && info.Mode().IsRegular() {
				return p, root.InternalRoot, playgroundCustomizationJoinUCloud(root.UCloudRoot, candidate), candidate, nil
			}
		}
		p := filepath.Join(root.InternalRoot, "AGENTS.md")
		return p, root.InternalRoot, playgroundCustomizationJoinUCloud(root.UCloudRoot, "AGENTS.md"), "AGENTS.md", nil

	case "skill":
		name := strings.ToLower(strings.TrimSpace(skillName))
		if !agentloop.AgentSkillNameValid(name) {
			return "", "", "", "", fmt.Errorf("skill name must be lowercase letters, digits, and single hyphens")
		}
		if existingFile, existingDir, existingUCloud, found := playgroundCustomizationFindExistingSkillPath(root, name); found {
			return existingFile, existingDir, existingUCloud, "SKILL.md", nil
		}
		defaultRel := "skills"
		if scope == "workbench" {
			defaultRel = ".agents/skills"
		}
		dir := filepath.Join(root.InternalRoot, filepath.FromSlash(defaultRel), name)
		filePath := filepath.Join(dir, "SKILL.md")
		ucloudPath := playgroundCustomizationJoinUCloud(root.UCloudRoot, defaultRel, name, "SKILL.md")
		return filePath, dir, ucloudPath, "SKILL.md", nil

	default:
		return "", "", "", "", fmt.Errorf("unsupported customization kind %q", kind)
	}
}

func (app *InferencePlaygroundApp) playgroundCustomizationReadFileRpc(
	scope string,
	workbenchId string,
	kind string,
	skillName string,
) (bool, string, string, string, error) {
	_, _, roots := app.playgroundCustomizationRoots(workbenchId)
	filePath, _, ucloudPath, filename, err := playgroundCustomizationResolveTarget(roots, scope, kind, skillName, false)
	if err != nil {
		return false, "", "", "", err
	}
	maxBytes := int64(agentloop.AgentInstructionsMaxFileBytes)
	if strings.EqualFold(strings.TrimSpace(kind), "skill") {
		maxBytes = agentloop.AgentSkillMaxFileBytes
	}
	info, statErr := filesystem.Stat(filePath)
	if statErr != nil || info == nil {
		return false, "", ucloudPath, filename, nil
	}
	if !info.Mode().IsRegular() {
		return false, "", ucloudPath, filename, fmt.Errorf("target path is not a regular file")
	}
	data, readErr := filesystem.ReadFile(filePath, maxBytes)
	if readErr != nil {
		return false, "", ucloudPath, filename, readErr
	}
	return true, string(data), ucloudPath, filename, nil
}

func (app *InferencePlaygroundApp) playgroundCustomizationSaveFileRpc(
	scope string,
	workbenchId string,
	kind string,
	skillName string,
	content string,
) (string, int64, error) {
	kind = strings.ToLower(strings.TrimSpace(kind))
	maxBytes := agentloop.AgentInstructionsMaxFileBytes
	if kind == "skill" {
		maxBytes = agentloop.AgentSkillMaxFileBytes
	}
	if len(content) > maxBytes {
		return "", 0, fmt.Errorf("file exceeds maximum size of %d bytes", maxBytes)
	}
	if kind == "skill" {
		if _, _, valid := agentloop.AgentParseSkillMarkdown(content, strings.ToLower(strings.TrimSpace(skillName))); !valid {
			return "", 0, fmt.Errorf("SKILL.md must include YAML frontmatter with a valid description")
		}
	}

	_, _, roots := app.playgroundCustomizationRoots(workbenchId)
	filePath, parentDir, ucloudPath, _, err := playgroundCustomizationResolveTarget(roots, scope, kind, skillName, true)
	if err != nil {
		return "", 0, err
	}
	if createErr := filesystem.DoCreateFolder(parentDir); createErr != nil {
		return "", 0, fmt.Errorf("failed to create directory: %w", createErr)
	}
	dirInfo, dirStatErr := filesystem.Stat(parentDir)
	if dirStatErr != nil || dirInfo == nil || !dirInfo.IsDir() {
		return "", 0, fmt.Errorf("target directory is invalid")
	}
	if existingInfo, statErr := filesystem.Stat(filePath); statErr == nil && existingInfo != nil {
		if !existingInfo.Mode().IsRegular() {
			return "", 0, fmt.Errorf("target path is not a regular file")
		}
	} else if statErr != nil {
		if names, listErr := filesystem.ListDirNames(parentDir); listErr == nil && slices.Contains(names, filepath.Base(filePath)) {
			return "", 0, fmt.Errorf("target path cannot be written safely")
		}
	}

	data := []byte(content)
	if writeErr := filesystem.WriteFileAtomic(filePath, data, 0660); writeErr != nil {
		return "", 0, fmt.Errorf("failed to save file: %w", writeErr)
	}

	playgroundInstructionsCacheMu.Lock()
	delete(playgroundFileCache, filePath)
	delete(playgroundSkillParseCache, filePath)
	playgroundInstructionsCacheMu.Unlock()

	return ucloudPath, int64(len(data)), nil
}

func (app *InferencePlaygroundApp) playgroundCustomizationEnsureSkillsDirRpc(
	scope string,
	workbenchId string,
) (string, error) {
	scope = strings.ToLower(strings.TrimSpace(scope))
	_, _, roots := app.playgroundCustomizationRoots(workbenchId)
	root, ok := roots[scope]
	if !ok || !root.Available {
		return "", fmt.Errorf("scope %q is not available", scope)
	}
	if root.Locked {
		return "", fmt.Errorf("storage for %s is locked", root.Label)
	}
	relSkillsDir := "skills"
	if scope == "workbench" {
		relSkillsDir = ".agents/skills"
	}
	dir := filepath.Join(root.InternalRoot, filepath.FromSlash(relSkillsDir))
	if createErr := filesystem.DoCreateFolder(dir); createErr != nil {
		return "", fmt.Errorf("failed to create directory: %w", createErr.Why)
	}
	return playgroundCustomizationJoinUCloud(root.UCloudRoot, relSkillsDir), nil
}

func (app *InferencePlaygroundApp) playgroundCustomizationDeleteFileRpc(
	scope string,
	workbenchId string,
	kind string,
	skillName string,
) error {
	kind = strings.ToLower(strings.TrimSpace(kind))
	_, _, roots := app.playgroundCustomizationRoots(workbenchId)
	filePath, parentDir, _, _, err := playgroundCustomizationResolveTarget(roots, scope, kind, skillName, true)
	if err != nil {
		return err
	}

	target := filePath
	if kind == "skill" {
		target = parentDir
	}

	info, statErr := filesystem.Stat(target)
	if statErr != nil || info == nil {
		return fmt.Errorf("nothing to delete for this %s", kind)
	}

	if kind == "skill" {
		if !info.IsDir() {
			return fmt.Errorf("skill path is not a directory")
		}
		if removeErr := os.RemoveAll(target); removeErr != nil {
			return fmt.Errorf("failed to delete skill: %w", removeErr)
		}
	} else {
		if !info.Mode().IsRegular() {
			return fmt.Errorf("target path is not a regular file")
		}
		if removeErr := os.Remove(target); removeErr != nil {
			return fmt.Errorf("failed to delete file: %w", removeErr)
		}
	}

	playgroundInstructionsCacheMu.Lock()
	prefix := target + string(filepath.Separator)
	for key := range playgroundFileCache {
		if key == target || strings.HasPrefix(key, prefix) {
			delete(playgroundFileCache, key)
		}
	}
	for key := range playgroundSkillParseCache {
		if key == target || strings.HasPrefix(key, prefix) {
			delete(playgroundSkillParseCache, key)
		}
	}
	playgroundInstructionsCacheMu.Unlock()

	return nil
}
