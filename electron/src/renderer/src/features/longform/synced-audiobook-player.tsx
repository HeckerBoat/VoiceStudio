import { useRef } from 'react';
import { CircleAlertIcon, LoaderCircleIcon, PauseIcon, PlayIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  MediaProvider,
  StudioMediaPlayer,
  audioLoaders,
  audioSource,
  useMediaState,
  type MediaPlayerInstance,
} from '@/components/media-player';
import { Button } from '@/components/ui/button';
import { formatClock } from '@/components/waveform-player';

export function SyncedAudiobookPlayer({ src }: { src: string }) {
  const player = useRef<MediaPlayerInstance>(null);

  return (
    <StudioMediaPlayer
      playerRef={player}
      sourceKey="audiobook-output"
      src={audioSource(src)}
      viewType="audio"
      load="eager"
      className="overflow-hidden rounded-xl border border-border/60 bg-muted/20 shadow-[inset_0_1px_0_rgb(255_255_255/4%)]"
    >
      <MediaProvider loaders={audioLoaders} className="hidden" />
      <SyncedPlayerContent player={player} />
    </StudioMediaPlayer>
  );
}

function SyncedPlayerContent({
  player,
}: {
  player: React.RefObject<MediaPlayerInstance | null>;
}) {
  const { t } = useTranslation();
  const paused = useMediaState('paused');
  const waiting = useMediaState('waiting');
  const canPlay = useMediaState('canPlay');
  const error = useMediaState('error');
  const currentTime = useMediaState('currentTime');
  const duration = useMediaState('duration');

  return (
    <>
      <div className="flex items-center gap-3 px-3 py-2.5">
        <Button
          type="button"
          size="icon-sm"
          className="shrink-0 rounded-full"
          disabled={Boolean(error) || !canPlay}
          aria-label={t(paused ? 'player.play' : 'player.pause')}
          aria-pressed={!paused}
          aria-busy={waiting}
          onClick={() => {
            if (paused) void player.current?.play().catch(() => {});
            else void player.current?.pause();
          }}
        >
          {error ? (
            <CircleAlertIcon />
          ) : waiting ? (
            <LoaderCircleIcon className="animate-spin motion-reduce:animate-none" />
          ) : paused ? (
            <PlayIcon />
          ) : (
            <PauseIcon />
          )}
        </Button>
        <input
          type="range"
          min={0}
          max={Number.isFinite(duration) && duration > 0 ? duration : 1}
          step="0.01"
          value={Number.isFinite(currentTime) ? currentTime : 0}
          disabled={!duration || Boolean(error)}
          aria-label={t('player.seek')}
          className="min-w-0 flex-1 accent-primary"
          onInput={(event) => {
            if (player.current) player.current.currentTime = Number(event.currentTarget.value);
          }}
        />
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
          {formatClock(currentTime)} / {formatClock(duration)}
        </span>
      </div>
      {error && (
        <p role="alert" className="border-t border-border/50 px-3 py-2 text-xs text-destructive">
          {t('player.unavailable')}
        </p>
      )}
    </>
  );
}
