import { useCallback, useState } from 'react';
import type { AssistantApi, Settings, Usage } from '../assistant';
import { modelLabel } from '../assistant/labels';
import { codexEndpoint } from '../assistant/endpoints';
import { serviceMessage } from './ModelSettings';
import { cost, receiver, totals } from './model';
import { useResource, type useIndex } from './resources';
import s from '../App.module.css';

const purposes: Record<Usage['purpose'], string> = {
  answer: '回答',
  append: '追加回答',
  record: '记录',
  organize: '整理',
  test: '连接测试',
};

function amount(value: number) {
  return value.toLocaleString('zh-CN', { maximumSignificantDigits: 10 });
}

export function UsagePanel({
  assistant,
  settings,
  index,
}: {
  assistant: AssistantApi;
  settings?: Settings;
  index: ReturnType<typeof useIndex>;
}) {
  const records = useResource(useCallback(() => assistant.usage(), [assistant]));
  const [count, setCount] = useState(30);
  const { currencies, unknown } = totals(records.value ?? []);
  const { status, rebuilding, failed } = index;
  return (
    <>
      <section className={s.group}>
        <h3>本地索引</h3>
        <div className={s.row}>
          <p role="status" className={s.flex}>
            {rebuilding
              ? '正在重建…'
              : failed
                ? '无法读取或更新索引。'
                : !status
                  ? '正在检查…'
                  : status.error
                    ? '索引异常，请重建。'
                    : (status.pending ? '正在更新' : '正常') + ' · 已索引 ' + status.count + ' 篇'}
          </p>
          <button onClick={index.reload} disabled={rebuilding}>
            刷新状态
          </button>
          <button
            onClick={() => void index.rebuild()}
            disabled={rebuilding || (!!status?.pending && !failed)}
          >
            重建索引
          </button>
        </div>
        {index.rebuildError && (
          <p role="alert">未能完成重建。请检查目录和磁盘空间，待文件保存完成后再重试。</p>
        )}
        <p>重建只更新本地检索数据，笔记、聊天、记忆和日程都会保留。</p>
      </section>
      <section className={s.group}>
        <div className={s.heading}>
          <h3>用量与费用估算</h3>
          <button onClick={records.reload}>刷新用量</button>
        </div>
        <p>
          按请求时的单价和返回用量分币种合计。缺少用量、价格或请求中断时费用未知，实际账单以服务方为准。
        </p>
        {records.failed ? (
          <p role="alert">用量记录暂不可用，请重试。</p>
        ) : !records.value ? (
          <p>读取中…</p>
        ) : !records.value.length ? (
          <p>暂无请求记录</p>
        ) : (
          <>
            <div className={s.summary}>
              {[...currencies].map(([currency, total]) => (
                <strong key={currency}>
                  {currency} {amount(total)}
                </strong>
              ))}
              <span>未知 {unknown} 次</span>
            </div>
            {records.value.slice(0, count).map((row) => {
              const price = cost(row);
              const service = settings?.services.find(
                (item) => item.id === row.serviceId && item.recipientId === row.recipientId,
              );
              return (
                <details key={row.requestId} className={s.details}>
                  <summary>
                    {new Date(row.startedAt).toLocaleString('zh-CN')} · {purposes[row.purpose]} ·{' '}
                    {service ? modelLabel({ ...service, model: row.model }) : row.model} ·{' '}
                    {price ? price.currency + ' ' + amount(price.amount) : '费用未知'}
                  </summary>
                  <p>
                    {service
                      ? receiver({ ...service, model: row.model })
                      : '接收方 ' + row.recipientId}
                  </p>
                  <p>
                    {serviceMessage(row.status, service?.endpoint === codexEndpoint)} ·{' '}
                    {row.durationMs} ms · 输入 {row.inputTokens ?? '未知'} / 输出{' '}
                    {row.outputTokens ?? '未知'} token
                  </p>
                  <p>
                    {row.price
                      ? '计价版本 ' +
                        row.price.version +
                        ' · ' +
                        row.price.currency +
                        ' ' +
                        row.price.inputPerMillion +
                        ' / ' +
                        row.price.outputPerMillion +
                        '（输入 / 输出，每百万 token）'
                      : '计价未知'}
                  </p>
                  <small>请求编号 {row.requestId}</small>
                </details>
              );
            })}
            {records.value.length > count && (
              <button onClick={() => setCount((c) => c + 30)}>显示更多</button>
            )}
          </>
        )}
      </section>
    </>
  );
}
