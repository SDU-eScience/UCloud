package job_introspection

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"unicode"
)

const (
	agentFileReadScanMaxBytes     = 2 * 1024 * 1024
	agentFileReadOutputMaxBytes   = 50 * 1024
	agentFileReadDefaultLimit     = 2000
	agentFileReadMaxLimit         = 2000
	agentFileReadMaxLineChars     = 2000
	agentFileBinarySniffBytes     = 8 * 1024
	agentFileGlobDefaultLimit     = 200
	agentFileGlobMaxLimit         = 1000
	agentFileGrepDefaultLimit     = 100
	agentFileGrepMaxLimit         = 500
	agentFileGrepMaxBytes         = 2 * 1024 * 1024
	agentFileGrepMaxLineChars     = 400
	agentFileDiffContext          = 3
	agentFileDiffMaxBytes         = 16 * 1024
	agentFileDiffMaxCells         = 4_000_000
	agentInstructionsMaxFileBytes = 32 * 1024
)

type agentFileToolOutput struct {
	Output             string
	Error              string
	Diff               string
	NestedInstructions []AgentNestedInstruction
}

type agentFileReadResult struct {
	Path       string `json:"path"`
	Type       string `json:"type,omitempty"`
	Content    string `json:"content"`
	StartLine  int    `json:"start_line"`
	EndLine    int    `json:"end_line"`
	Lines      int    `json:"lines"`
	TotalLines int    `json:"total_lines,omitempty"`
	Truncated  bool   `json:"truncated"`
}

type agentFileWriteResult struct {
	Path          string `json:"path"`
	Bytes         int    `json:"bytes"`
	Created       bool   `json:"created"`
	Diff          string `json:"diff,omitempty"`
	DiffTruncated bool   `json:"diff_truncated,omitempty"`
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

type agentFileEditResult struct {
	Path          string `json:"path"`
	Replacements  int    `json:"replacements"`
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

var (
	agentSkillNamePattern = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
	agentSkillStageMu     sync.Mutex
)

func agentFileExecuteTool(ctx context.Context, name string, rawArgs string, workDir string, seenNested map[string]bool) agentFileToolOutput {
	switch strings.TrimSpace(name) {
	case "read":
		return agentFileToolRead(rawArgs, workDir, seenNested)
	case "write":
		return agentFileToolWrite(rawArgs, workDir, seenNested)
	case "edit":
		return agentFileToolEdit(rawArgs, workDir, seenNested)
	case "glob":
		return agentFileToolGlob(ctx, rawArgs, workDir)
	case "grep":
		return agentFileToolGrep(ctx, rawArgs, workDir)
	default:
		return agentFileToolOutput{Error: fmt.Sprintf("unknown file tool: %s", name)}
	}
}

func agentFileDecodeJSON(raw string, target any) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		trimmed = "{}"
	}
	if err := json.Unmarshal([]byte(trimmed), target); err != nil {
		return "tool arguments must be valid JSON"
	}
	return ""
}

func agentFileEncodeJSON(value any) string {
	encoded, err := json.Marshal(value)
	if err != nil {
		return "{}"
	}
	return string(encoded)
}

