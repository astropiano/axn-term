import { isMac } from '../platform';
import type { ShellServices } from '@axn-term/session-backend';
import { monaco } from './monacoSetup';

/**
 * WebKitGTK (the Linux webview) can't run clipboard commands from JS —
 * `document.execCommand('copy'|'cut'|'paste')` returns false and
 * `navigator.clipboard` is absent — so Monaco's built-in Ctrl+X/C/V
 * actions silently do nothing there. These bindings route the same keys
 * through the platform clipboard service instead (desktop: the arboard
 * Tauri commands; web: navigator.clipboard). `addCommand` bindings take
 * precedence over Monaco's built-in keybindings. macOS keeps the native
 * path — execCommand works there and covers the richer cases itself.
 */
export function bindEditorClipboard(
  editor: monaco.editor.IStandaloneCodeEditor,
  services: Pick<ShellServices, 'copyText' | 'pasteText'>,
): void {
  if (isMac) return;

  const clipCopy = (cut: boolean) => {
    const model = editor.getModel();
    const selections = editor.getSelections();
    if (!model || !selections?.length) return;
    // Monaco's own copy with an empty selection copies the line.
    const text = selections
      .map((sel) =>
        model.getValueInRange(
          sel.isEmpty()
            ? new monaco.Range(
                sel.startLineNumber,
                1,
                sel.startLineNumber,
                model.getLineMaxColumn(sel.startLineNumber),
              )
            : sel,
        ),
      )
      .join('\n');
    void services.copyText(text);
    if (!cut) return;
    editor.executeEdits(
      'axn-clipboard',
      selections.map((sel) => {
        if (!sel.isEmpty()) return { range: sel, text: '' };
        // Empty selection: cut the line like Monaco — including its
        // newline, or just the content on the last line.
        const last = sel.startLineNumber === model.getLineCount();
        return {
          range: new monaco.Range(
            sel.startLineNumber,
            1,
            last ? sel.startLineNumber : sel.startLineNumber + 1,
            last ? model.getLineMaxColumn(sel.startLineNumber) : 1,
          ),
          text: '',
        };
      }),
    );
  };

  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyC, () => clipCopy(false));
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyX, () => clipCopy(true));

  const paste = services.pasteText;
  if (paste) {
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyV, () => {
      void paste().then((text) => {
        if (!text) return;
        const selections = editor.getSelections();
        if (selections?.length) {
          editor.executeEdits(
            'axn-clipboard',
            selections.map((range) => ({ range, text })),
          );
        }
      });
    });
  }
}
