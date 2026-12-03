// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '@lingui/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '../../i18n';
import { isVideoPath, videoMimeFor } from '../../imageMime';
import { builtinFilePreviewPlugins, resetFilePreviewPlugins, resolveFilePreviewPlugin } from './index';
import { videoPreviewPlugin } from './video';
import type { FilePreviewContext } from './plugin';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  disconnect() {}
};

let root: Root | undefined;
let host: HTMLDivElement;
const created: Blob[] = [];
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  created.length = 0;
  URL.createObjectURL = vi.fn((b: Blob) => {
    created.push(b);
    return `blob:video-${created.length}`;
  });
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  act(() => root?.unmount());
  host.remove();
  root = undefined;
});

describe('video files', () => {
  it('knows the video extensions and their types', () => {
    expect(isVideoPath('/rec/demo.WEBM')).toBe(true);
    expect(isVideoPath('/rec/demo.mp4')).toBe(true);
    expect(isVideoPath('/rec/webm')).toBe(false);
    expect(isVideoPath('/rec/demo.png')).toBe(false);
    expect(videoMimeFor('a.webm')).toBe('video/webm');
    expect(videoMimeFor('a.mov')).toBe('video/quicktime');
  });

  it('resolves .webm and .mp4 to the video preview, not the text fallback', () => {
    resetFilePreviewPlugins(builtinFilePreviewPlugins);
    expect(resolveFilePreviewPlugin('/a/demo.webm', {})?.id).toBe('video');
    expect(resolveFilePreviewPlugin('/a/demo.mp4', {})?.id).toBe('video');
    expect(resolveFilePreviewPlugin('/a/demo.webm', { video: { enabled: false } })?.id).toBe('text');
  });

  it('plays the file in a player with controls, typed by its extension', async () => {
    const ctx = {
      path: 'demo.webm',
      resolvedPath: '/rec/demo.webm',
      pluginSettings: {},
      readFile: () => Promise.reject(new Error('no text')),
      readBytes: () => Promise.resolve(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])),
      readSibling: () => Promise.reject(new Error('no sibling')),
    } satisfies FilePreviewContext;
    await act(async () => {
      root = createRoot(host);
      root.render(<I18nProvider i18n={i18n}>{videoPreviewPlugin.render(ctx)}</I18nProvider>);
    });
    const video = host.querySelector('video');
    expect(video?.getAttribute('src')).toBe('blob:video-1');
    expect(video?.hasAttribute('controls')).toBe(true);
    expect(created[0].type).toBe('video/webm');
  });

  it('says so when the webview cannot play the file', async () => {
    const ctx = {
      path: 'demo.ogv',
      resolvedPath: '/rec/demo.ogv',
      pluginSettings: {},
      readFile: () => Promise.reject(new Error('no text')),
      readBytes: () => Promise.resolve(new Uint8Array([1])),
      readSibling: () => Promise.reject(new Error('no sibling')),
    } satisfies FilePreviewContext;
    await act(async () => {
      root = createRoot(host);
      root.render(<I18nProvider i18n={i18n}>{videoPreviewPlugin.render(ctx)}</I18nProvider>);
    });
    await act(async () => {
      host.querySelector('video')!.dispatchEvent(new Event('error'));
    });
    expect(host.textContent).toContain('cannot be played');
  });
});
