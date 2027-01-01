import { useId, useLayoutEffect, useRef } from 'react';
import type { Service } from '../assistant';
import { assistantIssue, useDiscovery } from '../assistant/discovery';
import { codexEndpoint } from '../assistant/endpoints';
import { serviceLabel } from '../assistant/labels';
import { MemoryReferences } from '../organize/MemoryReferences';
import { chatModel, disabledScope, mayUse, outdated, selectedIds } from './context';
import { ModelPicker } from './ModelPicker';
import { scopeLabel, submits } from './presentation';
import { running } from './session';
import { Button, Icon, type View } from './ui';
import s from './chat.module.css';

function position(el: HTMLTextAreaElement) {
  return { start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection };
}
function resizeInput(el: HTMLTextAreaElement) {
  el.style.height = 'auto';
  el.style.height = el.scrollHeight + 'px';
}

export function Composer({
  view,
  centered,
  visibleService,
}: {
  view: View;
  centered: boolean;
  visibleService?: Service | null;
}) {
  const {
    host,
    session,
    state: { current, settings, settingsFailed, preparing },
    compact,
    home,
  } = view;
  const id = current.scope.conversationId;
  const explanation = useId();
  const area = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const previous = useRef(current.draft);
  const busy = running(current);
  const stale = outdated(current, host);
  const detect = useDiscovery(host.assistant, settings);
  const model = chatModel(settings, current, host);
  const { service, active, issue } = model;
  const services = settings?.services ?? [];
  const destination = active && serviceLabel(active, services);
  const details = active && serviceLabel(active, services, true);
  const namesake = service && destination !== service.name;
  const single = 'note' in host;
  const disabled = disabledScope(settings, current, host);
  const missing = !service && !!current.selection;
  const canChoose = !service && !!services.length && !disabled && !current.scope.vaultId && !single;
  const unavailable = (!service || !!issue) && !!settings;
  const checking = service?.endpoint === codexEndpoint && detect.status === 'checking';
  const describedBy = unavailable && !stale && !checking ? explanation : undefined;
  const local = !single && ((unavailable && !checking) || settingsFailed) && !!host.vaults.length;
  const canRecord =
    home &&
    !!services.length &&
    !disabled &&
    !missing &&
    !assistantIssue(host.assistant, service) &&
    (!current.scope.vaultId || !!service);
  const reason = disabled
    ? '本库已停用 AI，可在本地继续写作与查找。'
    : issue ||
      (missing
        ? '所选服务已移除或接收方已变化。请重新选择模型，草稿已保留。'
        : current.scope.vaultId
          ? '本库未启用模型，暂不能发送或整理。输入保留为本机草稿。'
          : services.length
            ? '请在下方选择本次模型，输入已保留。未选择前暂不能发送。整理时可选择服务。'
            : '尚未配置模型，暂不能发送或整理。本机写作与查找照常可用，输入保留为本机草稿。');
  const canSend = !!service && !issue && !!current.draft.trim() && !stale && !preparing && !busy;
  const mode = home ? 'record' : 'organize';
  const canOrganize = home
    ? !single && !!current.draft.trim()
    : current.turns.some((t) => t.state === 'complete');
  const choices = <ModelPicker view={view} model={model} />;
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const save = () => session.selection(id, position(el));
    el.addEventListener('select', save);
    el.addEventListener('blur', save);
    let width = el.clientWidth;
    let frame = 0;
    const watcher = new ResizeObserver(() => {
      if (!el.clientWidth || width === el.clientWidth) return;
      width = el.clientWidth;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => resizeInput(el));
    });
    watcher.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      watcher.disconnect();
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
    resizeInput(el);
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
        unavailable &&
        !checking && (
          <div
            className={model.invalidLevel ? s.alert : s.info}
            role={model.invalidLevel ? 'alert' : 'status'}
          >
            <span id={explanation}>{reason}</span>
            {issue && service?.endpoint === codexEndpoint && !model.stale && (
              <Button onClick={() => void detect.check()}>重新检测</Button>
            )}
            {model.stale && (
              <Button onClick={() => session.resetModel(id)}>恢复跟随服务设置</Button>
            )}
            {!canChoose && (
              <Button
                onClick={() =>
                  host.openSettings(
                    disabled || (current.scope.vaultId && !service) ? 'scope' : 'services',
                  )
                }
              >
                前往设置
              </Button>
            )}
          </div>
        )
      )}
      <div className={centered ? s.centerBox : s.compose}>
        {namesake && (single || compact || visibleService !== service) && (
          <Button
            className={s.destination}
            title={details ?? undefined}
            onClick={() => host.openSettings('services')}
          >
            对话服务 · {destination}
          </Button>
        )}
        {!single && current.references.length > 0 && (
          <div className={s.references} inert={busy}>
            <MemoryReferences
              api={host.api}
              assistant={host.assistant}
              recipientId={service?.recipientId ?? null}
              vaultIds={
                settings && service
                  ? selectedIds(current, host).filter((v) => mayUse(settings, service, v))
                  : []
              }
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
          aria-describedby={describedBy}
          spellCheck={false}
          placeholder={
            local && home
              ? '写下想记录的内容…'
              : unavailable && home
                ? '先写一份草稿…'
                : single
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
        <div className={s.tools} data-stacked={view.stacked}>
          {view.stacked && <div className={s.pickers}>{choices}</div>}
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
          {!view.stacked && choices}
          {!home && !compact && service && <small className={s.sendHint}>发送仅存对话</small>}
          {local && !busy && (
            <Button
              className={s.organize}
              disabled={!current.draft.trim() || preparing}
              title="把当前输入存为本地笔记"
              onClick={() => {
                if (!composing.current) view.show('local');
              }}
            >
              {!compact && <Icon name="file" />}存为笔记
            </Button>
          )}
          {canOrganize && !busy && (!local || canRecord) && (
            <Button
              disabled={stale || preparing || (home ? !canRecord : unavailable || !service)}
              aria-describedby={canRecord ? undefined : describedBy}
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
              aria-describedby={describedBy}
              className={s.send}
              title={
                details ? '发送给 ' + details + '，Shift + Enter 换行' : '发送，Shift + Enter 换行'
              }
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
