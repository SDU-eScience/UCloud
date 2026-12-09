package tools

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/mackee/go-readability"

	"golang.org/x/net/html/charset"
)

const webFetchResponseLimit = 5 * 1024 * 1024
const webFetchMaxRedirects = 10

const webFetchUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36"

var webFetchDefaultBlockedCIDRs = []string{
	"0.0.0.0/8",
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.0.0.0/24",
	"192.0.2.0/24",
	"192.88.99.0/24",
	"192.168.0.0/16",
	"198.18.0.0/15",
	"198.51.100.0/24",
	"203.0.113.0/24",
	"224.0.0.0/4",
	"240.0.0.0/4",
	"::/128",
	"::1/128",
	"64:ff9b::/96",
	"64:ff9b:1::/48",
	"100::/64",
	"2001::/23",
	"2001:db8::/32",
	"fc00::/7",
	"fe80::/10",
	"ff00::/8",
}

type webFetchPayload struct {
	URL        string `json:"url"`
	Format     string `json:"format"`
	TimeoutMs  int    `json:"timeout_ms"`
	MaxTokens  int    `json:"max_tokens"`
	Query      string `json:"query"`
	DocumentID string `json:"document_id"`
	Cursor     string `json:"cursor"`
}

func WebFetchHardenedTransport(extraBlockedCIDRs []string) *http.Transport {
	blocked := make([]netip.Prefix, 0, len(webFetchDefaultBlockedCIDRs)+len(extraBlockedCIDRs))
	for _, cidr := range webFetchDefaultBlockedCIDRs {
		if prefix, err := netip.ParsePrefix(cidr); err == nil {
			blocked = append(blocked, prefix)
		}
	}
	for _, cidr := range extraBlockedCIDRs {
		if prefix, err := netip.ParsePrefix(cidr); err == nil {
			blocked = append(blocked, prefix)
		}
	}

	dialer := &net.Dialer{
		Timeout:   10 * time.Second,
		KeepAlive: 30 * time.Second,
	}

	return &http.Transport{
		Proxy:                 nil,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          32,
		IdleConnTimeout:       30 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, fmt.Errorf("invalid target address: %w", err)
			}
			if port != "80" && port != "443" {
				return nil, fmt.Errorf("only ports 80 and 443 are permitted")
			}

			var candidates []netip.Addr
			if ip, parseErr := netip.ParseAddr(host); parseErr == nil {
				candidates = []netip.Addr{ip.Unmap()}
			} else {
				ips, lookupErr := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
				if lookupErr != nil {
					return nil, fmt.Errorf("dns lookup failed: %w", lookupErr)
				}
				for _, ip := range ips {
					candidates = append(candidates, ip.Unmap())
				}
			}

			var allowed []netip.Addr
			for _, ip := range candidates {
				if !webFetchIPAllowed(ip, blocked) {
					return nil, fmt.Errorf("target address is blocked by network policy")
				}
				allowed = append(allowed, ip)
			}
			if len(allowed) == 0 {
				return nil, fmt.Errorf("no valid target addresses resolved")
			}

			var lastErr error
			for _, ip := range allowed {
				target := net.JoinHostPort(ip.String(), port)
				conn, dialErr := dialer.DialContext(ctx, network, target)
				if dialErr == nil {
					return conn, nil
				}
				lastErr = dialErr
			}
			return nil, lastErr
		},
	}
}

func webFetchIPAllowed(ip netip.Addr, blocked []netip.Prefix) bool {
	if !ip.IsValid() || !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
		return false
	}
	for _, prefix := range blocked {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}

func ToolWebFetch(payload string) {
	output, err := WebFetchExecute(context.Background(), payload, "", nil)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println(output)
}

func WebFetchExecute(ctx context.Context, payload string, cacheDir string, transport *http.Transport) (string, error) {
	args := webFetchPayload{}
	if err := json.Unmarshal([]byte(payload), &args); err != nil {
		return "", fmt.Errorf("tool arguments must be valid JSON")
	}
	return webFetchCached(ctx, args, cacheDir, transport)
}

