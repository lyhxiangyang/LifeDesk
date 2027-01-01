import { memo, useLayoutEffect, useRef, useState } from 'react';
import { useDiscovery } from '../assistant/discovery';
import { codexEndpoint } from '../assistant/endpoints';
import { assistantErrors } from '../assistant/errors';
import { appendServiceLabel, serviceLabel } from '../assistant/labels';
import { appendOptions, chatModel } from './context';
import { Overview, Welcome } from './Navigation';
import { running } from './session';
import { Answer, Sources, SourcePreview } from './Sources';
import { answerParts, type Fragment } from './sourceData';
import { readingAnchor } from './reading';
import { titleOf, type Turn } from './types';
import { Button, Icon, type View } from './ui';
import s from './chat.module.css';

const problems: Record<string, string> = {
  ...assistantErrors,
  invalidInput: '输入或模型不可用，请核对服务设置。',
  serviceError: '服务未完成回答，原输入已保留。请检查设置或稍后重试。',
  cancelled: '已停止生成。未完成的内容不会用于后续对话。',
  offline: '网络中断，回答未完成。本地笔记仍可正常编辑。',
  timeout: '等待回答超时，请检查网络后重试。',
  rateLimited: '服务暂时限流，请稍后重试。',
  unauthorized: '服务未通过身份验证，请检查设置。',
  permissionDenied: '资料权限已变化，请重新核对范围和服务。',
  recipientChanged: '服务设置已变化，请确认接收方后重新发送。',
  unconfigured: '当前没有可用的模型服务。',
  credentialMissing: '未找到凭据，请重新配置服务。',
  credentialStore: '无法读取系统凭据，请检查系统设置。',
  staleNote: '笔记已变化，请刷新并核对原文后重试。',
  draftConflict: '本篇有未保存的编辑，请保存或核对草稿后再发送。',
  contextTooLarge: '内容超出服务的处理范围，请缩短输入或开始新对话。',
  noContext: '没有可用的正文，请先保存笔记。',
  invalidResponse: '没有收到有效回答。',
  incomplete: '回答中途断开，未完成的部分不会用于后续对话。',
  index: '本机检索失败。请检查索引或缩小检索范围。',
  invalidScope: '本机检索范围不可用，请检查已打开的知识库或缩小范围。',
  redirect: '服务地址要求跳转，已停止发送。请检查服务设置。',
};

function Failure({ turn, view }: { turn: Turn; view: View }) {
  const {
    host,
    session,
    state: { current, settings },
  } = view;
  const id = current.scope.conversationId;
  const code = turn.error ?? '';
  const { check, status } = useDiscovery(host.assistant, settings);
  const { service, issue } = chatModel(settings, current, host);
  const local = service?.endpoint === codexEndpoint && service.id === turn.serviceId;
  const retry =
    !turn.appendTo &&
    current.turns.at(-1) === turn &&
    service &&
    !issue &&
    (code !== 'invalidModelSettings' || !!turn.rejectedModel) &&
    turn.recipientId === service.recipientId &&
    turn.serviceId === service.id &&
    current.draft === turn.question.text;
  const settingsIssue = [
    'assistantSignedOut',
    'assistantUnsupported',
    'unauthorized',
    'permissionDenied',
    'unconfigured',
    'credentialMissing',
    'credentialStore',
    'recipientChanged',
    'redirect',
  ].includes(code);
  return (
    <div role="status" className={s.alert}>
      <Icon name="warning" />
      <span>{Object.hasOwn(problems, code) ? problems[code] : '未能完成回答，原问题已保留。'}</span>
      {settingsIssue && <Button onClick={() => host.openSettings('services')}>查看设置</Button>}
      {local && !issue && current.turns.at(-1) === turn && (
        <Button disabled={status === 'checking'} onClick={() => void check()}>
          重新检测
        </Button>
      )}
      {code === 'index' && <Button onClick={() => host.openSettings('usage')}>检查索引</Button>}
      {code === 'staleNote' && (
        <Button
          onClick={() =>
            void host
              .refresh(current.scope.vaultId ?? undefined)
              .catch(() => session.notify(id, '刷新失败，请稍后重试。'))
          }
        >
          刷新
        </Button>
      )}
      {retry && !settingsIssue && (
        <Button onClick={() => void session.retry(id, turn)}>重试</Button>
      )}
    </div>
  );
}

