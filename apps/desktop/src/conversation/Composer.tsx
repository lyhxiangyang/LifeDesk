import { useLayoutEffect, useRef } from 'react';
import { MemoryReferences } from '../organize/MemoryReferences';
import { outdated, serviceFor } from './context';
import { scopeLabel, submits } from './presentation';
import { running } from './session';
import { Button, Icon, type View } from './ui';
import s from './chat.module.css';

function position(el: HTMLTextAreaElement) {
  return { start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection };
}

export function Composer({ view, centered }: { view: View; centered: boolean }) {
  const {
    host,
    session,
    state: { current, settings, settingsFailed, preparing },
    compact,
    home,
  } = view;
  const id = current.scope.conversationId;
  const area = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const previous = useRef(current.draft);
  const busy = running(current);
  const stale = outdated(current, host);
  const service = serviceFor(settings, current, host);
  const single = 'note' in host;
  const canSend = !!service && !!current.draft.trim() && !stale && !preparing && !busy;
  const mode = home ? 'record' : 'organize';
  const canOrganize = home
    ? !single && !!current.draft.trim()
    : current.turns.some((t) => t.state === 'complete');
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const save = () => session.selection(id, position(el));
    el.addEventListener('select', save);
    el.addEventListener('blur', save);
    return () => {
      el.removeEventListener('select', save);
      el.removeEventListener('blur', save);
    };
  }, [id, session]);
  useLayoutEffect(() => {
    const el = area.current;
    if (!el || !host.active) return;
    if (!composing.current && (document.activeElement !== el || !previous.current)) {
      el.setSelectionRange(current.cursor.start, current.cursor.end, current.cursor.direction);
    }
    previous.current = current.draft;
    el.style.height = 'auto';
    el.style.height = el.scrollHeight + 'px';
  }, [current.draft, host.active, centered]);
  function send() {
    if (!canSend || composing.current || area.current?.value !== current.draft) return;
    void session.send(id, undefined, current.draft);
  }
  return (
    <div className={s.inputStack}>
      {stale ? (
        <div className={s.alert} role="status">
          笔记版本已变化。请核对原文后重新发起本篇对话。
          {single && <Button onClick={host.close}>返回原文</Button>}
        </div>
      ) : settingsFailed ? (
        <div className={s.alert} role="alert">
          无法读取服务设置。
          <Button onClick={() => void session.refreshSettings()}>重试</Button>
        </div>
      ) : (
        !service &&
        settings && (
          <div className={s.info} role="status">
            <span>
              {current.scope.vaultId ? '本库未启用可用的 AI 服务。' : '尚未配置模型接口。'}
              本地笔记与查找可正常使用。
            </span>
            <Button onClick={() => host.openSettings('services')}>前往设置</Button>
          </div>
        )
      )}
      <div className={centered ? s.centerBox : s.compose}>
        {!single && current.references.length > 0 && (
          <div className={s.references} inert={busy}>
            <MemoryReferences
              api={host.api}
              references={current.references}
              onChange={(next) => session.references(id, next)}
            />
          </div>
        )}
        <textarea
          ref={area}
          rows={1}
          className={s.input}
          value={current.draft}
          aria-label={home ? '对话输入' : '继续追问'}
          spellCheck={false}
          placeholder={
            single
              ? '询问这篇笔记…'
              : centered
                ? '输入新想法、粘贴内容，或向知识库提问…'
                : home
                  ? '提问，或记一条新知识…'
                  : '继续追问，或直接记一条新知识…'
          }
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={(event) => {
            composing.current = false;
            session.edit(id, event.currentTarget.value, position(event.currentTarget));
          }}
          onChange={(event) =>
            session.edit(id, event.currentTarget.value, position(event.currentTarget))
          }
          onSelect={(event) => session.selection(id, position(event.currentTarget))}
          onKeyDown={(event) => {
            if (submits(event.nativeEvent, composing.current)) {
              event.preventDefault();
              send();
            }
          }}
        />
        <div className={s.tools}>
          {single ? (
            <span className={s.locked}>仅限本篇</span>
          ) : (
            <>
              {!compact && (
                <Button
                  className={s.circle}
                  title="查找本机笔记"
                  aria-label="查找本机笔记"
                  onClick={host.globalSearch}
                >
                  <Icon name="search" />
                </Button>
              )}
              <Button
                className={s.scope}
                disabled={busy}
                onClick={() => view.show('scope')}
                title="选择本机检索范围"
              >
                <Icon name={compact ? 'search' : 'folder'} />
                {!compact && <span>范围</span>}
                <span className={s.ellipsis}>{scopeLabel(view)}</span>
                {!compact && <Icon name="down" />}
              </Button>
            </>
          )}
          {compact && !single && service && (
            <Button
              className={s.model}
              title={service.name + ' · ' + service.model}
              onClick={() => host.openSettings('services')}
            >
              <span className={s.ellipsis}>{service.name}</span>
            </Button>
          )}
          {!home && !compact && <small className={s.sendHint}>发送仅存对话</small>}
          {canOrganize && !busy && (
            <Button
              disabled={stale || preparing || !settings?.services.length || (!home && !service)}
              className={s.organize}
              title={home ? '直接整理这条输入' : '仅整理已发送的对话，保留当前草稿'}
              onClick={() => {
                if (!composing.current) void session.openPanel(id, mode);
              }}
            >
              {!compact && <Icon name="organize" />}整理
            </Button>
          )}
          {busy ? (
            <Button
              aria-label="停止生成"
              className={s.send}
              onClick={() => {
                if (id === session.id) session.cancel();
              }}
            >
              <span className={s.stop} />
            </Button>
          ) : (
            <Button
              aria-label="发送"
              className={s.send}
              title="发送，Shift + Enter 换行"
              disabled={!canSend}
              onClick={send}
            >
              <Icon name={centered ? 'send' : 'arrow'} />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