func agentFileToolRead(rawArgs string, workDir string, seenNested map[string]bool) agentFileToolOutput {
	var args struct {
		Path   string `json:"path"`
		Offset int    `json:"offset"`
		Limit  int    `json:"limit"`
	}
	if msg := agentFileDecodeJSON(rawArgs, &args); msg != "" {
		return agentFileToolOutput{Error: msg}
	}
	resolved, msg := agentFileResolvePath(workDir, args.Path)
	if msg != "" {
		return agentFileToolOutput{Error: msg}
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return agentFileToolOutput{Error: agentFileAccessError(resolved, err)}
	}
	nested := agentFileFindNestedInstructions(workDir, resolved, seenNested)

	if info.IsDir() {
		entries, readErr := os.ReadDir(resolved)
		if readErr != nil {
			return agentFileToolOutput{Error: fmt.Sprintf("failed to list directory: %v", readErr)}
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
		res := agentFilePaginate(resolved, "directory", names, args.Offset, args.Limit, false, false)
		return agentFileToolOutput{Output: agentFileEncodeJSON(res), NestedInstructions: nested}
	}
	if !info.Mode().IsRegular() {
		return agentFileToolOutput{Error: fmt.Sprintf("cannot read non-regular file: %s", resolved)}
	}

	res, errMsg := agentFileReadStream(resolved, info.Size(), args.Offset, args.Limit)
	if errMsg != "" {
		return agentFileToolOutput{Error: errMsg}
	}
	return agentFileToolOutput{Output: agentFileEncodeJSON(res), NestedInstructions: nested}
}

func agentFileReadNextLine(br *bufio.Reader, captureLimit int) (string, bool, bool, error) {
	var buf []byte
	lineClipped := false
	gotAny := false
	for {
		frag, err := br.ReadSlice('\n')
		if len(frag) > 0 {
			gotAny = true
			if captureLimit > 0 {
				need := captureLimit - len(buf)
				if need > 0 {
					if len(frag) <= need {
						buf = append(buf, frag...)
					} else {
						buf = append(buf, frag[:need]...)
						lineClipped = true
					}
				} else {
					lineClipped = true
				}
			}
		}
		if err == bufio.ErrBufferFull {
			continue
		}
		if err != nil && err != io.EOF {
			return "", false, false, err
		}
		eof := err == io.EOF
		if !gotAny && eof {
			return "", false, true, nil
		}
		if captureLimit <= 0 {
			return "", true, eof, nil
		}
		if !lineClipped {
			if len(buf) > 0 && buf[len(buf)-1] == '\n' {
				buf = buf[:len(buf)-1]
			}
			if len(buf) > 0 && buf[len(buf)-1] == '\r' {
				buf = buf[:len(buf)-1]
			}
		}
		text := string(buf)
		if lineClipped {
			text = strings.ToValidUTF8(text, "") + "..."
		}
		return text, true, eof, nil
	}
}

func agentFileReadStream(resolved string, fileSize int64, offset int, limit int) (agentFileReadResult, string) {
	if offset < 1 {
		offset = 1
	}
	if limit <= 0 {
		limit = agentFileReadDefaultLimit
	}
	limit = min(limit, agentFileReadMaxLimit)

	f, err := os.Open(resolved)
	if err != nil {
		return agentFileReadResult{}, fmt.Sprintf("failed to read file: %v", err)
	}
	defer func() { _ = f.Close() }()

	head := make([]byte, agentFileBinarySniffBytes)
	headN, headErr := io.ReadFull(f, head)
	if headErr != nil && headErr != io.EOF && headErr != io.ErrUnexpectedEOF {
		return agentFileReadResult{}, fmt.Sprintf("failed to read file: %v", headErr)
	}
	head = head[:headN]
	if agentFileIsBinary(head) {
		return agentFileReadResult{}, fmt.Sprintf("cannot read binary file: %s", resolved)
	}

	br := bufio.NewReaderSize(io.MultiReader(bytes.NewReader(head), f), 32*1024)
	lineNo := 0
	hitEOF := false

	for lineNo < offset-1 {
		_, ok, eof, readErr := agentFileReadNextLine(br, 0)
		if readErr != nil {
			return agentFileReadResult{}, fmt.Sprintf("failed to read file: %v", readErr)
		}
		if ok {
			lineNo++
		}
		if eof {
			hitEOF = true
			break
		}
	}

	formatted := make([]string, 0, min(limit, 256))
	outputBytes := 0
	outputTruncated := false

	for !hitEOF && len(formatted) < limit {
		text, ok, eof, readErr := agentFileReadNextLine(br, agentFileReadMaxLineChars)
		if readErr != nil {
			return agentFileReadResult{}, fmt.Sprintf("failed to read file: %v", readErr)
		}
		if ok {
			lineNo++
			rendered := fmt.Sprintf("%6d\t%s", lineNo, text)
			lineBytes := len(rendered)
			if len(formatted) > 0 {
				lineBytes++
			}
			if outputBytes+lineBytes > agentFileReadOutputMaxBytes {
				if len(formatted) == 0 {
					formatted = append(formatted, strings.ToValidUTF8(rendered[:min(len(rendered), agentFileReadOutputMaxBytes)], ""))
				}
				outputTruncated = true
				break
			}
			formatted = append(formatted, rendered)
			outputBytes += lineBytes
		}
		if eof {
			hitEOF = true
			break
		}
	}

	totalLines := 0
	hasMore := false
	if hitEOF {
		totalLines = lineNo
	} else if fileSize <= agentFileReadScanMaxBytes {
		remaining := 0
		var lastByte byte
		sawBytes := false
		buf := make([]byte, 32*1024)
		for {
			n, readErr := br.Read(buf)
			if n > 0 {
				sawBytes = true
				remaining += bytes.Count(buf[:n], []byte{'\n'})
				lastByte = buf[n-1]
			}
			if readErr == io.EOF {
				break
			}
			if readErr != nil {
				break
			}
		}
		if sawBytes && lastByte != '\n' {
			remaining++
		}
		hasMore = sawBytes
		totalLines = lineNo + remaining
	} else {
		_, peekErr := br.Peek(1)
		hasMore = peekErr == nil
	}

	endLine := 0
	if len(formatted) > 0 {
		endLine = offset + len(formatted) - 1
	}
	return agentFileReadResult{
		Path:       resolved,
		Content:    strings.Join(formatted, "\n"),
		StartLine:  offset,
		EndLine:    endLine,
		Lines:      len(formatted),
		TotalLines: totalLines,
		Truncated:  outputTruncated || hasMore,
	}, ""
}

func agentFilePaginate(resolved string, kind string, items []string, offset int, limit int, numbered bool, bytesTruncated bool) agentFileReadResult {
	if offset < 1 {
		offset = 1
	}
	if limit <= 0 {
		limit = agentFileReadDefaultLimit
	}
	limit = min(limit, agentFileReadMaxLimit)

	total := len(items)
	start := min(offset-1, total)
	end := min(start+limit, total)

	selected := items[start:end]
	formatted := make([]string, 0, len(selected))
	outputBytes := 0
	outputTruncated := false
	for i, item := range selected {
		rendered := item
		if numbered {
			rendered = fmt.Sprintf("%6d\t%s", offset+i, item)
		}
		lineBytes := len(rendered)
		if len(formatted) > 0 {
			lineBytes++
		}
		if outputBytes+lineBytes > agentFileReadOutputMaxBytes {
			if len(formatted) == 0 {
				formatted = append(formatted, strings.ToValidUTF8(rendered[:min(len(rendered), agentFileReadOutputMaxBytes)], ""))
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
	return agentFileReadResult{
		Path:       resolved,
		Type:       kind,
		Content:    strings.Join(formatted, "\n"),
		StartLine:  offset,
		EndLine:    endLine,
		Lines:      len(formatted),
		TotalLines: total,
		Truncated:  bytesTruncated || outputTruncated || start+len(formatted) < total,
	}
}

func agentFileToolWrite(rawArgs string, workDir string, seenNested map[string]bool) agentFileToolOutput {
	var args struct {
		Path    string `json:"path"`
		Content string `json:"content"`
	}
	if msg := agentFileDecodeJSON(rawArgs, &args); msg != "" {
		return agentFileToolOutput{Error: msg}
	}
	resolved, msg := agentFileResolvePath(workDir, args.Path)
	if msg != "" {
		return agentFileToolOutput{Error: msg}
	}

	mode := os.FileMode(0o644)
	created := true
	before := ""
	diffReadable := true
	info, err := os.Stat(resolved)
	if err == nil {
		if info.IsDir() {
			return agentFileToolOutput{Error: fmt.Sprintf("path is a directory: %s", resolved)}
		}
		if !info.Mode().IsRegular() {
			return agentFileToolOutput{Error: fmt.Sprintf("cannot overwrite non-regular file: %s", resolved)}
		}
		mode = info.Mode().Perm()
		created = false
		if info.Size() > agentFileReadScanMaxBytes {
			diffReadable = false
		} else {
			data, _, readErr := agentFileReadLimited(resolved, agentFileReadScanMaxBytes)
			if readErr != nil || agentFileIsBinary(data) {
				diffReadable = false
			} else {
				before = string(data)
			}
		}
	} else if !os.IsNotExist(err) {
		return agentFileToolOutput{Error: agentFileAccessError(resolved, err)}
	}

	if err := agentFileWriteAtomic(resolved, []byte(args.Content), mode); err != nil {
		return agentFileToolOutput{Error: fmt.Sprintf("failed to write file: %v", err)}
	}

	diff := ""
	diffTruncated := false
	if diffReadable {
		diff, diffTruncated = agentFileUnifiedDiff(resolved, before, args.Content)
	} else {
		diffTruncated = true
	}

	nested := agentFileFindNestedInstructions(workDir, resolved, seenNested)
	return agentFileToolOutput{
		Output: agentFileEncodeJSON(agentFileWriteResult{
			Path:          resolved,
			Bytes:         len(args.Content),
			Created:       created,
			Diff:          diff,
			DiffTruncated: diffTruncated,
		}),
		Diff:               diff,
		NestedInstructions: nested,
	}
}

func agentFileToolEdit(rawArgs string, workDir string, seenNested map[string]bool) agentFileToolOutput {
	var args struct {
		Path       string              `json:"path"`
		OldString  string              `json:"old_string"`
		NewString  string              `json:"new_string"`
		ReplaceAll bool                `json:"replace_all"`
		Edits      []agentFileEditItem `json:"edits"`
	}
	if msg := agentFileDecodeJSON(rawArgs, &args); msg != "" {
		return agentFileToolOutput{Error: msg}
	}
	resolved, msg := agentFileResolvePath(workDir, args.Path)
	if msg != "" {
		return agentFileToolOutput{Error: msg}
	}

	var edits []agentFileEditItem
	if len(args.Edits) > 0 {
		if args.OldString != "" || args.NewString != "" {
			return agentFileToolOutput{Error: "provide either edits or old_string/new_string, not both"}
		}
		edits = args.Edits
	} else {
		if args.OldString == "" {
			return agentFileToolOutput{Error: "old_string or edits is required"}
		}
		edits = []agentFileEditItem{{OldString: args.OldString, NewString: args.NewString, ReplaceAll: args.ReplaceAll}}
	}

	info, err := os.Stat(resolved)
	if err != nil {
		return agentFileToolOutput{Error: agentFileAccessError(resolved, err)}
	}
	if info.IsDir() {
		return agentFileToolOutput{Error: fmt.Sprintf("path is a directory: %s", resolved)}
	}
	if !info.Mode().IsRegular() {
		return agentFileToolOutput{Error: fmt.Sprintf("cannot edit non-regular file: %s", resolved)}
	}
	if info.Size() > agentFileReadScanMaxBytes {
		return agentFileToolOutput{Error: fmt.Sprintf("file is too large to edit (max 2 MB): %s", resolved)}
	}

	data, truncated, err := agentFileReadLimited(resolved, agentFileReadScanMaxBytes)
	if err != nil {
		return agentFileToolOutput{Error: fmt.Sprintf("failed to read file: %v", err)}
	}
	if truncated {
		return agentFileToolOutput{Error: fmt.Sprintf("file is too large to edit (max 2 MB): %s", resolved)}
	}
	if agentFileIsBinary(data) {
		return agentFileToolOutput{Error: fmt.Sprintf("cannot edit binary file: %s", resolved)}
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
		return agentFileToolOutput{Error: strings.Join(failures, "; ")}
	}

	sort.Slice(spans, func(i, j int) bool {
		if spans[i].start == spans[j].start {
			return spans[i].end < spans[j].end
		}
		return spans[i].start < spans[j].start
	})
	for i := 1; i < len(spans); i++ {
		if spans[i].start < spans[i-1].end {
			return agentFileToolOutput{Error: fmt.Sprintf("edits[%d] and edits[%d] overlap; merge neighboring changes into one edit", spans[i-1].editIndex, spans[i].editIndex)}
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

	if err := agentFileWriteAtomic(resolved, []byte(updated), info.Mode().Perm()); err != nil {
		return agentFileToolOutput{Error: fmt.Sprintf("failed to write file: %v", err)}
	}

	diff, diffTruncated := agentFileUnifiedDiff(resolved, content, updated)
	nested := agentFileFindNestedInstructions(workDir, resolved, seenNested)
	return agentFileToolOutput{
		Output: agentFileEncodeJSON(agentFileEditResult{
			Path:          resolved,
			Replacements:  len(spans),
			Diff:          diff,
			DiffTruncated: diffTruncated,
		}),
		Diff:               diff,
		NestedInstructions: nested,
	}
}

func agentFileToolGlob(ctx context.Context, rawArgs string, workDir string) agentFileToolOutput {
	var args struct {
		Pattern string `json:"pattern"`
		Path    string `json:"path"`
		Limit   int    `json:"limit"`
	}
	if msg := agentFileDecodeJSON(rawArgs, &args); msg != "" {
		return agentFileToolOutput{Error: msg}
	}
	pattern := strings.TrimSpace(args.Pattern)
	if pattern == "" {
		return agentFileToolOutput{Error: "pattern is required"}
	}
	matcher, err := agentFileGlobRegexp(pattern)
	if err != nil {
		return agentFileToolOutput{Error: fmt.Sprintf("invalid pattern: %v", err)}
	}
	base := agentFileBaseDir(workDir, args.Path)
	if msg := agentFileCheckDir(base); msg != "" {
		return agentFileToolOutput{Error: msg}
	}
	limit := args.Limit
	if limit <= 0 {
		limit = agentFileGlobDefaultLimit
	}
	limit = min(limit, agentFileGlobMaxLimit)

	allowHidden := agentFilePatternAllowsHidden(pattern)
	walkBase, relPrefix := agentFileGlobSplitBase(base, pattern)
	if walkBase != base {
		info, statErr := os.Stat(walkBase)
		if statErr != nil || !info.IsDir() {
			return agentFileToolOutput{Output: agentFileEncodeJSON(agentFileGlobResult{
				Pattern: pattern,
				Path:    base,
				Matches: []string{},
			})}
		}
	}

	if matches, truncated, ok := agentFileGlobRipgrep(ctx, walkBase, relPrefix, matcher, allowHidden, limit); ok {
		sort.Strings(matches)
		return agentFileToolOutput{Output: agentFileEncodeJSON(agentFileGlobResult{
			Pattern:   pattern,
			Path:      base,
			Matches:   matches,
			Count:     len(matches),
			Truncated: truncated,
		})}
	}

	var mu sync.Mutex
	matches := make([]string, 0)
	truncated := false
	walkErr := agentFileWalkParallel(ctx, walkBase, allowHidden, func(rel string, _ string) bool {
		fullRel := agentFileJoinRel(relPrefix, rel)
		if !matcher.MatchString(fullRel) {
			return false
		}
		mu.Lock()
		if len(matches) >= limit {
			truncated = true
			mu.Unlock()
			return true
		}
		matches = append(matches, fullRel)
		mu.Unlock()
		return false
	})
	if walkErr != nil {
		return agentFileToolOutput{Error: fmt.Sprintf("failed to scan files: %v", walkErr)}
	}
	sort.Strings(matches)
	return agentFileToolOutput{Output: agentFileEncodeJSON(agentFileGlobResult{
		Pattern:   pattern,
		Path:      base,
		Matches:   matches,
		Count:     len(matches),
		Truncated: truncated,
	})}
}

func agentFileToolGrep(ctx context.Context, rawArgs string, workDir string) agentFileToolOutput {
	var args struct {
		Pattern       string `json:"pattern"`
		Path          string `json:"path"`
		Glob          string `json:"glob"`
		CaseSensitive *bool  `json:"case_sensitive"`
		Limit         int    `json:"limit"`
	}
	if msg := agentFileDecodeJSON(rawArgs, &args); msg != "" {
		return agentFileToolOutput{Error: msg}
	}
	pattern := strings.TrimSpace(args.Pattern)
	if pattern == "" {
		return agentFileToolOutput{Error: "pattern is required"}
	}
	caseSensitive := args.CaseSensitive == nil || *args.CaseSensitive
	expression := pattern
	if !caseSensitive {
		expression = "(?i)" + expression
	}
	matcher, err := regexp.Compile(expression)
	if err != nil {
		return agentFileToolOutput{Error: fmt.Sprintf("invalid pattern: %v", err)}
	}
	var wholeFileMatcher *regexp.Regexp
	if !strings.Contains(expression, `\A`) && !strings.Contains(expression, `\z`) {
		wholeFileMatcher, _ = regexp.Compile("(?m)" + expression)
	}
	base := agentFileBaseDir(workDir, args.Path)
	if msg := agentFileCheckDir(base); msg != "" {
		return agentFileToolOutput{Error: msg}
	}

	glob := strings.TrimSpace(args.Glob)
	var globMatcher *regexp.Regexp
	allowHidden := false
	walkBase := base
	relPrefix := ""
	if glob != "" {
		globMatcher, err = agentFileGlobRegexp(glob)
		if err != nil {
			return agentFileToolOutput{Error: fmt.Sprintf("invalid glob: %v", err)}
		}
		allowHidden = agentFilePatternAllowsHidden(glob)
		walkBase, relPrefix = agentFileGlobSplitBase(base, glob)
		if walkBase != base {
			info, statErr := os.Stat(walkBase)
			if statErr != nil || !info.IsDir() {
				return agentFileToolOutput{Output: agentFileEncodeJSON(agentFileGrepResult{
					Pattern: pattern,
					Path:    base,
					Matches: []agentFileGrepMatch{},
				})}
			}
		}
	}
	limit := args.Limit
	if limit <= 0 {
		limit = agentFileGrepDefaultLimit
	}
	limit = min(limit, agentFileGrepMaxLimit)

	if matches, truncated, ok := agentFileGrepRipgrep(ctx, walkBase, relPrefix, pattern, caseSensitive, globMatcher, allowHidden, limit); ok {
		sort.Slice(matches, func(i, j int) bool {
			if matches[i].Path != matches[j].Path {
				return matches[i].Path < matches[j].Path
			}
			return matches[i].Line < matches[j].Line
		})
		return agentFileToolOutput{Output: agentFileEncodeJSON(agentFileGrepResult{
			Pattern:   pattern,
			Path:      base,
			Matches:   matches,
			Count:     len(matches),
			Truncated: truncated,
		})}
	}

	var mu sync.Mutex
	matches := make([]agentFileGrepMatch, 0)
	truncated := false
	walkErr := agentFileWalkParallel(ctx, walkBase, allowHidden, func(rel string, abs string) bool {
		fullRel := agentFileJoinRel(relPrefix, rel)
		if globMatcher != nil && !globMatcher.MatchString(fullRel) {
			return false
		}
		mu.Lock()
		remaining := limit - len(matches)
		mu.Unlock()
		if remaining <= 0 {
			return true
		}
		fileMatches := agentFileGrepRead(abs, fullRel, matcher, wholeFileMatcher, remaining+1)
		if len(fileMatches) == 0 {
			return false
		}
		mu.Lock()
		matches = append(matches, fileMatches...)
		stop := false
		if len(matches) > limit {
			matches = matches[:limit]
			truncated = true
			stop = true
		}
		mu.Unlock()
		return stop
	})
	if walkErr != nil {
		return agentFileToolOutput{Error: fmt.Sprintf("failed to scan files: %v", walkErr)}
	}
	sort.Slice(matches, func(i, j int) bool {
		if matches[i].Path != matches[j].Path {
			return matches[i].Path < matches[j].Path
		}
		return matches[i].Line < matches[j].Line
	})
	return agentFileToolOutput{Output: agentFileEncodeJSON(agentFileGrepResult{
		Pattern:   pattern,
		Path:      base,
		Matches:   matches,
		Count:     len(matches),
		Truncated: truncated,
	})}
}

func agentFileResolvePath(workDir string, p string) (string, string) {
	p = strings.TrimSpace(p)
	if p == "" {
		return "", "path is required"
	}
	if filepath.IsAbs(p) {
		return filepath.Clean(p), ""
	}
	base := strings.TrimSpace(workDir)
	if base == "" {
		base = "."
	}
	return filepath.Join(base, filepath.Clean(p)), ""
}

func agentFileBaseDir(workDir string, p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		base := strings.TrimSpace(workDir)
		if base == "" {
			return "."
		}
		return filepath.Clean(base)
	}
	resolved, _ := agentFileResolvePath(workDir, p)
	return resolved
}

func agentFileCheckDir(p string) string {
	info, err := os.Stat(p)
	if err != nil {
		return agentFileAccessError(p, err)
	}
	if !info.IsDir() {
		return fmt.Sprintf("path is not a directory: %s", p)
	}
	return ""
}

func agentFileAccessError(p string, err error) string {
	if os.IsNotExist(err) {
		return fmt.Sprintf("path does not exist: %s", p)
	}
	if os.IsPermission(err) {
		return fmt.Sprintf("permission denied: %s", p)
	}
	return fmt.Sprintf("cannot access %s: %v", p, err)
}

func agentFileReadLimited(p string, limit int) ([]byte, bool, error) {
	f, err := os.Open(p)
	if err != nil {
		return nil, false, err
	}
	defer func() { _ = f.Close() }()
	data, err := io.ReadAll(io.LimitReader(f, int64(limit)+1))
	if err != nil {
		return nil, false, err
	}
	if len(data) > limit {
		return data[:limit], true, nil
	}
	return data, false, nil
}

func agentFileWriteAtomic(p string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(p)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".ucloud-write-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, p); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func agentFileIsBinary(data []byte) bool {
	sample := data
	if len(sample) > agentFileBinarySniffBytes {
		sample = sample[:agentFileBinarySniffBytes]
	}
	return bytes.IndexByte(sample, 0) >= 0
}

func agentFileSplitLines(content string) []string {
	if content == "" {
		return nil
	}
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	return lines
}

func agentFileClipText(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	return strings.ToValidUTF8(text[:limit], "") + "..."
}

func agentFileGlobRegexp(pattern string) (*regexp.Regexp, error) {
	pattern = filepath.ToSlash(strings.TrimPrefix(strings.TrimSpace(pattern), "./"))
	var out strings.Builder
	out.WriteString("^")
	agentFileGlobWriteRegexp(&out, pattern)
	out.WriteString("$")
	return regexp.Compile(out.String())
}

func agentFileGlobWriteRegexp(out *strings.Builder, pattern string) {
	for i := 0; i < len(pattern); i++ {
		switch pattern[i] {
		case '*':
			if i+1 < len(pattern) && pattern[i+1] == '*' {
				if i+2 < len(pattern) && pattern[i+2] == '/' {
					out.WriteString("(?:.*/)?")
					i += 2
				} else {
					out.WriteString(".*")
					i++
				}
			} else {
				out.WriteString("[^/]*")
			}
		case '?':
			out.WriteString("[^/]")
		case '[':
			end := strings.IndexByte(pattern[i+1:], ']')
			if end < 0 {
				out.WriteString(`\[`)
				continue
			}
			class := pattern[i+1 : i+1+end]
			if strings.HasPrefix(class, "!") {
				class = "^" + class[1:]
			}
			out.WriteByte('[')
			out.WriteString(class)
			out.WriteByte(']')
			i += end + 1
		case '{':
			end, alts := agentFileGlobParseBraces(pattern, i)
			if end < 0 {
				out.WriteString(`\{`)
				continue
			}
			out.WriteString("(?:")
			for altIdx, alt := range alts {
				if altIdx > 0 {
					out.WriteByte('|')
				}
				agentFileGlobWriteRegexp(out, alt)
			}
			out.WriteByte(')')
			i = end
		case '.', '+', '(', ')', '|', '^', '$', '}', '\\':
			out.WriteByte('\\')
			out.WriteByte(pattern[i])
		default:
			out.WriteByte(pattern[i])
		}
	}
}

func agentFileGlobParseBraces(pattern string, openIdx int) (int, []string) {
	depth := 0
	var alts []string
	start := openIdx + 1
	for i := openIdx; i < len(pattern); i++ {
		switch pattern[i] {
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				if len(alts) == 0 {
					return -1, nil
				}
				alts = append(alts, pattern[start:i])
				return i, alts
			}
		case ',':
			if depth == 1 {
				alts = append(alts, pattern[start:i])
				start = i + 1
			}
		}
	}
	return -1, nil
}

func agentFileGlobSplitBase(base string, pattern string) (string, string) {
	norm := filepath.ToSlash(strings.TrimPrefix(strings.TrimSpace(pattern), "./"))
	segs := strings.Split(norm, "/")
	if len(segs) <= 1 {
		return base, ""
	}
	var prefix []string
	for _, seg := range segs[:len(segs)-1] {
		if seg == "" || seg == "." || seg == ".." || strings.ContainsAny(seg, "*?[{") {
			break
		}
		prefix = append(prefix, seg)
	}
	if len(prefix) == 0 {
		return base, ""
	}
	relPrefix := strings.Join(prefix, "/")
	return filepath.Join(base, filepath.FromSlash(relPrefix)), relPrefix
}

func agentFileJoinRel(prefix string, rel string) string {
	rel = filepath.ToSlash(strings.TrimPrefix(rel, "./"))
	if prefix == "" {
		return rel
	}
	if rel == "" || rel == "." {
		return prefix
	}
	return prefix + "/" + rel
}

func agentFileGlobRipgrep(ctx context.Context, walkBase string, relPrefix string, matcher *regexp.Regexp, allowHidden bool, limit int) ([]string, bool, bool) {
	rgPath, err := exec.LookPath("rg")
	if err != nil {
		return nil, false, false
	}
	rgCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	rgArgs := []string{"--files", "--color=never", "--no-config"}
	if allowHidden {
		rgArgs = append(rgArgs, "--hidden")
	}
	rgArgs = append(rgArgs, agentFileRipgrepSkipArgs()...)
	cmd := exec.CommandContext(rgCtx, rgPath, rgArgs...)
	cmd.Dir = walkBase
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, false, false
	}
	if err := cmd.Start(); err != nil {
		return nil, false, false
	}

	br := bufio.NewReaderSize(stdout, 32*1024)
	matches := make([]string, 0)
	truncated := false
	for {
		line, readErr := br.ReadString('\n')
		if len(line) > 0 {
			rel := strings.TrimRight(line, "\r\n")
			if rel != "" {
				fullRel := agentFileJoinRel(relPrefix, rel)
				if matcher.MatchString(fullRel) {
					if len(matches) >= limit {
						truncated = true
						cancel()
						break
					}
					matches = append(matches, fullRel)
				}
			}
		}
		if readErr != nil {
			break
		}
	}
	waitErr := cmd.Wait()
	if truncated {
		return matches, true, true
	}
	if ctx != nil && ctx.Err() != nil {
		return nil, false, false
	}
	if waitErr != nil {
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) && exitErr.ExitCode() == 1 {
			return matches, false, true
		}
		return nil, false, false
	}
	return matches, false, true
}

func agentFileGrepRipgrep(ctx context.Context, walkBase string, relPrefix string, pattern string, caseSensitive bool, globMatcher *regexp.Regexp, allowHidden bool, limit int) ([]agentFileGrepMatch, bool, bool) {
	rgPath, err := exec.LookPath("rg")
	if err != nil {
		return nil, false, false
	}
	rgCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	rgArgs := []string{"--null", "--line-number", "--no-heading", "--with-filename", "--color=never", "--no-config", "--max-filesize", strconv.Itoa(agentFileGrepMaxBytes)}
	if caseSensitive {
		rgArgs = append(rgArgs, "-s")
	} else {
		rgArgs = append(rgArgs, "-i")
	}
	if allowHidden {
		rgArgs = append(rgArgs, "--hidden")
	}
	rgArgs = append(rgArgs, agentFileRipgrepSkipArgs()...)
	rgArgs = append(rgArgs, "--", pattern, ".")

	cmd := exec.CommandContext(rgCtx, rgPath, rgArgs...)
	cmd.Dir = walkBase
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, false, false
	}
	if err := cmd.Start(); err != nil {
		return nil, false, false
	}

	br := bufio.NewReaderSize(stdout, 64*1024)
	matches := make([]agentFileGrepMatch, 0)
	truncated := false
	for {
		line, readErr := br.ReadString('\n')
		if len(line) > 0 {
			line = strings.TrimRight(line, "\r\n")
			nulIdx := strings.IndexByte(line, 0)
			if nulIdx > 0 {
				rawPath := line[:nulIdx]
				rest := line[nulIdx+1:]
				colonIdx := strings.IndexByte(rest, ':')
				if colonIdx > 0 {
					lineNum, convErr := strconv.Atoi(rest[:colonIdx])
					if convErr == nil {
						fullRel := agentFileJoinRel(relPrefix, rawPath)
						if globMatcher == nil || globMatcher.MatchString(fullRel) {
							if len(matches) >= limit {
								truncated = true
								cancel()
								break
							}
							matches = append(matches, agentFileGrepMatch{
								Path: fullRel,
								Line: lineNum,
								Text: agentFileClipText(strings.TrimRightFunc(rest[colonIdx+1:], unicode.IsSpace), agentFileGrepMaxLineChars),
							})
						}
					}
				}
			}
		}
		if readErr != nil {
			break
		}
	}
	waitErr := cmd.Wait()
	if truncated {
		return matches, true, true
	}
	if ctx != nil && ctx.Err() != nil {
		return nil, false, false
	}
	if waitErr != nil {
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) && exitErr.ExitCode() == 1 {
			return matches, false, true
		}
		return nil, false, false
	}
	return matches, false, true
}

