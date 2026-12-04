import type { Meta, StoryObj } from '@storybook/react-vite';
import { pdfPreviewPlugin } from './pdf';
import type { FilePreviewContext } from './plugin';
import { StoryShellProviders } from '../storyMocks';
import sampleUrl from './__fixtures__/sample.pdf?url';

let cached: Uint8Array | null = null;

function fixtureCtx(): FilePreviewContext {
  return {
    path: 'sample.pdf',
    resolvedPath: '/fixtures/sample.pdf',
    pluginSettings: {},
    readFile: async () => '',
    readBytes: async () => {
      if (!cached) {
        cached = new Uint8Array(await (await fetch(sampleUrl)).arrayBuffer());
      }
      return cached;
    },
    readSibling: async () => new Uint8Array(),
    isVisible: true,
  };
}

/** The real pdf.js pipeline — worker, parse, canvas render — on a
 *  generated three-page fixture. */
function Pdf() {
  return (
    <div className="h-[640px] w-[560px] overflow-auto border border-[var(--border)]">
      {pdfPreviewPlugin.render(fixtureCtx())}
    </div>
  );
}

const meta = {
  title: 'app/preview-plugins/Pdf',
  component: Pdf,
  decorators: [
    (Story) => (
      <StoryShellProviders>
        <Story />
      </StoryShellProviders>
    ),
  ],
} satisfies Meta<typeof Pdf>;

export default meta;
export const ThreePages: StoryObj<typeof meta> = {};
