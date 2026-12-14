package command

import (
	"fmt"
	"sort"
	"strings"

	accapi "ucloud.dk/shared/pkg/accounting"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/termio"
)

func availableProvidersForWorkspace[S any](
	products orcapi.SupportByProvider[S],
	wallets []accapi.WalletV2,
) []string {
	allocatedCategories := make(map[string]bool)
	for _, wallet := range wallets {
		if wallet.HasAllocations() {
			allocatedCategories[wallet.PaysFor.Provider+"/"+wallet.PaysFor.Name] = true
		}
	}

	available := make(map[string]bool)
	for provider, supports := range products.ProductsByProvider {
		for _, support := range supports {
			category := support.Product.Category
			if category.FreeToUse || allocatedCategories[category.Provider+"/"+category.Name] {
				available[provider] = true
				break
			}
		}
	}

	providers := make([]string, 0, len(available))
	for provider := range available {
		providers = append(providers, provider)
	}
	sort.Strings(providers)
	return providers
}

func chooseWorkspaceProvider(requested string, providers []string, resource string) (string, error) {
	requested = strings.TrimSpace(requested)
	if len(providers) == 0 {
		return "", fmt.Errorf("no %s providers are available for the active workspace", resource)
	}

	if requested != "" {
		for _, provider := range providers {
			if requested == provider {
				return requested, nil
			}
		}
		return "", fmt.Errorf(
			"provider %s is not available for the active workspace; available providers:%s",
			termio.QuoteName(requested),
			formatProviderList(providers),
		)
	}

	if len(providers) == 1 {
		return providers[0], nil
	}

	return "", fmt.Errorf(
		"multiple %s providers are available for the active workspace; choose one with --provider:%s",
		resource,
		formatProviderList(providers),
	)
}

func formatProviderList(providers []string) string {
	var builder strings.Builder
	for _, provider := range providers {
		builder.WriteString("\n  - ")
		builder.WriteString(termio.EscapeName(provider))
	}
	return builder.String()
}
