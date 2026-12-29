import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import type { VaultInfo } from '../bridge';
import arrow from './icons/arrow.svg';
import books from './icons/books.svg';
import brand from './icons/brand.svg';
import close from './icons/close.svg';
import columns from './icons/columns.svg';
import compare from './icons/compare.svg';
import expand from './icons/expand.svg';
import fold from './icons/fold.svg';
import folder from './icons/folder.svg';
import home from './icons/home.svg';
import link from './icons/link.svg';
import menu from './icons/menu.svg';
import note from './icons/note.svg';
import record from './icons/record.svg';
import schedule from './icons/schedule.svg';
import search from './icons/search.svg';
import selected from './icons/selected.svg';
import settings from './icons/settings.svg';
import sidebar from './icons/sidebar.svg';
import status from './icons/status.svg';
import write from './icons/write.svg';

const icons = {
  arrow,
  books,
  brand,
  close,
  columns,
  compare,
  expand,
  fold,
  folder,
  home,
  link,
  menu,
  note,
  record,
  schedule,
  search,
  selected,
  settings,
  sidebar,
  status,
  write,
};
export function Icon({ name, size = 14 }: { name: keyof typeof icons; size?: number }) {
  return <img src={icons[name]} width={size} height={size} alt="" draggable={false} />;
}
export function VaultMark({ vaults, id }: { vaults: VaultInfo[]; id: string }) {
  return (
    <span
      aria-hidden="true"
      className="wb-mark"
      data-shape={vaults.findIndex((v) => v.id === id) % 3}
    />
  );
}

export function Dialog({
  title,
  children,
  close,
  wide = false,
  drawer = false,
  busy = false,
  active = true,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  wide?: boolean;
  drawer?: boolean;
  busy?: boolean;
  active?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const label = useId();
  useLayoutEffect(() => {
    if (!active) return;
    const element = ref.current!;
    element.showModal();
    element.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
    return () => element.close();
  }, [active]);
  return (
    <dialog
      ref={ref}
      className={'wb-dialog' + (wide ? ' wb-wide' : '') + (drawer ? ' wb-drawer' : '')}
      aria-labelledby={label}
      aria-busy={busy}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
    >
      <header className="wb-dialog-title">
        {drawer && <Icon name="sidebar" size={16} />}
        <h2 id={label}>{title}</h2>
        <button className="wb-icon" aria-label="关闭" disabled={busy} onClick={close}>
          <Icon name="close" />
        </button>
      </header>
      {children}
    </dialog>
  );
}
