import { useId } from 'react';

// Original, simplified vector drawings for LifeDesk. No third-party artwork,
// fonts or icon library. The identifying names and marks belong to their owners.
export function ProviderIcon({ name, size = 18 }: { name: string; size?: number }) {
  const gradient = useId();
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="#161818"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {mark(name, gradient)}
    </svg>
  );
}

function mark(name: string, gradient: string) {
  switch (name) {
    case 'Codex':
      return (
        <>
          <linearGradient id={gradient} x2="0" y2="1">
            <stop stopColor="#70cfff" />
            <stop offset="1" stopColor="#155bef" />
          </linearGradient>
          <rect x="1" y="1" width="22" height="22" rx="6.5" fill={'url(#' + gradient + ')'} />
          <path d="m6.4 8 4.3 4-4.3 4m6.1 0h5.1" fill="none" stroke="white" strokeWidth="2.3" />
        </>
      );
    case 'Claude':
      return (
        <path
          fill="#d6714d"
          d="m9 1 2 7 .8-6.8 1.7-.2-.4 7.2 3.5-6.4 1.6.8-3.6 7 6.5-4.9 1 1.5-6.5 5 7.7-1.4.2 1.8-7.9 1.2 6.7 2.3-.6 1.8-7-2.8 4.7 6.3-1.5 1-4.6-6.7.7 8.4-1.9.1-.8-8.1-2.8 7.5-1.8-.6 3-7.7-6.2 5.5-1.3-1.5 6.6-5.1-8.1 1.8-.3-2 8.4-1.5L1 9l.6-1.9 7.2 2.6L3.6 4l1.5-1.3L10 9 7 .9z"
        />
      );
    case 'Antigravity':
      return (
        <>
          <linearGradient id={gradient}>
            <stop stopColor="#2066ee" />
            <stop offset=".33" stopColor="#5396fe" />
            <stop offset=".52" stopColor="#15a668" />
            <stop offset=".72" stopColor="#ffbc05" />
            <stop offset="1" stopColor="#ef4230" />
          </linearGradient>
          <path
            d="M2 19C7.5 18 6.5 5 12 5s4.5 13 10 14"
            stroke={'url(#' + gradient + ')'}
            strokeWidth="3.7"
            fill="none"
          />
        </>
      );
    case 'Grok (xAI)':
      return (
        <>
          <path d="M21.5 2.5 13 14l-4 1 1-4zM2 22l6.7-9.2 3 2.3z" />
          <path
            d="M4.8 17.4a9 9 0 0 1 12-13M19.4 7a9 9 0 0 1-12 13"
            fill="none"
            stroke="#161818"
            strokeWidth="2.2"
          />
        </>
      );
    case 'OpenCode':
    case 'OpenCode Go':
      return (
        <>
          <path fillRule="evenodd" d="M3 1h18v22H3zM7.5 5.5v13h9v-13z" />
          <path fill={name === 'OpenCode Go' ? '#e86b33' : '#a5a4a0'} d="M7.5 9h9v9.5h-9z" />
        </>
      );
    case 'MiniMax':
      return (
        <path
          d="M1.5 12q3 9 5.3 0T12 12t5.2 0 5.3 0M1.5 12q3-9 5.3 0T12 12t5.2 0 5.3 0"
          stroke="#f04555"
          strokeWidth="2.4"
          fill="none"
        />
      );
    case 'Cursor':
      return (
        <>
          <path d="m12 1 10 5.7v10.6L12 23 2 17.3V6.7z" />
          <path d="m3 7 9-5 9 5-9 5z" fill="#dddddc" />
          <path d="m3 7 9 5v10l-9-5z" fill="#949495" />
          <path d="m3 7 13 3-4 2-2 4z" fill="white" />
        </>
      );
    case 'GitHub Copilot':
      return (
        <>
          <path d="M3 10V7a9 5 0 0 1 18 0v3l2 2v5l-3 1c-4 5-12 5-16 0l-3-1v-5z" />
          <path
            d="M5 12q7-3 14 0v5q-7 6-14 0zM5 7q0-3 6-3 0 6-6 5zM19 7q0-3-6-3 0 6 6 5z"
            fill="white"
          />
          <path d="M9 14v2m6-2v2" stroke="#161818" strokeWidth="1.8" />
        </>
      );
    case 'GLM Coding Plan':
      return <path fill="#365af5" d="M2 4h16l-4 4H2zM22 4v5L10 20H4L21 4zM12 20l4-4h6v4z" />;
    case 'DeepSeek API':
    case 'DeepSeek':
      return (
        <path
          fill="#426bfa"
          fillRule="evenodd"
          d="M1 8c5-4 9-2 13 3l3 3c2-1 2-3 1-5-3 0-4-3-4-5 2 .1 4 1 5 2 1-2 3-3 5-3 0 3-1 5-4 6 1 4 0 8-3 10l2 2-5-1C7 22 1 15 1 8Zm4 .6a1 1 0 1 0 2 0 1 1 0 1 0-2 0Zm3 .2c2 3 4 7 8 7-3-2-5-6-8-7Z"
        />
      );
    case 'OpenAI':
      return (
        <g stroke="#161818" fill="none" strokeWidth="1.75">
          {[0, 60, 120, 180, 240, 300].map((angle) => (
            <path
              key={angle}
              transform={'rotate(' + angle + ' 12 12)'}
              d="M9 13.7V6a5.4 5.4 0 0 1 9.5-.8"
            />
          ))}
        </g>
      );
    case '更多提供商':
      return (
        <path
          fill="none"
          stroke="#505c59"
          strokeWidth="1.8"
          d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zm11 3.5h7M17.5 14v7"
        />
      );
    default:
      return (
        <path
          d="m7 6-6 6 6 6m10-12 6 6-6 6M14 4l-4 16"
          stroke="currentColor"
          strokeWidth="1.9"
          fill="none"
        />
      );
  }
}
