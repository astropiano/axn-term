import type { monaco } from './monacoSetup';

/** The text as the file has it: byte order mark and line endings included. */
export function fileText(editor: monaco.editor.ICodeEditor): string {
  return editor.getValue({ preserveBOM: true, lineEnding: '' });
}

/** Replace the whole text as one edit, so that Undo brings the old one back. */
export function replaceText(editor: monaco.editor.ICodeEditor, text: string): void {
  const model = editor.getModel();
  if (!model) return;
  const view = editor.saveViewState();
  editor.pushUndoStop();
  model.pushEOL(text.includes('\r\n') ? 1 : 0); // EndOfLineSequence: CRLF, LF
  // The model keeps a byte order mark apart from its text.
  editor.executeEdits('load-from-disk', [
    { range: model.getFullModelRange(), text: text.replace(/^\uFEFF/, '') },
  ]);
  editor.pushUndoStop();
  if (view) editor.restoreViewState(view);
}
