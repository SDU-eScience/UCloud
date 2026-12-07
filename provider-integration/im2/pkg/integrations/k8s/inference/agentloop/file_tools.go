package agentloop

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"unicode"
)

const (
	AgentToolNameRead  = "read"
	AgentToolNameWrite = "write"
	AgentToolNameEdit  = "edit"
	AgentToolNameGlob  = "glob"
	AgentToolNameGrep  = "grep"
)

const (
	agentFileReadScanMaxBytes   = 2 * 1024 * 1024
	agentFileReadOutputMaxBytes = 50 * 1024
	agentFileReadDefaultLimit   = 2000
	agentFileReadMaxLimit       = 2000
	agentFileBinarySniffBytes   = 8 * 1024
	agentFileGlobDefaultLimit   = 200
	agentFileGlobMaxLimit       = 1000
	agentFileGrepDefaultLimit   = 100
	agentFileGrepMaxLimit       = 500
	agentFileGrepMaxBytes       = 2 * 1024 * 1024
	agentFileGrepMaxLineChars   = 400
	agentFileEditPreviewLines   = 12
	agentFileEditPreviewLineLen = 240
	agentFileDiffContext        = 3
	agentFileDiffMaxBytes       = 16 * 1024
	agentFileDiffMaxCells       = 4_000_000
)

type agentFileReadResult struct {
	Path       string `json:"path"`
	Type       string `json:"type,omitempty"`
	Content    string `json:"content"`
	StartLine  int    `json:"start_line"`
	EndLine    int    `json:"end_line"`
	Lines      int    `json:"lines"`
	TotalLines int    `json:"total_lines"`
	Truncated  bool   `json:"truncated"`
}

type agentFileWriteResult struct {
	Path          string `json:"path"`
	Bytes         int    `json:"bytes"`
	Created       bool   `json:"created"`
	Diff          string `json:"diff,omitempty"`
	DiffTruncated bool   `json:"diff_truncated,omitempty"`
}

type agentFileEditResult struct {
	Path          string `json:"path"`
	Replacements  int    `json:"replacements"`
	Preview       string `json:"preview"`
	Diff          string `json:"diff,omitempty"`
	DiffTruncated bool   `json:"diff_truncated,omitempty"`
}

type agentFileGlobResult struct {
	Pattern   string   `json:"pattern"`
	Path      string   `json:"path"`
	Matches   []string `json:"matches"`
	Count     int      `json:"count"`
	Truncated bool     `json:"truncated"`
}

type agentFileGrepMatch struct {
	Path string `json:"path"`
	Line int    `json:"line"`
	Text string `json:"text"`
}

type agentFileGrepResult struct {
	Pattern   string               `json:"pattern"`
	Path      string               `json:"path"`
	Matches   []agentFileGrepMatch `json:"matches"`
	Count     int                  `json:"count"`
	Truncated bool                 `json:"truncated"`
}

