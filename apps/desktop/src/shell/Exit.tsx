import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { flushConversations } from '../conversation';
import { flushSchedule } from '../schedule/store';
import type { WorkbenchHandle } from '../workbench';
import type { Library } from './library';
import { closeSafely, type CloseIssue, type Operations } from './operations';
import { Dialog } from './ui';
import s from '../App.module.css';

type Phase = 'confirm' | 'saving' | 'schedule' | CloseIssue;
const messages: Record<Phase, string> = {
  confirm: '还有未保存的笔记。要保留本机草稿并退出吗？重新打开笔记时可以继续核对。',
  saving: '正在保存本机内容，请稍候…',
  notes: '仍有未完成的编辑或草稿未能保存。请回到工作区检查后再退出。',
  schedule: '日程未能保存。请返回日程处理未提交的编辑或检查存储空间，再重试。',
  state: '聊天、日程或最近记录未能保存。请先处理未提交的日程或检查存储空间，再重试。',
  pending: '仍有请求或写入正在进行。请等待完成或先停止请求，再退出。',
  timeout: '保存尚未结束，窗口已保留。请检查保存状态后重试。',
  window: '未能关闭窗口，编辑已恢复。请重试。',
};

export function useExit({
  closing,
  workbench,
  operations,
  library,
  destroy,
  showNotes,
  showSchedule,
}: {
  closing: RefObject<(() => void) | null>;
  workbench: RefObject<WorkbenchHandle | null>;
  operations: Operations;
  library: Library;
  destroy: () => Promise<void>;
  showNotes: () => void;
  showSchedule: () => void;
}) {
  const [phase, setPhase] = useState<Phase | null>(null);
  const locked = useRef(false);
  const saving = useRef(false);
  const revision = useRef(0);
  const finish = async () => {
    if (saving.current) return;
    if (operations.hasBackground()) {
      setPhase('pending');
      return;
    }
    const request = ++revision.current;
    saving.current = true;
    setPhase('saving');
    let scheduleSaved = true;
    const result = await closeSafely(
      workbench.current,
      [
        () => flushConversations(operations.api),
        async () => {
          scheduleSaved = await flushSchedule(operations.api);
          return scheduleSaved;
        },
        library.flush,
      ],
      operations.busy,
      destroy,
      () => request === revision.current,
    );
    if (result) {
      saving.current = false;
      setPhase(result === 'state' && !scheduleSaved ? 'schedule' : result);
    }
  };
  useLayoutEffect(() => {
    closing.current = () => {
      if (locked.current) return;
      locked.current = true;
      if (operations.hasBackground()) setPhase('pending');
      else if (workbench.current?.hasUnsaved()) setPhase('confirm');
      else void finish();
    };
    return () => {
      closing.current = null;
    };
  });
  function cancel() {
    if (saving.current) return;
    if (phase === 'notes') showNotes();
    if (phase === 'schedule') showSchedule();
    locked.current = false;
    setPhase(null);
  }
  return phase ? (
    <Dialog label="退出知行空间" dismiss={cancel}>
      <h2>退出知行空间</h2>
      <p role={phase === 'saving' ? 'status' : 'alert'}>{messages[phase]}</p>
      {phase !== 'saving' && (
        <div className={s.actions}>
          <button data-initial="" onClick={cancel}>
            {phase === 'notes' ? '返回工作区' : '继续使用'}
          </button>
          {phase === 'confirm' && (
            <button className={s.primary} onClick={() => void finish()}>
              保留草稿并退出
            </button>
          )}
        </div>
      )}
    </Dialog>
  ) : null;
}
