import * as React from "react";
import ReactDOM from "react-dom";

import {ProductV2, productCategoryEquals, ProductV2Compute, ProductType, explainUnit, ProductCategoryV2, priceToString, Product, ProductCategoryId, productDisplayName, usageGeneratorDisplayName} from "@/Accounting";
import HexSpin from "@/LoadingIcon/LoadingIcon";
import {connectionState} from "@/Providers/ConnectionState";
import {ProviderLogo} from "@/Providers/ProviderLogo";
import {ProviderTitle} from "@/Providers/ProviderTitle";
import {Box, Button, Flex, Icon, Input, Label, Link, RangeInput, Text, Tooltip} from "@/ui-components";
import Table, {TableCell, TableRow} from "@/ui-components/Table";
import {useUState} from "@/Utilities/UState";
import {clamp, grantsLink, stopPropagation, usePortal} from "@/UtilityFunctions";
import {ProductSupport, ResolvedSupport} from "@/UCloud/ResourceApi";
import {explainMaintenance, maintenanceIconColor, shouldAllowMaintenanceAccess} from "@/Products/Maintenance";
import {classConcat, injectStyle, injectStyleSimple} from "@/Unstyled";
import {MandatoryField, NoResultsBody} from "@/UtilityComponents";
import {ComputeSupport, JobQueueStatus} from "@/UCloud/JobsApi";
import {ThemeColor} from "@/ui-components/theme";
import {TooltipV2} from "@/ui-components/Tooltip";
import {ServiceProviderItem, ServiceProviderSelector} from "@/Applications/ApiTokens/Add";
import {InputClass} from "@/ui-components/Input";
import {useProjectId} from "@/Project/Api";
import {stupidPluralize} from "@/Utilities/TextUtilities";
import {useProviderBrandings} from "@/ProviderBrandings/AutomaticProviderBranding";
import {announceDropdownOpen, DROPDOWN_OPENED_EVENT} from "@/ui-components/ClickableDropdown";
import {IconName} from "@/ui-components/Icon";

interface ComputeCategory {
    provider: string;
    category: string;
    kind: "CPU" | "GPU";
    products: ProductV2Compute[];
}

function isComputeCategory(val: ProductV2 | ComputeCategory): val is ComputeCategory {
    return "kind" in val;
}

