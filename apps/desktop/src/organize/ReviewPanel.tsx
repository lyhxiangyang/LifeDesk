import { useEffect, useMemo, useRef, useState } from 'react';
import { check, codeOf, explain, fileName } from './common';
import type { Generated } from './generate';
import { localRecommendations, type Recommendation } from './recommend';
import { Frame, Pair } from './Frame';
import { type Decision, ready } from './markdown';
import { book, changeItem, isAccepted, receiptNote, replaceConclusion, save } from './memory';
import { FileProblem, loadReview, plan, type Review } from './review';
import { ReviewCard } from './ReviewCard';
import { TargetPicker } from './TargetPicker';
import { writeSelected } from './write';
import type { Conclusion, Memory, OrganizePanelProps, Target } from './types';
import done from './assets/done.svg';
import s from './panel.module.css';

interface Props extends OrganizePanelProps {
  data: Generated;
  onFull: (data: Generated) => void;
  onBack: () => void;
  setBusy: (busy: boolean) => void;
}
const titles: Record<string, string> = {
  conflict: '原文有变化',
  staleNote: '原文有变化',
  draftConflict: '有未保存的编辑',
  busy: '笔记正被占用',
  noSpace: '磁盘空间不足',
  readOnly: '目录当前只读',
  partial: '写入中断',
  review: '写入结果待核对',
  pending: '写入暂缓',
};
interface Choices {
  [fileId: string]: Record<string, Decision>;
}

