package agentloop

import (
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"

	"golang.org/x/sys/unix"
)

const (
	AgentToolNameSkill = "skill"

	AgentInstructionsMaxFileBytes  = 32 * 1024
	AgentInstructionsMaxTotalBytes = 64 * 1024
	AgentSkillMaxFileBytes         = 128 * 1024
	AgentSkillMaxStageFiles        = 100
	AgentSkillMaxStageTotalBytes   = 10 * 1024 * 1024
	AgentSkillStageRoot            = "/tmp/ucloud-skills"
)

type AgentInstructionEntry struct {
	Scope   string `json:"scope"`
	Label   string `json:"label"`
	Content string `json:"content"`
}

type AgentSkillSummary struct {
	Name                   string `json:"name"`
	Description            string `json:"description"`
	Scope                  string `json:"scope"`
	DisableModelInvocation bool   `json:"disableModelInvocation,omitempty"`
	HasFiles               bool   `json:"hasFiles,omitempty"`
	ContainerPath          string `json:"containerPath,omitempty"`
}

type AgentSkillFile struct {
	RelPath string `json:"relPath"`
	Mode    uint32 `json:"mode"`
	Content []byte `json:"content"`
}

type AgentSkillLoaded struct {
	Name        string           `json:"name"`
	Description string           `json:"description"`
	Scope       string           `json:"scope"`
	Body        string           `json:"body"`
	BaseDir     string           `json:"baseDir,omitempty"`
	Files       []string         `json:"files,omitempty"`
	StageFiles  []AgentSkillFile `json:"stageFiles,omitempty"`
}

var agentSkillNamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)

func AgentSkillNameValid(name string) bool {
	return agentSkillNamePattern.MatchString(name)
}

func AgentToolDefSkill() AgentChatTool {
	return AgentToolDefinitionOptional(
		AgentToolNameSkill,
		"Load a specialized skill's full instructions (`SKILL.md`) by name, or read a companion text file bundled inside a skill directory. Call this before acting when a task matches one of the available skills listed in the system prompt.",
		map[string]any{
			"name": map[string]any{
				"type":        "string",
				"description": "Exact name of the skill from the available skills list.",
			},
			"file": map[string]any{
				"type":        "string",
				"description": "Optional relative path to a companion reference file inside the skill directory (for example 'references/guide.md'). Omit to load SKILL.md.",
			},
		},
		[]string{"name"},
	)
}

func AgentParseSkillMarkdown(raw string, fallbackName string) (AgentSkillSummary, string, bool) {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	trimmed := strings.TrimPrefix(normalized, "\uFEFF")

	frontmatter := ""
	body := trimmed
	if strings.HasPrefix(trimmed, "---\n") || trimmed == "---" {
		rest := strings.TrimPrefix(trimmed, "---\n")
		if idx := strings.Index(rest, "\n---\n"); idx >= 0 {
			frontmatter = rest[:idx]
			body = strings.TrimLeft(rest[idx+5:], "\n")
		} else if strings.HasSuffix(rest, "\n---") {
			frontmatter = strings.TrimSuffix(rest, "\n---")
			body = ""
		}
	}

	fields := agentParseSimpleFrontmatter(frontmatter)
	name := strings.ToLower(strings.TrimSpace(fields["name"]))
	if name == "" {
		name = strings.ToLower(strings.TrimSpace(fallbackName))
	}
	if !AgentSkillNameValid(name) {
		return AgentSkillSummary{}, "", false
	}

	description := strings.TrimSpace(fields["description"])
	if description == "" {
		return AgentSkillSummary{}, "", false
	}

	disableModel := strings.EqualFold(strings.TrimSpace(fields["disable-model-invocation"]), "true")
	return AgentSkillSummary{
		Name:                   name,
		Description:            description,
		DisableModelInvocation: disableModel,
	}, strings.TrimSpace(body), true
}

