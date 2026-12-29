import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import styles from '../App.module.css';

export const mac = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform);
export const shortcut = (key: string) => (mac ? '⌘' : 'Ctrl+') + key;

const icons = import.meta.glob<string>('./icons/*.svg', {
  eager: true,
  import: 'default',
  query: '?no-inline',
});
export function Icon({ name, size = 15 }: { name: string; size?: number }) {
  return (
    <img
      src={icons['./icons/' + name + '.svg']}
      alt=""
      width={size}
      height={size}
      draggable={false}
    />
  );
}

export function composing(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229;
}

export function Dialog({
  label,
  children,
  dismiss,
  full = false,
  wide = false,
  inactive = false,
}: {
  label: string;
  children: ReactNode;
  dismiss?: () => void;
  full?: boolean;
  wide?: boolean;
  inactive?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const previous = useRef(typeof document === 'undefined' ? null : document.activeElement);
  const reduced = useReducedMotion();
  useLayoutEffect(() => {
    const panel = ref.current!;
    (panel.querySelector<HTMLElement>('[data-initial]') ?? panel).focus({ preventScroll: true });
    const trigger = previous.current;
    return () =>
      queueMicrotask(() => {
        if (
          trigger instanceof HTMLElement &&
          trigger.isConnected &&
          !trigger.closest('[hidden],[inert]')
        )
          trigger.focus({ preventScroll: true });
      });
  }, []);
  return (
    <div
      className={full ? styles.cover : styles.overlay}
      inert={inactive}
      onClick={(event) => {
        if (event.target === event.currentTarget) dismiss?.();
      }}
    >
      <motion.div
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        aria-label={label}
        ref={ref}
        className={full ? styles.screen : wide ? styles.palette : styles.dialog}
        initial={reduced || full ? false : { opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.12 }}
        onKeyDown={(event) => {
          if (event.defaultPrevented || composing(event.nativeEvent)) return;
          if (event.key === 'Escape') {
            event.stopPropagation();
            event.preventDefault();
            dismiss?.();
          }
          if (event.key !== 'Tab') return;
          const targets = [
            ...event.currentTarget.querySelectorAll<HTMLElement>(
              'button, input, select, textarea, a[href], summary, [tabindex]',
            ),
          ].filter(
            (el) =>
              !el.matches(':disabled') &&
              el.tabIndex >= 0 &&
              !el.closest('[hidden],[inert]') &&
              el.getClientRects().length,
          );
          const first = targets[0],
            last = targets.at(-1);
          if (
            !first ||
            event.target === event.currentTarget ||
            event.target === (event.shiftKey ? first : last)
          ) {
            event.preventDefault();
            (event.shiftKey ? last : first)?.focus();
          }
        }}
      >
        {children}
      </motion.div>
    </div>
  );
}

export function CloseButton({ onClick, label = '关闭' }: { onClick: () => void; label?: string }) {
  return (
    <button
      type="button"
      className={styles.icon}
      onClick={onClick}
      aria-label={label}
      title={label}
    >
      <Icon name="dismiss" size={14} />
    </button>
  );
}

export function codeOf(error: unknown) {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : '';
}

export function localError(error: unknown) {
  switch (codeOf(error)) {
    case 'alreadyExists':
      return '该名称已存在，请换一个名称。';
    case 'invalidInput':
    case 'unsafePath':
      return '名称或目录不可用，请重新选择。';
    case 'noSpace':
      return '磁盘空间不足，请腾出空间后重试。';
    case 'busy':
      return '文件正在使用，请稍后重试。';
    case 'readOnly':
      return '目录为只读，请检查写入权限。';
    case 'conflict':
    case 'draftConflict':
      return '原文或草稿有变化，请先核对。';
    case 'notFound':
      return '找不到文件，请刷新知识库。';
    case 'interruptedMove':
      return '上次改名尚未完成，请在「备份与恢复」中重新核对改名。';
    case 'uncertainLink':
      return '存在无法安全改写的链接，请核对引用位置。';
    case 'operationConflict':
      return '该操作已经提交，请核对写入记录，避免重复修改。';
    case 'state':
    case 'unavailable':
      return '暂时无法核实本机记录，请先检查应用状态和备份。';
    default:
      return '操作未完成，请检查文件位置和访问权限后重试。';
  }
}