func AgentFileTools() []AgentChatTool {
	return []AgentChatTool{
		AgentToolDefinitionOptional(
			AgentToolNameRead,
			"Read a file with line numbers, or list entries in a directory (with trailing / on subdirectories). Use this before editing a file so you can quote its exact text. Output is capped at 50 KB or 2000 lines/entries per call; use offset and limit to read further sections. Rejects binary files.",
			map[string]any{
				"path":   map[string]any{"type": "string", "description": "Relative or absolute file or directory path."},
				"offset": map[string]any{"type": "integer", "description": "1-based line or entry number to start from.", "default": 1, "minimum": 1},
				"limit":  map[string]any{"type": "integer", "description": "Maximum number of lines or entries to return (default 2000, max 2000).", "default": agentFileReadDefaultLimit, "minimum": 1, "maximum": agentFileReadMaxLimit},
			},
			[]string{"path"},
		),
		AgentToolDefinition(
			AgentToolNameWrite,
			"Create or overwrite a file. Parent directories are created automatically. Prefer edit for existing files.",
			map[string]any{
				"path":    map[string]any{"type": "string", "description": "Relative or absolute file path."},
				"content": map[string]any{"type": "string", "description": "Complete file content to write."},
			},
			[]string{"path", "content"},
		),
		AgentToolDefinitionOptional(
			AgentToolNameEdit,
			"Replace exact text in an existing file. For a single change, pass old_string and new_string (with enough surrounding context for a unique match, or set replace_all=true). For multiple separate changes in the same file, pass edits[] in one call instead of multiple edit calls: each item in edits[] is matched against the original file before any edit is applied, and edits must not overlap (if any fails, none are applied).",
			map[string]any{
				"path":        map[string]any{"type": "string", "description": "Relative or absolute file path."},
				"old_string":  map[string]any{"type": "string", "description": "Exact text to replace (for a single edit; omit when using edits)."},
				"new_string":  map[string]any{"type": "string", "description": "Replacement text (for a single edit; omit when using edits)."},
				"replace_all": map[string]any{"type": "boolean", "description": "Replace every occurrence instead of requiring a unique match.", "default": false},
				"edits": map[string]any{
					"type":        "array",
					"description": "Disjoint replacements to apply atomically in one call (omit old_string/new_string when using edits).",
					"items": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"old_string":  map[string]any{"type": "string", "description": "Exact text to replace."},
							"new_string":  map[string]any{"type": "string", "description": "Replacement text."},
							"replace_all": map[string]any{"type": "boolean", "description": "Replace every occurrence of old_string.", "default": false},
						},
						"required":             []string{"old_string", "new_string"},
						"additionalProperties": false,
					},
				},
			},
			[]string{"path"},
		),
		AgentToolDefinitionOptional(
			AgentToolNameGlob,
			"Find files by path pattern relative to the workspace. Supports ** to match across directories. Hidden and generated directories are skipped unless the pattern starts with a dot.",
			map[string]any{
				"pattern": map[string]any{"type": "string", "description": "Glob pattern such as **/*.go."},
				"path":    map[string]any{"type": "string", "description": "Optional base directory (defaults to the workspace)."},
				"limit":   map[string]any{"type": "integer", "description": "Maximum number of matches (default 200, max 1000).", "default": agentFileGlobDefaultLimit, "minimum": 1, "maximum": agentFileGlobMaxLimit},
			},
			[]string{"pattern"},
		),
		AgentToolDefinitionOptional(
			AgentToolNameGrep,
			"Search file contents with a regular expression. Optionally restrict files with a glob pattern. Binary files larger than 2 MB are skipped.",
			map[string]any{
				"pattern":        map[string]any{"type": "string", "description": "Go regular expression to search for."},
				"path":           map[string]any{"type": "string", "description": "Optional base directory (defaults to the workspace)."},
				"glob":           map[string]any{"type": "string", "description": "Optional glob filter for file paths."},
				"case_sensitive": map[string]any{"type": "boolean", "description": "Match case-sensitively.", "default": true},
				"limit":          map[string]any{"type": "integer", "description": "Maximum number of matching lines (default 100, max 500).", "default": agentFileGrepDefaultLimit, "minimum": 1, "maximum": agentFileGrepMaxLimit},
			},
			[]string{"pattern"},
		),
	}
}

func AgentFileToolExecute(call AgentChatToolCall, workDir string) AgentToolResult {
	switch strings.TrimSpace(call.Function.Name) {
	case AgentToolNameRead:
		return agentFileToolRead(call, workDir)
	case AgentToolNameWrite:
		return agentFileToolWrite(call, workDir)
	case AgentToolNameEdit:
		return agentFileToolEdit(call, workDir)
	case AgentToolNameGlob:
		return agentFileToolGlob(call, workDir)
	case AgentToolNameGrep:
		return agentFileToolGrep(call, workDir)
	default:
		return agentFileToolFailure(call, fmt.Sprintf("unknown file tool: %s", call.Function.Name))
	}
}

func agentFileToolRead(call AgentChatToolCall, workDir string) AgentToolResult {
	var args struct {
		Path   string `json:"path"`
		Offset int    `json:"offset"`
		Limit  int    `json:"limit"`
	}
	if message := AgentToolDecodeArgs(call, &args); message != "" {
		return agentFileToolFailure(call, message)
	}

	path, message := agentFileResolvePath(workDir, args.Path)
	if message != "" {
		return agentFileToolFailure(call, message)
	}
	info, err := os.Stat(path)
	if err != nil {
		return agentFileToolFailure(call, agentFileAccessError(path, err))
	}
	if info.IsDir() {
		return agentFileToolReadDir(call, path, args.Offset, args.Limit)
	}

	data, bytesTruncated, err := agentFileReadLimited(path, agentFileReadScanMaxBytes)
	if err != nil {
		return agentFileToolFailure(call, fmt.Sprintf("failed to read file: %v", err))
	}
	if agentFileIsBinary(data) {
		return agentFileToolFailure(call, fmt.Sprintf("cannot read binary file: %s", path))
	}

	lines := agentFileSplitLines(string(data))
	offset := args.Offset
	if offset < 1 {
		offset = 1
	}
	limit := args.Limit
	if limit <= 0 {
		limit = agentFileReadDefaultLimit
	}
	limit = min(limit, agentFileReadMaxLimit)

	totalLines := len(lines)
	start := offset - 1
	if start > totalLines {
		start = totalLines
	}
	end := min(start+limit, totalLines)

	selected := lines[start:end]
	formatted := make([]string, 0, len(selected))
	outputBytes := 0
	outputTruncated := false
	for i, line := range selected {
		rendered := fmt.Sprintf("%6d\t%s", offset+i, line)
		lineBytes := len(rendered)
		if len(formatted) > 0 {
			lineBytes++
		}
		if outputBytes+lineBytes > agentFileReadOutputMaxBytes {
			if len(formatted) == 0 {
				clipped := strings.ToValidUTF8(rendered[:min(len(rendered), agentFileReadOutputMaxBytes)], "")
				formatted = append(formatted, clipped)
			}
			outputTruncated = true
			break
		}
		formatted = append(formatted, rendered)
		outputBytes += lineBytes
	}
	endLine := 0
	if len(formatted) > 0 {
		endLine = offset + len(formatted) - 1
	}

	return agentFileToolOK(call, agentFileReadResult{
		Path:       path,
		Content:    strings.Join(formatted, "\n"),
		StartLine:  offset,
		EndLine:    endLine,
		Lines:      len(formatted),
		TotalLines: totalLines,
		Truncated:  bytesTruncated || outputTruncated || start+len(formatted) < totalLines,
	})
}

