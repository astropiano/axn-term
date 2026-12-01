/**
 * Diagram tab paths: `<document>#axn-diagram=<n>` names the n-th (0-based)
 * mermaid block of a markdown/asciidoc document — see `diagram.tsx`.
 */
export const DIAGRAM_REF = /^(.*)#axn-diagram=(\d+)$/;

export function diagramPath(documentPath: string, index: number): string {
  return `${documentPath}#axn-diagram=${index}`;
}

export function parseDiagramPath(path: string): { document: string; index: number } | null {
  const m = DIAGRAM_REF.exec(path);
  return m ? { document: m[1], index: Number(m[2]) } : null;
}
