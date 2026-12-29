import { renderToReadableStream } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { deferred } from './deferred';

test('loads a view once on demand and keeps the props of each instance separate', async () => {
  const load = vi.fn(async () => ({ title }: { title: string }) => <p>{title}</p>);
  const View = deferred('笔记', load);
  expect(load).not.toHaveBeenCalled();
  const stream = await renderToReadableStream(
    <>
      <View title="甲" />
      <View title="乙" />
    </>,
  );
  await stream.allReady;
  const html = await new Response(stream).text();
  expect(load).toHaveBeenCalledOnce();
  expect(html).toContain('<p>甲</p>');
  expect(html).toContain('<p>乙</p>');
});

test('a failed local import offers retry and return, without leaking paths or poisoning the next load', async () => {
  const load = vi.fn(async () => () => <p>已打开</p>).mockRejectedValueOnce(new Error('private'));
  const View = deferred('日程', load, vi.fn());
  async function render() {
    const stream = await renderToReadableStream(<View />);
    await stream.allReady;
    return new Response(stream).text();
  }
  const failed = await render();
  expect(failed).toContain('role="alert"');
  expect(failed).toContain('重试');
  expect(failed).toContain('返回');
  expect(failed).not.toContain('private');
  expect(await render()).toContain('已打开');
  expect(load).toHaveBeenCalledTimes(2);
});