func agentFileToolReadDir(call AgentChatToolCall, path string, offset int, limit int) AgentToolResult {
	entries, err := os.ReadDir(path)
	if err != nil {
		return agentFileToolFailure(call, fmt.Sprintf("failed to list directory: %v", err))
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() {
			name += "/"
		}
		names = append(names, name)
	}
	sort.Strings(names)

	if offset < 1 {
		offset = 1
	}
	if limit <= 0 {
		limit = agentFileReadDefaultLimit
	}
	limit = min(limit, agentFileReadMaxLimit)

	total := len(names)
	start := offset - 1
	if start > total {
		start = total
	}
	end := min(start+limit, total)

	selected := names[start:end]
	formatted := make([]string, 0, len(selected))
	outputBytes := 0
	outputTruncated := false
	for _, entry := range selected {
		entryBytes := len(entry)
		if len(formatted) > 0 {
			entryBytes++
		}
		if outputBytes+entryBytes > agentFileReadOutputMaxBytes {
			if len(formatted) == 0 {
				formatted = append(formatted, strings.ToValidUTF8(entry[:min(len(entry), agentFileReadOutputMaxBytes)], ""))
			}
			outputTruncated = true
			break
		}
		formatted = append(formatted, entry)
		outputBytes += entryBytes
	}
	endLine := 0
	if len(formatted) > 0 {
		endLine = offset + len(formatted) - 1
	}
	return agentFileToolOK(call, agentFileReadResult{
		Path:       path,
		Type:       "directory",
		Content:    strings.Join(formatted, "\n"),
		StartLine:  offset,
		EndLine:    endLine,
		Lines:      len(formatted),
		TotalLines: total,
		Truncated:  outputTruncated || start+len(formatted) < total,
	})
}

func agentFileToolWrite(call AgentChatToolCall, workDir string) AgentToolResult {
	var args struct {
		Path    string `json:"path"`
		Content string `json:"content"`
	}
	if message := AgentToolDecodeArgs(call, &args); message != "" {
		return agentFileToolFailure(call, message)
	}

	path, message := agentFileResolvePath(workDir, args.Path)
	if message != "" {
		return agentFileToolFailure(call, message)
	}

	mode := os.FileMode(0o644)
	created := true
	before := ""
	diffReadable := true
	info, err := os.Stat(path)
	if err == nil {
		if info.IsDir() {
			return agentFileToolFailure(call, fmt.Sprintf("path is a directory: %s", path))
		}
		mode = info.Mode().Perm()
		created = false
		if info.Size() > agentFileReadScanMaxBytes {
			diffReadable = false
		} else {
			data, _, readErr := agentFileReadLimited(path, agentFileReadScanMaxBytes)
			if readErr != nil || agentFileIsBinary(data) {
				diffReadable = false
			} else {
				before = string(data)
			}
		}
	} else if !os.IsNotExist(err) {
		return agentFileToolFailure(call, agentFileAccessError(path, err))
	}

	if err := agentFileWriteAtomic(path, []byte(args.Content), mode); err != nil {
		return agentFileToolFailure(call, fmt.Sprintf("failed to write file: %v", err))
	}

	diff := ""
	diffTruncated := false
	if diffReadable {
		diff, diffTruncated = agentFileUnifiedDiff(path, before, args.Content)
	} else {
		diffTruncated = true
	}

	return agentFileToolOK(call, agentFileWriteResult{
		Path:          path,
		Bytes:         len(args.Content),
		Created:       created,
		Diff:          diff,
		DiffTruncated: diffTruncated,
	})
}

