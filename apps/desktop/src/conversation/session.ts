import { matchingService, type ServiceIdentity, type Settings } from '../assistant';
import { matchesBase, modelState, overrideFor } from '../assistant/choice';
import { assistantIssue, detectedCodex, invalidateAssistant } from '../assistant/discovery';
import { effortsFor } from '../assistant/efforts';
import { codexEndpoint } from '../assistant/endpoints';
import { serviceLabel } from '../assistant/labels';
import type { NoteInfo } from '../bridge';
import { createPath } from '../workbench/paths';
import type {
  OrganizeAction,
  OrganizeNotice,
  OrganizePanelProps,
  SelectedMemory,
} from '../organize';
import {
  authorizedContext,
  chatModel,
  complete,
  currentNote,
  disabledScope,
  historyFor,
  outdated,
  prepare,
  selectedIds,
  serviceFor,
  type Append,
} from './context';
import { interrupt, journalFor } from './persistence';
import {
  createThread,
  cursorAt,
  fileName,
  hasContent,
  inScope,
  newId,
  titleOf,
  type Cursor,
  type Host,
  type Thread,
  type Turn,
} from './types';

type Panel = Pick<
  OrganizePanelProps,
  'action' | 'scope' | 'title' | 'history' | 'references' | 'note'
>;
type State = {
  current: Thread;
  others: Thread[];
  settings: Settings | null;
  settingsFailed: boolean;
  panel: Panel | null;
  preparing: boolean;
  deleting: boolean;
  loading: boolean;
  loadFailed: boolean;
  invalid: boolean;
  notice: string;
  followUp: 'memory' | NoteInfo | null;
  memoryRevision: number;
};
type Run = {
  requestId: string;
  controller: AbortController;
  sent: boolean;
  conversationId: string;
  vaultIds: string[];
};
const idOf = (t: Thread) => t.scope.conversationId;
export const running = (t: Thread) => t.turns.at(-1)?.state === 'running';

function errorCode(error: unknown) {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'internal';
}

export class ChatSession {
  private state: State;
  private listeners = new Set<() => void>();
  private run?: Run;
  private settingsCheck = 0;
  private loadCheck = 0;
  private panelCheck = 0;
  private nonce?: string;
  private initialScope = true;
  private creating = false;
  readonly journal;

