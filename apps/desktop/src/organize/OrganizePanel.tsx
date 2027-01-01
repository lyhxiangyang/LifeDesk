import { useEffect, useRef, useState } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { serviceDetails } from '../assistant/labels';
import { codeOf, explain } from './common';
import { type Choice, generate, type Generated, type Intent, locked } from './generate';
import { Library } from './Library';
import { Frame } from './Frame';
import { book } from './memory';
import { ReviewPanel } from './ReviewPanel';
import type { Memory, OrganizePanelProps } from './types';
import s from './panel.module.css';

type View =
  | { kind: 'library' | 'loading' }
  | { kind: 'choice'; data: Choice }
  | { kind: 'error'; code: string; retry: Intent; previous?: Memory | null }
  | { kind: 'review' | 'consent'; data: Generated };

export function OrganizePanel(props: OrganizePanelProps) {
  return <Session key={props.action.id} {...props} />;
}
function Session(props: OrganizePanelProps) {
  const [initial] = useState(() => ({
    ...props,
    action: { ...props.action },
    scope: { ...props.scope, vaultIds: [...props.scope.vaultIds] },
    history: props.history.map((h) => ({ ...h })),
    references: props.references.map((r) => ({ ...r })),
    note: props.note ? { ...props.note, info: { ...props.note.info } } : undefined,
  }));
  const { api, note, scope, onClose, onNotice, openSettings } = initial;
  const library = initial.action.mode === 'library';
  const [view, setView] = useState<View>(library ? { kind: 'library' } : { kind: 'loading' });
  const controller = useRef<AbortController | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const busy = useRef(false);
  const reduce = useReducedMotion();

  function close() {
    if (busy.current) return;
    controller.current?.abort();
    onClose();
  }
  async function start(intent: Intent) {
    controller.current?.abort();
    const task = new AbortController();
    controller.current = task;
    setView({ kind: 'loading' });
    try {
      const result = await generate(initial, intent, task.signal);
      if (task.signal.aborted) return;
      if ('services' in result) {
        setView({ kind: 'choice', data: result });
        return;
      }
      onNotice({
        conversationId: result.memory.conversationId,
        message: result.warning || '已存入本机记忆，笔记尚未改动。',
        ...(result.recordedInput === undefined ? {} : { recordedInput: result.recordedInput }),
      });
      window.dispatchEvent(new Event('lifedesk:memory-change'));
      setView({ kind: 'review', data: result });
    } catch (error) {
      const id = intent.mode === 'retained' ? intent.memory.conversationId : scope.conversationId;
      const previous = await book(api, id).catch(() => null);
      if (!task.signal.aborted)
        setView({ kind: 'error', code: codeOf(error), retry: intent, previous });
    }
  }
  useEffect(() => {
    // Only the live mount starts a request, including in React Strict Mode.
    let live = true;
    if (!library)
      queueMicrotask(() => {
        if (live) void start({ mode: 'initial' });
      });
    return () => {
      live = false;
      controller.current?.abort();
    };
  }, []);
  useEffect(() => {
    const root = container.current;
    if (root && !root.contains(document.activeElement)) root.focus();
  }, [view.kind]);
  function review(memory: Memory) {
    setView({
      kind: 'review',
      data: {
        memory,
        full: false,
        warning: library ? '只基于保留的结论核对，未使用聊天记录。' : '',
      },
    });
  }
  const invalid = !locked(scope, note) || (library && !!note);
  const fromLibrary = library && view.kind !== 'library';
  const back = () => {
    if (fromLibrary) {
      controller.current?.abort();
      setView({ kind: 'library' });
    } else close();
  };
  return (
    <motion.div
      ref={container}
      className={s.panel}
      tabIndex={-1}
      role="dialog"
      aria-label={library ? '本机记忆' : '整理核对'}
      initial={reduce ? false : { opacity: 0, x: 8 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: 0.15 }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          if (busy.current) return;
          const detail =
            event.target instanceof HTMLElement ? event.target.closest('details[open]') : null;
          if (detail) {
            detail.removeAttribute('open');
            detail.querySelector('summary')?.focus();
            return;
          }
          if (view.kind === 'consent') {
            setView({ kind: 'review', data: view.data });
            return;
          }
          close();
        }
      }}
    >
      {invalid ? (
        <Frame title="无法核对" onClose={close}>
          <p className={s.banner}>请返回当前笔记，再开始整理。</p>
        </Frame>
      ) : view.kind === 'library' ? (
        <Library
          {...props}
          onReview={review}
          onClose={close}
          onGenerate={(memory, item) => void start({ mode: 'retained', memory, item })}
        />
      ) : view.kind === 'loading' ? (
        <Frame
          title="正在整理…"
          subtitle="确认写入前不会修改笔记。"
          onClose={close}
          footer={<button onClick={close}>停止整理</button>}
        >
          <p role="status" className={s.empty}>
            正在核实本次可用的资料…
          </p>
        </Frame>
      ) : view.kind === 'error' ? (
        <Frame
          title="暂时无法整理"
          subtitle="已保留输入和上次有效的本机记忆。"
          onClose={close}
          footer={
            <>
              <button onClick={back}>{fromLibrary ? '返回记忆' : '返回对话'}</button>
              {[
                'assistantSignedOut',
                'assistantUnsupported',
                'unconfigured',
                'unauthorized',
                'permissionDenied',
                'credentialMissing',
                'recipientChanged',
              ].includes(view.code) ? (
                <button
                  className={s.primary}
                  onClick={() => {
                    close();
                    openSettings('services');
                  }}
                >
                  设置服务
                </button>
              ) : (
                view.code !== 'invalidModelSettings' && (
                  <button className={s.primary} onClick={() => void start(view.retry)}>
                    重新生成
                  </button>
                )
              )}
            </>
          }
        >
          <p role="alert" className={s.banner}>
            {explain(view.code)}
          </p>
          {view.previous?.enabled && view.previous.docId === scope.docId && (
            <div className={s.card}>
              <button onClick={() => review(view.previous!)}>继续核对上次结论</button>
            </div>
          )}
        </Frame>
      ) : view.kind === 'choice' ? (
        <Frame
          title="选择整理服务"
          subtitle="未能确定唯一的目标库。输入仍保留在本机。"
          onClose={close}
          footer={<button onClick={close}>返回输入</button>}
        >
          <div className={s.card}>
            <p>只向所选服务发送本次输入，不带笔记、聊天和记忆。</p>
            {view.data.services.map((choice) => {
              const { label, name, account, model, endpoint, suffix } = serviceDetails(
                choice,
                view.data.services,
              );
              const address = endpoint.split('/');
              return (
                <button
                  className={s.serviceChoice}
                  key={choice.id}
                  aria-label={label}
                  onClick={() => void start({ mode: 'record', choice })}
                >
                  <strong>{name}</strong> · 账户 {account} · 模型 {model}
                  <span className={s.serviceAddress} dir="ltr">
                    <span>{address.slice(0, 3).join('/')}</span>
                    {address.slice(3).map((part, i) => (
                      <span key={i}>/{part}</span>
                    ))}
                    {suffix && <span>{suffix}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        </Frame>
      ) : view.kind === 'consent' ? (
        <Frame
          title="与本篇对话"
          subtitle={note?.info.path + ' · 仅限本篇'}
          onClose={close}
          footer={
            <>
              <button onClick={() => setView({ kind: 'review', data: view.data })}>
                保留局部补充
              </button>
              <button className={s.primary} onClick={() => void start({ mode: 'full' })}>
                同意生成全文预览
              </button>
            </>
          }
        >
          <div className={s.card}>
            <h3>是否重整全文？</h3>
            <p className={s.caution}>将把本篇已保存的全文和本次获准的对话提供给本库配置的服务。</p>
            <p>
              保留原有段落和表格，在本机归并重复标题，也可以调整章节顺序。超出全文限制时会停止。
            </p>
            <strong>同意后只生成预览，仍须你确认才写回。</strong>
            <button onClick={close}>返回对话</button>
          </div>
        </Frame>
      ) : view.kind === 'review' ? (
        <ReviewPanel
          {...initial}
          vaults={props.vaults}
          catalogs={props.catalogs}
          data={view.data}
          onClose={close}
          setBusy={(value) => {
            busy.current = value;
          }}
          onFull={(data) => setView({ kind: 'consent', data })}
          onBack={back}
        />
      ) : null}
    </motion.div>
  );
}