type agentFileEditItem struct {
	OldString  string `json:"old_string"`
	NewString  string `json:"new_string"`
	ReplaceAll bool   `json:"replace_all"`
}

type agentFileEditSpan struct {
	start       int
	end         int
	replacement string
	editIndex   int
}

func agentFileToolEdit(call AgentChatToolCall, workDir string) AgentToolResult {
	var args struct {
		Path       string              `json:"path"`
		OldString  string              `json:"old_string"`
		NewString  string              `json:"new_string"`
		ReplaceAll bool                `json:"replace_all"`
		Edits      []agentFileEditItem `json:"edits"`
	}
	if message := AgentToolDecodeArgs(call, &args); message != "" {
		return agentFileToolFailure(call, message)
	}

	path, message := agentFileResolvePath(workDir, args.Path)
	if message != "" {
		return agentFileToolFailure(call, message)
	}

	var edits []agentFileEditItem
	if len(args.Edits) > 0 {
		if args.OldString != "" || args.NewString != "" {
			return agentFileToolFailure(call, "provide either edits or old_string/new_string, not both")
		}
		edits = args.Edits
	} else {
		if args.OldString == "" {
			return agentFileToolFailure(call, "old_string or edits is required")
		}
		edits = []agentFileEditItem{{
			OldString:  args.OldString,
			NewString:  args.NewString,
			ReplaceAll: args.ReplaceAll,
		}}
	}

	info, err := os.Stat(path)
	if err != nil {
		return agentFileToolFailure(call, agentFileAccessError(path, err))
	}
	if info.IsDir() {
		return agentFileToolFailure(call, fmt.Sprintf("path is a directory: %s", path))
	}
	if info.Size() > agentFileReadScanMaxBytes {
		return agentFileToolFailure(call, fmt.Sprintf("file is too large to edit (max 2 MB): %s", path))
	}

	data, err := os.ReadFile(path)
	if err != nil {
		return agentFileToolFailure(call, fmt.Sprintf("failed to read file: %v", err))
	}
	if agentFileIsBinary(data) {
		return agentFileToolFailure(call, fmt.Sprintf("cannot edit binary file: %s", path))
	}

	content := string(data)
	var spans []agentFileEditSpan
	var failures []string

	for idx, item := range edits {
		prefix := ""
		if len(edits) > 1 {
			prefix = fmt.Sprintf("edits[%d]: ", idx)
		}
		if item.OldString == "" {
			failures = append(failures, prefix+"old_string must not be empty")
			continue
		}
		var positions []int
		searchFrom := 0
		for {
			pos := strings.Index(content[searchFrom:], item.OldString)
			if pos < 0 {
				break
			}
			absPos := searchFrom + pos
			positions = append(positions, absPos)
			searchFrom = absPos + len(item.OldString)
		}
		if len(positions) == 0 {
			failures = append(failures, prefix+"old_string was not found")
			continue
		}
		if len(positions) > 1 && !item.ReplaceAll {
			failures = append(failures, fmt.Sprintf("%sold_string was found %d times; provide more context to make the match unique or set replace_all to true", prefix, len(positions)))
			continue
		}
		for _, pos := range positions {
			spans = append(spans, agentFileEditSpan{
				start:       pos,
				end:         pos + len(item.OldString),
				replacement: item.NewString,
				editIndex:   idx,
			})
		}
	}

	if len(failures) > 0 {
		return agentFileToolFailure(call, strings.Join(failures, "; "))
	}

	sort.Slice(spans, func(i, j int) bool {
		if spans[i].start == spans[j].start {
			return spans[i].end < spans[j].end
		}
		return spans[i].start < spans[j].start
	})
	for i := 1; i < len(spans); i++ {
		if spans[i].start < spans[i-1].end {
			return agentFileToolFailure(call, fmt.Sprintf("edits[%d] and edits[%d] overlap; merge neighboring changes into one edit", spans[i-1].editIndex, spans[i].editIndex))
		}
	}

	var out strings.Builder
	cursor := 0
	for _, span := range spans {
		out.WriteString(content[cursor:span.start])
		out.WriteString(span.replacement)
		cursor = span.end
	}
	out.WriteString(content[cursor:])
	updated := out.String()

	if err := agentFileWriteAtomic(path, []byte(updated), info.Mode().Perm()); err != nil {
		return agentFileToolFailure(call, fmt.Sprintf("failed to write file: %v", err))
	}

	diff, diffTruncated := agentFileUnifiedDiff(path, content, updated)

	return agentFileToolOK(call, agentFileEditResult{
		Path:          path,
		Replacements:  len(spans),
		Preview:       agentFileEditPreview(content, updated),
		Diff:          diff,
		DiffTruncated: diffTruncated,
	})
}

