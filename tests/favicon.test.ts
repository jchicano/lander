import assert from 'node:assert/strict';
import test from 'node:test';

import { faviconUrlFor } from '../src/ui/favicon.ts';

test('faviconUrlFor points at the site root regardless of the bookmark path', () => {
  assert.equal(faviconUrlFor('https://github.com/user/repo?tab=1#readme'), 'https://github.com/favicon.ico');
  assert.equal(faviconUrlFor('http://localhost:8080/app/'), 'http://localhost:8080/favicon.ico');
});

test('faviconUrlFor drops credentials and unsupported schemes', () => {
  assert.equal(
    faviconUrlFor('https://user:secret@example.com/private'),
    'https://example.com/favicon.ico',
  );
  assert.equal(faviconUrlFor('mailto:hello@example.com'), null);
  assert.equal(faviconUrlFor('github.com'), null);
  assert.equal(faviconUrlFor('not a url'), null);
});
