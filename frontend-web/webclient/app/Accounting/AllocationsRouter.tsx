import * as React from "react";
import {useBackendFeatures} from "@/Features/backend";
import AllocationsV1 from "@/Accounting/AllocationsV1";
import Allocations from "@/Accounting/Allocations";
import HexSpin from "@/LoadingIcon/LoadingIcon";

const AllocationsRouter: React.FunctionComponent = () => {
    const {ready, enabled} = useBackendFeatures();
    if (!ready) return <HexSpin size={64} />;

    return enabled("allocations-v2") ? <Allocations /> : <AllocationsV1 />;
};

export default AllocationsRouter;