func agentFileToolGlob(call AgentChatToolCall, workDir string) AgentToolResult {
	var args struct {
		Pattern string `json:"pattern"`
		Path    string `json:"path"`
		Limit   int    `json:"limit"`
	}
	if message := AgentToolDecodeArgs(call, &args); message != "" {
		return agentFileToolFailure(call, message)
	}

	pattern := strings.TrimSpace(args.Pattern)
	if pattern == "" {
		return agentFileToolFailure(call, "pattern is required")
	}
	matcher, err := agentFileGlobRegexp(pattern)
	if err != nil {
		return agentFileToolFailure(call, fmt.Sprintf("invalid pattern: %v", err))
	}

	base := agentFileBaseDir(workDir, args.Path)
	if message := agentFileCheckDir(base); message != "" {
		return agentFileToolFailure(call, message)
	}

	limit := args.Limit
	if limit <= 0 {
		limit = agentFileGlobDefaultLimit
	}
	limit = min(limit, agentFileGlobMaxLimit)

	matches := make([]string, 0)
	truncated := false
	walkErr := agentFileWalk(base, agentFilePatternAllowsHidden(pattern), func(rel string, _ string) bool {
		if !matcher.MatchString(rel) {
			return false
		}
		matches = append(matches, rel)
		if len(matches) > limit {
			truncated = true
			return true
		}
		return false
	})
	if walkErr != nil {
		return agentFileToolFailure(call, fmt.Sprintf("failed to scan files: %v", walkErr))
	}
	if len(matches) > limit {
		matches = matches[:limit]
	}
	sort.Strings(matches)

	return agentFileToolOK(call, agentFileGlobResult{
		Pattern:   pattern,
		Path:      base,
		Matches:   matches,
		Count:     len(matches),
		Truncated: truncated,
	})
}

func agentFileToolGrep(call AgentChatToolCall, workDir string) AgentToolResult {
	var args struct {
		Pattern       string `json:"pattern"`
		Path          string `json:"path"`
		Glob          string `json:"glob"`
		CaseSensitive *bool  `json:"case_sensitive"`
		Limit         int    `json:"limit"`
	}
	if message := AgentToolDecodeArgs(call, &args); message != "" {
		return agentFileToolFailure(call, message)
	}

	pattern := strings.TrimSpace(args.Pattern)
	if pattern == "" {
		return agentFileToolFailure(call, "pattern is required")
	}
	expression := pattern
	if args.CaseSensitive != nil && !*args.CaseSensitive {
		expression = "(?i)" + expression
	}
	matcher, err := regexp.Compile(expression)
	if err != nil {
		return agentFileToolFailure(call, fmt.Sprintf("invalid pattern: %v", err))
	}

	base := agentFileBaseDir(workDir, args.Path)
	if message := agentFileCheckDir(base); message != "" {
		return agentFileToolFailure(call, message)
	}

	glob := strings.TrimSpace(args.Glob)
	var globMatcher *regexp.Regexp
	allowHidden := false
	if glob != "" {
		globMatcher, err = agentFileGlobRegexp(glob)
		if err != nil {
			return agentFileToolFailure(call, fmt.Sprintf("invalid glob: %v", err))
		}
		allowHidden = agentFilePatternAllowsHidden(glob)
	}

	limit := args.Limit
	if limit <= 0 {
		limit = agentFileGrepDefaultLimit
	}
	limit = min(limit, agentFileGrepMaxLimit)

	matches := make([]agentFileGrepMatch, 0)
	truncated := false
	walkErr := agentFileWalk(base, allowHidden, func(rel string, abs string) bool {
		if globMatcher != nil && !globMatcher.MatchString(rel) {
			return false
		}
		matches = append(matches, agentFileGrepRead(abs, rel, matcher, limit-len(matches)+1)...)
		if len(matches) > limit {
			matches = matches[:limit]
			truncated = true
			return true
		}
		return false
	})
	if walkErr != nil {
		return agentFileToolFailure(call, fmt.Sprintf("failed to scan files: %v", walkErr))
	}

	sort.Slice(matches, func(i int, j int) bool {
		if matches[i].Path != matches[j].Path {
			return matches[i].Path < matches[j].Path
		}
		return matches[i].Line < matches[j].Line
	})

	return agentFileToolOK(call, agentFileGrepResult{
		Pattern:   pattern,
		Path:      base,
		Matches:   matches,
		Count:     len(matches),
		Truncated: truncated,
	})
}

