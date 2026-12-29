import { getCurrentWindow, type Window as NativeWindow } from '@tauri-apps/api/window';
import { useEffect, useRef, useState } from 'react';
import { assistant } from './assistant';
import { desktop } from './bridge';
import type { ShellTools } from './shell/extensions';
import { Library } from './shell/library';
import { Operations } from './shell/operations';
import { Shell } from './shell/Shell';
import styles from './App.module.css';

const noTools: ShellTools = {};

interface Session {
  library: Library;
  operations: Operations;
  native: NativeWindow;
}

export default function App({ tools = noTools }: { tools?: ShellTools }) {
  const [session, setSession] = useState<Session>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const closing = useRef<(() => void) | null>(null);

  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | undefined;
    const timer = setTimeout(() => {
      if (!mounted) return;
      mounted = false;
      unlisten?.();
      unlisten = undefined;
      setFailed(true);
    }, 12000);
    async function connect() {
      if (!mounted) return;
      try {
        const native = getCurrentWindow();
        const stop = await native.onCloseRequested((event) => {
          if (!mounted) {
            event.preventDefault();
            return;
          }
          if (!closing.current) return;
          event.preventDefault();
          closing.current();
        });
        if (!mounted) {
          stop();
          return;
        }
        unlisten = stop;
        const operations = new Operations(desktop, assistant);
        const library = new Library(operations.api);
        await library.start(() => mounted);
        if (mounted) setSession({ native, operations, library });
      } catch {
        if (mounted) setFailed(true);
      } finally {
        clearTimeout(timer);
      }
    }
    void Promise.resolve().then(connect);
    return () => {
      mounted = false;
      clearTimeout(timer);
      unlisten?.();
    };
  }, [attempt]);

  if (session) return <Shell {...session} tools={tools} closing={closing} />;
  return (
    <main className={styles.start}>
      <div>
        <h1>知行空间</h1>
        {failed ? (
          <>
            <p role="alert">
              无法连接本机服务。请确认已在桌面应用中打开，并检查本机数据目录是否可用。
            </p>
            <button
              onClick={() => {
                setFailed(false);
                setAttempt((n) => n + 1);
              }}
            >
              重新连接
            </button>
          </>
        ) : (
          <p role="status">正在打开本机工作区…</p>
        )}
      </div>
    </main>
  );
}
