import { Suspense, use, useState, type ComponentType } from 'react';
import s from './App.module.css';

// Defer only the local module. Keep each mounted instance and its ref stable
// when its route goes into the background. A failed import can be retried
// without reloading the window or discarding another view's edits.
export function deferred<P extends object>(
  name: string,
  load: () => Promise<ComponentType<P>>,
  back?: (props: P) => void,
) {
  type Module = Promise<ComponentType<P> | null>;
  let pending: Module | undefined;
  function request() {
    return (pending ??= load().catch(() => {
      pending = undefined;
      return null;
    }));
  }
  function View({ source, props, retry }: { source: Module; props: P; retry(): void }) {
    const Component = use(source);
    if (Component) return <Component {...props} />;
    return (
      <div className={s.loading} role="alert">
        <p>无法加载{name}，请重试或检查应用安装是否完整。</p>
        <button type="button" onClick={retry}>
          重试
        </button>
        {back && (
          <button type="button" onClick={() => back(props)}>
            返回
          </button>
        )}
      </div>
    );
  }
  return function Deferred(props: P) {
    const [source, setSource] = useState(request);
    return (
      <Suspense
        fallback={
          <div className={s.loading} role="status">
            正在加载{name}…
          </div>
        }
      >
        <View source={source} props={props} retry={() => setSource(request())} />
      </Suspense>
    );
  };
}