func agentFileToolOK(call AgentChatToolCall, value any) AgentToolResult {
	encoded := AgentToolJSON(value)
	return AgentToolResult{
		Message: AgentToolMessage(call.Id, encoded),
		Output:  encoded,
	}
}

func agentFileToolFailure(call AgentChatToolCall, message string) AgentToolResult {
	return AgentToolResult{
		Message: AgentToolError(call.Id, message),
		Error:   message,
	}
}

func agentFileResolvePath(workDir string, path string) (string, string) {
	path = strings.TrimSpace(path)
	if path == "" {
		return "", "path is required"
	}
	if filepath.IsAbs(path) {
		return filepath.Clean(path), ""
	}
	base := strings.TrimSpace(workDir)
	if base == "" {
		base = "."
	}
	return filepath.Join(base, filepath.Clean(path)), ""
}

func agentFileBaseDir(workDir string, path string) string {
	path = strings.TrimSpace(path)
	if path == "" {
		base := strings.TrimSpace(workDir)
		if base == "" {
			return "."
		}
		return filepath.Clean(base)
	}
	if filepath.IsAbs(path) {
		return filepath.Clean(path)
	}
	base := strings.TrimSpace(workDir)
	if base == "" {
		base = "."
	}
	return filepath.Join(base, filepath.Clean(path))
}

func agentFileCheckDir(path string) string {
	info, err := os.Stat(path)
	if err != nil {
		return agentFileAccessError(path, err)
	}
	if !info.IsDir() {
		return fmt.Sprintf("path is not a directory: %s", path)
	}
	return ""
}

func agentFileAccessError(path string, err error) string {
	if os.IsNotExist(err) {
		return fmt.Sprintf("path does not exist: %s", path)
	}
	if os.IsPermission(err) {
		return fmt.Sprintf("permission denied: %s", path)
	}
	return fmt.Sprintf("cannot access path: %v", err)
}

func agentFileReadLimited(path string, limit int) ([]byte, bool, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, false, err
	}
	defer func() {
		_ = file.Close()
	}()

	data, err := io.ReadAll(io.LimitReader(file, int64(limit)+1))
	if err != nil {
		return nil, false, err
	}
	if len(data) > limit {
		return data[:limit], true, nil
	}
	return data, false, nil
}

func agentFileWriteAtomic(path string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}

	file, err := os.CreateTemp(dir, ".agent-file-*")
	if err != nil {
		return err
	}
	tempPath := file.Name()
	defer func() {
		_ = file.Close()
		_ = os.Remove(tempPath)
	}()

	if err := file.Chmod(mode); err != nil {
		return err
	}
	if _, err := file.Write(data); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(tempPath, path)
}

func agentFileIsBinary(data []byte) bool {
	sniff := data
	if len(sniff) > agentFileBinarySniffBytes {
		sniff = sniff[:agentFileBinarySniffBytes]
	}
	return bytes.IndexByte(sniff, 0) >= 0
}

