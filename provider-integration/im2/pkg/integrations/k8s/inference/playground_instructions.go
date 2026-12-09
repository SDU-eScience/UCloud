package inference

import (
	"fmt"
	"net/http"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"

	ctrl "ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/filesystem"
	job_introspection "ucloud.dk/pkg/integrations/k8s/job-introspection"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
)

const (
	playgroundInstructionsMaxFileBytes  = 32 * 1024
	playgroundInstructionsMaxTotalBytes = 64 * 1024
	playgroundSkillMaxFileBytes         = 128 * 1024
	playgroundSkillMaxCompanionDepth    = 4
	playgroundSkillMaxCompanionFiles    = 100
	playgroundSkillMaxStageBytes        = 10 * 1024 * 1024
	playgroundInstructionsCacheMax      = 1024
)

type playgroundInstructionEntry struct {
	Scope   string `json:"scope"`
	Label   string `json:"label"`
	Content string `json:"content"`
}

type playgroundSkillSummary struct {
	Name                   string `json:"name"`
	Description            string `json:"description"`
	Scope                  string `json:"scope"`
	DisableModelInvocation bool   `json:"disableModelInvocation,omitempty"`
}

type playgroundSkillLoaded struct {
	Name                   string
	Description            string
	Scope                  string
	Body                   string
	BaseDir                string
	Files                  []string
	StageFiles             []job_introspection.AgentStageFile
	DisableModelInvocation bool
	InternalDir            string
	UCloudDir              string
	UCloudPath             string
}

