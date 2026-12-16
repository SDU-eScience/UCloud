package termio

import (
	"os"
	"strings"
	"unicode"
	"unicode/utf8"
)

type Table struct {
	header        []TableHeader
	rows          [][]StyledString
	emptyMessage  string
	fill          bool
	brightBorders bool
	rowSeparators bool
}

const tableEmptyMessage = " No data available"

type TableHeaderFlags = uint64

const (
	TableHeaderAlignRight TableHeaderFlags = 1 << iota
	TableHeaderFlex
)

type TableHeader struct {
	Title      string
	Flags      TableHeaderFlags
	WidthGroup string
	MaxWidth   int
}

func (t *Table) AppendHeader(title string) {
	t.header = append(t.header, TableHeader{Title: title})
}

func (t *Table) AppendHeaderEx(title string, flags TableHeaderFlags) {
	t.header = append(t.header, TableHeader{Title: title, Flags: flags})
}

func (t *Table) SetColumnWidthGroup(column int, group string) {
	if column < 0 || column >= len(t.header) {
		panic("termio: table column index out of range")
	}
	t.header[column].WidthGroup = group
}

func (t *Table) SetColumnMaxWidth(column int, width int) {
	if column < 0 || column >= len(t.header) {
		panic("termio: table column index out of range")
	}
	t.header[column].MaxWidth = width
}

func (t *Table) SetFill(fill bool) {
	t.fill = fill
}

func (t *Table) SetRowSeparators(enabled bool) {
	t.rowSeparators = enabled
}

func (t *Table) SetDimBorders(dim bool) {
	t.brightBorders = !dim
}

func (t *Table) SetEmptyMessage(message string) {
	t.emptyMessage = message
}

func (t *Table) Cell(formatString string, args ...any) {
	t.CellValue(Plain(formatString, args...))
}

func (t *Table) CellValue(value StyledString) {
	if len(t.rows) == 0 {
		t.rows = append(t.rows, []StyledString{})
	} else {
		currentRow := t.rows[len(t.rows)-1]
		if len(currentRow) == len(t.header) {
			t.rows = append(t.rows, []StyledString{})
		}
	}

	t.rows[len(t.rows)-1] = append(t.rows[len(t.rows)-1], value)
}

func (t *Table) Print() {
	os.Stdout.WriteString(t.String())
}

func (t *Table) String() string {
	ptyCols, _, _ := safeQueryPtySize()
	return t.stringWithWidth(ptyCols, ColorEnabled(os.Stdout))
}

func (t *Table) stringWithWidth(ptyCols int, styled bool) string {
	fillColumn := -1
	if t.fill {
		fillColumn = t.fillColumn()
	}
	return t.stringWithWidths(ptyCols, styled, t.preferredWidths(), fillColumn, t.brightBorders, t.rowSeparators)
}

func (t *Table) preferredWidths() []int {
	widths := make([]int, len(t.header))
	for col, header := range t.header {
		widths[col] = t.columnWidth(header, header.Title)
	}

	for _, row := range t.rows {
		for col, cell := range row {
			if col >= len(widths) {
				continue
			}
			if width := t.columnWidth(t.header[col], cell.Text); width > widths[col] {
				widths[col] = width
			}
		}
	}

	for col := range widths {
		widths[col] = max(1, widths[col])
	}
	return widths
}

func (t *Table) columnWidth(header TableHeader, value string) int {
	width := PrintableWidth(value)
	if header.MaxWidth > 0 && width > header.MaxWidth {
		width = header.MaxWidth
	}
	return width
}

func (t *Table) fillColumn() int {
	for col, header := range t.header {
		if header.Flags&TableHeaderFlex != 0 {
			return col
		}
	}
	return -1
}

