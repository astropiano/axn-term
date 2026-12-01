import { useEffect, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { extensionMatcher } from './plugin';
import type { FilePreviewContext, FilePreviewPlugin } from './plugin';
import { VIDEO_EXTENSIONS, videoMimeFor } from '../../imageMime';
import { ZoomPane, type Size } from './ZoomPane';

function VideoPreview({ ctx }: { ctx: FilePreviewContext }) {
  const { t } = useLingui();
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [natural, setNatural] = useState<Size | null>(null);

  useEffect(() => {
    let live = true;
    let objectUrl: string | null = null;
    setUrl(null);
    setError(null);
    setNatural(null);
    ctx
      .readBytes()
      .then((data) => {
        if (!live) return;
        objectUrl = URL.createObjectURL(
          new Blob([data as BlobPart], { type: videoMimeFor(ctx.resolvedPath) }),
        );
        setUrl(objectUrl);
      })
      .catch((e) => {
        if (live) setError(String(e));
      });
    return () => {
      live = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [ctx]);

  if (error) {
    return <div className="p-4 text-xs text-[var(--red)]">{error}</div>;
  }
  if (!url) {
    return (
      <div className="p-4 text-xs text-[var(--text-secondary)]">
        <Trans>Loading…</Trans>
      </div>
    );
  }
  return (
    <div className="relative h-full">
      <ZoomPane natural={natural}>
        {(size) => (
          <video
            src={url}
            controls
            playsInline
            preload="metadata"
            // The pane pans on drag; the player's own controls need the pointer.
            onPointerDown={(e) => e.stopPropagation()}
            onLoadedMetadata={(e) =>
              setNatural({ w: e.currentTarget.videoWidth || 640, h: e.currentTarget.videoHeight || 360 })
            }
            onError={() => setError(t`This video format cannot be played here.`)}
            style={size ? { width: size.w, height: size.h, maxWidth: 'none' } : undefined}
          />
        )}
      </ZoomPane>
    </div>
  );
}

export const videoPreviewPlugin: FilePreviewPlugin = {
  id: 'video',
  title: 'Video',
  version: '0.1.0',
  matches: extensionMatcher(VIDEO_EXTENSIONS),
  render: (ctx) => <VideoPreview ctx={ctx} />,
};
