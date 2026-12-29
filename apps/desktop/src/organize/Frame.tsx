import type { ReactNode } from 'react';
import closeIcon from './assets/close.svg';
import s from './panel.module.css';

interface FrameProps {
  title: string;
  subtitle?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  library?: boolean;
  busy?: boolean;
}
export function Frame({ title, subtitle, children, footer, onClose, library, busy }: FrameProps) {
  return (
    <>
      <header className={library ? s.libraryHead : s.head}>
        <div className={s.row}>
          <h2 className={s.fill} aria-live="polite">
            {title}
          </h2>
          <button className={s.icon} aria-label="关闭" onClick={onClose} disabled={busy}>
            <img src={closeIcon} alt="" />
          </button>
        </div>
        {subtitle}
      </header>
      <div
        className={s.scroll}
        role="region"
        aria-label={title + '内容'}
        tabIndex={0}
        aria-busy={busy}
      >
        {children}
      </div>
      {footer && <footer className={library ? s.libraryFoot : s.foot}>{footer}</footer>}
    </>
  );
}

export function Pair({
  label,
  children,
  tone = 'neutral',
}: {
  label: string;
  children: ReactNode;
  tone?: 'neutral' | 'positive' | 'caution';
}) {
  return (
    <div className={s[tone]}>
      <strong>{label}</strong>
      <div className={s.copy}>{children}</div>
    </div>
  );
}
