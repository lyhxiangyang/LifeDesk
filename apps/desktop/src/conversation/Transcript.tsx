import { memo, useLayoutEffect, useRef } from 'react';
import { appendOptions, currentNote, serviceFor } from './context';
import { Overview, Welcome } from './Navigation';
import { running } from './session';
import { fileName, titleOf, type Source, type Turn } from './types';
import { Button, Icon, type View } from './ui';
import s from './chat.module.css';

const problems: Record<string, string> = {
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
  const service = serviceFor(settings, current, host);
  const retry =
    !turn.appendTo &&
    current.turns.at(-1) === turn &&
    service &&
    turn.recipientId === service.recipientId &&
    turn.serviceId === service.id &&
    current.draft === turn.question.text;
  const settingsIssue = [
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
        <Button onClick={() => void session.send(id, undefined, turn.question.text)}>重试</Button>
      )}
    </div>
  );
}

// Only local metadata can become interactive. Model-supplied markers, URLs,
// HTML and Markdown never become links, citations or resource requests.
function answerText(text: string) {
  return text.replace(/[\[【]\s*\d+(?:\s*[,，、-]\s*\d+)*\s*[\]】]/g, '');
}

function Sources({ view, items, used }: { view: View; items: Source[]; used: boolean }) {
  if (!items.length) return null;
  const unique = items.filter(
    (n, i) =>
      items.findIndex(
        (other) =>
          other.vaultId === n.vaultId && other.docId === n.docId && other.section === n.section,
      ) === i,
  );
  return (
    <div className={s.sources}>
      <span>{used ? '已提供的笔记' : '仅本机命中'}</span>
      {unique.map((source, index) => {
        const note = currentNote(view.host, source);
        const changed = note && note.version !== source.revision;
        const vault = view.host.vaults.find((v) => v.id === source.vaultId);
        return (
          <Button
            key={index}
            className={used ? s.used : s.local}
            disabled={!note || !vault}
            title={[vault?.name, source.path, source.section].filter(Boolean).join(' / ')}
            onClick={() => {
              if (note) view.host.openNote(note);
            }}
          >
            <Icon name={used ? 'source' : 'local'} />
            <span className={s.ellipsis}>
              《{fileName(source.path)}》{source.section && ' · ' + source.section}
              {!note ? '（已移除）' : changed ? '（已更新）' : ''}
            </span>
          </Button>
        );
      })}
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
  async function copy() {
    try {
      await navigator.clipboard.writeText(answerText(turn.answer.text));
      session.notify(id, '已复制回答。');
    } catch {
      session.notify(id, '无法访问剪贴板，请选中文字后复制。');
    }
  }
  return (
    <article className={s.turn}>
      {turn.appendTo ? (
        <div className={s.appendTitle}>
          {turn.serviceName} 追加回答 · {turn.question.text}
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
            {turn.serviceName} · 正在回答…
          </div>
        ) : (
          turn.answer.text && (
            <div className={s.muted}>
              {turn.serviceName} ·{' '}
              {complete ? (!turn.used.length || advice ? 'AI 建议' : 'AI 回答') : '已中断'}
            </div>
          )
        )}
        {turn.answer.text && <div className={s.answer}>{answerText(turn.answer.text)}</div>}
        {turn.state === 'interrupted' && <Failure turn={turn} view={view} />}
        {complete && (
          <>
            {turn.partial && <div className={s.muted}>本次仅提供了部分笔记内容。</div>}
            {turn.omitted && (
              <div className={s.muted}>部分历史或来源未发送。请检查服务、版本和资料权限。</div>
            )}
            <div className={s.sourceLine}>
              <div className={s.sourceList}>
                <Sources view={view} items={turn.used} used />
                <Sources view={view} items={turn.local} used={false} />
              </div>
              <Button aria-label="复制回答" className={s.copy} onClick={() => void copy()}>
                <Icon name="copy" />
              </Button>
            </div>
            {choices.length > 0 && (
              <div className={s.choices}>
                {choices.map((service) => (
                  <Button
                    className={s.secondary}
                    key={service.id}
                    disabled={running(current)}
                    onClick={() => view.show({ append: { turn, service } })}
                  >
                    请 {service.name} 追加回答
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
  const last = current.turns.at(-1);
  const request = last?.question.requestId;
  const previous = useRef(request);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!host.active || !el) return;
    if (request !== previous.current) {
      scroll.current = null;
      previous.current = request;
    }
    el.scrollTop = scroll.current ?? el.scrollHeight;
  }, [host.active, request, last, view.compact]);
  return (
    <div
      className={s.messages}
      ref={scroller}
      role="region"
      aria-label="会话内容"
      tabIndex={0}
      onScroll={(event) => {
        const el = event.currentTarget;
        if (!host.active || !el.clientHeight || !last) return;
        scroll.current =
          el.scrollHeight - el.clientHeight - el.scrollTop < 12 ? null : el.scrollTop;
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
            {summary && <span>{summary.exists ? '已存入本机记忆' : '当前仅保存在对话历史'}</span>}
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
    a.state.settings === b.state.settings &&
    a.state.others === b.state.others &&
    prev.scope === next.scope &&
    prev.turns === next.turns &&
    (prev.turns.at(-1)?.state !== 'interrupted' || prev.draft === next.draft)
  );
});
