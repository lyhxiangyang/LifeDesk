import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { version } from '../package.json';
import App from './App';

test('the welcome screen renders the app name and version without a native bridge', () => {
  const html = renderToStaticMarkup(<App />);
  expect(html).toContain('<h1>知行空间</h1>');
  expect(html).toContain(`LifeDesk ${version}`);
});
