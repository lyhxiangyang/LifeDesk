import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { currentNote } from './context';
import { answerParts, excerpt, sectionOf, sourceGroups, type Fragment } from './sourceData';
import { fileName, type Host, type Source, type Turn } from './types';
import { Button, Icon } from './ui';
import s from './chat.module.css';

type Select = (part: Fragment, button: HTMLButtonElement) => void;

function location(host: Host, source: Source) {
  const vault = host.vaults.find((v) => v.id === source.vaultId);
  const note = vault && currentNote(host, source);
  const status = !note ? '（已移除）' : note.version !== source.revision ? '（已更新）' : '';
  const label = [vault?.name, note?.path ?? source.path, sectionOf(source)]
    .filter(Boolean)
    .join(' / ');
  return { note, status, label: label + status };
}

function Citation({
  host,
  part,
  select,
  inline,
  localIndex,
  mixed,
}: {
  host: Host;
  part: Fragment;
  select: Select;
  inline?: boolean;
  localIndex?: number;
  mixed?: boolean;
}) {
  const { source, number } = part;
  const { note, label } = location(host, source);
  const text = number ? '[' + number + ']' : mixed ? '仅本机' : '片段' + (localIndex ?? '');
  const title = (number ? '查看引用 ' : '仅本机命中 · 查看') + text + ' ' + label;
  return (
    <Button
      className={inline ? s.citation : s.fragment}
      disabled={!note}
      aria-label={title}
      title={title}
      onClick={(e) => select(part, e.currentTarget)}
    >
      {text}
    </Button>
  );
}

export function Answer({ host, turn, select }: { host: Host; turn: Turn; select: Select }) {
  return (
    <div className={s.answer}>
      {answerParts(turn.answer.text, turn.used).map((part, i) =>
        typeof part === 'string' ? (
          part
        ) : (
          <Citation key={i} inline host={host} part={part} select={select} />
        ),
      )}
    </div>
  );
}

export function Sources({
  host,
  turn,
  select,
  receiver,
}: {
  host: Host;
  turn: Turn;
  select: Select;
  receiver: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const groups = sourceGroups(turn);
  if (!groups.length) return null;
  const shown = expanded ? groups : groups.slice(0, 2);
  const hiddenLocal = groups
    .slice(2)
    .some((group) => group.fragments.some((part) => part.number === null));
  const chips = shown.map(({ key, fragments }, i) => {
    const { source, number } = fragments[0];
    const { label, note, status } = location(host, source);
    const heading = i === 0 || !!number !== !!shown[i - 1].fragments[0].number;
    const section = fragments.length === 1 && sectionOf(source);
    return (
      <div key={key} className={s.sourceGroup}>
        {heading && <span>{number ? '已提供的笔记' : '仅本机命中'}</span>}
        <div className={number ? s.used : s.local}>
          <Button
            className={s.sourceTitle}
            disabled={!note}
            title={number ? label + ' · 已提供给 ' + receiver : label}
            onClick={() => {
              if (note) host.openNote(note);
            }}
          >
            <Icon name={number ? 'source' : 'local'} />
            <span className={s.ellipsis}>
              《{fileName(source.path)}》{section && ' · ' + section}
              {status}
            </span>
          </Button>
          {fragments.map((part, index) => (
            <Citation
              key={index}
              host={host}
              part={part}
              select={select}
              mixed={!!number && !part.number}
              localIndex={fragments.length > 1 ? index + 1 : undefined}
            />
          ))}
        </div>
      </div>
    );
  });
  return (
    <div className={s.sources}>
      {chips.slice(0, 2)}
      {groups.length > 2 && (
        <Button
          ref={toggle}
          className={s.more}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded
            ? '收起'
            : '另 ' + (groups.length - 2) + ' 篇' + (hiddenLocal ? ' · 含未发送片段' : '')}
          <Icon name="down" />
        </Button>
      )}
      {expanded && (
        <div
          className={s.additional}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
            event.stopPropagation();
            event.preventDefault();
            setExpanded(false);
            toggle.current?.focus();
          }}
        >
          {chips.slice(2)}
        </div>
      )}
    </div>
  );
}

export function SourcePreview({
  host,
  part,
  receiver,
  close,
}: {
  host: Host;
  part: Fragment;
  receiver: string;
  close(): void;
}) {
  const { source, number } = part;
  const { label, note } = location(host, source);
  const target = useRef<HTMLDivElement>(null);
  const [content, setContent] = useState<ReturnType<typeof excerpt>>();
  const current = note?.version === source.revision;
  useLayoutEffect(() => {
    target.current?.focus({ preventScroll: true });
  }, [source]);
  useLayoutEffect(() => {
    if (target.current?.contains(document.activeElement))
      target.current.scrollIntoView({ block: 'nearest' });
  }, [source, content]);
  useEffect(() => {
    setContent(undefined);
    if (!current || !host.active) return;
    let cancelled = false;
    void host.api
      .readNote(source.vaultId, source.docId)
      .then((snapshot) => {
        if (!cancelled) setContent(excerpt(snapshot, source));
      })
      .catch(() => {
        if (!cancelled) setContent(null);
      });
    return () => {
      cancelled = true;
    };
  }, [source, current, host.active, host.api]);
  return (
    <div
      className={s.preview}
      ref={target}
      tabIndex={-1}
      role="region"
      aria-label="原文片段"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      }}
    >
      <div className={s.row}>
        <span>
          {number ? '[' + number + '] ' : '仅本机命中 · '}
          {label}
          {number ? ' · 已提供给 ' + receiver : ''}
        </span>
        {note && <Button onClick={() => host.openNote(note)}>打开笔记</Button>}
        <Button aria-label="收起原文片段" onClick={close}>
          ×
        </Button>
      </div>
      <div role="status">
        {!current || content === null ? (
          '无法定位原片段，请核对当前笔记。'
        ) : content === undefined ? (
          '正在读取…'
        ) : (
          <>
            第 {content.line} 行起
            <div className={s.quote} tabIndex={0}>
              {content.text}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