func (t *Table) stringWithWidths(
	ptyCols int,
	styled bool,
	preferredWidths []int,
	fillColumn int,
	brightBorders bool,
	rowSeparators bool,
) string {
	if len(t.header) == 0 {
		return ""
	}

	spaceAssignment := assignColumnWidths(ptyCols, preferredWidths, fillColumn)
	emptyMessage := tableEmptyMessage
	if t.emptyMessage != "" {
		emptyMessage = " " + t.emptyMessage
	}
	if len(t.rows) == 0 {
		spaceAssignment = growColumnsForEmptyMessage(spaceAssignment, utf8.RuneCountInString(emptyMessage)+1)
	}
	builder := strings.Builder{}

	tableWidth := 1 + 3*len(t.header)
	for _, width := range spaceAssignment {
		tableWidth += width
	}

	border := func(value string) string {
		if brightBorders {
			return value
		}
		return WriteStyledStringIf(styled, 0, Muted, DefaultColor, "%s", value)
	}

	builder.WriteString(border(boxNwCorner))
	for col := range t.header {
		builder.WriteString(border(strings.Repeat(boxHorizontalBar, spaceAssignment[col]+2)))
		if col == len(t.header)-1 {
			builder.WriteString(border(boxNeCorner))
		} else {
			builder.WriteString(border(boxHorizontalDown))
		}
	}
	builder.WriteString("\n")

	headerLines := make([][]string, len(t.header))
	headerHeight := 1

	for col, header := range t.header {
		wrapped := wrapText(header.Title, spaceAssignment[col])
		headerLines[col] = wrapped
		headerHeight = max(headerHeight, len(wrapped))
	}

	for row := 0; row < headerHeight; row++ {
		builder.WriteString(border(boxVerticalBar))
		for col := range t.header {
			line := ""
			if row < len(headerLines[col]) {
				line = headerLines[col][row]
			}

			paddingRequired := max(0, spaceAssignment[col]-PrintableWidth(line))
			colFlags := t.header[col].Flags

			builder.WriteString(" ")
			if colFlags&TableHeaderAlignRight != 0 {
				if paddingRequired > 0 {
					builder.WriteString(strings.Repeat(" ", paddingRequired))
				}
				builder.WriteString(WriteStyledStringIf(styled, Bold, DefaultColor, DefaultColor, "%s", line))
			} else {
				builder.WriteString(WriteStyledStringIf(styled, Bold, DefaultColor, DefaultColor, "%s", line))
				if paddingRequired > 0 {
					builder.WriteString(strings.Repeat(" ", paddingRequired))
				}
			}
			builder.WriteString(" ")
			builder.WriteString(border(boxVerticalBar))
		}
		builder.WriteString("\n")
	}

	builder.WriteString(border(boxVerticalRight))
	for col := range t.header {
		builder.WriteString(border(strings.Repeat(boxHorizontalBar, spaceAssignment[col]+2)))
		if col == len(t.header)-1 {
			builder.WriteString(border(boxVerticalLeft))
		} else {
			if len(t.rows) == 0 {
				builder.WriteString(border(boxHorizontalUp))
			} else {
				builder.WriteString(border(boxCross))
			}
		}
	}
	builder.WriteString("\n")

	if len(t.rows) == 0 {
		message := emptyMessage
		padding := max(0, tableWidth-2-utf8.RuneCountInString(message))
		builder.WriteString(border(boxVerticalBar))
		builder.WriteString(WriteStyledStringIf(styled, 0, Muted, DefaultColor, "%s", message))
		builder.WriteString(strings.Repeat(" ", padding))
		builder.WriteString(border(boxVerticalBar))
		builder.WriteString("\n")
	} else {
		for rowIndex, row := range t.rows {
			if rowSeparators && rowIndex > 0 {
				builder.WriteString(border(boxVerticalRight))
				for col := range t.header {
					builder.WriteString(border(strings.Repeat(boxHorizontalBar, spaceAssignment[col]+2)))
					if col == len(t.header)-1 {
						builder.WriteString(border(boxVerticalLeft))
					} else {
						builder.WriteString(border(boxCross))
					}
				}
				builder.WriteString("\n")
			}

			wrappedCells := make([][]StyledString, len(t.header))
			rowHeight := 1

			for col := range t.header {
				value := StyledString{}
				if col < len(row) {
					value = row[col]
				}

				wrapped := wrapStyledText(value, spaceAssignment[col])
				wrappedCells[col] = wrapped
				rowHeight = max(rowHeight, len(wrapped))
			}

			for lineIdx := 0; lineIdx < rowHeight; lineIdx++ {
				builder.WriteString(border(boxVerticalBar))
				for col := range t.header {
					value := StyledString{}
					if lineIdx < len(wrappedCells[col]) {
						value = wrappedCells[col][lineIdx]
					}

					colFlags := t.header[col].Flags
					paddingRequired := max(0, spaceAssignment[col]-PrintableWidth(value.Text))

					if colFlags&TableHeaderAlignRight != 0 {
						builder.WriteString(" ")
						if paddingRequired > 0 {
							builder.WriteString(strings.Repeat(" ", paddingRequired))
						}
						builder.WriteString(value.Render(styled))
						builder.WriteString(" ")
						builder.WriteString(border(boxVerticalBar))
					} else {
						builder.WriteString(" ")
						builder.WriteString(value.Render(styled))
						if paddingRequired > 0 {
							builder.WriteString(strings.Repeat(" ", paddingRequired))
						}
						builder.WriteString(" ")
						builder.WriteString(border(boxVerticalBar))
					}
				}
				builder.WriteString("\n")
			}
		}
	}

	builder.WriteString(border(boxSwCorner))
	for col := range t.header {
		builder.WriteString(border(strings.Repeat(boxHorizontalBar, spaceAssignment[col]+2)))
		if col == len(t.header)-1 {
			builder.WriteString(border(boxSeCorner))
		} else {
			if len(t.rows) == 0 {
				builder.WriteString(border(boxHorizontalBar))
			} else {
				builder.WriteString(border(boxHorizontalUp))
			}
		}
	}
	builder.WriteString("\n")

	return builder.String()
}