func agentParseSimpleFrontmatter(raw string) map[string]string {
	out := map[string]string{}
	if strings.TrimSpace(raw) == "" {
		return out
	}
	lines := strings.Split(raw, "\n")
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		if strings.TrimSpace(line) == "" || strings.HasPrefix(strings.TrimSpace(line), "#") {
			continue
		}
		if strings.HasPrefix(line, " ") || strings.HasPrefix(line, "\t") {
			continue
		}
		colon := strings.IndexByte(line, ':')
		if colon <= 0 {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(line[:colon]))
		val := strings.TrimSpace(line[colon+1:])
		if val == "|" || val == ">" || val == "|-" || val == ">-" {
			folded := strings.HasPrefix(val, ">")
			var block []string
			for i+1 < len(lines) {
				next := lines[i+1]
				if strings.TrimSpace(next) == "" {
					block = append(block, "")
					i++
					continue
				}
				if !strings.HasPrefix(next, " ") && !strings.HasPrefix(next, "\t") {
					break
				}
				block = append(block, strings.TrimSpace(next))
				i++
			}
			if folded {
				out[key] = strings.TrimSpace(strings.Join(block, " "))
			} else {
				out[key] = strings.TrimSpace(strings.Join(block, "\n"))
			}
			continue
		}
		out[key] = agentUnquoteYamlScalar(val)
	}
	return out
}

func agentUnquoteYamlScalar(val string) string {
	val = strings.TrimSpace(val)
	if len(val) >= 2 {
		if (val[0] == '"' && val[len(val)-1] == '"') || (val[0] == '\'' && val[len(val)-1] == '\'') {
			inner := val[1 : len(val)-1]
			if val[0] == '"' {
				inner = strings.ReplaceAll(inner, `\"`, `"`)
				inner = strings.ReplaceAll(inner, `\n`, "\n")
			}
			return inner
		}
	}
	return val
}

func AgentCleanSkillRelPath(rel string) (string, bool) {
	rel = strings.TrimSpace(strings.ReplaceAll(rel, "\\", "/"))
	if rel == "" || strings.HasPrefix(rel, "/") {
		return "", false
	}
	cleaned := path.Clean(rel)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return "", false
	}
	for _, seg := range strings.Split(cleaned, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", false
		}
	}
	return cleaned, true
}

func AgentFormatSkillLoadedOutput(loaded AgentSkillLoaded) string {
	payload := map[string]any{
		"name":        loaded.Name,
		"description": loaded.Description,
		"scope":       loaded.Scope,
		"content":     loaded.Body,
	}
	if strings.TrimSpace(loaded.BaseDir) != "" {
		payload["base_dir"] = loaded.BaseDir
	}
	if len(loaded.Files) > 0 {
		payload["files"] = loaded.Files
	}
	return AgentToolJSON(payload)
}

func AgentOpenPathNoFollow(rootDir string, relSegments []string, flags int, perm uint32) (*os.File, error) {
	rootDir = filepath.Clean(strings.TrimSpace(rootDir))
	if rootDir == "" || !filepath.IsAbs(rootDir) {
		return nil, os.ErrInvalid
	}
	rootParts := strings.Split(strings.TrimPrefix(rootDir, "/"), "/")
	fd, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	all := make([]string, 0, len(rootParts)+len(relSegments))
	for _, p := range rootParts {
		if p != "" {
			all = append(all, p)
		}
	}
	for _, p := range relSegments {
		if p == "" || p == "." || p == ".." || strings.Contains(p, "/") {
			_ = unix.Close(fd)
			return nil, os.ErrInvalid
		}
		all = append(all, p)
	}
	if len(all) == 0 {
		return os.NewFile(uintptr(fd), "/"), nil
	}
	for i, part := range all {
		stepFlags := unix.O_NOFOLLOW | unix.O_CLOEXEC
		stepPerm := uint32(0)
		if i == len(all)-1 {
			stepFlags |= flags
			stepPerm = perm
		} else {
			stepFlags |= unix.O_RDONLY | unix.O_DIRECTORY
		}
		nextFd, openErr := unix.Openat(fd, part, stepFlags, stepPerm)
		_ = unix.Close(fd)
		if openErr != nil {
			return nil, openErr
		}
		fd = nextFd
	}
	return os.NewFile(uintptr(fd), all[len(all)-1]), nil
}