function Message({ turn, view }: { turn: Turn; view: View }) {
  const {
    host,
    session,
    state: { current, settings },
  } = view;
  const id = current.scope.conversationId;
  const complete = turn.state === 'complete';
  const advice = /(建议|推荐|方案|做法|思路|如何改进|怎么设计)/.test(turn.question.text);
  const choices = appendOptions(current, host, settings, turn);
  const services = settings?.services ?? [];
  // An edited or deleted recipient must never be attributed an older answer.
  const origin = services.find(
    (item) =>
      item.id === turn.serviceId &&
      item.recipientId === turn.recipientId &&
      item.name === turn.serviceName,
  );
  const sourceLabel = origin ? serviceLabel(origin, services) : turn.serviceName;
  const [selected, setSelected] = useState<Fragment | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  function select(part: Fragment, button: HTMLButtonElement) {
    trigger.current = button;
    setSelected(selected?.source === part.source ? null : part);
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(
        answerParts(turn.answer.text, turn.used)
          .map((part) => (typeof part === 'string' ? part : '[' + part.number + ']'))
          .join(''),
      );
      session.notify(id, '已复制回答。');
    } catch {
      session.notify(id, '无法访问剪贴板，请选中文字后复制。');
    }
  }
  return (
    <article className={s.turn}>
      {turn.appendTo ? (
        <div className={s.appendTitle}>
          {sourceLabel} 追加回答 · {turn.question.text}
        </div>
      ) : (
        <div className={s.question}>{turn.question.text}</div>
      )}
      <div className={s.reply}>
        {complete && !turn.used.length && (
          <div className={s.noEvidence}>
            未查到获准的笔记依据。{turn.memories.length > 0 ? '本次使用了所选记忆。' : ''}
          </div>
        )}
        {turn.state === 'running' ? (
          <div role="status" className={s.muted}>
            {sourceLabel} · 正在回答…
          </div>
        ) : (
          turn.answer.text && (
            <div className={s.muted}>
              {sourceLabel} ·{' '}
              {complete ? (!turn.used.length || advice ? 'AI 建议' : 'AI 回答') : '已中断'}
            </div>
          )
        )}
        {turn.answer.text && <Answer host={host} turn={turn} select={select} />}
        {turn.state === 'interrupted' && <Failure turn={turn} view={view} />}
        {complete && (
          <>
            {turn.partial && <div className={s.muted}>本次仅提供了部分笔记内容。</div>}
            {turn.omitted && (
              <div className={s.muted}>部分历史或来源未发送。请检查服务、版本和资料权限。</div>
            )}
            <div className={s.sourceLine}>
              <div className={s.sourceList}>
                <Sources host={host} turn={turn} select={select} receiver={sourceLabel} />
              </div>
              <Button aria-label="复制回答" className={s.copy} onClick={() => void copy()}>
                <Icon name="copy" />
              </Button>
            </div>
            {selected && (
              <SourcePreview
                key={selected.number ?? 'local-' + turn.local.indexOf(selected.source)}
                host={host}
                part={selected}
                receiver={sourceLabel}
                close={() => {
                  setSelected(null);
                  trigger.current?.focus();
                }}
              />
            )}
            {choices.length > 0 && (
              <div className={s.choices}>
                {choices.map((service) => (
                  <Button
                    className={s.secondary}
                    key={service.id}
                    title={serviceLabel(service, services, true)}
                    disabled={running(current)}
                    onClick={() => view.show({ append: { turn, service } })}
                  >
                    请 {appendServiceLabel(service, services)} 追加回答
                  </Button>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </article>
  );
}

function Timeline({ view }: { view: View }) {
  const {
    state: { current },
    session,
    host,
    summary,
  } = view;
  const id = current.scope.conversationId;
  const scroller = useRef<HTMLDivElement>(null);
  const scroll = useRef(current.scroll);
  const anchor = useRef<{ turn: Element; offset: number } | null>(null);
  const viewport = useRef({ width: 0, height: 0 });
  const last = current.turns.at(-1);
  const request = last?.question.requestId;
  const previous = useRef(request);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!host.active || !el || !request) return;
    if (request !== previous.current) {
      scroll.current = null;
      anchor.current = null;
      previous.current = request;
    }
    function restore() {
      if (!el?.clientHeight) return;
      viewport.current = { width: el.clientWidth, height: el.clientHeight };
      const mark = anchor.current;
      if (mark && el.contains(mark.turn)) {
        el.scrollTop +=
          mark.turn.getBoundingClientRect().top - el.getBoundingClientRect().top - mark.offset;
      } else {
        el.scrollTop = scroll.current ?? el.scrollHeight;
      }
    }
    restore();
    const watcher = new ResizeObserver(restore);
    watcher.observe(el);
    return () => watcher.disconnect();
  }, [host.active, request, view.compact, view.state.panel]);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (host.active && el && last && scroll.current === null) el.scrollTop = el.scrollHeight;
  }, [host.active, last]);
  return (
    <div
      className={s.messages}
      ref={scroller}
      role="region"
      aria-label="会话内容"
      tabIndex={0}
      onScroll={(event) => {
        const el = event.currentTarget;
        if (!host.active || !el.clientHeight || !last || view.state.panel || view.state.preparing)
          return;
        // WebKit can clamp scrollTop before the resize observer runs. That
        // transient position must not replace the reader's chosen location.
        if (
          el.clientWidth !== viewport.current.width ||
          el.clientHeight !== viewport.current.height
        )
          return;
        scroll.current =
          el.scrollHeight - el.clientHeight - el.scrollTop < 12 ? null : el.scrollTop;
        // A docked review or narrow layout can reflow all preceding answers.
        // Keep the same turn in view, and persist the pixel fallback for remounts.
        anchor.current =
          scroll.current !== null && scroll.current > 0
            ? readingAnchor(el.getElementsByClassName(s.turn), el.getBoundingClientRect().top)
            : null;
        session.read(id, scroll.current);
      }}
    >
      {!('note' in host) && <Overview view={view} />}
      {current.turns.length ? (
        <div className={s.transcript}>
          <div className={s.conversationTitle}>
            <Button className={s.historyLink} onClick={() => view.show('history')}>
              <span className={s.ellipsis}>继续对话 · {titleOf(current)}</span>
            </Button>
            {summary && !view.state.followUp && !view.state.panel && (
              <span>
                {summary.written
                  ? '已写入 ' + summary.written + ' 篇笔记'
                  : summary.exists
                    ? '已存入本机记忆'
                    : '仅保存在对话历史'}
              </span>
            )}
          </div>
          {current.turns.map((turn) => (
            <Message key={turn.question.requestId} view={view} turn={turn} />
          ))}
        </div>
      ) : (
        <Welcome view={view} />
      )}
    </div>
  );
}

// Keystrokes and reading position changes should not rebuild long answers.
export const Transcript = memo(Timeline, ({ view: a }, { view: b }) => {
  const prev = a.state.current,
    next = b.state.current;
  return (
    a.session === b.session &&
    a.host === b.host &&
    a.compact === b.compact &&
    a.summary === b.summary &&
    a.state.panel === b.state.panel &&
    a.state.preparing === b.state.preparing &&
    a.state.followUp === b.state.followUp &&
    a.state.settings === b.state.settings &&
    a.state.others === b.state.others &&
    prev.scope === next.scope &&
    prev.selection === next.selection &&
    prev.modelOverride === next.modelOverride &&
    prev.turns === next.turns &&
    (prev.turns.at(-1)?.state !== 'interrupted' || prev.draft === next.draft)
  );
});
