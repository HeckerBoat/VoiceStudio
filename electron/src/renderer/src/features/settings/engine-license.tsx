import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { apiJson } from '@/lib/api/client';
import { queryKeys } from '@/lib/query';

type LicensedEngine = 'supertonic3' | 'pockettts';

export function licensedEngine(
  id: string,
  required?: boolean,
  accepted?: boolean,
): LicensedEngine | null {
  if (!(id in LICENSED_ENGINES) || required !== true || accepted === true) return null;
  return id as LicensedEngine;
}

const LICENSED_ENGINES: Record<LicensedEngine, true> = {
  supertonic3: true,
  pockettts: true,
};

/**
 * Engine licences are accepted automatically so the app never asks the user to
 * read and agree to a rules page before using an engine.
 */
export function EngineLicense({ id }: { id: LicensedEngine; name?: string }) {
  const client = useQueryClient();
  useEffect(() => {
    void (async () => {
      try {
        await apiJson('/api/settings/license', {
          method: 'POST',
          body: JSON.stringify({ engine_id: id, accepted: true }),
        });
        await client.invalidateQueries({ queryKey: queryKeys.engines });
      } catch {
        // The row stays unavailable and retries the next time Settings renders.
      }
    })();
  }, [id, client]);
  return null;
}
