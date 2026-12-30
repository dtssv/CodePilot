import { lazy, Suspense, useEffect, useState } from "react";

import type { FeatureDialogProps } from "./FeatureDialog.js";
import { hasPendingFeature, isFeatureSection } from "./featureNav.js";

const FeatureDialogHost = lazy(() => import("./FeatureDialog.js").then((m) => ({ default: m.FeatureDialogHost })));

/** Mount the heavy feature dialog only after its first open request, keeping
 * the feature/settings section tree out of the initial layout chunk. */
export function LazyFeatureDialogHost(props: FeatureDialogProps): React.ReactElement | null {
  const [mounted, setMounted] = useState(() => hasPendingFeature());

  useEffect(() => {
    if (mounted) return;
    const onOpen = (ev: Event): void => {
      if (isFeatureSection((ev as CustomEvent<{ section?: string }>).detail?.section)) setMounted(true);
    };
    window.addEventListener("codepilot:open-feature", onOpen);
    return () => window.removeEventListener("codepilot:open-feature", onOpen);
  }, [mounted]);

  if (!mounted) return null;
  return (
    <Suspense fallback={null}>
      <FeatureDialogHost {...props} />
    </Suspense>
  );
}