type tableSetSection struct {
	title string
	table *Table
}

type TableSet struct {
	sections      []tableSetSection
	fill          bool
	brightBorders bool
}

func (s *TableSet) Add(title string, table *Table) {
	s.sections = append(s.sections, tableSetSection{title: title, table: table})
}

func (s *TableSet) SetFill(fill bool) {
	s.fill = fill
}

func (s *TableSet) SetDimBorders(dim bool) {
	s.brightBorders = !dim
}

func (s *TableSet) Print() {
	os.Stdout.WriteString(s.String())
}

func (s *TableSet) String() string {
	ptyCols, _, _ := safeQueryPtySize()
	styled := ColorEnabled(os.Stdout)

	preferred := make([][]int, len(s.sections))
	groupWidths := map[string]int{}

	for sectionIdx, section := range s.sections {
		preferred[sectionIdx] = section.table.preferredWidths()
		for col, header := range section.table.header {
			if header.WidthGroup == "" {
				continue
			}
			width := preferred[sectionIdx][col]
			if current, ok := groupWidths[header.WidthGroup]; !ok || width > current {
				groupWidths[header.WidthGroup] = width
			}
		}
	}

	builder := strings.Builder{}
	for sectionIdx, section := range s.sections {
		if sectionIdx > 0 {
			builder.WriteString("\n")
		}
		if section.title != "" {
			builder.WriteString(WriteStyledStringIf(styled, Bold, DefaultColor, DefaultColor, "%s", section.title))
			builder.WriteString("\n")
		}

		widths := append([]int(nil), preferred[sectionIdx]...)
		for col, header := range section.table.header {
			if header.WidthGroup != "" {
				widths[col] = groupWidths[header.WidthGroup]
			}
		}

		fillColumn := -1
		if s.fill {
			fillColumn = section.table.fillColumn()
		}

		builder.WriteString(section.table.stringWithWidths(ptyCols, styled, widths, fillColumn, s.brightBorders, section.table.rowSeparators))
	}

	return builder.String()
}

func assignColumnWidths(ptyCols int, preferred []int, fillColumn int) []int {
	widths := make([]int, len(preferred))
	copy(widths, preferred)

	if len(widths) == 0 {
		return widths
	}

	availableContent := max(1, ptyCols-(1+3*len(widths)))
	current := 0
	for i, w := range widths {
		widths[i] = max(1, w)
		current += widths[i]
	}

	minColumnWidth := 4
	if len(widths)*minColumnWidth > availableContent {
		minColumnWidth = 1
	}

	for current > availableContent {
		shrinkIdx := -1
		shrinkWidth := minColumnWidth

		for i, w := range widths {
			if w > shrinkWidth {
				shrinkIdx = i
				shrinkWidth = w
			}
		}

		if shrinkIdx < 0 {
			break
		}

		widths[shrinkIdx]--
		current--
	}

	if fillColumn >= 0 && fillColumn < len(widths) && current < availableContent {
		widths[fillColumn] += availableContent - current
	}

	return widths
}

func growColumnsForEmptyMessage(widths []int, minimumContentWidth int) []int {
	if len(widths) == 0 {
		return widths
	}

	contentWidth := 3*len(widths) - 1
	for _, width := range widths {
		contentWidth += width
	}

	deficit := minimumContentWidth - contentWidth
	if deficit <= 0 {
		return widths
	}

	extraPerColumn := deficit / len(widths)
	remainder := deficit % len(widths)
	for idx := range widths {
		widths[idx] += extraPerColumn
		if idx < remainder {
			widths[idx]++
		}
	}

	return widths
}