func AgentReadRegularNoFollow(rootDir string, relSegments []string, maxBytes int64) ([]byte, bool) {
	f, err := AgentOpenPathNoFollow(rootDir, relSegments, unix.O_RDONLY|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, false
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return nil, false
	}
	if maxBytes > 0 && info.Size() > maxBytes {
		return nil, false
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil || (maxBytes > 0 && int64(len(data)) > maxBytes) {
		return nil, false
	}
	return data, true
}

func AgentFindNestedInstructionsNoFollow(workDir string, targetPath string, seen map[string]bool) []AgentInstructionEntry {
	workDir = filepath.Clean(strings.TrimSpace(workDir))
	if workDir == "" || !filepath.IsAbs(workDir) {
		return nil
	}
	resolved := strings.TrimSpace(targetPath)
	if resolved == "" {
		return nil
	}
	if !filepath.IsAbs(resolved) {
		resolved = filepath.Join(workDir, resolved)
	}
	resolved = filepath.Clean(resolved)
	rel, err := filepath.Rel(workDir, resolved)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, "../") {
		return nil
	}

	dirRel := filepath.Dir(rel)
	if dirRel == "." || dirRel == "" {
		return nil
	}
	parts := strings.Split(filepath.ToSlash(dirRel), "/")
	var entries []AgentInstructionEntry
	for depth := 1; depth <= len(parts); depth++ {
		prefixParts := parts[:depth]
		dirKey := strings.Join(prefixParts, "/")
		if seen != nil {
			if seen[dirKey] {
				continue
			}
			seen[dirKey] = true
		}
		for _, candidate := range []string{"AGENTS.md", "CLAUDE.md"} {
			segs := append(append([]string{}, prefixParts...), candidate)
			data, ok := AgentReadRegularNoFollow(workDir, segs, AgentInstructionsMaxFileBytes)
			if !ok {
				continue
			}
			text := strings.TrimSpace(string(data))
			if text == "" {
				continue
			}
			entries = append(entries, AgentInstructionEntry{
				Scope:   "directory",
				Label:   dirKey + "/" + candidate,
				Content: text,
			})
			break
		}
	}
	return entries
}

func AgentStageSkillFilesNoFollow(loaded AgentSkillLoaded) (string, error) {
	if !AgentSkillNameValid(loaded.Name) {
		return "", fmt.Errorf("invalid skill name %q", loaded.Name)
	}
	if info, err := os.Lstat(AgentSkillStageRoot); err == nil {
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return "", fmt.Errorf("invalid stage root")
		}
	} else if err := os.Mkdir(AgentSkillStageRoot, 0700); err != nil && !os.IsExist(err) {
		return "", err
	}
	stageDir := filepath.Join(AgentSkillStageRoot, loaded.Name)
	if info, err := os.Lstat(stageDir); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			_ = os.Remove(stageDir)
		} else {
			_ = os.RemoveAll(stageDir)
		}
	}
	if err := os.MkdirAll(stageDir, 0700); err != nil {
		return "", err
	}

	writeStaged := func(relPath string, data []byte, mode uint32) error {
		cleanRel, ok := AgentCleanSkillRelPath(relPath)
		if !ok {
			return fmt.Errorf("invalid skill file path %q", relPath)
		}
		segs := strings.Split(cleanRel, "/")
		curDir := stageDir
		for _, dirSeg := range segs[:len(segs)-1] {
			curDir = filepath.Join(curDir, dirSeg)
			if info, err := os.Lstat(curDir); err == nil {
				if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
					return fmt.Errorf("invalid directory segment %q", dirSeg)
				}
			} else if err := os.Mkdir(curDir, 0700); err != nil && !os.IsExist(err) {
				return err
			}
		}
		perm := uint32(0600)
		if mode&0111 != 0 {
			perm = 0700
		}
		f, err := AgentOpenPathNoFollow(stageDir, segs, unix.O_WRONLY|unix.O_CREAT|unix.O_TRUNC, perm)
		if err != nil {
			return err
		}
		_, writeErr := f.Write(data)
		closeErr := f.Close()
		if writeErr != nil {
			return writeErr
		}
		return closeErr
	}

	if err := writeStaged("SKILL.md", []byte(loaded.Body+"\n"), 0600); err != nil {
		return "", err
	}
	for _, sf := range loaded.StageFiles {
		if err := writeStaged(sf.RelPath, sf.Content, sf.Mode); err != nil {
			return "", err
		}
	}
	return stageDir, nil
}