func agentFileSplitLines(content string) []string {
	if content == "" {
		return nil
	}
	lines := strings.Split(content, "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	return lines
}

func agentFileClipText(text string, limit int) string {
	if limit <= 0 {
		return ""
	}
	runes := []rune(text)
	if len(runes) <= limit {
		return text
	}
	return string(runes[:limit])
}

func agentFileEditPreview(before string, after string) string {
	oldLines := agentFileSplitLines(before)
	newLines := agentFileSplitLines(after)

	prefix := 0
	for prefix < len(oldLines) && prefix < len(newLines) && oldLines[prefix] == newLines[prefix] {
		prefix++
	}
	suffix := 0
	for suffix < len(oldLines)-prefix && suffix < len(newLines)-prefix &&
		oldLines[len(oldLines)-1-suffix] == newLines[len(newLines)-1-suffix] {
		suffix++
	}

	oldEnd := len(oldLines) - suffix
	newEnd := len(newLines) - suffix
	oldChanged := oldEnd - prefix
	newChanged := newEnd - prefix
	if oldChanged <= 0 && newChanged <= 0 {
		return ""
	}

	contextBefore := min(2, prefix)
	contextAfter := min(2, suffix)
	budget := agentFileEditPreviewLines - contextBefore - contextAfter
	if budget < 1 {
		budget = 1
	}

	showOld := min(oldChanged, max(1, budget/2))
	showNew := min(newChanged, budget-showOld)
	if showNew == 0 && newChanged > 0 && showOld > 1 {
		showOld--
		showNew = 1
	}
	if showOld+showNew < budget {
		showOld = min(oldChanged, budget-showNew)
	}

	preview := make([]string, 0, agentFileEditPreviewLines)
	for i := prefix - contextBefore; i < prefix; i++ {
		preview = append(preview, fmt.Sprintf("%6d   %s", i+1, agentFileClipText(newLines[i], agentFileEditPreviewLineLen)))
	}
	for i := prefix; i < prefix+showOld; i++ {
		preview = append(preview, fmt.Sprintf("%6d - %s", i+1, agentFileClipText(oldLines[i], agentFileEditPreviewLineLen)))
	}
	for i := prefix; i < prefix+showNew; i++ {
		preview = append(preview, fmt.Sprintf("%6d + %s", i+1, agentFileClipText(newLines[i], agentFileEditPreviewLineLen)))
	}
	for i := newEnd; i < newEnd+contextAfter; i++ {
		preview = append(preview, fmt.Sprintf("%6d   %s", i+1, agentFileClipText(newLines[i], agentFileEditPreviewLineLen)))
	}
	if showOld < oldChanged || showNew < newChanged {
		preview = append(preview, "...")
	}
	return strings.Join(preview, "\n")
}

func agentFileGlobRegexp(pattern string) (*regexp.Regexp, error) {
	normalized := filepath.ToSlash(strings.TrimSpace(pattern))
	normalized = strings.TrimLeft(normalized, "/")
	for strings.HasPrefix(normalized, "./") {
		normalized = normalized[2:]
	}
	normalized = strings.TrimRight(normalized, "/")
	if normalized == "" {
		return nil, fmt.Errorf("pattern must not be empty")
	}

	parts := strings.Split(normalized, "/")
	collapsed := make([]string, 0, len(parts))
	for _, part := range parts {
		if part == "**" && len(collapsed) > 0 && collapsed[len(collapsed)-1] == "**" {
			continue
		}
		collapsed = append(collapsed, part)
	}
	parts = collapsed

	var expression strings.Builder
	expression.WriteString("^")
	for i, part := range parts {
		if part == "**" {
			if i == len(parts)-1 {
				if i == 0 {
					expression.WriteString(".*")
				} else {
					expression.WriteString("(?:/.*)?")
				}
			} else if i == 0 {
				expression.WriteString("(?:[^/]+/)*")
			} else {
				expression.WriteString("(?:/[^/]+)*/")
			}
			continue
		}
		if i > 0 && parts[i-1] != "**" {
			expression.WriteString("/")
		}
		for _, ch := range part {
			switch ch {
			case '*':
				expression.WriteString("[^/]*")
			case '?':
				expression.WriteString("[^/]")
			default:
				expression.WriteString(regexp.QuoteMeta(string(ch)))
			}
		}
	}
	expression.WriteString("$")
	return regexp.Compile(expression.String())
}

func agentFilePatternAllowsHidden(pattern string) bool {
	pattern = filepath.ToSlash(strings.TrimSpace(pattern))
	pattern = strings.TrimLeft(pattern, "/")
	for strings.HasPrefix(pattern, "./") {
		pattern = pattern[2:]
	}
	first := pattern
	if index := strings.Index(first, "/"); index >= 0 {
		first = first[:index]
	}
	return strings.HasPrefix(first, ".")
}

func agentFileWalk(base string, allowHidden bool, visit func(rel string, abs string) bool) error {
	return filepath.WalkDir(base, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if path == base {
			return nil
		}
		rel, relErr := filepath.Rel(base, path)
		if relErr != nil {
			return relErr
		}
		rel = filepath.ToSlash(rel)
		if entry.IsDir() {
			name := entry.Name()
			if agentFileSkipDir(name) || (!allowHidden && strings.HasPrefix(name, ".")) {
				return filepath.SkipDir
			}
			return nil
		}
		if visit(rel, path) {
			return filepath.SkipAll
		}
		return nil
	})
}

func agentFileSkipDir(name string) bool {
	switch name {
	case ".git", "node_modules", ".venv", "venv", "dist", "build", "target":
		return true
	default:
		return false
	}
}

func agentFileGrepRead(abs string, rel string, matcher *regexp.Regexp, maxMatches int) []agentFileGrepMatch {
	if maxMatches <= 0 {
		return nil
	}
	info, err := os.Stat(abs)
	if err != nil || !info.Mode().IsRegular() || info.Size() > agentFileGrepMaxBytes {
		return nil
	}
	data, err := os.ReadFile(abs)
	if err != nil {
		return nil
	}
	if agentFileIsBinary(data) {
		return nil
	}

	lines := agentFileSplitLines(string(data))
	matches := make([]agentFileGrepMatch, 0, min(maxMatches, 16))
	for i, line := range lines {
		if !matcher.MatchString(line) {
			continue
		}
		text := strings.TrimRightFunc(line, unicode.IsSpace)
		text = agentFileClipText(text, agentFileGrepMaxLineChars)
		matches = append(matches, agentFileGrepMatch{
			Path: rel,
			Line: i + 1,
			Text: text,
		})
		if len(matches) >= maxMatches {
			break
		}
	}
	return matches
}