func wrapStyledText(value StyledString, width int) []StyledString {
	lines := wrapText(value.Text, width)
	result := make([]StyledString, len(lines))
	for i, line := range lines {
		result[i] = StyledString{
			Text:  line,
			Style: value.Style,
			Fg:    value.Fg,
			Bg:    value.Bg,
		}
	}
	return result
}

// wrapText word-wraps to a printable width without breaking escape sequences.
func wrapText(value string, width int) []string {
	if width <= 0 {
		return []string{""}
	}

	var result []string
	for _, line := range strings.Split(value, "\n") {
		if line == "" {
			result = append(result, "")
			continue
		}
		if PrintableWidth(line) <= width {
			result = append(result, line)
			continue
		}
		result = append(result, wrapAnsiLine(line, width)...)
	}

	if len(result) == 0 {
		return []string{""}
	}

	return result
}

type ansiBreak struct {
	contentEnd int // end of the wrapped line, stripped offset
	nextStart  int // start of the next line, stripped offset
}

// ansiBreaks finds the break points of a stripped line: last whitespace within width, else hard break.
func ansiBreaks(stripped string, width int) []ansiBreak {
	var breaks []ansiBreak
	offset := 0
	for utf8.RuneCountInString(stripped[offset:]) > width {
		count := 0
		cutoff := len(stripped) - offset
		lastSpaceEnd := -1
		for idx, r := range stripped[offset:] {
			if unicode.IsSpace(r) {
				lastSpaceEnd = idx + utf8.RuneLen(r)
			}
			count++
			if count > width {
				cutoff = idx
				break
			}
		}

		if lastSpaceEnd > 0 && lastSpaceEnd < cutoff {
			contentEnd := offset + len(strings.TrimRightFunc(stripped[offset:offset+lastSpaceEnd], unicode.IsSpace))
			nextStart := offset + lastSpaceEnd + len(strings.TrimLeftFunc(stripped[offset+lastSpaceEnd:], unicode.IsSpace))
			breaks = append(breaks, ansiBreak{contentEnd: contentEnd, nextStart: nextStart})
			offset = nextStart
		} else {
			breaks = append(breaks, ansiBreak{contentEnd: offset + cutoff, nextStart: offset + cutoff})
			offset += cutoff
		}
	}
	return breaks
}

// printableByteOffsets maps stripped byte offsets to byte offsets in line.
func printableByteOffsets(line string) []int {
	offsets := make([]int, 0, len(line)+1)
	for i := 0; i < len(line); {
		if line[i] == 0x1b {
			if n := ansiSequenceLength(line[i+1:]); n > 0 {
				i += 1 + n
				continue
			}
		}
		offsets = append(offsets, i)
		i++
	}
	return append(offsets, len(line))
}

func isSgrReset(sequence string) bool {
	return sequence == "\x1b[0m" || sequence == "\x1b[m"
}

func isSgr(sequence string) bool {
	return len(sequence) >= 3 && sequence[0] == 0x1b && sequence[1] == '[' && sequence[len(sequence)-1] == 'm'
}

// wrapAnsiLine maps break points from the stripped text back onto the original, keeping escapes intact and
// re-opening active styles on continuation lines.
func wrapAnsiLine(line string, width int) []string {
	stripped := stripAnsi(line)
	orig := printableByteOffsets(line)
	breaks := ansiBreaks(stripped, width)

	var lines []string
	var open []string
	prev := 0
	for i := 0; i <= len(breaks); i++ {
		end := len(line)
		if i < len(breaks) {
			end = orig[breaks[i].contentEnd]
		}
		segment := line[prev:end]

		var builder strings.Builder
		for _, sequence := range open {
			builder.WriteString(sequence)
		}
		for j := 0; j < len(segment); {
			if segment[j] == 0x1b {
				if n := ansiSequenceLength(segment[j+1:]); n > 0 {
					sequence := segment[j : j+1+n]
					if isSgrReset(sequence) {
						open = open[:0]
					} else if isSgr(sequence) {
						open = append(open, sequence)
					}
					builder.WriteString(sequence)
					j += 1 + n
					continue
				}
			}
			builder.WriteByte(segment[j])
			j++
		}
		if i < len(breaks) && len(open) > 0 {
			builder.WriteString(Sgr(0))
		}
		lines = append(lines, builder.String())

		if i < len(breaks) {
			prev = orig[breaks[i].nextStart]
		}
	}
	return lines
}
