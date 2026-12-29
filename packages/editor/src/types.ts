import type { Snapshot, Range } from './session';

export interface MarkdownEditorProps {
  documentId: string;
  value: string;
  onChange: (value: string, documentId: string) => void;
  onSave?: (value: string, documentId: string) => void | Promise<void>;
  readOnly?: boolean;
  onPasteImage?: (file: File, documentId: string) => Promise<string>;
  onResolveImage?: (relativePath: string, documentId: string) => Promise<Blob | null>;
  onOpenLink?: (href: string, documentId: string) => void;
  onCompositionChange?: (composing: boolean, documentId: string) => void;
  className?: string;
}

export type Action =
  | 'table'
  | 'code'
  | 'link'
  | 'strong'
  | 'heading'
  | 'paragraph'
  | 'addRow'
  | 'addColumn'
  | 'deleteRow'
  | 'deleteColumn'
  | 'left'
  | 'center'
  | 'right'
  | 'up'
  | 'down';

export interface EditorHost {
  root: HTMLElement;
  start: Snapshot;
  readOnly: boolean;
  composing: () => boolean;
  props: () => MarkdownEditorProps;
  update: (snapshot: Snapshot) => void;
  table: (active: boolean) => void;
  fallback: (reason: string) => void;
  warn: (message: string) => void;
}

export interface Surface {
  scroll: HTMLElement;
  focus: () => void;
  destroy: () => void;
  flushComposition?: () => void;
  image: (src: string, range: Range) => void;
  action?: (command: Action, arg?: string) => void;
  pasteText?: (text: string) => void;
}
