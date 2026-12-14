package termio

import (
	"fmt"
	"regexp"
	"strings"
	"testing"
	"unicode/utf8"
)

var ansiRegex = regexp.MustCompile("\x1b\\[[0-9;:?]*[a-zA-Z]")

func TestTable(t *testing.T) {
	table := Table{}
	table.AppendHeader("Hello")
	table.AppendHeader("World")

	for i := 0; i < 30; i++ {
		table.Cell("%s", strings.Repeat("Hello", 55))
		table.Cell("World%d", i)
	}

	fmt.Print(table.String())
}

func TestEmptyTable(t *testing.T) {
	table := Table{}
	table.AppendHeader("Hello")
	table.AppendHeader("World")
	fmt.Print(table.String())
}

func TestTableWrapsWithinWidth(t *testing.T) {
	table := Table{}
	table.AppendHeader("Column A")
	table.AppendHeader("Column B")

	table.Cell("alpha beta gamma delta epsilon")
	table.Cell("value-with-a-very-long-token-that-needs-hard-wrap")

	out := table.stringWithWidth(50, false)
	for _, line := range strings.Split(strings.TrimSuffix(out, "\n"), "\n") {
		if utf8.RuneCountInString(line) > 50 {
			t.Fatalf("line exceeds width: %q", line)
		}
	}
}

func TestTableRowSeparators(t *testing.T) {
	table := Table{}
	table.AppendHeader("Name")
	table.AppendHeader("Description")
	table.SetRowSeparators(true)
	table.Cell("first")
	table.Cell("a long description that wraps")
	table.Cell("second")
	table.Cell("another long description that wraps")

	out := table.stringWithWidth(32, false)
	if !strings.Contains(out, "┼") {
		t.Fatalf("expected a separator between rows, got:\n%s", out)
	}
	if strings.Count(out, "┼") != 2 {
		t.Fatalf("expected one row separator, got:\n%s", out)
	}
}

func TestTableWrapsStyledCell(t *testing.T) {
	styled := func(s string) string {
		return Sgr(35) + s + Sgr(0)
	}

	table := Table{}
	table.AppendHeader("Name")
	table.AppendHeader("Description")

	table.Cell("ucloud info")
	table.Cell(styled("[ucloud](https://ucloud.sdu.dk). is found here"))

	out := table.stringWithWidth(60, true)
	lines := strings.Split(strings.TrimSuffix(out, "\n"), "\n")

	// All lines must have equal printable width despite escapes.
	expected := -1
	for _, line := range lines {
		width := PrintableWidth(line)
		if expected == -1 {
			expected = width
		} else if width != expected {
			t.Fatalf("line printable width mismatch: %d != %d in %q", width, expected, line)
		}
	}

	// Escape sequences must not be split across lines.
	for _, line := range lines {
		if introducers := strings.Count(line, "\x1b["); introducers != len(ansiRegex.FindAllString(line, -1)) {
			t.Fatalf("escape sequence split across lines in %q", line)
		}
	}
}
