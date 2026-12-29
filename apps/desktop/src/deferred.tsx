import { Suspense, use, useEffect, useState, type ComponentType } from 'react';
import s from './App.module.css';

function Failure({ name, retry, back }: { name: string; retry(): void; back?: () => void }) {
  return (
    <div className={s.loading} role="alert">
      <p>无法加载{name}，请重试或检查应用安装是否完整。</p>
      <button type="button" onClick={retry}>
        重试
      </button>
      {back && (
        <button type="button" onClick={back}>
          返回
        </button>
      )}
    </div>
  );
}

// Routes keep the outgoing surface painted until the requested local chunk
// resolves. A cancelled visit must never mount a view or start its data effects.
export function deferredRoute<P extends object>(
  name: string,
  load: () => Promise<ComponentType<P>>,
) {
  return function useRoute(requested: boolean) {
    const [View, setView] = useState<ComponentType<P> | null>();
    useEffect(() => {
      if (!requested && View === null) setView(undefined);
      if (!requested || View !== undefined) return;
      let cancelled = false;
      void load().then(
        (component) => {
          if (!cancelled) setView(() => component);
        },
        () => {
          if (!cancelled) setView(null);
        },
      );
      return () => {
        cancelled = true;
      };
    }, [requested, View]);

    function feedback(back: () => void) {
      const retry = () => setView(undefined);
      return View === null ? (
        <Failure name={name} retry={retry} back={back} />
      ) : (
        <div className={s.loading} role="status">
          正在加载{name}…
          <button type="button" onClick={back}>
            返回
          </button>
        </div>
      );
    }
    return { View, feedback };
  };
}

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
    return <Failure name={name} retry={retry} back={back && (() => back(props))} />;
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