func agentFilePatternAllowsHidden(pattern string) bool {
	pattern = filepath.ToSlash(strings.TrimSpace(pattern))
	for _, segment := range strings.Split(pattern, "/") {
		if agentFilePatternSegmentAllowsHidden(segment) {
			return true
		}
	}
	return false
}

func agentFilePatternSegmentAllowsHidden(segment string) bool {
	if strings.HasPrefix(segment, ".") && segment != "." && segment != ".." {
		return true
	}
	for i := 0; i < len(segment); i++ {
		if segment[i] != '{' {
			continue
		}
		end, alts := agentFileGlobParseBraces(segment, i)
		if end < 0 {
			continue
		}
		for _, alt := range alts {
			if agentFilePatternSegmentAllowsHidden(alt) {
				return true
			}
		}
		i = end
	}
	return false
}

func agentFileWalkParallel(ctx context.Context, base string, allowHidden bool, visit func(rel string, abs string) bool) error {
	workers := min(max(runtime.GOMAXPROCS(0), 4), 8)
	var mu sync.Mutex
	cond := sync.NewCond(&mu)
	pendingDirs := []string{base}
	pendingFiles := []string{}
	activeWorkers := 0
	stopped := false
	var walkErr error

	stopDone := make(chan struct{})
	watchDone := make(chan struct{})
	if ctx != nil {
		go func() {
			defer close(watchDone)
			select {
			case <-ctx.Done():
				mu.Lock()
				if walkErr == nil {
					walkErr = ctx.Err()
				}
				stopped = true
				cond.Broadcast()
				mu.Unlock()
			case <-stopDone:
			}
		}()
	} else {
		close(watchDone)
	}

	var wg sync.WaitGroup
	wg.Add(workers)
	for w := 0; w < workers; w++ {
		go func() {
			defer wg.Done()
			for {
				mu.Lock()
				for !stopped && len(pendingDirs) == 0 && len(pendingFiles) == 0 && activeWorkers > 0 {
					cond.Wait()
				}
				if stopped || (len(pendingDirs) == 0 && len(pendingFiles) == 0) {
					mu.Unlock()
					return
				}
				isDir := len(pendingDirs) > 0
				var current string
				if isDir {
					current = pendingDirs[len(pendingDirs)-1]
					pendingDirs = pendingDirs[:len(pendingDirs)-1]
				} else {
					current = pendingFiles[len(pendingFiles)-1]
					pendingFiles = pendingFiles[:len(pendingFiles)-1]
				}
				activeWorkers++
				mu.Unlock()

				if isDir {
					entries, err := os.ReadDir(current)
					if err != nil {
						mu.Lock()
						if current == base {
							if walkErr == nil {
								walkErr = err
							}
							stopped = true
						}
						activeWorkers--
						cond.Broadcast()
						mu.Unlock()
						if current == base {
							return
						}
						continue
					}

					var subDirs []string
					var files []string
					for _, entry := range entries {
						name := entry.Name()
						abs := filepath.Join(current, name)
						if entry.IsDir() {
							if (!allowHidden && strings.HasPrefix(name, ".")) || agentFileSkipDir(name) {
								continue
							}
							subDirs = append(subDirs, abs)
							continue
						}
						if entry.Type().IsRegular() {
							files = append(files, abs)
						}
					}

					mu.Lock()
					if !stopped {
						pendingDirs = append(pendingDirs, subDirs...)
						pendingFiles = append(pendingFiles, files...)
						cond.Broadcast()
					}
					activeWorkers--
					cond.Broadcast()
					mu.Unlock()
					continue
				}

				if ctx != nil && ctx.Err() != nil {
					mu.Lock()
					stopped = true
					activeWorkers--
					cond.Broadcast()
					mu.Unlock()
					continue
				}
				rel, relErr := filepath.Rel(base, current)
				if relErr == nil && visit(filepath.ToSlash(rel), current) {
					mu.Lock()
					stopped = true
					activeWorkers--
					cond.Broadcast()
					mu.Unlock()
					continue
				}

				mu.Lock()
				activeWorkers--
				cond.Broadcast()
				mu.Unlock()
			}
		}()
	}

	wg.Wait()
	close(stopDone)
	<-watchDone

	mu.Lock()
	err := walkErr
	if err == nil && ctx != nil && ctx.Err() != nil {
		err = ctx.Err()
	}
	mu.Unlock()
	return err
}