export function ReviewPanel(props: Props) {
  const { data, api, note, onClose, onNotice, onBack, onFull } = props;
  const [memory, setMemory] = useState(data.memory);
  const [review, setReview] = useState<Review>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState(data.warning);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [choices, setChoices] = useState<Choices>({});
  const [order, setOrder] = useState<number[]>();
  const [previous, setPrevious] = useState<Map<string, string>>(new Map());
  const [failure, setFailure] = useState('');
  const scrollTop = useRef<HTMLDivElement>(null);
  const single = !!note;

  useEffect(() => {
    let live = true;
    void loadReview(api, memory, note)
      .then((r) => {
        if (live) setReview(r);
      })
      .catch((e) => {
        if (live) setError(codeOf(e));
      });
    return () => {
      live = false;
    };
  }, []);
  function clear() {
    setSelected([]);
    setChoices({});
    setOrder(undefined);
  }
  async function run(work: () => Promise<void>) {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    props.setBusy(true);
    setError('');
    try {
      await work();
    } catch (e) {
      setError(codeOf(e));
      setSelected([]);
    } finally {
      saving.current = false;
      setBusy(false);
      props.setBusy(false);
    }
  }
  async function reload(next: Memory, rechecked: boolean) {
    clear();
    setReview(undefined);
    setMemory(next);
    const fresh = await loadReview(api, next, note, rechecked);
    setReview(fresh);
    scrollTop.current?.scrollIntoView?.({ block: 'start' });
  }

  async function update(next: Memory) {
    const stored = await save(api, memory, next);
    onNotice({ conversationId: stored.conversationId, message: '本机记忆已更新，笔记尚未改动。' });
    window.dispatchEvent(new Event('lifedesk:memory-change'));
    setFailure('');
    await reload(stored, false);
  }
  function choose(item: Conclusion, targets: Target[]) {
    void run(() =>
      update(changeItem(memory, { ...item, targets, candidates: undefined, manualTargets: true })),
    );
  }
  async function adopt(item: Conclusion) {
    let placement: Recommendation = { targets: [] };
    if (note)
      placement.targets = [
        { noteId: note.info.id, vaultId: note.info.vaultId, path: note.info.path },
      ];
    else if (memory.vaultIds.length) {
      const hits = await api
        .search(item.text, memory.vaultIds, { limit: 12, perDocument: 2 })
        .catch(() => []);
      placement = await localRecommendations(api)(
        item.text,
        hits.filter((h) => memory.vaultIds.includes(h.vaultId)),
      );
    }
    await update(changeItem(memory, { ...item, enabled: true, kind: 'adopted', ...placement }));
  }
  const plans = useMemo(
    () => review?.files.map((file) => plan(file, choices[file.id] ?? {}, data.full, order)) ?? [],
    [review, choices, data.full, order],
  );
  const rows = review?.rows ?? [];
  const finished = rows.filter((r) => r.status === 'completed');
  const fileError = plans.find((f) => f.issue)?.issue;
  const problem = failure || fileError;
  const conflicts = plans.filter((f) => f.edits.some((e) => e.conflict && !ready(e))).length;
  const heading = problem
    ? (titles[problem] ?? '写入暂缓')
    : data.full
      ? '全文重整预览'
      : '整理核对';
  const subtitle =
    problem === 'partial'
      ? '已写入的内容会保留。先检查剩余笔记，再继续。'
      : problem
        ? '本次暂缓写入。核对变化后，请再次确认。'
        : conflicts
          ? '有 ' + conflicts + ' 篇需要核对原文。确认后只写入勾选的笔记。'
          : single
            ? '仅修改本篇。确认后才会写回。'
            : '已存入本机记忆。确认后才会更新所选笔记。';
  const confirmed =
    selected.length > 0 && selected.every((id) => plans.some((f) => f.id === id && !!f.content));
  async function recheck() {
    const current = await book(api, memory.conversationId);
    check(current?.enabled && current.revision === memory.revision, 'memoryChanged');
    setFailure('');
    await reload(current, true);
    setNotice('已重新读取目标。请核实预览，重新勾选后再确认。');
  }
  async function write() {
    check(confirmed);
    const old = new Map<string, string>();
    for (const f of plans) if (f.note) old.set(f.target.noteId!, f.note.content);
    setPrevious(old);
    let result;
    try {
      result = await writeSelected(api, memory, plans, selected, note);
    } catch (e) {
      const code = codeOf(e);
      setFailure(code);
      setSelected([]);
      if (e instanceof FileProblem && review) {
        setReview({
          ...review,
          files: review.files.map((f) => (f.id === e.fileId ? { ...f, issue: code } : f)),
        });
      }
      if (code === 'conflict' || code === 'staleNote') {
        const next = await loadReview(api, memory, note);
        for (const f of next.files) {
          if (f.note && old.get(f.note.info.id) !== f.note.content) f.issue = 'conflict';
        }
        setReview(next);
        clear();
      }
      throw e;
    }
    const complete = result.rows.flatMap((row) => receiptNote(row) ?? []);
    const all = complete.length === selected.length;
    const rest = result.rows.filter((row) => row.status !== 'completed');
    const message = complete.length
      ? '已写入 ' +
        complete.map((n) => fileName(n.path)).join('、') +
        (all ? '。' : '。其余笔记请继续核对。')
      : rest.some((row) => row.status === 'review')
        ? '写入结果待核对。'
        : '本次暂缓写入，请重新核对。';
    setMemory(result.memory);
    setReview(undefined);
    clear();
    for (const info of complete) props.updated(info);
    onNotice({ conversationId: memory.conversationId, message, updated: complete });
    if (complete.length) {
      try {
        for (const id of new Set(complete.map((n) => n.vaultId))) await props.refresh(id);
      } catch {
        onNotice({
          conversationId: memory.conversationId,
          message: message + '目录刷新失败，请手动刷新，勿重复写入。',
        });
      }
    }
    if (all) {
      props.setBusy(false);
      onClose();
      return;
    }
    setFailure(
      complete.length
        ? 'partial'
        : result.error ||
            rest.find((r) => r.result?.error)?.result?.error?.code ||
            rest[0]?.status ||
            'review',
    );
    setNotice(message);
    await reload(result.memory, false);
  }

  return (
    <Frame
      title={heading}
      subtitle={subtitle}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button disabled={busy} onClick={onBack}>
            {props.action.mode === 'library'
              ? '返回记忆'
              : problem === 'partial'
                ? '返回对话'
                : '暂不写入'}
          </button>
          {selected.length > 0 && !failure && (
            <button disabled={busy} className={s.link} onClick={() => setSelected([])}>
              清选
            </button>
          )}
          {(problem && !selected.length) || (!review && error) ? (
            <button disabled={busy} className={s.primary} onClick={() => void run(recheck)}>
              {problem === 'conflict' ? '刷新预览' : '重新检查'}
            </button>
          ) : (
            <button
              disabled={busy || !confirmed}
              className={s.primary}
              onClick={() => void run(write)}
            >
              {'确认写入 ' + selected.length + ' 篇'}
            </button>
          )}
        </>
      }
    >
      <div ref={scrollTop} />
      {error && (
        <p role="alert" className={s.banner}>
          {explain(error)}
        </p>
      )}
      {notice && (
        <p role="status" className={s.banner}>
          {notice}
        </p>
      )}
      {!review && !error && <p className={s.empty}>正在核对笔记…</p>}
      {review && (
        <fieldset className={s.group} disabled={busy}>
          {single && !data.full && (
            <div className={s.card}>
              <div className={s.row}>
                <p className={s.meta}>默认局部补充</p>
                <button onClick={() => onFull({ ...data, memory })}>重整全文</button>
              </div>
            </div>
          )}
          {finished.map((row) => {
            const info = receiptNote(row)!;
            return (
              <div className={s.card} key={row.entry.id}>
                <div className={s.row}>
                  <img src={done} alt="" />
                  <h3 className={s.fill}>{fileName(info.path)}</h3>
                  <span className={s.tag}>已写入</span>
                </div>
                <button className={s.location} onClick={() => props.openNote(info)}>
                  {props.vaults.find((v) => v.id === info.vaultId)?.name} / {info.path}
                </button>
                {row.entry.owners.map((o) => {
                  const item = memory.items.find((i) => i.id === o.itemId);
                  return (
                    <div key={o.itemId}>
                      <p className={s.meta}>
                        {item?.version === o.version
                          ? item.text
                          : '此前结论 · 第 ' + o.version + ' 版'}
                      </p>
                      {!single && !problem && item?.version === o.version && (
                        <details>
                          <summary>再写入一篇笔记</summary>
                          <TargetPicker
                            {...props}
                            item={item}
                            onChoose={(next) => choose(item, next)}
                          />
                        </details>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
          {plans.map((file) => (
            <ReviewCard
              key={file.id}
              {...props}
              file={file}
              single={single}
              full={data.full}
              previous={previous.get(file.target.noteId ?? '')}
              checked={selected.includes(file.id)}
              blocked={!!failure}
              onToggle={() =>
                setSelected((ids) =>
                  ids.includes(file.id) ? ids.filter((id) => id !== file.id) : [...ids, file.id],
                )
              }
              onDecide={(id, d) => {
                setChoices((old) => ({ ...old, [file.id]: { ...old[file.id], [id]: d } }));
                setSelected((ids) => ids.filter((id) => id !== file.id));
                setOrder(undefined);
              }}
              onOrder={(next) => {
                setOrder(next);
                setSelected([]);
              }}
              onChoose={choose}
            />
          ))}
          {memory.items
            .filter((i) => isAccepted(i) && !i.targets.length)
            .map((item) => (
              <div key={item.id} className={s.card}>
                <h3>选择写入目标</h3>
                <div className={s.addition}>{item.text}</div>
                {!single &&
                  item.candidates?.map((target) => (
                    <button
                      key={JSON.stringify([target.vaultId, target.noteId])}
                      className={s.location}
                      onClick={() => choose(item, [target])}
                    >
                      选择 {props.vaults.find((v) => v.id === target.vaultId)?.name} / {target.path}
                      {target.section && ' · ' + target.section}
                    </button>
                  ))}
                {!single && (
                  <TargetPicker {...props} item={item} onChoose={(next) => choose(item, next)} />
                )}
              </div>
            ))}
          {memory.items
            .filter((i) => i.kind === 'suggestion')
            .map((item) => (
              <div className={s.card} key={item.id}>
                <Pair label="AI 建议 · 待采纳" tone="caution">
                  {item.text}
                </Pair>
                <div className={s.actions}>
                  <button onClick={() => void run(() => adopt(item))}>采纳这条建议</button>
                </div>
              </div>
            ))}
          {new Set(memory.items.filter(isAccepted).map((item) => item.requestId)).size > 1 && (
            <details className={s.manage}>
              <summary>更新已有结论</summary>
              <p className={s.meta}>选择明确更正的内容。旧版写入记录会保留。</p>
              {memory.items.filter(isAccepted).map((old) => (
                <details key={old.id}>
                  <summary>{old.text}</summary>
                  {memory.items
                    .filter(
                      (i) =>
                        i.requestId !== old.requestId &&
                        isAccepted(i) &&
                        !rows.some((r) => r.entry.owners.some((o) => o.itemId === i.id)),
                    )
                    .map((next) => (
                      <div key={next.id} className={s.stack}>
                        <Pair label="更正为" tone="positive">
                          {next.text}
                        </Pair>
                        <button
                          onClick={() =>
                            void run(() =>
                              update({
                                ...memory,
                                items: memory.items
                                  .filter((i) => i.id !== next.id)
                                  .map((i) =>
                                    i.id === old.id ? replaceConclusion(old, next, rows) : i,
                                  ),
                              }),
                            )
                          }
                        >
                          确认更新这条记忆
                        </button>
                      </div>
                    ))}
                </details>
              ))}
            </details>
          )}
        </fieldset>
      )}
    </Frame>
  );
}