export const ProductSelector: React.FunctionComponent<{
    products: ProductV2[];
    support?: ResolvedSupport[];
    selected: ProductV2 | null;
    type?: ProductType;
    slim?: boolean;
    loading?: boolean;
    onSelect: (product: ProductV2 | null) => void;
    fieldNavigation?: boolean;
    hideServiceProvider?: boolean;
    ariaLabel?: string;
    renderProductName?: (product: ProductV2) => React.ReactNode;
    renderProductBadge?: (product: ProductV2) => React.ReactNode;
    compactStats?: boolean;
}> = ({selected, ...props}) => {
    const dropdownIdRef = React.useRef(`product-selector-${Math.random().toString(36).slice(2)}`);
    const portal = usePortal();

    useUState(connectionState);
    const [filteredProducts, setFilteredProducts] = React.useState<ProductV2[]>([]);
    const type = props.products.length > 0 ? props.products[0].productType : props.type;
    const isCompute = type === "COMPUTE";
    const isDetailed = isCompute;
    const projectId = useProjectId();
    let productName = "product";
    switch (type) {
        case "COMPUTE":
            productName = "machine type";
            break;
    }

    const headers: {name: string, width?: string}[] = React.useMemo(() => {
        const result: {name: string, width?: string}[] = [];
        if (type === "COMPUTE") {
            result.push({name: "Type", width: "80px"}, {name: "Machine type", width: "180px"}, {name: "Description"}, {name: "Status", width: "120px"});
        } else {
            result.push({name: "Name"}, {name: "Price", width: "20%"}, {name: "Provider"});
        }
        return result;
    }, [type]);

    // Only relevant for Machine-selector, e.g. product type === "COMPUTE";
    const [serviceProvider, setServiceProvider] = React.useState("");

    const categorizedProducts: (ProductV2 | ComputeCategory)[] = React.useMemo(() => {
        const result: (ProductV2 | ComputeCategory)[] = [];

        const sortedProducts = [...filteredProducts].sort((a, b) => {
            const pCompare = a.category.provider.localeCompare(b.category.provider);
            if (pCompare !== 0) return pCompare;

            const aGroup = a.category.name
            const bGroup = b.category.name;

            const cCompare = aGroup.localeCompare(bGroup);
            if (cCompare !== 0) return cCompare;

            if (a.type === "compute" && b.type === "compute") {
                let aVal = (a.cpu ?? 1) + (a.gpu ?? 0) * ((a.fraction?.numerator ?? 1) / (a.fraction?.denominator ?? 1));
                let bVal = (b.cpu ?? 1) + (b.gpu ?? 0) * ((b.fraction?.numerator ?? 1) / (b.fraction?.denominator ?? 1));

                return aVal - bVal;
            }

            return a.name.localeCompare(b.name);
        });

        let lastCategory = "";
        for (const [index, product] of Object.entries(sortedProducts)) {
            if (product.category.provider === "aau") continue;

            let categoryName = product.category.name

            if (lastCategory !== categoryName) {
                if (type === "COMPUTE") {
                    const defaultProduct = sortedProducts[parseInt(index)] as ProductV2Compute;
                    result.push({
                        kind: kindFromProduct(defaultProduct),
                        category: product.category.name,
                        provider: product.category.provider,
                        products: []
                    });
                }

                lastCategory = categoryName;
            }

            if (type === "COMPUTE") {
                const last = result.findLast(it => isComputeCategory(it));
                last?.products.push(product as ProductV2Compute);
            } else {
                result.push(product);
            }
        }

        if (type === "COMPUTE") {
            (result as ComputeCategory[]).sort((a, b) => {
                const kindCmp = a.kind.localeCompare(b.kind);
                if (kindCmp != 0) return kindCmp;
                return a.category.localeCompare(b.category);
            });
        }

        return result;
    }, [filteredProducts, connectionState.lastRefresh, serviceProvider]);


    const lastSearchQuery = React.useRef<string>("");
    const searchRef = React.useRef<HTMLInputElement>(null);
    const onSearchType = React.useCallback(() => {
        const input = searchRef.current;
        if (!input) return;

        const query = input.value.toLowerCase();
        arrowKeyIndex.current = -1;
        lastSearchQuery.current = query;

        if (isCompute) {
            setFilteredProducts(
                props.products.filter(p => p.category.provider === serviceProvider &&
                    (p.name.toLowerCase().indexOf(query) !== -1 ||
                        p.category.name.toLowerCase().indexOf(query) !== -1)
                ));
        } else {
            setFilteredProducts(props.products.filter(p => {
                return p.name.toLowerCase().indexOf(query) !== -1 ||
                    p.category.name.toLowerCase().indexOf(query) !== -1 ||
                    p.category.provider.toLowerCase().indexOf(query) !== -1;
            }));
        }
    }, [isCompute, props.products, props.onSelect, categorizedProducts, serviceProvider]);

    const {boxRef, ...rest} = useDialogSize(headers.length, isCompute ? "rightAligned" : "centered");
    const machineTypeSliderRef = React.useRef<HTMLInputElement>(null);

    const arrowKeyIndex = React.useRef(-1);
    const itemWrapperRef = React.useRef<HTMLTableSectionElement>(null);

    const moveActiveRow = (direction: 1 | -1) => {
        const listEntries = itemWrapperRef.current?.querySelectorAll<HTMLElement>("[data-active]");
        if (!listEntries || listEntries.length === 0) return;
        arrowKeyIndex.current = clamp(arrowKeyIndex.current, -1, listEntries.length - 1);
        const oldIndex = arrowKeyIndex.current;
        arrowKeyIndex.current += direction;
        if (arrowKeyIndex.current >= listEntries.length) arrowKeyIndex.current = 0;
        if (arrowKeyIndex.current < 0) arrowKeyIndex.current = listEntries.length - 1;
        if (oldIndex !== -1) listEntries.item(oldIndex).style.backgroundColor = "";
        const activeRow = listEntries.item(arrowKeyIndex.current);
        activeRow.style.backgroundColor = "var(--rowHover)";
        activeRow.scrollIntoView({behavior: oldIndex === -1 ? "auto" : "smooth", block: "nearest"});
    };

    const [isOpen, setIsOpen] = React.useState(false);
    const onClose = React.useCallback(() => {
        setIsOpen(false);
    }, []);

    const onOpen = React.useCallback(() => {
        announceDropdownOpen(dropdownIdRef.current);
        arrowKeyIndex.current = -1;
        setIsOpen(true);
    }, []);

    React.useEffect(() => {
        const onDropdownOpened = (event: Event) => {
            if ((event as CustomEvent<string>).detail !== dropdownIdRef.current) onClose();
        };
        window.addEventListener(DROPDOWN_OPENED_EVENT, onDropdownOpened);
        return () => window.removeEventListener(DROPDOWN_OPENED_EVENT, onDropdownOpened);
    }, [onClose]);

    const onToggle = React.useCallback((e: React.SyntheticEvent) => {
        e.stopPropagation();

        if (isOpen) onClose();
        else onOpen();
    }, [isOpen]);

    React.useLayoutEffect(() => {
        setTimeout(() => {
            if (isOpen && searchRef.current) {
                searchRef.current.value = lastSearchQuery.current;
                searchRef.current.focus();
            }
        }, 30);
    }, [isOpen]);

    React.useEffect(() => {
        if (searchRef.current) searchRef.current.value = ""
        lastSearchQuery.current = "";
        setFilteredProducts(props.products);
    }, [props.products]);

    React.useLayoutEffect(() => {
        const wrapper = boxRef.current;
        if (!wrapper) return;
        const scrollingParentFn = (elem: HTMLElement): HTMLElement => {
            let parent = elem.parentElement;
            while (parent) {
                const {overflow} = window.getComputedStyle(parent);
                if (overflow.split(" ").every(it => it === "auto" || it === "scroll")) {
                    return parent;
                } else {
                    parent = parent.parentElement;
                }
            }
            return document.documentElement;
        };
        const scrollingParent = scrollingParentFn(wrapper);

        const noScroll = () => {
            onClose();
        };

        document.body.addEventListener("click", onClose);
        if (isOpen) scrollingParent.addEventListener("scroll", noScroll);

        return () => {
            document.body.removeEventListener("click", onClose);
            if (isOpen) scrollingParent.removeEventListener("scroll", noScroll);
        };
    }, [isOpen]);

    const showHeadings = isDetailed;
    let extraColumns = 3;
    if (type === "COMPUTE") extraColumns++;

    const [selectedComputeCategory, setComputeCategory] = React.useState<ComputeCategory | undefined>();
    const [queueStatuses, setQueueStatuses] = React.useState<Record<string, JobQueueStatus>>({});
    React.useEffect(() => {
        if (type === "COMPUTE") {
            setQueueStatuses(naiveCategoryStatus(categorizedProducts, props.support ?? []));
        }
    }, [type, categorizedProducts, props.support]);

    React.useEffect(() => {
        const [first] = categorizedProducts;
        if (!first) return;
        if (!isComputeCategory(first)) return;
        setServiceProvider(serviceProvider => {
            const hasServiceProvider = categorizedProducts.findIndex(it => {
                const productProvider = isComputeCategory(it) ? it.provider : it.category.provider;
                return serviceProvider == productProvider;
            }) !== -1;
            if (serviceProvider && hasServiceProvider) return serviceProvider;
            return first.provider;
        });
    }, [categorizedProducts, projectId]);

    React.useEffect(() => {
        props.onSelect(null);
    }, [projectId])

    // On parameter import, find correct category
    React.useEffect(() => {
        if (type === "COMPUTE" && selected) {
            const sel = selected;
            setServiceProvider(sel.category.provider);
            setComputeCategory(cat => {
                for (const categorized of categorizedProducts) {
                    if (isComputeCategory(categorized)) {
                        for (const p of categorized.products) {
                            if (p.name === sel.name && p.category.name === sel.category.name &&
                                p.category.provider === sel.category.provider) {
                                return categorized;
                            }
                        }
                    }
                }
                return cat;
            });
        }
    }, [type, selected, categorizedProducts]);

    const serviceProviders = React.useMemo(() => {
        if (props.products.length === 0) return [];
        return [...new Set(props.products.map(it => it.category.provider))].map(it => ({key: it}));
    }, [props.products]);

    let queueStatus = queueStatusFromCategoryName(props.support, selected?.name, selected?.category);

    const shownProducts = React.useMemo(() => {
        if (!isCompute) return categorizedProducts;
        return (categorizedProducts as ComputeCategory[]).filter(it => it.provider === serviceProvider) ?? [];
    }, [isCompute, serviceProvider, projectId, categorizedProducts]);

    const queueStatusInfo = statusStringAndColor(queueStatus ?? JobQueueStatus.FULL);
    const selectShownProduct = (product: ProductV2 | ComputeCategory) => {
        if (isComputeCategory(product)) {
            props.onSelect(product.products[0]);
            setComputeCategory(product);
        } else {
            props.onSelect(product);
        }
        onClose();
        if (props.fieldNavigation) window.requestAnimationFrame(() => boxRef.current?.focus());
    };

    return <>
        <div className={ProductSelectorContainerClass}>
        <div className={ProductSelectorFieldsClass} data-is-compute={isCompute && props.hideServiceProvider !== true}>
            {!isCompute || props.hideServiceProvider === true ? null : <Box minWidth={0}>
                {serviceProviders.length === 0 ? <Box onClick={onToggle}><Label>Service provider <MandatoryField /> <Input disabled value={"You have no active allocations for this workspace"} /></Label></Box> :
                    <ServiceProviderSelector
                        serviceProvider={serviceProvider}
                        serviceProviders={serviceProviders}
                        focusable={props.fieldNavigation}
                        data-job-info-field={props.fieldNavigation ? "service-provider" : undefined}
                        onSelect={el => {
                            setServiceProvider(el.key);
                            if (el.key !== serviceProvider) props.onSelect(null);
                        }}
                        renderRow={props => {
                            if (!props.element?.key) return null;
                            if (!connectionState.canConnectToProvider(props.element.key)) {
                                const height = props.dataProps == null ? "31.5px" : "38px";
                                return <Flex pl="8px" key={props.element.key} height={height} {...props.dataProps} onClick={props.onSelect} alignItems={"center"}
                                    gap={"8px"}>
                                    <ProviderLogo className={"provider-logo"} providerId={props.element.key} size={24} />
                                    <ProviderTitle providerId={props.element.key} />
                                </Flex>;
                            }
                            return <ServiceProviderItem {...props} />
                        }} />}
            </Box>}
            <Box minWidth={0}>
                {isCompute && props.hideServiceProvider !== true ? <Box>Machine type <MandatoryField /></Box> : null}
                <div
                    onClick={onToggle}
                    onKeyDown={event => {
                        if (!props.fieldNavigation || (event.key !== "Enter" && event.key !== " ") ||
                            event.metaKey || event.ctrlKey || event.altKey) return;
                        event.preventDefault();
                        onToggle(event);
                    }}
                    tabIndex={props.fieldNavigation ? 0 : undefined}
                    role={props.fieldNavigation ? "button" : undefined}
                    aria-label={props.ariaLabel}
                    data-job-info-field={props.fieldNavigation ? "machine" : undefined}
                    className={InputClass}
                    style={{display: "flex", height: "33.5px", cursor: "pointer"}}
                    ref={boxRef}
                >
                    {selected ?
                        <Flex alignItems={"center"} gap="8px">
                            {isCompute ? <Icon size={24} ml="-4px" name={selectedComputeCategory?.kind === "CPU" ? "heroCpuChip" : "gpu"} /> : <ProviderLogo providerId={selected?.category?.provider ?? "?"} size={24} />}
                            {selectedComputeCategory?.category ? usageGeneratorDisplayName(selectedComputeCategory.category, selectedComputeCategory.provider) : null}
                            {isCompute ? null : <>
                                {props.renderProductName?.(selected) ?? productDisplayName(selected)}
                                {props.renderProductBadge?.(selected)}
                                <Box>-</Box>
                                <Box>{priceToString(selected, 1)}</Box>
                            </>}
                        </Flex> :
                        <Flex alignItems={"center"}>No {productName} selected</Flex>
                    }

                    <Icon ml="auto" name="heroChevronDown" />
                </div>
            </Box>
        </div>

        {isCompute && selected ? <>
            <div className={classConcat(SelectorBoxClass, props.slim === true ? "slim" : undefined)} style={{marginTop: "10px"}}
                onClickCapture={props.fieldNavigation ? () => machineTypeSliderRef.current?.focus() : undefined}>
                <div className="selected">
                    <>
                        {props.slim !== true ?
                            <>
                                <Flex mt="4px" gap="24px" flexWrap={"wrap"} rowGap={"2px"} alignItems={"center"} className={MachineSelectorNameRowClass}>
                                    <Flex>{selected ? productDisplayName(selected) : null}</Flex>
                                    <Flex gap="12px" alignItems={"center"} className={MachineSelectorNameStatsClass}>
                                        <ProductStatsSummary product={selected as ProductV2Compute} />
                                    </Flex>
                                    <Box ml="auto" className={QueueStatusTextClass} px="8px" py="4px" backgroundColor={`var(--${queueStatusInfo.color})`} color="fixedWhite" borderRadius={"12px"}>{queueStatusInfo.message}</Box>
                                    <Box ml="auto" className={QueueStatusCompactClass}><JobQueueStatusIndicator status={queueStatus ?? JobQueueStatus.FULL} /></Box>
                                </Flex>
                                {selected ? <Box mb="12px" className={MachineSelectorDetailsClass}>
                                    <ProductDescription className={MachineSelectorDescriptionClass} serviceProvider={selected.category.provider} category={selected.category.name} />
                                    <Flex className={MachineSelectorDetailsStatsClass}>
                                        <ProductStatsSummary product={selected as ProductV2Compute} />
                                        {selected.category.accountingFrequency === "ONCE" ?
                                            <div>Price: {priceToString(selected, 1)}</div> : null}
                                    </Flex>
                                </Box> : null}
                            </> :
                            <Flex
                                alignItems={"center"}
                                gap={"8px"}
                                style={props.compactStats ? {minWidth: 0, width: "100%"} : undefined}
                            >
                                <ProviderLogo className={"provider-logo"} providerId={selected?.category?.provider ?? "?"} size={24} />
                                {selected ? <>
                                    {props.compactStats
                                        ? <span style={{minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap"}}>{productDisplayName(selected)}</span>
                                        : productDisplayName(selected)}
                                    {props.compactStats
                                        ? <Box className={MachineSelectorCompactStatsClass}>
                                            <ProductStatsSummary product={selected as ProductV2Compute} />
                                        </Box>
                                        : null}
                                </> : null}
                                {selected.category.accountingFrequency === "ONCE" ? <>
                                    <Box>-</Box>
                                    <Box>{priceToString(selected, 1)}</Box>
                                </> : null}
                            </Flex>
                        }
                    </>
                </div>
                <MachineTypeSelectionSlider
                    idx={selectedComputeCategory?.products.findIndex(prod => prod === selected) ?? -1}
                    support={props.support}
                    fieldNavigation={props.fieldNavigation}
                    ariaLabel={props.ariaLabel}
                    inputRef={machineTypeSliderRef}
                    onSelect={idx => {
                        if (!selectedComputeCategory) return;
                        props.onSelect(selectedComputeCategory.products[idx])
                    }} selectedCategory={selectedComputeCategory} />
            </div>
        </> : null}
        </div>

        {!isOpen ? null :
            ReactDOM.createPortal(
                <div className={SelectorDialog} style={{left: rest.dialogX, top: rest.dialogY, width: rest.dialogWidth, height: rest.dialogHeight}} onClick={stopPropagation}>
                    {props.loading && props.products.length === 0 ? <>
                        <Flex mt={(rest.dialogHeight - 64 - 20) / 2 /* subract margin + height of HexSpin */}>
                            <HexSpin size={64} />
                        </Flex>
                    </> : props.products.length === 0 ?
                        <>
                            <NoResultsBody title={`No ${productName} available for use`}>
                                You do not currently have credits for any {productName} which you are able to use for this purpose.{" "}
                                {type !== "COMPUTE" ? null : <>
                                    If you are trying to run a virtual machine, please make sure you have applied for the correct credits
                                    in your grant application.
                                </>}

                                <Link to={grantsLink()}>
                                    <Button fullWidth mt="20px" mb={"4px"}>Apply for resources</Button>
                                </Link>
                            </NoResultsBody>
                        </> :
                        <>
                            <div className="input-wrapper">
                                <Input
                                    placeholder={`Search ${productName}s...`}
                                    autoComplete={"off"}
                                    autoFocus
                                    inputRef={searchRef}
                                    onInput={onSearchType}
                                    onKeyDown={e => {
                                        e.stopPropagation();
                                        if (!itemWrapperRef.current) return;
                                        if (["ArrowUp", "ArrowDown"].includes(e.key)) {
                                            e.preventDefault();
                                            moveActiveRow(e.key === "ArrowDown" ? 1 : -1);
                                        } else if (e.key === "Enter") {
                                            e.preventDefault();
                                            const items = itemWrapperRef.current.querySelectorAll<HTMLElement>("[data-active]");
                                            if (items.length === 0) return;
                                            if (arrowKeyIndex.current === -1) return;
                                            items.item(arrowKeyIndex.current).click();
                                        } else if (e.key === "Escape") {
                                            e.stopPropagation();
                                            if (e.target["value"] !== "") {
                                                e.target["value"] = "";
                                            } else {
                                                onClose();
                                                if (props.fieldNavigation) window.requestAnimationFrame(() => boxRef.current?.focus());
                                            }
                                        }
                                    }}
                                />
                            </div>

                            <Table>
                                <thead>
                                    <TableRow>
                                        <th style={{width: "32px"}} />
                                        {headers.map(it => <th key={it.name} style={{width: it.width}}>{it.name}</th>)}
                                    </TableRow>
                                </thead>
                                <tbody ref={itemWrapperRef}>
                                    {shownProducts.map((p, i) => {
                                        if (isComputeCategory(p)) {
                                            if (!showHeadings) return null;
                                            let queueStatus = queueStatuses[p.category] ?? JobQueueStatus.FULL;

                                            return <tr key={i} data-active={i.toString()} onClick={() => selectShownProduct(p)} className="table-info">
                                                <TableCell><Icon size={24} name={p.kind === "CPU" ? "heroCpuChip" : "gpu"} /></TableCell>
                                                <TableCell>{p.kind}</TableCell>
                                                <TableCell>{usageGeneratorDisplayName(p.category, p.provider)}</TableCell>
                                                <TableCell><ProductDescription serviceProvider={serviceProvider} category={p.category} /></TableCell>
                                                <TableCell><Box ml="16px"><JobQueueStatusIndicator multiple status={queueStatus} /></Box></TableCell>
                                            </tr>
                                        } else {
                                            const support = (props.support ?? []).find(s =>
                                                s.product.name === p.name &&
                                                productCategoryEquals(s.product.category, p.category)
                                            )?.support;

                                            const maintenance = support?.maintenance;

                                            const isDisabled =
                                                connectionState.canConnectToProvider(p.category.provider) ||
                                                (maintenance?.availability === "NO_SERVICE" && !shouldAllowMaintenanceAccess());

                                            const onClick = () => {
                                                if (isDisabled) return;
                                                props.onSelect(p);
                                                onClose();
                                            }

                                            return <TableRow key={i} data-active={isDisabled ? undefined : i.toString()} onClick={onClick} className={isDisabled ? "disabled" : undefined}>
                                                <TableCell>
                                                    {maintenance ?
                                                        <Tooltip
                                                            trigger={
                                                                <Icon
                                                                    name="warning"
                                                                    color={maintenanceIconColor(maintenance)}
                                                                    size={24}
                                                                />
                                                            }
                                                        >
                                                            {explainMaintenance(maintenance)}
                                                        </Tooltip> :
                                                        <ProviderLogo providerId={p.category.provider} size={24} />
                                                    }
                                                </TableCell>
                                                <TableCell><Flex alignItems="center" gap="8px">
                                                    <ProductName product={p} render={props.renderProductName} />
                                                    {props.renderProductBadge?.(p)}
                                                </Flex></TableCell>
                                                <ProductStats product={p} />
                                                <TableCell>{priceToString(p, 1)}</TableCell>
                                                <TableCell><ProviderTitle providerId={p.category.provider} /></TableCell>
                                            </TableRow>
                                        }
                                    })}
                                </tbody>
                            </Table>
                        </>
                    }
                </div>,
                portal
            )
        }
    </>;
};

function queueStatusFromCategoryName(support: ResolvedSupport<Product, ProductSupport>[] | undefined, name: string | undefined, category: ProductCategoryId | undefined): JobQueueStatus | null {
    if (!name || !category) return null;
    const s = (support ?? []).find(s =>
        s.product.name === name &&
        productCategoryEquals(s.product.category, category)
    )?.support;
    return (s as ComputeSupport)?.queueStatus ?? null;
}

const ProductName: React.FunctionComponent<{
    product: ProductV2;
    render?: (product: ProductV2) => React.ReactNode;
}> = ({product, render}) => {
    return <>{render ? render(product) : productDisplayName(product)}</>;
}

function ProductDescription({className, serviceProvider, category}: {className?: string; serviceProvider: string; category: string;}): React.ReactNode {
    const description = useProductDescription(serviceProvider, category);
    return <Text className={className} color="textSecondary" fontSize={14}>{description}</Text>;
}

function useProductDescription(serviceProvider: string, category: string): string {
    const providerBrandings = useProviderBrandings();
    return providerBrandings[serviceProvider]?.productDescription.find(it => it.category === category)?.shortDescription ?? "No description"
}

function naiveCategoryStatus(products: (ComputeCategory | ProductV2)[], productSupport: ResolvedSupport<Product, ProductSupport>[]): Record<string, JobQueueStatus> {
    const record: Record<string, JobQueueStatus> = {};
    for (const categorizedProduct of products) {
        if (isComputeCategory(categorizedProduct)) {
            const queueStatusList: JobQueueStatus[] = [];
            for (const product of categorizedProduct.products) {
                const support = productSupport.find(s =>
                    s.product.name === product?.name &&
                    productCategoryEquals(s.product.category, product?.category)
                )?.support;
                const status = (support as ComputeSupport)?.queueStatus;
                if (status) {
                    queueStatusList.push(status);
                }
            }

            record[categorizedProduct.category] = queueStateForCategory(queueStatusList);
        }
    }
    return record;
}

function queueStateForCategory(queueStatusList: JobQueueStatus[]): JobQueueStatus {
    if (queueStatusList.length === 0) {
        console.warn("No queue status")
    } else if (queueStatusList.some(it => it === JobQueueStatus.AVAILABLE)) {
        return JobQueueStatus.AVAILABLE;
    } else if (queueStatusList.some(it => it === JobQueueStatus.BUSY)) {
        return JobQueueStatus.BUSY;
    } else {
        return JobQueueStatus.FULL;
    }

    return JobQueueStatus.AVAILABLE;
}

export const SelectorDialog = injectStyle("selector-dialog", k => `
    ${k} {
        position: fixed;
        cursor: default;
        height: 500px;
        overflow-y: auto;
        border-radius: 5px;
        border: 1px solid var(--borderColor);
        background: var(--backgroundDefault);
        color: var(--textPrimary);
        padding: 16px;
        padding-top: 0;
        z-index: 1000;
    }

    ${k} .input-wrapper {
        padding-top: 16px;
        padding-bottom: 16px;
        position: sticky;
        top: 0;
        background: var(--backgroundDefault);
    }

    ${k} thead > tr {
        background: var(--backgroundDefault);
    }

    ${k} th, ${k} td {
        text-align: left;
        overflow: hidden;
        padding-left: 5px;
    }

    ${k} table {
        user-select: none;
        -webkit-user-select: none;
    }

    ${k} table > tbody > tr:hover {
        cursor: pointer;
        background-color: var(--rowHover);
    }

    ${k} td[colspan] div.spacer {
        content: " ";
        display: block;
        width: 45px;
        height: 1px;
        background: var(--textPrimary);
    }

    ${k} td[colspan] > div {
        display: flex;
        text-align: center;
        font-weight: 500;
        padding: 16px;
        justify-content: center;
        align-items: center;
        gap: 8px;
    }

    ${k} tr.disabled, ${k} tr.disabled:hover {
        background-color: var(--rowDisabled);
        color: var(--borderColor);
        cursor: not-allowed !important;
    }
`);

const ProductStats: React.FunctionComponent<{product: ProductV2}> = ({product}) => {
    const computeProduct = product as ProductV2Compute;

    switch (computeProduct.type) {
        case "compute":
            const gpus = computeProduct.gpu ?? 0;
            const gpuType = computeProduct.fraction?.denominator !== 1 ? stupidPluralize(gpus, "MIG") : stupidPluralize(gpus, "GPU");
            const width = gpus ? "25%" : "33%";

            return <>
                <HardwareStat width={width} model={computeProduct.cpuModel}>
                    {computeProduct.cpu} {stupidPluralize(computeProduct.cpu ?? 1, "vCPU")}
                </HardwareStat>
                <HardwareStat width={width} model={computeProduct.memoryModel}>
                    {computeProduct.memoryInGigs} GB RAM
                </HardwareStat>
                {computeProduct.gpu === 0 || computeProduct.gpu == null ?
                    null : <HardwareStat width={width} model={computeProduct.gpuModel}>
                        {computeProduct.gpu} {gpuType}
                    </HardwareStat>
                }
            </>
        default:
            return <></>
    }
}

const ProductStatsSummary: React.FunctionComponent<{product: ProductV2Compute}> = ({product}) => {
    const gpus = product.gpu ?? 0;
    const gpuType = product.fraction?.denominator !== 1 ? stupidPluralize(gpus, "MIG") : stupidPluralize(gpus, "GPU");

    return <>
        <HardwareStatSummary model={product.cpuModel} label={`${product.cpu ?? 1} ${stupidPluralize(product.cpu ?? 1, "vCPU")}`} icon={"heroCpuChip"}>
            {product.cpu}
        </HardwareStatSummary>
        <HardwareStatSummary model={product.memoryModel} label={`${product.memoryInGigs} GB RAM`} icon={"memorySolid"}>
            {product.memoryInGigs} GB
        </HardwareStatSummary>
        {gpus === 0 ? null : <HardwareStatSummary model={product.gpuModel} label={`${gpus} ${gpuType}`} icon={"gpu"}>
            {gpus}
        </HardwareStatSummary>}
    </>
}

const HardwareStatSummary: React.FunctionComponent<React.PropsWithChildren<{
    model?: string | null;
    label: string;
    icon: IconName;
}>> = props => {
    return <div className={HardwareStatSummaryClass}>
        <Flex alignItems={"center"} gap={"4px"} className={HardwareStatRowClass}>
            <TooltipV2 tooltip={props.label}>
                <span style={{color: "var(--textSecondary)", display: "flex"}}>
                    <Icon name={props.icon} size={16} color="textSecondary" />
                </span>
            </TooltipV2>
            <span className={HardwareStatTextClass} style={{color: "var(--textSecondary)"}}>{props.children}</span>
        </Flex>
        <div className={HardwareStatFullRowClass}>
            <span style={{color: "var(--textSecondary)"}}>{props.label}</span>
            {props.model ? <> <span className={HardwareStatModelClass} style={{color: "var(--textSecondary)"}}>({props.model})</span></> : null}
        </div>
    </div>
}

const HardwareStatSummaryClass = injectStyleSimple("hardware-stat-summary", ``);

const HardwareStatRowClass = injectStyleSimple("hardware-stat-row", `
    display: none;
`);

const HardwareStatFullRowClass = injectStyleSimple("hardware-stat-full-row", ``);

const HardwareStatTextClass = injectStyleSimple("hardware-stat-text", ``);

const HardwareStatModelClass = injectStyle("hardware-stat-model", k => ``);

const MachineSelectorCompactStatsClass = injectStyle("machine-selector-compact-stats", k => `
    ${k} {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-left: auto;
        flex: none;
    }

    ${k} .${HardwareStatFullRowClass} {
        display: none;
    }

    ${k} .${HardwareStatRowClass} {
        display: flex;
    }
`);

const HardwareStat: React.FunctionComponent<React.PropsWithChildren<{
    model?: string | null;
    width: string;
}>> = props => {
    return <TableCell width={props.width}>
        {props.model ? <div style={{color: "var(--textSecondary)", fontSize: "12px", marginBottom: "2px"}}>{props.model}</div> : null}
        <div>{props.children}</div>
    </TableCell>
}

function MachineTypeSelectionSlider(props: {
    selectedCategory?: ComputeCategory;
    onSelect: (index: number) => void;
    idx: number;
    support: ResolvedSupport[] | undefined;
    fieldNavigation?: boolean;
    ariaLabel?: string;
    inputRef: React.RefObject<HTMLInputElement | null>;
}): React.ReactNode {

    const dividerIndex: number = React.useMemo(() => {
        if (!props.selectedCategory) return 0;
        if (!props.selectedCategory.products.length) return 0;

        const firstFractionalIndex =
            props.selectedCategory.products.findIndex(it => it.fraction?.denominator === 1 && it.fraction?.numerator === 1);

        return firstFractionalIndex;
    }, [props.selectedCategory]);

    if (!props.selectedCategory) return null;

    const productCount = props.selectedCategory.products.length;
    const dividerAt = dividerIndex <= 0 || productCount <= 1 ? undefined :
        (dividerIndex - 0.5) / (productCount - 1);

    return <Box px="8px" className={MachineSelectorSliderClass} onClick={stopPropagation}>
        <Flex mb="8px" style={{position: "relative"}} className={MachineSelectorSliderLabelsClass}>
            <Box ml="4px"><ProductTypeKind category={props.selectedCategory.kind} isFractional={dividerIndex > 0} /></Box>
            {dividerAt == null ? null : <div className={MachineTypeDividerLabelTrackClass} style={{"--machineTypeDivider": `${dividerAt * 100}%`} as React.CSSProperties}>
                <Box className="divider-label" ml="10px"><ProductTypeKind category={props.selectedCategory.kind} /></Box>
            </div>}
        </Flex>
        <RangeInput value={props.idx} autoFocus={!props.fieldNavigation}
            data-navigation-field={props.fieldNavigation || undefined}
            dividerAt={dividerAt}
            ariaLabel={props.ariaLabel}
            inputRef={props.inputRef}
            onChange={props.onSelect} min={0} max={props.selectedCategory.products.length - 1} markers={
            props.selectedCategory.products.map(p => computeV2ComponentCount(p))}
        />
    </Box>
}

const MachineTypeDividerLabelTrackClass = injectStyle("machine-type-divider-label-track", key => `
    ${key} {
        position: absolute;
        inset: 0 14px;
        pointer-events: none;
    }

    ${key} > .divider-label {
        position: absolute;
        left: var(--machineTypeDivider);
        white-space: nowrap;
    }
`);

function ProductTypeKind(props: {
    category: "CPU" | "GPU";
    isFractional?: boolean;
}): React.ReactNode {
    switch (props.category) {
        case "CPU": {
            return "CPU(s)"
        }
        case "GPU": {
            if (props.isFractional) return "MIGs (Fractional GPUs)"
            return "GPU(s)"
        }
    }
}

function computeV2ComponentCount(c: ProductV2Compute): string {
    if (c.gpu) {
        if (c.fraction && c.fraction?.denominator != 1) {
            return `${c.fraction.numerator * c.price}/${c.fraction.denominator}`
        }
        return c.gpu.toString();
    }
    return c.cpu?.toString() ?? "";
}

export const SelectorBoxClass = injectStyle("selector-box", k => `
    ${k} {
        position: relative;
        border-radius: 5px;
        border: 1px solid var(--borderColor, #f00);
        width: 100%;
        user-select: none;
        -webkit-user-select: none;
        min-width: 500px;
        background: var(--backgroundDefault);
        box-shadow: inset 0 .0625em .125em rgba(10,10,10,.05);
    }

    ${k}:hover {
        border-color: var(--borderColorHover);
    }

    ${k}:focus-within {
        border-color: var(--primaryMain);
    }

    ${k}[data-omit-border="true"] {
        border: unset;
    }

    ${k} .selected {
        padding: 7px 12px;
        line-height: 18px;
    }

    ${k} .selected ul {
        list-style: none;
        margin: 0;
        padding: 0;
    }

    ${k} .selected li {
        display: inline-block;
        margin-right: 16px;
    }

    ${k} .selected table {
        margin-top: 16px;
        width: 100%;
    }

    ${k} .selected thead th {
        text-align: left;
        font-weight: 500;
    }

    ${k} .provider-logo {
        position: absolute;
        top: 16px;
        right: 16px;
    }

    ${k}.slim .provider-logo {
        position: unset;
        top: unset;
        right: unset;
    }

    ${k}.slim .selected {
        padding: 5px 12px;
    }
`);

const ProductSelectorFieldsClass = injectStyleSimple("product-selector-fields", `
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 15px;

    &[data-is-compute="true"] {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }
`);

const QueueStatusTextClass = injectStyleSimple("machine-queue-status-text", ``);

const QueueStatusCompactClass = injectStyleSimple("machine-queue-status-compact", `
    display: none;
    align-items: center;
    padding: 8px;
`);

const MachineSelectorNameRowClass = injectStyleSimple("machine-selector-name-row", ``);

const MachineSelectorDetailsClass = injectStyleSimple("machine-selector-details", ``);

const MachineSelectorDescriptionClass = injectStyleSimple("machine-selector-description", ``);

const MachineSelectorNameStatsClass = injectStyleSimple("machine-selector-name-stats", `
    display: none;
    align-items: center;
`);

const MachineSelectorDetailsStatsClass = injectStyleSimple("machine-selector-details-stats", `
    gap: 32px;
    align-items: flex-end;
    margin-top: 16px;
    flex-wrap: wrap;
`);

const MachineSelectorSliderClass = injectStyleSimple("machine-selector-slider", `
    margin: 16px 32px;
`);

const MachineSelectorSliderLabelsClass = injectStyleSimple("machine-selector-slider-labels", ``);

const ProductSelectorContainerClass = injectStyleSimple("product-selector-container", `
    container-type: inline-size;

    @container (max-width: 600px) {
        .${ProductSelectorFieldsClass}[data-is-compute="true"] {
            grid-template-columns: minmax(0, 1fr);
        }

        .${QueueStatusTextClass} {
            display: none;
        }

        .${QueueStatusCompactClass} {
            display: flex;
        }

        .${SelectorBoxClass} {
            min-width: 0;
        }
    }

    /* Roughly square-ish layout: the expanded box is narrow relative to its height. Reclaim vertical space by
       collapsing the details into the name row. */
    @container (max-width: 700px) {
        .${MachineSelectorDescriptionClass} {
            display: none;
        }

        .${MachineSelectorDetailsClass} {
            margin-bottom: 0;
        }

        .${MachineSelectorDetailsStatsClass} {
            margin-top: 2px;
        }

        .${MachineSelectorDetailsStatsClass} .${HardwareStatSummaryClass} {
            display: none;
        }

        .${MachineSelectorNameStatsClass} {
            display: flex;
        }

        .${HardwareStatModelClass} {
            display: none;
        }

        .${HardwareStatFullRowClass} {
            display: none;
        }

        .${HardwareStatRowClass} {
            display: flex;
        }

        .${MachineSelectorSliderClass} {
            margin-top: 6px;
            margin-bottom: 6px;
            margin-left: 12px;
            margin-right: 12px;
        }

        .${MachineSelectorSliderLabelsClass} {
            display: none;
        }
    }
`);

export const ProductSelectorPlayground: React.FunctionComponent = () => {
    const [selected, setSelected] = React.useState<ProductV2 | null>(
        products.find(product => product.fraction?.denominator === 7) ?? products[0]
    );
    return <Box>
        <Text fontSize={20} fontWeight={600}>Machine type selector</Text>
        <Box mt="12px">
            <ProductSelector
                products={products}
                loading={false}
                selected={selected}
                onSelect={product => {
                    if (product != null) setSelected(product);
                }}
            />
        </Box>
    </Box>
};

const products: ProductV2Compute[] = (() => {
    let res: ProductV2Compute[] = [];
    res = res.concat(generateProducts({
        baseName: "cpu-amd-zen5",
        maxCpuCount: 128,
        memPerCore: 3,
        providerName: "ucloud",
        cpuModel: "AMD EPYC 9535",
        memoryModel: "DDR5-6000",
    }));

    const gpuCategory: ProductCategoryV2 = {
        accountingModel: "CONSUMPTION",
        name: "gpu-nvidia-b200",
        provider: "ucloud",
        productType: "COMPUTE",
        accountingUnit: {name: "GPU", namePlural: "GPU", floatingPoint: false, displayFrequencySuffix: true},
        accountingFrequency: "PERIODIC_MINUTE",
        freeToUse: false,
    };
    for (let gpu = 1; gpu <= 6; gpu++) {
        res.push({
            type: "compute",
            category: gpuCategory,
            name: `gpu-nvidia-b200-${gpu}-mig.1g`,
            description: "A B200 MIG compute product",
            productType: "COMPUTE",
            price: gpu,
            fraction: {numerator: 1, denominator: 7},
            hiddenInGrantApplications: false,
            cpu: gpu * 6,
            cpuModel: "AMD EPYC 9655",
            memoryInGigs: gpu * 36,
            memoryModel: "DDR5-6400",
            gpu,
            gpuModel: "B200-mig.1g.23gb",
        });
    }
    for (let gpu = 1; gpu <= 8; gpu++) {
        res.push({
            type: "compute",
            category: gpuCategory,
            name: `gpu-nvidia-b200-${gpu}-gpu`,
            description: "A B200 GPU compute product",
            productType: "COMPUTE",
            price: gpu,
            fraction: {numerator: 1, denominator: 1},
            hiddenInGrantApplications: false,
            cpu: gpu * 48,
            cpuModel: "AMD EPYC 9655",
            memoryInGigs: gpu * 288,
            memoryModel: "DDR5-6400",
            gpu,
            gpuModel: "NVIDIA B200",
        });
    }

    return res;
})();

function generateProducts(
    opts: {
        baseName: string,
        maxCpuCount: number,
        maxGpuCount?: number,
        memPerCore: number,
        providerName: string,
        cpuModel?: string,
        memoryModel?: string,
        gpuModel?: string,
        payByCoreHours?: boolean,
        pricePerUnit?: number
    }
): ProductV2Compute[] {
    const result: ProductV2Compute[] = [];
    let iteration = 1;
    let coreCount = 1;
    if (opts.maxGpuCount != null) {
        coreCount = opts.maxCpuCount / opts.maxGpuCount;
    }
    while (coreCount <= opts.maxCpuCount) {
        const name = opts.maxGpuCount == null ? `${opts.baseName}-${coreCount}` : `${opts.baseName}-${iteration}`;
        const category: ProductCategoryV2 = {
            accountingModel: opts.payByCoreHours ? "CONSUMPTION" : "CAPACITY",
            name: opts.baseName,
            provider: opts.providerName,
            productType: "COMPUTE",
            accountingUnit: {
                name: "",
                namePlural: "",
                floatingPoint: false,
                displayFrequencySuffix: false
            },
            accountingFrequency: "ONCE",
            freeToUse: false
        };

        result.push({
            name,
            category: category,
            productType: "COMPUTE",
            type: "compute",
            description: "foobar",
            hiddenInGrantApplications: false,
            cpu: coreCount,
            gpu: opts.maxGpuCount == null ? 0 : iteration,
            memoryInGigs: coreCount * opts.memPerCore,
            price: explainUnit(category).priceFactor,
            cpuModel: opts.cpuModel,
            memoryModel: opts.memoryModel,
            gpuModel: opts.gpuModel,
        });

        if (opts.maxGpuCount == null) coreCount *= 2;
        else coreCount += (opts.maxCpuCount / opts.maxGpuCount);

        iteration++;
    }
    return result;
}

function statusStringAndColor(status: JobQueueStatus): {
    color: ThemeColor,
    message: string;
    messageMultiple: string;
} {
    const options: Record<JobQueueStatus, {
        color: ThemeColor,
        message: string;
        messageMultiple: string;
    }> = {
        [JobQueueStatus.AVAILABLE]: {
            color: "successMain",
            message: "This machine type is available.",
            messageMultiple: "At least one machine type is available for use.",
        },
        [JobQueueStatus.BUSY]: {
            color: "warningMain",
            message: "Only a few machines of this type are available.",
            messageMultiple: "At least one machine type is available for use, but the cluster is busy.",
        },
        [JobQueueStatus.FULL]: {
            color: "errorMain",
            message: "All machines of this type are busy. Your job will be queued.",
            messageMultiple: "This machine type is not currently available and you will have to wait in a queue.",
        }
    }
    return options[status];
}

function JobQueueStatusIndicator(props: {
    status: JobQueueStatus;
    multiple?: boolean;
}) {
    const {message, messageMultiple, color} = statusStringAndColor(props.status);

    const size = "12px";

    return <div style={{width: size}}>
        <TooltipV2 tooltip={props.multiple ? messageMultiple : message}>
            <div tabIndex={0} style={{width: size, height: size, borderRadius: size, backgroundColor: `var(--${color})`}} />
        </TooltipV2>
    </div>;
}

function useDialogSize(headerCount: number, alignment: "rightAligned" | "centered"): {boxRef: React.RefObject<HTMLDivElement | null>; dialogX: number; dialogY: number; dialogHeight: number; dialogWidth: number;} {
    const boxRef = React.useRef<HTMLDivElement>(null);
    const boxRect = boxRef?.current?.getBoundingClientRect() ?? {x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0};
    let dialogX = boxRect.x;
    let dialogY = boxRect.y + boxRect.height;
    let dialogHeight = 500;
    const minimumWidth = 500 + headerCount * 70;
    let dialogWidth = Math.min(Math.max(minimumWidth, boxRect.width), window.innerWidth);
    if (alignment === "rightAligned") {
        dialogX = boxRect.x + boxRect.width - minimumWidth;
    } else if (alignment === "centered") {
        dialogX = boxRect.x + boxRect.width / 2 + - dialogWidth / 2;
    }
    {
        const dialogOutOfBounds = (): boolean => dialogX <= 0 || dialogY <= 0 ||
            dialogY + dialogHeight >= window.innerHeight || dialogHeight < 200;

        // Attempt to move the dialog box up a bit
        if (dialogOutOfBounds()) dialogY = boxRect.y + 30;

        // Try making it smaller
        if (dialogOutOfBounds()) dialogHeight = window.innerHeight - dialogY - 50;

        // What if we try putting it directly above?
        if (dialogOutOfBounds()) {
            dialogY = boxRect.y - 500;
            dialogHeight = 500;
        }

        // What about a smaller version?
        if (dialogOutOfBounds()) {
            dialogY = boxRect.y - 300;
            dialogHeight = 300;
        }

        // Display a modal, we cannot find any space for it.
        if (dialogOutOfBounds()) {
            dialogX = 50;
            dialogY = 50;
            dialogWidth = window.innerWidth - 50 * 2;
            dialogHeight = window.innerHeight - 50 * 2;
        }
    }

    return {boxRef, dialogX, dialogY, dialogHeight, dialogWidth};
}

function kindFromProduct(prod: ProductV2Compute): "CPU" | "GPU" {
    if (prod.gpu) return "GPU";
    return "CPU";
}
