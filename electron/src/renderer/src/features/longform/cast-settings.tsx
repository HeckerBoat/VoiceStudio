import { useMemo, useState } from 'react';
import { castVoice } from './cast-map';
import { useTranslation } from 'react-i18next';
import { SearchIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { comparePinyin, matchPinyin } from '@/lib/pinyin';

/**
 * Cast / voice mapping for the audiobook page.
 *
 * Lists every distinct `[voice:NAME]` role found in the script and lets the
 * user assign a voice profile to each. A search box filters the profile list
 * by Chinese name, pinyin, or pinyin initials; both role names and voice
 * profiles are sorted by pinyin for predictable browsing.
 */
export function CastSettings({
  names,
  cast,
  profiles,
  disabled,
  onChange,
}: {
  names: string[];
  cast: Record<string, string>;
  profiles: { id: string; name: string }[];
  disabled: boolean;
  onChange: (cast: Record<string, string>) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');

  // Sort role names by pinyin so the cast list is stable regardless of the
  // order markers appear in the script.
  const sortedNames = useMemo(
    () => [...names].sort((a, b) => comparePinyin(a, b)),
    [names],
  );

  // Sort profiles by pinyin and filter them by the search query. The same
  // filtered list is reused for every role's picker.
  const visibleProfiles = useMemo(() => {
    const sorted = [...profiles].sort((a, b) => comparePinyin(a.name, b.name));
    const q = query.trim();
    if (!q) return sorted;
    return sorted.filter((p) => matchPinyin(p.name, q));
  }, [profiles, query]);

  return (
    <details className="space-y-3" open={names.length > 0}>
      <summary className="cursor-pointer text-sm font-medium">{t('audiobook.cast')}</summary>
      {!names.length && (
        <p className="text-xs text-muted-foreground">{t('audiobook.cast_empty')}</p>
      )}
      {names.length > 0 && (
        <div className="relative">
          <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('audiobook.cast_search')}
            className="pl-8"
            aria-label={t('audiobook.cast_search')}
          />
        </div>
      )}
      {sortedNames.map((name) => (
        <details key={name} className="space-y-2">
          <summary className="cursor-pointer text-sm">
            <span className="font-medium">{name}</span>
            <span className="ml-2 text-xs text-muted-foreground">
              {castVoice(cast, name)
                ? profiles.find((profile) => profile.id === castVoice(cast, name))?.name ||
                  t('modelSettings.unavailable')
                : t('audiobook.cast_uses_default')}
            </span>
          </summary>
          <div
            className="max-h-48 space-y-1 overflow-y-auto"
            role="group"
            aria-label={t('audiobook.cast') + ': ' + name}
          >
            <Button
              size="sm"
              className="w-full justify-start"
              variant={!castVoice(cast, name) ? 'secondary' : 'ghost'}
              disabled={disabled}
              onClick={() => {
                const next = { ...cast };
                delete next[name];
                onChange(next);
              }}
            >
              {t('stories.defaultVoice')}
            </Button>
            {visibleProfiles.map((profile) => (
              <Button
                key={profile.id}
                className="w-full justify-start"
                size="sm"
                variant={castVoice(cast, name) === profile.id ? 'secondary' : 'ghost'}
                disabled={disabled}
                onClick={() => onChange({ ...cast, [name]: profile.id })}
              >
                {profile.name}
              </Button>
            ))}
            {visibleProfiles.length === 0 && query.trim() && (
              <p className="px-2 py-1 text-xs text-muted-foreground">
                {t('audiobook.cast_search_empty')}
              </p>
            )}
          </div>
        </details>
      ))}
    </details>
  );
}
