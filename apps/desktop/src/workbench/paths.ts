import type { Catalog, NoteInfo } from '../bridge';

export function fileName(path: string) {
  return path.slice(path.lastIndexOf('/') + 1);
}
export function titleOf(path: string) {
  return fileName(path).replace(/\.md$/i, '');
}
export function parentOf(path: string) {
  return path.slice(0, Math.max(path.lastIndexOf('/'), 0));
}

export function createPath(directory: string, name: string, folder: boolean) {
  const leaf = name.trim();
  if (
    !leaf ||
    /[\\/:*?"<>|\u0000-\u001f]/.test(leaf) ||
    leaf.endsWith('.') ||
    (!folder && /^\.md$/i.test(leaf)) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(leaf)
  )
    return null;
  const extension = folder || /\.md$/i.test(leaf) ? '' : '.md';
  return (directory ? directory + '/' : '') + leaf + extension;
}

export type Branch = {
  path: string;
  folders: Map<string, Branch>;
  notes: NoteInfo[];
  count: number;
};

export function directoryTree(catalog: Catalog | undefined, query: string): Branch {
  const root: Branch = { path: '', folders: new Map(), notes: [], count: 0 };
  const filter = query.trim().toLocaleLowerCase();
  const matches = (path: string) => path.toLocaleLowerCase().includes(filter);
  const ensure = (path: string, increment: number) => {
    let node = root;
    node.count += increment;
    if (!path) return node;
    for (const part of path.split('/')) {
      let child = node.folders.get(part);
      if (!child) {
        child = {
          path: node.path ? node.path + '/' + part : part,
          folders: new Map(),
          notes: [],
          count: 0,
        };
        node.folders.set(part, child);
      }
      child.count += increment;
      node = child;
    }
    return node;
  };
  for (const path of catalog?.directories ?? []) if (matches(path)) ensure(path, 0);
  for (const note of catalog?.notes ?? [])
    if (matches(note.path)) ensure(parentOf(note.path), 1).notes.push(note);
  return root;
}
