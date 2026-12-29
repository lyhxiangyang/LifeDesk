import { unsupported } from './markdown';
import { imageDestination, supportedImage } from './resources';
import { pasteRange, Session, type Mode, type Snapshot } from './session';
import { createSource } from './source';
import type { Action, EditorHost, MarkdownEditorProps, Surface } from './types';

export interface Controls {
  mode: Mode;
  busy: boolean;
  table: boolean;
  undo: boolean;
  redo: boolean;
  notice: string;
}

export const initialControls: Controls = {
  mode: 'rich',
  busy: true,
  table: false,
  undo: false,
  redo: false,
  notice: '',
};

function stop(event: Event) {
  event.preventDefault();
  event.stopPropagation();
}

export class Controller {
  private session: Session;
  private surface: Surface | undefined;
  private container: HTMLElement | undefined;
  private props: MarkdownEditorProps;
  private mode: Mode = 'rich';
  private notice = '';
  private inTable = false;
  private generation = 0;
  private savePending = false;
  private ending?: ReturnType<typeof setTimeout>;
  private scroll = new Map<Mode, number>();

  constructor(
    props: MarkdownEditorProps,
    private render: (next: Controls) => void,
  ) {
    this.props = props;
    this.session = new Session(props.value);
  }

  private refresh() {
    if (!this.container) return;
    this.render({
      mode: this.mode,
      busy: !this.surface || this.session.composing,
      table: this.inTable,
      undo: this.session.canUndo,
      redo: this.session.canRedo,
      notice: this.notice,
    });
  }

  private warn = (message: string) => {
    this.notice = message;
    this.refresh();
  };

  sync(props: MarkdownEditorProps) {
    const previous = this.props;
    this.props = props;
    const replace = previous.value !== props.value && props.value !== this.session.current.value;
    if (!replace && !!previous.readOnly === !!props.readOnly) return;
    this.finishComposition();
    if (replace) {
      this.session = new Session(props.value);
      this.scroll.clear();
      this.notice = '';
    }
    void this.show(this.mode, false, replace);
  }

  mount(container: HTMLElement) {
    this.container = container;
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    container.addEventListener('keydown', this.keydown, options);
    container.addEventListener('beforeinput', this.beforeinput, options);
    container.addEventListener('compositionstart', this.beginComposition, options);
    container.addEventListener('compositionend', this.endComposition, options);
    container.addEventListener('paste', this.paste, options);
    container.addEventListener('drop', stop, options);
    container.addEventListener('dragstart', stop, options);
    void this.show(this.mode, false);
    return () => {
      listeners.abort();
      this.container = undefined;
      this.generation++;
      clearTimeout(this.ending);
      this.surface?.destroy();
      this.surface = undefined;
      if (this.session.composing) this.props.onCompositionChange?.(false, this.props.documentId);
    };
  }

  private async show(mode: Mode, focus = true, resetScroll = false) {
    const container = this.container;
    if (!container) return;
    const generation = ++this.generation;
    const active = () => generation === this.generation;
    const previous = this.surface?.scroll;
    if (previous && !resetScroll) this.scroll.set(this.mode, previous.scrollTop);
    const progress =
      previous && !resetScroll
        ? previous.scrollTop / Math.max(1, previous.scrollHeight - previous.clientHeight)
        : 0;
    this.surface?.destroy();
    this.surface = undefined;
    this.inTable = false;
    this.mode = mode;
    const root = document.createElement('div');
    root.className = 'ld-surface ld-' + mode;
    container.replaceChildren(root);
    this.refresh();
    const fallback = (reason: string) => {
      if (!active()) return;
      this.notice = reason;
      void this.show('source', focus);
    };
    const host: EditorHost = {
      root,
      start: this.session.current,
      readOnly: !!this.props.readOnly,
      composing: () => this.session.composing,
      props: () => this.props,
      update: (next) => {
        if (!active()) return;
        if (this.props.readOnly && next.value !== this.session.current.value) return;
        if (this.session.update(next)) this.publish();
      },
      table: (value) => {
        if (!active() || this.inTable === value) return;
        this.inTable = value;
        this.refresh();
      },
      fallback,
      warn: this.warn,
    };
    let surface: Surface;
    if (mode === 'source') surface = createSource(host);
    else {
      try {
        const { createRich } = await import('./rich');
        if (!active()) return;
        surface = await createRich(host);
      } catch (error) {
        return fallback(
          error instanceof Error && error.message === unsupported
            ? unsupported
            : '正文编辑器无法打开，已切换到源码。原文已保留。',
        );
      }
    }
    if (!active()) return surface.destroy();
    this.surface = surface;
    if (focus) surface.focus();
    const { scroll } = surface;
    scroll.scrollTop =
      this.scroll.get(mode) ?? progress * (scroll.scrollHeight - scroll.clientHeight);
    this.refresh();
    if (this.savePending) void this.save();
  }