var agentFileSkippedDirNames = []string{
	".git",
	"node_modules",
	"vendor",
	"__pycache__",
	".venv",
	"venv",
	"dist",
	"build",
	"target",
}

func agentFileSkipDir(name string) bool {
	for _, skipped := range agentFileSkippedDirNames {
		if name == skipped {
			return true
		}
	}
	return false
}

func agentFileRipgrepSkipArgs() []string {
	args := make([]string, 0, 2*len(agentFileSkippedDirNames))
	for _, name := range agentFileSkippedDirNames {
		args = append(args, "--glob", "!"+name)
	}
	return args
}

func agentFileGrepRead(abs string, rel string, matcher *regexp.Regexp, wholeFileMatcher *regexp.Regexp, maxMatches int) []agentFileGrepMatch {
	if maxMatches <= 0 {
		return nil
	}
	f, err := os.Open(abs)
	if err != nil {
		return nil
	}
	defer func() { _ = f.Close() }()

	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > agentFileGrepMaxBytes {
		return nil
	}

	size := int(info.Size())
	headSize := min(size, agentFileBinarySniffBytes)
	data := make([]byte, size)
	n, err := io.ReadFull(f, data[:headSize])
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return nil
	}
	if agentFileIsBinary(data[:n]) {
		return nil
	}
	if n < size {
		restN, restErr := io.ReadFull(f, data[n:])
		if restErr != nil && restErr != io.EOF && restErr != io.ErrUnexpectedEOF {
			return nil
		}
		n += restN
	}
	data = data[:n]

	if wholeFileMatcher != nil && bytes.IndexByte(data, '\r') < 0 {
		if !wholeFileMatcher.Match(data) {
			return nil
		}
	}

	var matches []agentFileGrepMatch
	rem := data
	lineNum := 0
	for len(rem) > 0 {
		lineNum++
		nl := bytes.IndexByte(rem, '\n')
		var lineBytes []byte
		if nl < 0 {
			lineBytes = rem
			rem = nil
		} else {
			lineBytes = rem[:nl]
			rem = rem[nl+1:]
		}
		if len(lineBytes) > 0 && lineBytes[len(lineBytes)-1] == '\r' {
			lineBytes = lineBytes[:len(lineBytes)-1]
		}
		if !matcher.Match(lineBytes) {
			continue
		}
		matches = append(matches, agentFileGrepMatch{
			Path: rel,
			Line: lineNum,
			Text: agentFileClipText(strings.TrimRightFunc(string(lineBytes), unicode.IsSpace), agentFileGrepMaxLineChars),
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

func agentFileUnifiedDiff(p string, before string, after string) (string, bool) {
	if before == after {
		return "", false
	}
	beforeLines := agentFileSplitLines(before)
	afterLines := agentFileSplitLines(after)
	ops := agentFileDiffOps(beforeLines, afterLines)

	type numberedOp struct {
		kind byte
		text string
		oldN int
		newN int
	}
	numbered := make([]numberedOp, 0, len(ops))
	oldLine, newLine := 1, 1
	for _, op := range ops {
		item := numberedOp{kind: op.kind, text: op.text, oldN: oldLine, newN: newLine}
		switch op.kind {
		case ' ':
			oldLine++
			newLine++
		case '-':
			oldLine++
		case '+':
			newLine++
		}
		numbered = append(numbered, item)
	}

	type span struct{ start, end int }
	var hunks []span
	for i, op := range numbered {
		if op.kind == ' ' {
			continue
		}
		s := max(0, i-agentFileDiffContext)
		e := min(len(numbered), i+agentFileDiffContext+1)
		if len(hunks) > 0 && s <= hunks[len(hunks)-1].end {
			hunks[len(hunks)-1].end = max(hunks[len(hunks)-1].end, e)
		} else {
			hunks = append(hunks, span{start: s, end: e})
		}
	}
	if len(hunks) == 0 {
		return "", false
	}

	var out strings.Builder
	fmt.Fprintf(&out, "--- a/%s\n+++ b/%s\n", p, p)
	truncated := false
	for _, h := range hunks {
		slice := numbered[h.start:h.end]
		oldStart, newStart := slice[0].oldN, slice[0].newN
		oldCount, newCount := 0, 0
		for _, op := range slice {
			switch op.kind {
			case ' ':
				oldCount++
				newCount++
			case '-':
				oldCount++
			case '+':
				newCount++
			}
		}
		if oldCount == 0 && oldStart > 0 {
			oldStart--
		}
		if newCount == 0 && newStart > 0 {
			newStart--
		}
		header := fmt.Sprintf("@@ -%d,%d +%d,%d @@\n", oldStart, oldCount, newStart, newCount)
		if out.Len()+len(header) > agentFileDiffMaxBytes {
			truncated = true
			break
		}
		out.WriteString(header)
		for _, op := range slice {
			line := string(op.kind) + op.text + "\n"
			if out.Len()+len(line) > agentFileDiffMaxBytes {
				truncated = true
				break
			}
			out.WriteString(line)
		}
		if truncated {
			break
		}
	}
	return strings.TrimRight(out.String(), "\n"), truncated
}

func agentFileDiffOps(before []string, after []string) []agentFileDiffOp {
	prefix := 0
	for prefix < len(before) && prefix < len(after) && before[prefix] == after[prefix] {
		prefix++
	}
	suffix := 0
	for suffix < len(before)-prefix && suffix < len(after)-prefix && before[len(before)-1-suffix] == after[len(after)-1-suffix] {
		suffix++
	}

	midBefore := before[prefix : len(before)-suffix]
	midAfter := after[prefix : len(after)-suffix]

	ops := make([]agentFileDiffOp, 0, len(before)+len(after))
	for _, line := range before[:prefix] {
		ops = append(ops, agentFileDiffOp{kind: ' ', text: line})
	}

	n, m := len(midBefore), len(midAfter)
	if n > 0 && m > 0 && int64(n+1)*int64(m+1) > agentFileDiffMaxCells {
		for _, line := range midBefore {
			ops = append(ops, agentFileDiffOp{kind: '-', text: line})
		}
		for _, line := range midAfter {
			ops = append(ops, agentFileDiffOp{kind: '+', text: line})
		}
	} else {
		cols := m + 1
		dp := make([]int32, (n+1)*cols)
		for i := n - 1; i >= 0; i-- {
			row := i * cols
			nextRow := (i + 1) * cols
			for j := m - 1; j >= 0; j-- {
				if midBefore[i] == midAfter[j] {
					dp[row+j] = dp[nextRow+j+1] + 1
				} else if dp[nextRow+j] >= dp[row+j+1] {
					dp[row+j] = dp[nextRow+j]
				} else {
					dp[row+j] = dp[row+j+1]
				}
			}
		}
		i, j := 0, 0
		for i < n && j < m {
			if midBefore[i] == midAfter[j] {
				ops = append(ops, agentFileDiffOp{kind: ' ', text: midBefore[i]})
				i++
				j++
			} else if dp[(i+1)*cols+j] >= dp[i*cols+j+1] {
				ops = append(ops, agentFileDiffOp{kind: '-', text: midBefore[i]})
				i++
			} else {
				ops = append(ops, agentFileDiffOp{kind: '+', text: midAfter[j]})
				j++
			}
		}
		for ; i < n; i++ {
			ops = append(ops, agentFileDiffOp{kind: '-', text: midBefore[i]})
		}
		for ; j < m; j++ {
			ops = append(ops, agentFileDiffOp{kind: '+', text: midAfter[j]})
		}
	}

	for _, line := range before[len(before)-suffix:] {
		ops = append(ops, agentFileDiffOp{kind: ' ', text: line})
	}
	return ops
}

func agentFileFindNestedInstructions(workDir string, targetPath string, seen map[string]bool) []AgentNestedInstruction {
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
	var entries []AgentNestedInstruction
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
			candidatePath := filepath.Join(workDir, filepath.FromSlash(dirKey), candidate)
			f, openErr := os.Open(candidatePath)
			if openErr != nil {
				continue
			}
			info, statErr := f.Stat()
			if statErr != nil || !info.Mode().IsRegular() || info.Size() > agentInstructionsMaxFileBytes {
				_ = f.Close()
				continue
			}
			data, readErr := io.ReadAll(io.LimitReader(f, agentInstructionsMaxFileBytes+1))
			_ = f.Close()
			if readErr != nil || int64(len(data)) > agentInstructionsMaxFileBytes {
				continue
			}
			text := strings.TrimSpace(string(data))
			if text == "" {
				continue
			}
			entries = append(entries, AgentNestedInstruction{
				DirKey:  dirKey,
				Label:   dirKey + "/" + candidate,
				Content: text,
			})
			break
		}
	}
	return entries
}

func agentFileCleanSkillRelPath(rel string) (string, bool) {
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

func agentFileStageSkill(name string, markdown string, files []AgentStageFile) (string, error) {
	if !agentSkillNamePattern.MatchString(name) || len(name) > 64 {
		return "", fmt.Errorf("invalid skill name %q", name)
	}
	agentSkillStageMu.Lock()
	defer agentSkillStageMu.Unlock()

	rootDir := filepath.Join(agentHostSocketDir(), "skills")
	if err := os.MkdirAll(rootDir, 0700); err != nil {
		return "", err
	}
	_ = os.Chmod(rootDir, 0700)

	stageDir := filepath.Join(rootDir, name)
	_ = os.RemoveAll(stageDir)
	if err := os.Mkdir(stageDir, 0700); err != nil {
		return "", err
	}

	writeStaged := func(relPath string, data []byte, mode uint32) error {
		cleanRel, ok := agentFileCleanSkillRelPath(relPath)
		if !ok {
			return fmt.Errorf("invalid skill file path %q", relPath)
		}
		targetPath := filepath.Join(stageDir, filepath.FromSlash(cleanRel))
		if err := os.MkdirAll(filepath.Dir(targetPath), 0700); err != nil {
			return err
		}
		perm := os.FileMode(0600)
		if mode&0111 != 0 {
			perm = 0700
		}
		return os.WriteFile(targetPath, data, perm)
	}

	if err := writeStaged("SKILL.md", []byte(markdown+"\n"), 0600); err != nil {
		return "", err
	}
	for _, sf := range files {
		if err := writeStaged(sf.RelPath, sf.Content, sf.Mode); err != nil {
			return "", err
		}
	}
	return stageDir, nil
}