  constructor(private host: Host) {
    const request = 'chatRequest' in host ? host.chatRequest : null;
    this.nonce = request?.nonce;
    this.journal = journalFor(host.api);
    this.state = {
      current: createThread(host, request?.vaultId),
      others: [],
      settings: null,
      settingsFailed: false,
      panel: null,
      preparing: false,
      deleting: false,
      loading: true,
      loadFailed: false,
      invalid: false,
      notice: '',
      followUp: null,
      memoryRevision: 0,
    };
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.state;
  private patch(next: Partial<State>) {
    this.state = { ...this.state, ...('notice' in next && { followUp: null }), ...next };
    this.listeners.forEach((fn) => fn());
  }
  private update(changes: Partial<Thread>, immediate = false, touch = true) {
    const current = { ...this.state.current, ...changes };
    if (touch) current.updatedAt = Date.now();
    this.journal.save(current, immediate);
    this.patch({ current });
  }
  get id() {
    return idOf(this.state.current);
  }
  private editable(id: string) {
    return (
      id === this.id &&
      this.host.active &&
      !this.state.panel &&
      !this.state.preparing &&
      !this.state.deleting
    );
  }

  setHost(host: Host) {
    const wasActive = this.host.active;
    this.host = host;
    if (!host.active) {
      if (wasActive) {
        this.cancel();
        this.closePanel();
        void this.journal.flush();
      }
      return;
    }
    if (!wasActive) void this.refreshSettings();
    if (
      'chatRequest' in host &&
      host.chatRequest &&
      this.nonce !== host.chatRequest.nonce &&
      !this.state.deleting
    ) {
      this.nonce = host.chatRequest.nonce;
      this.start(host.chatRequest.vaultId);
    }
    const t = this.state.current;
    if (
      this.run &&
      (outdated(t, host) || this.run.vaultIds.some((id) => !host.vaults.some((v) => v.id === id)))
    )
      this.cancel('staleNote');
    // The shell can finish enumerating vaults after the home screen mounts.
    if (this.initialScope && !t.scope.vaultId && !hasContent(t) && !this.state.panel) {
      const ids = host.vaults.map((v) => v.id);
      if (ids.length !== t.scope.vaultIds.length || ids.some((id, i) => id !== t.scope.vaultIds[i]))
        this.patch({ current: { ...t, scope: { ...t.scope, vaultIds: ids } } });
    }
  }
  dispose() {
    ++this.loadCheck;
    ++this.settingsCheck;
    ++this.panelCheck;
    this.cancel();
    void this.journal.flush();
  }
  async load() {
    const check = ++this.loadCheck;
    const initial = this.state.current;
    this.patch({ loading: true, loadFailed: false });
    try {
      const { threads, invalid } = await this.journal.list();
      if (check !== this.loadCheck) return;
      const others = threads.filter((t) => inScope(t, this.host) && idOf(t) !== this.id);
      for (const t of this.state.others) {
        const index = others.findIndex((o) => idOf(o) === idOf(t));
        if (index === -1) others.push(t);
        else others[index] = t;
      }
      others.sort((a, b) => b.updatedAt - a.updatedAt);
      const resume =
        'note' in this.host &&
        initial === this.state.current &&
        !this.state.panel &&
        others.find((t) => !outdated(t, this.host));
      this.patch({
        loading: false,
        invalid,
        others: resume ? others.filter((t) => t !== resume) : others,
        current: resume || this.state.current,
      });
    } catch {
      if (check === this.loadCheck) this.patch({ loading: false, loadFailed: true });
    }
  }
  async refreshSettings() {
    const check = ++this.settingsCheck;
    try {
      const settings = await this.host.assistant.settings();
      if (check !== this.settingsCheck) return;
      const changed = this.state.settings && this.state.settings.revision !== settings.revision;
      if (changed && this.run) this.cancel('recipientChanged');
      const current = changed && chatModel(settings, this.state.current, this.host).active;
      this.patch({
        settings,
        settingsFailed: false,
        ...(changed
          ? {
              notice: current
                ? '服务设置已更新。当前接收方为 ' +
                  serviceLabel(current, settings.services, true) +
                  '。请核对检索范围。'
                : '',
            }
          : {}),
      });
    } catch {
      if (check === this.settingsCheck) {
        this.cancel('unconfigured');
        this.patch({ settings: null, settingsFailed: true });
      }
    }
  }
  private async verify(expected: Settings, valid: () => boolean) {
    const latest = await this.host.assistant.settings();
    if (!valid()) throw { code: 'cancelled' };
    if (latest.revision !== expected.revision) {
      ++this.settingsCheck;
      this.patch({ settings: latest, settingsFailed: false });
      throw { code: 'recipientChanged' };
    }
  }

  private activate(target: Thread, drop = false) {
    this.cancel();
    this.closePanel();
    const { current, others } = this.state;
    const remaining = others.filter((t) => idOf(t) !== idOf(target));
    if (!drop && hasContent(current)) remaining.push(current);
    void this.journal.flush();
    this.patch({
      current: target,
      others: remaining.sort((a, b) => b.updatedAt - a.updatedAt),
      notice: '',
    });
  }
  start(vaultId?: string) {
    if (this.state.deleting || !this.host.active) return;
    this.initialScope = true;
    this.activate(createThread(this.host, vaultId));
  }
  select(id: string) {
    const target = this.state.others.find((t) => idOf(t) === id);
    if (!target || this.state.deleting || !this.host.active || !inScope(target, this.host)) return;
    this.initialScope = false;
    this.activate(target);
  }
  changeScope(id: string, ids: string[]) {
    if (!this.editable(id) || this.run || 'note' in this.host) return;
    this.initialScope = false;
    const vaultIds = this.host.vaults.filter((v) => ids.includes(v.id)).map((v) => v.id);
    this.update({ scope: { ...this.state.current.scope, vaultIds } });
  }
  selectService(id: string, choice: ServiceIdentity | null, model?: string) {
    const { current, settings } = this.state;
    if (!this.editable(id) || this.run || !settings || disabledScope(settings, current, this.host))
      return;
    const origin = serviceFor(settings, current, this.host);
    const selected = choice && matchingService(settings, choice);
    const same = !!selected && selected === origin;
    const locked =
      'note' in this.host || current.scope.vaultId !== null || current.scope.docId !== null;
    if (locked && (!same || model === undefined)) return;
    const api = this.host.assistant;
    let modelOverride: Thread['modelOverride'];
    let notice = '';
    if (choice) {
      if (!selected) return this.notify(id, '所选服务已变化或不可用，请重新选择。');
      if (model !== undefined) {
        const agent = detectedCodex(api, settings, selected, true);
        if (selected.endpoint === codexEndpoint && !agent)
          return this.notify(id, '请重新检测 Codex。');
        const previous = current.modelOverride;
        const prior = same && previous && matchesBase(selected, previous) ? previous : undefined;
        // A manual level may follow a model change, never a recipient change.
        if (model !== selected.model || prior?.effort != null || prior?.model === model) {
          let effort = prior?.effort ?? null;
          if (
            effort !== null &&
            !effortsFor(selected.endpoint, model, agent).options.includes(effort)
          ) {
            if (prior?.model === model)
              return this.notify(id, '当前推理强度已不可用，请重新选择。');
            effort = null;
            notice = '原强度不可用，已改为模型默认。';
          }
          modelOverride = overrideFor(selected, model, effort);
        }
      }
      const { issue } = modelState(api, settings, selected, modelOverride);
      if (issue) return this.notify(id, issue);
    }
    // In-place changes must not pin a default route or create a free selection
    // on a vault-bound or single-note thread.
    if (same && model !== undefined) {
      this.update({ modelOverride }, true);
      return this.notify(id, notice);
    }
    const selection = selected ? { id: selected.id, recipientId: selected.recipientId } : undefined;
    this.update({ selection, modelOverride }, true);
    const currentService = chatModel(settings, this.state.current, this.host).active;
    this.notify(
      id,
      (currentService
        ? '当前接收方为 ' + serviceLabel(currentService, settings.services, true) + '。'
        : '') + '仅发送当前服务获准的对话与资料，此前其他服务的回答不会带入。',
    );
  }
  selectEffort(id: string, expected: ServiceIdentity, model: string, effort: string | null) {
    if (!this.editable(id) || this.run) return;
    const { settings, current } = this.state;
    const { service, active, stale } = chatModel(settings, current, this.host);
    if (
      !settings ||
      !service ||
      stale ||
      matchingService(settings, expected) !== service ||
      model !== active?.model
    )
      return;
    const api = this.host.assistant;
    if (service.endpoint === codexEndpoint && !detectedCodex(api, settings, service, true))
      return this.notify(id, '请重新检测 Codex。');
    const modelOverride = overrideFor(service, model, effort);
    const { issue } = modelState(api, settings, service, modelOverride);
    if (issue) return this.notify(id, issue);
    this.update({ modelOverride }, true);
    this.notify(id, '');
  }
  resetModel(id: string) {
    if (!this.editable(id) || this.run || !this.state.current.modelOverride) return;
    this.update({ modelOverride: undefined }, true);
    this.notify(id, '已恢复跟随服务设置。');
  }
  edit(id: string, draft: string, cursor: Cursor) {
    if (!this.editable(id)) return;
    this.initialScope = false;
    this.update({ draft, cursor });
  }
  selection(id: string, cursor: Cursor) {
    const t = this.state.current;
    const old = t.cursor;
    if (
      !this.editable(id) ||
      !t.draft ||
      cursor.end > t.draft.length ||
      (old.start === cursor.start && old.end === cursor.end && old.direction === cursor.direction)
    )
      return;
    this.update({ cursor }, false, false);
  }
  read(id: string, scroll: number | null) {
    if (this.editable(id) && this.state.current.scroll !== scroll)
      this.update({ scroll }, false, false);
  }
  references(id: string, references: SelectedMemory[]) {
    if (!this.editable(id) || this.run || 'note' in this.host) return;
    this.update({ references });
  }
  notify(id: string, notice: string) {
    if (id === this.id) this.patch({ notice });
  }
  async saveLocal(id: string, draft: string, vaultId: string, name: string) {
    if (
      !this.editable(id) ||
      this.creating ||
      this.run ||
      'note' in this.host ||
      !draft.trim() ||
      draft !== this.state.current.draft
    )
      return '输入已变化，请返回核对。';
    if (!this.host.vaults.some((v) => v.id === vaultId)) return '请选择已打开的知识库。';
    const path = createPath('', name, false);
    if (!path) return '请输入有效的笔记名称。';
    const duplicate = '同名笔记已存在，请更换名称。';
    if (this.host.catalogs[vaultId]?.notes.some((n) => n.path === path)) return duplicate;
    this.creating = true;
    try {
      // Only the text in the confirmation is written, never references or chat history.
      const { info, content } = await this.host.api.createNote(vaultId, path, draft);
      if (info.vaultId !== vaultId || info.path !== path || content !== draft)
        return '创建结果待核对，请先查看知识库。';
      this.host.updated(info);
      if (id === this.id && draft === this.state.current.draft) {
        this.update({ draft: '', cursor: cursorAt(0) }, true);
        this.patch({ notice: '已新建《' + fileName(info.path) + '》。', followUp: info });
      }
      return '';
    } catch (error) {
      if (errorCode(error) === 'alreadyExists') return duplicate;
      return '未能确认保存结果。草稿已保留，请检查目录和写入权限。';
    } finally {
      this.creating = false;
    }
  }
  async remove(id: string, withMemory: boolean) {
    const { current, others, loading, deleting, panel } = this.state;
    if (
      loading ||
      deleting ||
      this.state.preparing ||
      panel ||
      this.run ||
      !this.host.active ||
      ![current, ...others].some((t) => idOf(t) === id && hasContent(t))
    )
      return false;
    this.patch({ deleting: true, notice: '' });
    try {
      await this.journal.remove(id, withMemory);
      if (id === this.id) {
        this.initialScope = true;
        this.activate(createThread(this.host), true);
      } else this.patch({ others: others.filter((t) => idOf(t) !== id) });
      this.patch({ memoryRevision: this.state.memoryRevision + 1 });
      return true;
    } catch (error) {
      this.patch({
        notice:
          error instanceof Error && error.message === 'memoryRemoved'
            ? '已删除本机记忆，聊天删除失败。请重试。'
            : '删除未完成，请重试。',
        memoryRevision: this.state.memoryRevision + 1,
      });
      return false;
    } finally {
      this.patch({ deleting: false });
    }
  }

  async openPanel(id: string, mode: OrganizeAction['mode']) {
    if (!this.editable(id) || this.run || ('note' in this.host && mode !== 'organize')) return;
    const { current: t, settings } = this.state;
    const service = serviceFor(settings, t, this.host);
    if (
      mode !== 'library' &&
      (disabledScope(settings, t, this.host) ||
        (!service && (t.selection || t.scope.vaultId)) ||
        (mode === 'organize'
          ? chatModel(settings, t, this.host).issue
          : assistantIssue(this.host.assistant, service)))
    )
      return;
    if (mode === 'record' && (!t.draft.trim() || t.turns.length)) return;
    const check = ++this.panelCheck;
    const valid = () => check === this.panelCheck && this.id === id && this.host.active;
    this.patch({ preparing: true, notice: '' });
    try {
      if (mode !== 'library') {
        if (!settings) throw { code: 'unconfigured' };
        await this.verify(settings, valid);
        if (!valid()) return;
        if (outdated(t, this.host)) throw { code: 'staleNote' };
        if ('note' in this.host) {
          const { info } = this.host.note;
          const disk = await this.host.api.readNote(info.vaultId, info.id);
          if (!valid()) return;
          if (
            disk.info.version !== t.noteVersion ||
            disk.info.id !== info.id ||
            disk.info.vaultId !== info.vaultId ||
            disk.info.path !== info.path ||
            disk.content !== this.host.note.content
          )
            throw { code: 'staleNote' };
        }
      }
      if (!valid()) return;
      const authorized =
        mode === 'organize' && settings ? await authorizedContext(t, this.host, settings) : t;
      if (!valid()) return;
      const history = historyFor(authorized, this.host, settings);
      if (mode === 'organize' && !history.length) {
        this.patch({ notice: '没有可供当前服务整理的已发送对话。请检查服务和资料权限。' });
        return;
      }
      this.patch({
        panel: {
          action: {
            id: newId(),
            mode,
            ...(mode === 'record' && { input: t.draft, confirmService: !!t.selection }),
            ...(mode === 'organize' &&
              service && {
                receiver: { id: service.id, recipientId: service.recipientId },
                ...(t.modelOverride && { modelOverride: t.modelOverride }),
              }),
          },
          scope: {
            conversationId: id,
            vaultId: t.scope.vaultId,
            docId: t.scope.docId,
            vaultIds: selectedIds(t, this.host),
            ...(mode === 'organize' && t.selection && { selectedServiceId: t.selection.id }),
          },
          title: titleOf(t),
          history,
          references: authorized.references,
          note: 'note' in this.host ? this.host.note : undefined,
        },
      });
    } catch (error) {
      if (valid())
        this.patch({
          notice:
            errorCode(error) === 'staleNote'
              ? '笔记已变化，请核对后重新发起本篇对话。'
              : '暂时无法整理，请核对服务设置后重试。',
        });
    } finally {
      if (valid()) this.patch({ preparing: false });
    }
  }
  closePanel(actionId?: string) {
    if (actionId && actionId !== this.state.panel?.action.id) return;
    ++this.panelCheck;
    this.patch({ panel: null, preparing: false });
  }
  reference(actionId: string, memory: SelectedMemory) {
    const { panel, current } = this.state;
    if (
      !this.host.active ||
      'note' in this.host ||
      panel?.action.id !== actionId ||
      panel.scope.conversationId !== this.id
    )
      return;
    const keep = current.references.filter(
      (r) => r.memoryId !== memory.memoryId || r.itemId !== memory.itemId,
    );
    this.update({ references: [...keep, memory] }, true);
  }
  onNotice(actionId: string, notice: OrganizeNotice) {
    const { panel, current, memoryRevision } = this.state;
    if (panel?.action.id !== actionId || panel.scope.conversationId !== this.id) return;
    if (
      notice.conversationId === this.id &&
      panel.action.mode === 'record' &&
      panel.action.input === notice.recordedInput &&
      current.draft === notice.recordedInput
    )
      this.update({ draft: '', cursor: cursorAt(0) }, true);
    this.patch({
      notice: notice.message,
      followUp:
        notice.updated?.length === 1
          ? notice.updated[0]
          : panel.action.mode === 'library'
            ? null
            : 'memory',
      memoryRevision: memoryRevision + 1,
    });
  }

  private valid(run: Run) {
    return (
      this.run === run &&
      this.id === run.conversationId &&
      this.state.current.turns.at(-1)?.question.requestId === run.requestId
    );
  }
  private replaceLast(turn: Turn, immediate = false) {
    this.update({ turns: [...this.state.current.turns.slice(0, -1), turn] }, immediate);
  }
  cancel(code = 'cancelled') {
    const run = this.run;
    if (!run || !this.valid(run)) return;
    this.run = undefined;
    run.controller.abort();
    if (run.sent) void this.host.assistant.cancel(run.requestId).catch(() => {});
    const t = this.state.current;
    this.update(interrupt(t, t.turns[t.turns.length - 1], code), true);
  }
  retry(id: string, turn: Turn) {
    const { current, settings } = this.state;
    const receiver = serviceFor(settings, current, this.host);
    if (
      turn.state !== 'interrupted' ||
      turn.appendTo ||
      current.turns.at(-1) !== turn ||
      receiver?.id !== turn.serviceId ||
      receiver.recipientId !== turn.recipientId
    )
      return;
    return this.send(id, undefined, turn.question.text);
  }
  async send(id: string, append?: Append, expectedDraft?: string) {
    if (!this.editable(id) || this.run) return;
    const { current: t, settings } = this.state;
    if (expectedDraft !== undefined && expectedDraft !== t.draft) return;
    const service = append?.service ?? serviceFor(settings, t, this.host);
    const input = append?.turn.question.text ?? t.draft;
    if (!input.trim() || !settings || !service || outdated(t, this.host)) return;
    const issue = append
      ? assistantIssue(this.host.assistant, service)
      : chatModel(settings, t, this.host).issue;
    if (issue) return this.notify(id, issue);
    if (append && (!t.turns.includes(append.turn) || 'note' in this.host)) return;
    if (new TextEncoder().encode(input).byteLength > 65536) {
      this.notify(id, '这条消息过长，请拆成几条再发送。');
      return;
    }
    const requestId = newId();
    const run: Run = {
      requestId,
      controller: new AbortController(),
      sent: false,
      conversationId: id,
      vaultIds: selectedIds(t, this.host),
    };
    this.run = run;
    let turn: Turn = {
      question: { role: 'user', text: input, requestId },
      answer: { role: 'assistant', text: '', requestId },
      appendTo: append?.turn.question.requestId,
      serviceId: service.id,
      recipientId: service.recipientId,
      serviceName: service.name,
      state: 'running',
      used: [],
      local: [],
      memories: [],
      parents: [],
      partial: false,
      omitted: false,
    };
    this.patch({ notice: '' });
    this.update(
      {
        turns: [...t.turns, turn],
        scroll: null,
        ...(append ? {} : { draft: '', cursor: cursorAt(0) }),
      },
      true,
    );
    try {
      await this.verify(settings, () => this.valid(run));
      if (!this.valid(run)) return;
      const plan = await prepare(this.host, t, settings, turn, run.controller.signal, append);
      if (!this.valid(run)) return;
      await this.verify(settings, () => this.valid(run));
      if (!this.valid(run)) return;
      if (!append && chatModel(settings, t, this.host).issue)
        throw { code: 'invalidModelSettings' };
      if (
        outdated(t, this.host) ||
        plan.candidates.some((n) => {
          const note = currentNote(this.host, n);
          return note?.version !== n.revision || note.path !== n.path;
        })
      )
        throw { code: 'staleNote' };
      run.sent = true;
      const result = await this.host.assistant.send(plan.request, (delta) => {
        if (!this.valid(run) || delta.requestId !== requestId) return;
        turn = { ...turn, answer: { ...turn.answer, text: turn.answer.text + delta.text } };
        this.replaceLast(turn);
      });
      if (!this.valid(run)) return;
      const done = complete(turn, plan, result, this.host);
      this.run = undefined;
      this.replaceLast(done, true);
    } catch (error) {
      if (!this.valid(run)) return;
      this.run = undefined;
      const code = errorCode(error);
      if (run.sent && service.endpoint === codexEndpoint)
        invalidateAssistant(
          this.host.assistant,
          code === 'invalidModelSettings' ? undefined : code,
        );
      if (run.sent && !append && code === 'invalidModelSettings') {
        const { model, effort } = t.modelOverride ?? service;
        turn = { ...turn, rejectedModel: { model, effort: effort ?? null } };
      }
      this.update(interrupt(this.state.current, turn, code), true);
    }
  }
}