  switch(mode: Mode) {
    if (!this.surface || this.session.composing || this.mode === mode) return;
    this.notice = '';
    void this.show(mode);
  }

  travel(redo: boolean) {
    if (!this.surface || this.props.readOnly || !this.session.travel(redo)) return;
    this.publish();
    void this.show(this.mode);
  }

  action(action: Action, arg?: string) {
    if (this.props.readOnly || this.session.composing) return;
    this.surface?.action?.(action, arg);
  }

  private publish() {
    const { onChange, documentId } = this.props;
    onChange(this.session.current.value, documentId);
    this.refresh();
  }

  async save() {
    const { onSave, readOnly, documentId } = this.props;
    if (!onSave || readOnly) return;
    if (!this.surface || this.session.composing) {
      this.savePending = true;
      return;
    }
    this.savePending = false;
    try {
      await onSave(this.session.current.value, documentId);
    } catch {
      this.warn('保存失败，草稿仍在编辑器中。请检查后重试。');
    }
  }

  private beginComposition = () => {
    if (this.props.readOnly) return;
    clearTimeout(this.ending);
    if (this.session.composing) return;
    this.session.beginComposition();
    this.props.onCompositionChange?.(true, this.props.documentId);
    this.refresh();
  };

  private endComposition = () => {
    // WebKit can deliver the final input after compositionend.
    clearTimeout(this.ending);
    this.ending = setTimeout(this.finishComposition, 0);
  };

  private finishComposition = () => {
    clearTimeout(this.ending);
    if (!this.session.composing) return;
    this.surface?.flushComposition?.();
    if (this.session.endComposition()) this.publish();
    this.props.onCompositionChange?.(false, this.props.documentId);
    this.refresh();
    if (this.savePending) void this.save();
  };

  private keydown = (event: KeyboardEvent) => {
    const key = event.key.toLowerCase();
    const mod = event.metaKey || event.ctrlKey;
    if (event.isComposing || event.keyCode === 229 || this.session.composing) {
      event.stopPropagation();
      if (mod && ['s', 'y', 'z'].includes(key)) event.preventDefault();
      if (mod && key === 's' && this.session.composing) this.savePending = true;
      return;
    }
    if (mod && ['s', 'z', 'y'].includes(key)) {
      stop(event);
      if (key === 's') void this.save();
      else this.travel(event.shiftKey || key === 'y');
    } else if (this.mode === 'rich' && event.altKey && ['arrowup', 'arrowdown'].includes(key)) {
      stop(event);
      this.action(key === 'arrowup' ? 'up' : 'down');
    }
  };

  private beforeinput = (event: InputEvent) => {
    if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
      stop(event);
      this.travel(event.inputType === 'historyRedo');
    }
  };

  private paste = (event: ClipboardEvent) => {
    const data = event.clipboardData;
    if (!data || this.props.readOnly || this.session.composing) return stop(event);
    const file = data.files.item(0);
    if (file) {
      stop(event);
      void this.pasteImage(file, this.session.current);
    } else if (this.surface?.pasteText) {
      // Never hand pasted HTML to a browser DOM parser, even offscreen.
      stop(event);
      const plain = data.getData('text/plain');
      if (plain) this.surface.pasteText(plain);
      else this.warn('请粘贴纯文本或图片文件。');
    }
  };

  private async pasteImage(file: File, start: Snapshot) {
    const { onPasteImage, documentId } = this.props;
    if (!onPasteImage || !supportedImage(file)) return this.warn('当前无法粘贴此图片。');
    const session = this.session;
    try {
      const src = imageDestination(await onPasteImage(file, documentId));
      if (!src) throw new Error();
      if (!this.container || session !== this.session) return;
      const range = pasteRange(start, session.current.value);
      if (this.props.readOnly || !this.surface || session.composing || !range) {
        return this.warn('粘贴期间正文或编辑状态已变化，图片已写入，未插入引用。');
      }
      this.surface.image(src, range);
    } catch {
      if (session === this.session) this.warn('图片粘贴失败，未插入引用。');
    }
  }
}
