import type { NodeView } from '@milkdown/kit/prose/view';
import type { MarkdownEditorProps } from './types';

const imageTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

export function supportedImage(file: Blob) {
  return imageTypes.has(file.type.toLowerCase());
}

// Never give a Markdown destination to the browser. The host still has to
// resolve ".." from the note and check the canonical path against the vault.
function relative(path: string) {
  return !!path && path.trim() === path && !/^[\/\\]|[\\:\u0000-\u001f\u007f]/.test(path);
}

export function localTarget(href: string): string | null {
  try {
    const decoded = decodeURIComponent(href);
    return relative(decoded) && !/%[0-9a-f]{2}/i.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

export function imageDestination(path: string) {
  if (!relative(path)) return null;
  const destination = path
    .split('/')
    .map((part) => encodeURIComponent(part).replace(/\(/g, '%28').replace(/\)/g, '%29'))
    .join('/');
  return localTarget(destination) ? destination : null;
}

export function imageView(src: string, alt: string, props: MarkdownEditorProps): NodeView {
  const dom = document.createElement('span');
  dom.className = 'ld-image';
  dom.contentEditable = 'false';
  const path = localTarget(src);
  const label = alt || '图片';
  dom.textContent = label + (path ? '（图片不可用）' : '（未加载外部图片）');
  const resolve = props.onResolveImage;
  let url: string | undefined;
  let active = true;
  if (path && resolve) {
    dom.textContent = label + '（加载中）';
    void Promise.resolve()
      .then(() => (active ? resolve(path, props.documentId) : null))
      .then((blob) => {
        if (!active) return;
        if (!blob || !supportedImage(blob)) {
          dom.textContent = label + '（图片不可用）';
          return;
        }
        const img = document.createElement('img');
        img.alt = label;
        img.draggable = false;
        img.onerror = () => {
          dom.textContent = label + '（图片不可用）';
        };
        url = URL.createObjectURL(blob);
        img.src = url;
        dom.replaceChildren(img);
      })
      .catch(() => {
        if (active) dom.textContent = label + '（图片不可用）';
      });
  }
  return {
    dom,
    ignoreMutation: () => true,
    destroy() {
      active = false;
      if (url) URL.revokeObjectURL(url);
    },
  };
}
