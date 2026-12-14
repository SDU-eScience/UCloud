package command

import (
	"os"
	"strings"
	"sync"

	"github.com/charmbracelet/glamour"
	"github.com/charmbracelet/glamour/ansi"
	"github.com/charmbracelet/glamour/styles"
	"github.com/charmbracelet/x/term"
	"ucloud.dk/shared/pkg/termio"
)

var (
	markdownRendererOnce sync.Once
	markdownRenderer     *glamour.TermRenderer
	markdownRendererErr  error
)

func init() {
	styles.NoTTYStyleConfig = compactStyle(styles.NoTTYStyleConfig)
	styles.DarkStyleConfig = compactStyle(styles.DarkStyleConfig)
	styles.LightStyleConfig = compactStyle(styles.LightStyleConfig)
}

func compactStyle(config ansi.StyleConfig) ansi.StyleConfig {
	config.Document.Margin = nil
	config.Document.BlockPrefix = ""
	config.Document.BlockSuffix = ""
	return config
}

func markdownStyle() glamour.TermRendererOption {
	switch {
	case !termio.ColorEnabled(os.Stdout):
		return glamour.WithStyles(styles.NoTTYStyleConfig)
	case term.IsTerminal(os.Stdout.Fd()):
		return glamour.WithAutoStyle()
	default:
		return glamour.WithStyles(styles.DarkStyleConfig)
	}
}

func getMarkdownRenderer() (*glamour.TermRenderer, error) {
	markdownRendererOnce.Do(func() {
		markdownRenderer, markdownRendererErr = glamour.NewTermRenderer(
			markdownStyle(),
			glamour.WithWordWrap(40),
		)
	})
	return markdownRenderer, markdownRendererErr
}

func renderMarkdown(value string) string {
	if strings.TrimSpace(value) == "" {
		return value
	}
	renderer, err := getMarkdownRenderer()
	if err != nil {
		return value
	}
	rendered, err := renderer.Render(value)
	if err != nil {
		return value
	}
	return strings.TrimSpace(rendered)
}