type agentFileDiffOp struct {
	kind byte
	text string
}

func agentFileUnifiedDiff(path string, before string, after string) (string, bool) {
	beforeLines := agentFileSplitLines(before)
	afterLines := agentFileSplitLines(after)
	ops := agentFileDiffOps(beforeLines, afterLines)

	first := -1
	last := -1
	for i, op := range ops {
		if op.kind != ' ' {
			if first < 0 {
				first = i
			}
			last = i
		}
	}
	if first < 0 {
		return "", false
	}

	start := max(0, first-agentFileDiffContext)
	end := min(len(ops), last+agentFileDiffContext+1)

	oldLine := 0
	newLine := 0
	for i := 0; i < start; i++ {
		switch ops[i].kind {
		case ' ':
			oldLine++
			newLine++
		case '-':
			oldLine++
		case '+':
			newLine++
		}
	}

	oldStart := oldLine + 1
	newStart := newLine + 1
	oldCount := 0
	newCount := 0
	for i := start; i < end; i++ {
		switch ops[i].kind {
		case ' ':
			oldCount++
			newCount++
		case '-':
			oldCount++
		case '+':
			newCount++
		}
	}
	if oldCount == 0 {
		oldStart = oldLine
	}
	if newCount == 0 {
		newStart = newLine
	}

	var builder strings.Builder
	builder.WriteString("--- ")
	builder.WriteString(path)
	builder.WriteString("\n+++ ")
	builder.WriteString(path)
	builder.WriteString("\n")
	builder.WriteString(fmt.Sprintf("@@ -%d,%d +%d,%d @@\n", oldStart, oldCount, newStart, newCount))

	truncated := false
	for i := start; i < end; i++ {
		line := string(ops[i].kind) + ops[i].text + "\n"
		if builder.Len()+len(line) > agentFileDiffMaxBytes {
			truncated = true
			break
		}
		builder.WriteString(line)
	}
	if truncated {
		builder.WriteString("... diff truncated ...\n")
	}
	return builder.String(), truncated
}

func agentFileDiffOps(before []string, after []string) []agentFileDiffOp {
	n := len(before)
	m := len(after)
	if n == 0 {
		ops := make([]agentFileDiffOp, 0, m)
		for _, line := range after {
			ops = append(ops, agentFileDiffOp{kind: '+', text: line})
		}
		return ops
	}
	if m == 0 {
		ops := make([]agentFileDiffOp, 0, n)
		for _, line := range before {
			ops = append(ops, agentFileDiffOp{kind: '-', text: line})
		}
		return ops
	}
	if int64(n)*int64(m) > agentFileDiffMaxCells {
		ops := make([]agentFileDiffOp, 0, n+m)
		for _, line := range before {
			ops = append(ops, agentFileDiffOp{kind: '-', text: line})
		}
		for _, line := range after {
			ops = append(ops, agentFileDiffOp{kind: '+', text: line})
		}
		return ops
	}

	width := m + 1
	dp := make([]int32, (n+1)*width)
	for i := n - 1; i >= 0; i-- {
		row := i * width
		next := (i + 1) * width
		for j := m - 1; j >= 0; j-- {
			if before[i] == after[j] {
				dp[row+j] = dp[next+j+1] + 1
			} else {
				dp[row+j] = max(dp[next+j], dp[row+j+1])
			}
		}
	}

	ops := make([]agentFileDiffOp, 0, n+m)
	i := 0
	j := 0
	for i < n && j < m {
		if before[i] == after[j] {
			ops = append(ops, agentFileDiffOp{kind: ' ', text: before[i]})
			i++
			j++
		} else if dp[(i+1)*width+j] >= dp[i*width+j+1] {
			ops = append(ops, agentFileDiffOp{kind: '-', text: before[i]})
			i++
		} else {
			ops = append(ops, agentFileDiffOp{kind: '+', text: after[j]})
			j++
		}
	}
	for i < n {
		ops = append(ops, agentFileDiffOp{kind: '-', text: before[i]})
		i++
	}
	for j < m {
		ops = append(ops, agentFileDiffOp{kind: '+', text: after[j]})
		j++
	}
	return ops
}