type playgroundResolvedCustomizations struct {
	Instructions []playgroundInstructionEntry
	Skills       []playgroundSkillLoaded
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

type playgroundCustomizationScopeRoot struct {
	Scope        string
	Label        string
	Available    bool
	InternalRoot string
	UCloudRoot   string
	Locked       bool
	SkillDirs    []string
}

type playgroundCachedFile struct {
	modUnixNano int64
	size        int64
	data        []byte
}

var (
	playgroundSkillNameRe = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
	playgroundFileCacheMu sync.Mutex
	playgroundFileCache   = map[string]playgroundCachedFile{}
)

func playgroundSkillNameValid(name string) bool {
	return len(name) > 0 && len(name) <= 64 && playgroundSkillNameRe.MatchString(name)
}

func playgroundParseSkillMarkdown(raw string) (string, string, bool, string, bool) {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	if !strings.HasPrefix(normalized, "---\n") {
		return "", "", false, "", false
	}
	rest := normalized[len("---\n"):]
	endIdx := strings.Index(rest, "\n---\n")
	bodyOffset := 5
	if endIdx < 0 {
		if strings.HasSuffix(rest, "\n---") {
			endIdx = len(rest) - 4
			bodyOffset = 4
		} else {
			return "", "", false, "", false
		}
	}
	frontmatter := rest[:endIdx]
	body := strings.TrimSpace(rest[endIdx+bodyOffset:])

	var name, description string
	var disableModel bool
	for _, line := range strings.Split(frontmatter, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		key, val, ok := strings.Cut(trimmed, ":")
		if !ok {
			continue
		}
		key = strings.ToLower(strings.TrimSpace(key))
		val = strings.TrimSpace(val)
		if len(val) >= 2 && ((val[0] == '"' && val[len(val)-1] == '"') || (val[0] == '\'' && val[len(val)-1] == '\'')) {
			val = val[1 : len(val)-1]
		}
		switch key {
		case "name":
			name = strings.TrimSpace(val)
		case "description":
			description = strings.TrimSpace(val)
		case "disable-model-invocation":
			disableModel = strings.EqualFold(val, "true")
		}
	}
	if !playgroundSkillNameValid(name) || description == "" {
		return "", "", false, "", false
	}
	return name, description, disableModel, body, true
}

func playgroundReadCachedRegular(filePath string, maxBytes int64) ([]byte, bool) {
	info, err := filesystem.Stat(filePath)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxBytes {
		return nil, false
	}
	modNano := info.ModTime().UnixNano()
	size := info.Size()

	playgroundFileCacheMu.Lock()
	if cached, ok := playgroundFileCache[filePath]; ok && cached.modUnixNano == modNano && cached.size == size {
		playgroundFileCacheMu.Unlock()
		return cached.data, true
	}
	playgroundFileCacheMu.Unlock()

	data, readErr := filesystem.ReadFile(filePath, maxBytes)
	if readErr != nil {
		return nil, false
	}
	playgroundFileCacheMu.Lock()
	if len(playgroundFileCache) >= playgroundInstructionsCacheMax {
		clear(playgroundFileCache)
	}
	playgroundFileCache[filePath] = playgroundCachedFile{modUnixNano: modNano, size: size, data: data}
	playgroundFileCacheMu.Unlock()
	return data, true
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

func playgroundResolveScopeRoots(owner orcapi.ResourceOwner, workbenchFolder string) []playgroundCustomizationScopeRoot {
	roots := make([]playgroundCustomizationScopeRoot, 0, 3)

	personal := playgroundCustomizationScopeRoot{
		Scope:     "personal",
		Label:     "Personal",
		SkillDirs: []string{"skills", ".agents/skills"},
	}
	if base, drive, err := filesystem.InitializeMemberFiles(owner.CreatedBy, util.OptNone[string]()); err == nil {
		personal.Available = true
		personal.InternalRoot = filepath.Join(base, "Inference")
		if drive != nil {
			personal.Locked = ctrl.ResourceIsLocked(drive.Resource, drive.Specification.Product)
			if uPath, ok := filesystem.InternalToUCloudWithDrive(drive, personal.InternalRoot); ok {
				personal.UCloudRoot = uPath
			}
		}
	}
	roots = append(roots, personal)

	session := playgroundCustomizationScopeRoot{
		Scope:     "session",
		Label:     "Project",
		SkillDirs: []string{"skills", ".agents/skills"},
	}
	if owner.Project.Present {
		if base, drive, err := filesystem.InitializeMemberFiles(owner.CreatedBy, owner.Project); err == nil {
			session.Available = true
			session.InternalRoot = filepath.Join(base, "Inference")
			if drive != nil {
				session.Locked = ctrl.ResourceIsLocked(drive.Resource, drive.Specification.Product)
				if uPath, ok := filesystem.InternalToUCloudWithDrive(drive, session.InternalRoot); ok {
					session.UCloudRoot = uPath
				}
			}
		}
	}
	roots = append(roots, session)

	workbench := playgroundCustomizationScopeRoot{
		Scope:     "workbench",
		Label:     "Workbench",
		SkillDirs: []string{".claude/skills", ".agents/skills"},
	}
	if strings.TrimSpace(workbenchFolder) != "" {
		if internalPath, drive, ok := playgroundResolveAuthorizedUCloudPath(owner, workbenchFolder, true); ok && playgroundIsDir(internalPath) {
			workbench.Available = true
			workbench.InternalRoot = internalPath
			workbench.UCloudRoot = strings.TrimRight(strings.TrimSpace(workbenchFolder), "/")
			workbench.Locked = ctrl.ResourceIsLocked(drive.Resource, drive.Specification.Product)
		}
	}
	roots = append(roots, workbench)
	return roots
}

func playgroundReadScopeInstructionFile(root playgroundCustomizationScopeRoot) (filename string, content string, exists bool, usingFallback bool) {
	if !root.Available || root.InternalRoot == "" {
		return "", "", false, false
	}
	for i, candidate := range []string{"AGENTS.md", "CLAUDE.md"} {
		data, ok := playgroundReadCachedRegular(filepath.Join(root.InternalRoot, candidate), playgroundInstructionsMaxFileBytes)
		if !ok {
			continue
		}
		return candidate, string(data), true, i > 0
	}
	return "", "", false, false
}

func playgroundScanScopeSkills(root playgroundCustomizationScopeRoot, workDir string) []playgroundSkillLoaded {
	if !root.Available || root.InternalRoot == "" {
		return nil
	}
	byName := map[string]playgroundSkillLoaded{}
	for _, relDir := range root.SkillDirs {
		dirPath := filepath.Join(root.InternalRoot, filepath.FromSlash(relDir))
		if !playgroundIsDir(dirPath) {
			continue
		}
		for _, child := range playgroundSortedChildren(dirPath, false) {
			if strings.HasPrefix(child, ".") {
				continue
			}
			skillDir := filepath.Join(dirPath, child)
			if !playgroundIsDir(skillDir) {
				continue
			}
			data, ok := playgroundReadCachedRegular(filepath.Join(skillDir, "SKILL.md"), playgroundSkillMaxFileBytes)
			if !ok {
				continue
			}
			name, desc, disableModel, body, valid := playgroundParseSkillMarkdown(string(data))
			if !valid {
				continue
			}
			uDir := playgroundCustomizationJoinUCloud(root.UCloudRoot, relDir, child)
			uPath := playgroundCustomizationJoinUCloud(uDir, "SKILL.md")
			baseDir := ""
			if root.Scope == "workbench" && strings.TrimSpace(workDir) != "" {
				baseDir = filepath.Join(strings.TrimSpace(workDir), filepath.FromSlash(relDir), child)
			}
			byName[name] = playgroundSkillLoaded{
				Name:                   name,
				Description:            desc,
				Scope:                  root.Scope,
				Body:                   body,
				BaseDir:                baseDir,
				DisableModelInvocation: disableModel,
				InternalDir:            skillDir,
				UCloudDir:              uDir,
				UCloudPath:             uPath,
			}
		}
	}
	result := make([]playgroundSkillLoaded, 0, len(byName))
	for _, skill := range byName {
		result = append(result, skill)
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Name < result[j].Name })
	return result
}

func playgroundResolveInstructionsAndSkills(owner orcapi.ResourceOwner, workbenchFolder string, workDir string) playgroundResolvedCustomizations {
	roots := playgroundResolveScopeRoots(owner, workbenchFolder)
	type rawInst struct {
		scope   string
		label   string
		content string
	}
	var rawList []rawInst
	for _, root := range roots {
		filename, content, exists, _ := playgroundReadScopeInstructionFile(root)
		if !exists {
			continue
		}
		trimmed := strings.TrimSpace(content)
		if trimmed == "" {
			continue
		}
		rawList = append(rawList, rawInst{
			scope:   root.Scope,
			label:   root.Label + " (" + filename + ")",
			content: trimmed,
		})
	}

	remaining := playgroundInstructionsMaxTotalBytes
	kept := make([]playgroundInstructionEntry, 0, len(rawList))
	for i := len(rawList) - 1; i >= 0 && remaining > 0; i-- {
		item := rawList[i]
		text := item.content
		if len(text) > remaining {
			text = strings.ToValidUTF8(text[:remaining], "")
		}
		remaining -= len(text)
		kept = append(kept, playgroundInstructionEntry{
			Scope:   item.scope,
			Label:   item.label,
			Content: text,
		})
	}
	for i, j := 0, len(kept)-1; i < j; i, j = i+1, j-1 {
		kept[i], kept[j] = kept[j], kept[i]
	}

	skillsByName := map[string]playgroundSkillLoaded{}
	for _, root := range roots {
		for _, skill := range playgroundScanScopeSkills(root, workDir) {
			skillsByName[skill.Name] = skill
		}
	}
	skills := make([]playgroundSkillLoaded, 0, len(skillsByName))
	for _, skill := range skillsByName {
		skills = append(skills, skill)
	}
	sort.Slice(skills, func(i, j int) bool { return skills[i].Name < skills[j].Name })

	return playgroundResolvedCustomizations{
		Instructions: kept,
		Skills:       skills,
	}
}

func playgroundSkillSummaries(skills []playgroundSkillLoaded) []playgroundSkillSummary {
	out := make([]playgroundSkillSummary, 0, len(skills))
	for _, s := range skills {
		out = append(out, playgroundSkillSummary{
			Name:                   s.Name,
			Description:            s.Description,
			Scope:                  s.Scope,
			DisableModelInvocation: s.DisableModelInvocation,
		})
	}
	return out
}

func playgroundListSkillCompanions(skillDir string, includeBytes bool) ([]string, []job_introspection.AgentStageFile) {
	var files []string
	var stageFiles []job_introspection.AgentStageFile
	var totalBytes int64
	var walk func(dir string, relPrefix string, depth int)
	walk = func(dir string, relPrefix string, depth int) {
		if depth > playgroundSkillMaxCompanionDepth || len(files) >= playgroundSkillMaxCompanionFiles {
			return
		}
		for _, name := range playgroundSortedChildren(dir, false) {
			if strings.HasPrefix(name, ".") {
				continue
			}
			rel := name
			if relPrefix != "" {
				rel = path.Join(relPrefix, name)
			}
			if rel == "SKILL.md" {
				continue
			}
			full := filepath.Join(dir, name)
			info, err := filesystem.Stat(full)
			if err != nil {
				continue
			}
			if info.IsDir() {
				walk(full, rel, depth+1)
				continue
			}
			if !info.Mode().IsRegular() {
				continue
			}
			files = append(files, rel)
			if includeBytes && totalBytes+info.Size() <= playgroundSkillMaxStageBytes {
				if data, readErr := filesystem.ReadFile(full, playgroundSkillMaxStageBytes-totalBytes); readErr == nil {
					totalBytes += int64(len(data))
					stageFiles = append(stageFiles, job_introspection.AgentStageFile{
						RelPath: rel,
						Content: data,
						Mode:    uint32(info.Mode().Perm()),
					})
				}
			}
			if len(files) >= playgroundSkillMaxCompanionFiles {
				return
			}
		}
	}
	walk(skillDir, "", 0)
	return files, stageFiles
}

func playgroundLoadSkillByName(owner orcapi.ResourceOwner, workbenchFolder string, workDir string, name string, needStageBytes bool) (playgroundSkillLoaded, bool) {
	name = strings.TrimSpace(name)
	if !playgroundSkillNameValid(name) {
		return playgroundSkillLoaded{}, false
	}
	resolved := playgroundResolveInstructionsAndSkills(owner, workbenchFolder, workDir)
	for _, skill := range resolved.Skills {
		if skill.Name != name {
			continue
		}
		stageBytes := needStageBytes && skill.Scope != "workbench"
		files, stageFiles := playgroundListSkillCompanions(skill.InternalDir, stageBytes)
		skill.Files = files
		skill.StageFiles = stageFiles
		return skill, true
	}
	return playgroundSkillLoaded{}, false
}

func playgroundParseSkillSlashCommand(prompt string) (string, string, bool) {
	trimmed := strings.TrimSpace(prompt)
	if !strings.HasPrefix(trimmed, "/") {
		return "", "", false
	}
	rest := trimmed[1:]
	idx := strings.IndexAny(rest, " \t\r\n")
	var name, trailing string
	if idx < 0 {
		name = rest
	} else {
		name = rest[:idx]
		trailing = strings.TrimSpace(rest[idx:])
	}
	if !playgroundSkillNameValid(name) {
		return "", "", false
	}
	return name, trailing, true
}

func playgroundFormatInvokedSkillPrompt(loaded playgroundSkillLoaded, trailingPrompt string) string {
	var b strings.Builder
	b.WriteString("<skill name=\"")
	b.WriteString(loaded.Name)
	b.WriteString("\"")
	if loaded.BaseDir != "" {
		b.WriteString(" base_dir=\"")
		b.WriteString(loaded.BaseDir)
		b.WriteString("\"")
	}
	b.WriteString(">\n")
	b.WriteString(loaded.Body)
	if len(loaded.Files) > 0 {
		b.WriteString("\n\nCompanion files:\n")
		for _, f := range loaded.Files {
			b.WriteString("- ")
			b.WriteString(f)
			b.WriteString("\n")
		}
	}
	b.WriteString("\n</skill>")
	if strings.TrimSpace(trailingPrompt) != "" {
		b.WriteString("\n\n")
		b.WriteString(strings.TrimSpace(trailingPrompt))
	}
	return b.String()
}

func (app *InferencePlaygroundApp) playgroundCustomizationScopeMap(workbenchId string) (string, string, []playgroundCustomizationScopeRoot, map[string]playgroundCustomizationScopeRoot) {
	workbenchId = strings.TrimSpace(workbenchId)
	wbName, wbFolder := "", ""
	app.mu.Lock()
	if workbenchId != "" {
		if wb, ok := app.workbenchByIdLocked(workbenchId); ok {
			wbName = wb.Name
			wbFolder = wb.FolderPath
		}
	}
	owner := app.Owner
	app.mu.Unlock()

	roots := playgroundResolveScopeRoots(owner, wbFolder)
	byScope := make(map[string]playgroundCustomizationScopeRoot, len(roots))
	for _, r := range roots {
		byScope[r.Scope] = r
	}
	return workbenchId, wbName, roots, byScope
}

func (app *InferencePlaygroundApp) playgroundCustomizationListRpc(workbenchId string) playgroundCustomizationOverview {
	wbId, wbName, roots, _ := app.playgroundCustomizationScopeMap(workbenchId)

	instructions := make([]playgroundCustomizationInstruction, 0, len(roots))
	type instMeta struct {
		idx   int
		bytes int
	}
	var existingInsts []instMeta
	for _, root := range roots {
		filename, content, exists, fallback := playgroundReadScopeInstructionFile(root)
		uPath := ""
		if exists {
			uPath = playgroundCustomizationJoinUCloud(root.UCloudRoot, filename)
		} else if root.Available {
			uPath = playgroundCustomizationJoinUCloud(root.UCloudRoot, "AGENTS.md")
		}
		entry := playgroundCustomizationInstruction{
			Scope:         root.Scope,
			Label:         root.Label,
			Available:     root.Available,
			Exists:        exists,
			Filename:      filename,
			UCloudPath:    uPath,
			Bytes:         len(strings.TrimSpace(content)),
			UsingFallback: fallback,
		}
		if exists && entry.Bytes > 0 {
			existingInsts = append(existingInsts, instMeta{idx: len(instructions), bytes: entry.Bytes})
		}
		instructions = append(instructions, entry)
	}

	remaining := playgroundInstructionsMaxTotalBytes
	totalBytes := 0
	for i := len(existingInsts) - 1; i >= 0; i-- {
		m := existingInsts[i]
		if remaining <= 0 {
			instructions[m.idx].Truncated = true
			continue
		}
		instructions[m.idx].Active = true
		if m.bytes > remaining {
			instructions[m.idx].Truncated = true
			totalBytes += remaining
			remaining = 0
		} else {
			totalBytes += m.bytes
			remaining -= m.bytes
		}
	}

	winnerByName := map[string]string{}
	type scopedSkill struct {
		root  playgroundCustomizationScopeRoot
		skill playgroundSkillLoaded
	}
	var allSkills []scopedSkill
	for _, root := range roots {
		for _, skill := range playgroundScanScopeSkills(root, "") {
			winnerByName[skill.Name] = root.Scope
			allSkills = append(allSkills, scopedSkill{root: root, skill: skill})
		}
	}
	skillsOut := make([]playgroundCustomizationSkill, 0, len(allSkills))
	for _, item := range allSkills {
		overriddenBy := ""
		if winner := winnerByName[item.skill.Name]; winner != item.root.Scope {
			overriddenBy = winner
		}
		companions, _ := playgroundListSkillCompanions(item.skill.InternalDir, false)
		skillsOut = append(skillsOut, playgroundCustomizationSkill{
			Name:                   item.skill.Name,
			Description:            item.skill.Description,
			Scope:                  item.root.Scope,
			ScopeLabel:             item.root.Label,
			UCloudPath:             item.skill.UCloudPath,
			DirUCloudPath:          item.skill.UCloudDir,
			DisableModelInvocation: item.skill.DisableModelInvocation,
			CompanionFiles:         companions,
			OverriddenBy:           overriddenBy,
		})
	}
	sort.Slice(skillsOut, func(i, j int) bool {
		if skillsOut[i].Name != skillsOut[j].Name {
			return skillsOut[i].Name < skillsOut[j].Name
		}
		return skillsOut[i].Scope < skillsOut[j].Scope
	})

	return playgroundCustomizationOverview{
		WorkbenchId:   wbId,
		WorkbenchName: wbName,
		HasProject:    app.Owner.Project.Present,
		TotalBytes:    totalBytes,
		MaxFileBytes:  playgroundInstructionsMaxFileBytes,
		MaxTotalBytes: playgroundInstructionsMaxTotalBytes,
		Instructions:  instructions,
		Skills:        skillsOut,
	}
}

func playgroundCustomizationResolveTarget(root playgroundCustomizationScopeRoot, kind string, skillName string) (internalPath string, ucloudPath string, maxBytes int64, err *util.HttpError) {
	if !root.Available || root.InternalRoot == "" {
		return "", "", 0, util.UserHttpError("Customization scope %q is not available", root.Scope)
	}
	switch kind {
	case "instruction", "instructions":
		filename, _, exists, _ := playgroundReadScopeInstructionFile(root)
		if !exists {
			filename = "AGENTS.md"
		}
		return filepath.Join(root.InternalRoot, filename), playgroundCustomizationJoinUCloud(root.UCloudRoot, filename), playgroundInstructionsMaxFileBytes, nil
	case "skill":
		skillName = strings.TrimSpace(skillName)
		if !playgroundSkillNameValid(skillName) {
			return "", "", 0, util.UserHttpError("Invalid skill name: use lowercase letters, digits, and single hyphens")
		}
		for i := len(root.SkillDirs) - 1; i >= 0; i-- {
			relDir := root.SkillDirs[i]
			candidate := filepath.Join(root.InternalRoot, filepath.FromSlash(relDir), skillName, "SKILL.md")
			if _, statErr := filesystem.Stat(candidate); statErr == nil {
				return candidate, playgroundCustomizationJoinUCloud(root.UCloudRoot, relDir, skillName, "SKILL.md"), playgroundSkillMaxFileBytes, nil
			}
		}
		defaultDir := ".agents/skills"
		return filepath.Join(root.InternalRoot, filepath.FromSlash(defaultDir), skillName, "SKILL.md"),
			playgroundCustomizationJoinUCloud(root.UCloudRoot, defaultDir, skillName, "SKILL.md"),
			playgroundSkillMaxFileBytes, nil
	default:
		return "", "", 0, util.UserHttpError("Unknown customization kind %q", kind)
	}
}

func (app *InferencePlaygroundApp) playgroundCustomizationReadFileRpc(scope string, workbenchId string, kind string, skillName string) (bool, string, string, string, *util.HttpError) {
	_, _, _, byScope := app.playgroundCustomizationScopeMap(workbenchId)
	root, ok := byScope[scope]
	if !ok {
		return false, "", "", "", util.UserHttpError("Unknown scope %q", scope)
	}
	internalPath, uPath, maxBytes, err := playgroundCustomizationResolveTarget(root, kind, skillName)
	if err != nil {
		return false, "", "", "", err
	}
	data, readErr := filesystem.ReadFile(internalPath, maxBytes)
	if readErr != nil {
		return false, "", uPath, filepath.Base(internalPath), nil
	}
	return true, string(data), uPath, filepath.Base(internalPath), nil
}

func (app *InferencePlaygroundApp) playgroundCustomizationSaveFileRpc(scope string, workbenchId string, kind string, skillName string, content string) (string, int64, *util.HttpError) {
	_, _, _, byScope := app.playgroundCustomizationScopeMap(workbenchId)
	root, ok := byScope[scope]
	if !ok {
		return "", 0, util.UserHttpError("Unknown scope %q", scope)
	}
	if root.Locked {
		return "", 0, util.HttpErr(http.StatusPaymentRequired, "Storage drive is locked")
	}
	if kind == "skill" {
		parsedName, _, _, _, valid := playgroundParseSkillMarkdown(content)
		if !valid {
			return "", 0, util.UserHttpError("SKILL.md must start with YAML frontmatter containing valid name and description")
		}
		if strings.TrimSpace(skillName) == "" {
			skillName = parsedName
		} else if parsedName != strings.TrimSpace(skillName) {
			return "", 0, util.UserHttpError("Frontmatter name %q must match skill name %q", parsedName, skillName)
		}
	}
	internalPath, uPath, maxBytes, err := playgroundCustomizationResolveTarget(root, kind, skillName)
	if err != nil {
		return "", 0, err
	}
	if int64(len(content)) > maxBytes {
		return "", 0, util.UserHttpError("File exceeds maximum size of %d bytes", maxBytes)
	}
	if writeErr := filesystem.WriteFileAtomic(internalPath, []byte(content), 0o660); writeErr != nil {
		return "", 0, writeErr
	}
	playgroundFileCacheMu.Lock()
	delete(playgroundFileCache, internalPath)
	playgroundFileCacheMu.Unlock()
	return uPath, int64(len(content)), nil
}

func (app *InferencePlaygroundApp) playgroundCustomizationEnsureSkillsDirRpc(scope string, workbenchId string) (string, *util.HttpError) {
	_, _, _, byScope := app.playgroundCustomizationScopeMap(workbenchId)
	root, ok := byScope[scope]
	if !ok || !root.Available {
		return "", util.UserHttpError("Customization scope %q is not available", scope)
	}
	if root.Locked {
		return "", util.HttpErr(http.StatusPaymentRequired, "Storage drive is locked")
	}
	targetDir := filepath.Join(root.InternalRoot, ".agents", "skills")
	if createErr := filesystem.DoCreateFolder(targetDir); createErr != nil {
		return "", util.UserHttpError("%s", fmt.Sprintf("Failed to create skills directory: %s", createErr.Why))
	}
	return playgroundCustomizationJoinUCloud(root.UCloudRoot, ".agents", "skills"), nil
}

func (app *InferencePlaygroundApp) playgroundCustomizationDeleteFileRpc(scope string, workbenchId string, kind string, skillName string) *util.HttpError {
	_, _, _, byScope := app.playgroundCustomizationScopeMap(workbenchId)
	root, ok := byScope[scope]
	if !ok {
		return util.UserHttpError("Unknown scope %q", scope)
	}
	if root.Locked {
		return util.HttpErr(http.StatusPaymentRequired, "Storage drive is locked")
	}
	internalPath, _, _, err := playgroundCustomizationResolveTarget(root, kind, skillName)
	if err != nil {
		return err
	}
	deleteTarget := internalPath
	if kind == "skill" {
		deleteTarget = filepath.Dir(internalPath)
	}
	if delErr := filesystem.DoDeleteFile(deleteTarget); delErr != nil {
		return delErr
	}
	playgroundFileCacheMu.Lock()
	delete(playgroundFileCache, internalPath)
	playgroundFileCacheMu.Unlock()
	return nil
}