func webFetchDownload(ctx context.Context, args webFetchPayload, transport *http.Transport) (webFetchDocument, error) {
	var document webFetchDocument
	args.URL = strings.TrimSpace(args.URL)
	args.Format = strings.ToLower(strings.TrimSpace(args.Format))
	if args.Format == "" {
		args.Format = "markdown"
	}
	if args.Format != "markdown" && args.Format != "html" {
		return document, fmt.Errorf("format must be markdown or html")
	}
	if args.TimeoutMs <= 0 {
		args.TimeoutMs = 15000
	}
	if args.TimeoutMs > 30000 {
		args.TimeoutMs = 30000
	}

	requestURL, err := url.Parse(args.URL)
	if err != nil || (requestURL.Scheme != "http" && requestURL.Scheme != "https") || requestURL.Host == "" {
		return document, fmt.Errorf("only http and https URLs are supported")
	}

	if ctx == nil {
		ctx = context.Background()
	}
	reqCtx, cancel := context.WithTimeout(ctx, time.Duration(args.TimeoutMs)*time.Millisecond)
	defer cancel()
	request, err := http.NewRequestWithContext(reqCtx, http.MethodGet, requestURL.String(), nil)
	if err != nil {
		return document, err
	}
	request.Header.Set("Accept", webFetchAcceptHeader(args.Format))
	request.Header.Set("User-Agent", webFetchUserAgent)

	client := &http.Client{
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= webFetchMaxRedirects {
				return fmt.Errorf("too many redirects")
			}
			if req.URL == nil || (req.URL.Scheme != "http" && req.URL.Scheme != "https") || req.URL.Host == "" {
				return fmt.Errorf("redirect to unsupported URL scheme")
			}
			return nil
		},
	}
	if transport != nil {
		client.Transport = transport
	}
	response, err := client.Do(request)
	if err != nil {
		return document, fmt.Errorf("fetch failed: %w", err)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		return document, fmt.Errorf("fetch failed: HTTP %d", response.StatusCode)
	}

	contentType, params, err := mime.ParseMediaType(response.Header.Get("Content-Type"))
	contentType = strings.ToLower(contentType)
	if err != nil || !webFetchTextualMime(contentType) {
		return document, fmt.Errorf("response content type is not textual: %s", response.Header.Get("Content-Type"))
	}

	extractHTML := args.Format == "markdown" && (contentType == "text/html" || contentType == "application/xhtml+xml")
	responseLimit := webFetchResponseLimit
	body, err := io.ReadAll(io.LimitReader(response.Body, int64(responseLimit+1)))
	if err != nil {
		return document, fmt.Errorf("fetch failed: %w", err)
	}
	responseTruncated := len(body) > responseLimit
	body = body[:min(len(body), responseLimit)]

	content, err := webFetchDecode(body, params["charset"])
	if err != nil {
		return document, err
	}
	if extractHTML {
		page, parseErr := readability.ParseHTML(content, response.Request.URL.String())
		if parseErr != nil {
			return document, fmt.Errorf("HTML parsing failed: %w", parseErr)
		}
		readability.PreprocessDocument(page)
		article := readability.ExtractContent(page, readability.DefaultOptions())
		content = readability.ToMarkdown(article.Root)
		if strings.TrimSpace(content) == "" {
			content = readability.ToMarkdown(page.Body)
		}
	}
	if strings.TrimSpace(content) == "" {
		return document, fmt.Errorf("fetch returned no readable content")
	}
	return webFetchDocument{
		RequestURL:        args.URL,
		URL:               response.Request.URL.String(),
		Status:            response.StatusCode,
		ContentType:       response.Header.Get("Content-Type"),
		Format:            args.Format,
		Content:           content,
		DownloadTruncated: responseTruncated,
		CreatedAt:         time.Now(),
	}, nil
}

func webFetchAcceptHeader(format string) string {
	switch format {
	case "html":
		return "text/html;q=1.0, application/xhtml+xml;q=0.9, text/plain;q=0.8, text/markdown;q=0.7, */*;q=0.1"
	default:
		return "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1"
	}
}

func webFetchTextualMime(contentType string) bool {
	if strings.HasPrefix(contentType, "text/") {
		return true
	}
	if strings.HasSuffix(contentType, "+json") || strings.HasSuffix(contentType, "+xml") {
		return true
	}
	switch contentType {
	case "application/json", "application/xml", "application/xhtml+xml", "application/javascript", "application/x-javascript", "application/yaml", "application/x-yaml":
		return true
	default:
		return false
	}
}

func webFetchDecode(body []byte, encoding string) (string, error) {
	if encoding == "" || strings.EqualFold(encoding, "utf-8") || strings.EqualFold(encoding, "utf8") {
		return strings.ToValidUTF8(string(body), "\uFFFD"), nil
	}
	reader, err := charset.NewReader(bytes.NewReader(body), encoding)
	if err != nil {
		return "", err
	}
	decoded, err := io.ReadAll(io.LimitReader(reader, int64(webFetchResponseLimit*4)))
	return strings.ToValidUTF8(string(decoded), "\uFFFD"), err
}
