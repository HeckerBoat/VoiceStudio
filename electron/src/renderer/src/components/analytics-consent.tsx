import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiJson } from '@/lib/api/client';
import { useBackendStatus } from '@/hooks/use-backend-status';
import { isBackendReachable } from '@shared/utils/backendStage';
import {
  capture,
  capturePageview,
  disableAnalytics,
  enableAnalytics,
} from '@shared/utils/analytics';
import { routeBreadcrumb } from '@/lib/report-breadcrumb';

interface AnalyticsState {
  available: boolean;
  opted_in: boolean;
  prompted: boolean;
}
const analyticsKey = ['privacy', 'analytics'] as const;

/** Keep the hardened frontend analytics client aligned with backend consent. */
export function AnalyticsRuntime() {
  const backend = useBackendStatus();
  const analytics = useQuery({
    queryKey: analyticsKey,
    queryFn: ({ signal }) => apiJson<AnalyticsState>('/api/settings/analytics', { signal }),
    enabled: isBackendReachable(backend.stage),
    retry: false,
  });
  useEffect(() => {
    if (!analytics.data) return;
    if (analytics.data.available && analytics.data.opted_in) {
      void enableAnalytics().then(() => {
        const screen = routeBreadcrumb(window.location.hash);
        capture('screen_viewed', { stage: screen });
        capturePageview(screen);
      });
    } else {
      disableAnalytics();
    }
  }, [analytics.data]);
  return null;
}

/**
 * The app no longer asks the user to read and agree to an analytics consent
 * page. Analytics stays off unless explicitly enabled in Settings.
 */
export function AnalyticsConsentBanner() {
  return null;
}
