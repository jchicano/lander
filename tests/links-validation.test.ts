import assert from 'node:assert/strict';
import test from 'node:test';

import type { Link } from '../src/types.ts';
import {
  createLinkId,
  isValidKey,
  isValidLinkColor,
  isValidLinkUrl,
  normalizeKeywords,
  normalizeSearch,
  parseLinksImport,
  validateLinkDraft,
  validateLinks,
} from '../src/settings/validate.ts';

const VALID: Link = {
  id: 'github',
  name: 'GitHub',
  url: 'https://github.com',
  key: 'g',
  category: 'Work',
  search: '/search?q={}',
  keywords: ['git', 'code'],
};

test('valid links are accepted and trimmed', () => {
  const result = validateLinks([
    {
      id: '  github  ',
      name: '  GitHub ',
      url: ' https://github.com ',
      key: ' g ',
      category: ' Work ',
      search: ' /search?q={} ',
      keywords: 'git, code',
    },
  ]);

  assert.equal(result.ok, true);
  assert.deepEqual(result.links[0], VALID);
});

test('optional link fields are omitted when empty', () => {
  const result = validateLinks([
    { id: 'plain', name: 'Plain', url: 'https://plain.dev', key: '', category: '', search: '', keywords: '' },
  ]);

  assert.equal(result.ok, true);
  assert.deepEqual(result.links[0], {
    id: 'plain',
    name: 'Plain',
    url: 'https://plain.dev',
  });
});

test('featured survives validation while non-featured links stay unflagged', () => {
  const result = validateLinks([
    { id: 'home', name: 'Home', url: 'https://home.dev', featured: true },
    { id: 'plain', name: 'Plain', url: 'https://plain.dev' },
    { id: 'explicit', name: 'Explicit', url: 'https://explicit.dev', featured: false },
  ]);

  assert.equal(result.ok, true);
  assert.equal(result.links[0]?.featured, true);
  assert.equal(result.links[1]?.featured, undefined);
  assert.equal(result.links[2]?.featured, undefined);

  const draft = validateLinkDraft({
    name: 'Home',
    url: 'https://home.dev',
    featured: true,
  });
  assert.equal(draft.ok, true);
  assert.equal(draft.link?.featured, true);
});

test('name and URL are required with http(s) or mailto', () => {
  const result = validateLinks([
    { id: 'a', name: '', url: 'https://a.dev' },
    { id: 'b', name: 'B', url: 'javascript:alert(1)' },
    { id: 'c', name: 'C', url: 'ftp://c.dev' },
    { id: 'd', name: 'D', url: 'mailto:hello@example.com' },
  ]);

  assert.equal(result.ok, false);
  assert.deepEqual(
    result.errors.map((error) => error.code),
    ['name-required', 'url-invalid', 'url-invalid'],
  );
  assert.equal(result.links[0]?.id, 'd');
  assert.equal(isValidLinkUrl('mailto:hello@example.com'), true);
  assert.equal(isValidLinkUrl('mailto:'), false);
  assert.equal(isValidLinkUrl('https://'), false);
});

test('keys are 1–3 characters without spaces or palette delimiters', () => {
  assert.equal(isValidKey('g'), true);
  assert.equal(isValidKey('ab'), true);
  assert.equal(isValidKey('abc'), true);
  assert.equal(isValidKey('abcd'), false);
  assert.equal(isValidKey('a b'), false);
  assert.equal(isValidKey('a:b'), false);
  assert.equal(isValidKey('a/b'), false);
  assert.equal(isValidKey('a?'), false);
  assert.equal(isValidKey('a~'), false);
  assert.equal(isValidKey('a*'), false);
  assert.equal(isValidKey(''), false);
});

test('keys are unique and case-sensitive', () => {
  const result = validateLinks([
    { id: 'steam', name: 'Steam', url: 'https://store.steampowered.com', key: 's' },
    { id: 'spotify', name: 'Spotify', url: 'https://open.spotify.com', key: 'S' },
    { id: 'other', name: 'Other', url: 'https://other.dev', key: 's' },
  ]);

  assert.equal(result.ok, false);
  assert.deepEqual(
    result.errors.map((error) => [error.index, error.field, error.code]),
    [[2, 'key', 'key-duplicate']],
  );
  assert.deepEqual(result.links.map((link) => link.key), ['s', 'S']);
});

test('link ids must be present and unique', () => {
  const result = validateLinks([
    { id: 'same', name: 'One', url: 'https://one.dev' },
    { id: 'same', name: 'Two', url: 'https://two.dev' },
  ]);

  assert.equal(result.ok, false);
  assert.equal(result.errors[0]?.code, 'id-duplicate');
  assert.equal(result.links.length, 1);
});

test('a non-array payload is rejected without throwing', () => {
  const result = validateLinks({ links: [VALID] });
  assert.equal(result.ok, false);
  assert.equal(result.errors[0]?.code, 'invalid-list');
  assert.deepEqual(result.links, []);
});

test('search templates gain a trailing placeholder when missing', () => {
  assert.equal(normalizeSearch('/search?q={}'), '/search?q={}');
  assert.equal(normalizeSearch('/search?q='), '/search?q={}');
  assert.equal(normalizeSearch('  '), undefined);
  assert.equal(normalizeSearch(42), undefined);

  const result = validateLinks([
    { id: 'x', name: 'X', url: 'https://x.dev', search: '/find?q=' },
  ]);
  assert.equal(result.links[0]?.search, '/find?q={}');
});

test('keywords accept arrays or comma-separated strings', () => {
  assert.deepEqual(normalizeKeywords(' git, code ,, repos '), ['git', 'code', 'repos']);
  assert.deepEqual(normalizeKeywords(['git', ' ', 'code']), ['git', 'code']);
  assert.deepEqual(normalizeKeywords(undefined), []);
  assert.deepEqual(normalizeKeywords(3), []);
});

test('createLinkId slugifies the name and avoids collisions', () => {
  const links: Link[] = [
    { id: 'product-hunt', name: 'Product Hunt', url: 'https://producthunt.com' },
    { id: 'pelicula', name: 'Película', url: 'https://pelicula.dev' },
  ];

  assert.equal(createLinkId('Product Hunt', links), 'product-hunt-2');
  assert.equal(createLinkId('Película', links.slice(1)), 'pelicula-2');
  assert.equal(createLinkId('My Site', []), 'my-site');
  assert.equal(createLinkId('   ', []), 'link');
});

test('validateLinkDraft ignores the link itself when editing', () => {
  const others = [VALID, { id: 'other', name: 'Other', url: 'https://other.dev', key: 'o' }];

  const keep = validateLinkDraft(
    { id: 'github', name: 'GitHub', url: 'https://github.com', key: 'g' },
    others.filter((link) => link.id !== 'github'),
    'github',
  );
  assert.equal(keep.ok, true);
  assert.equal(keep.link?.id, 'github');

  const duplicate = validateLinkDraft(
    { id: 'new', name: 'New', url: 'https://new.dev', key: 'o' },
    others,
  );
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.errors[0]?.code, 'key-duplicate');
});

test('parseLinksImport accepts arrays and wrapped exports', () => {
  const direct = parseLinksImport([VALID]);
  assert.equal(direct.ok, true);
  if (direct.ok) assert.deepEqual(direct.links[0], VALID);

  const wrapped = parseLinksImport({ version: 1, links: [VALID] });
  assert.equal(wrapped.ok, true);

  const unversioned = parseLinksImport({ links: [VALID] });
  assert.equal(unversioned.ok, true);

  const invalid = parseLinksImport({ version: 1, links: [{ name: 'No URL' }] });
  assert.deepEqual(invalid, { ok: false, error: 'links' });
});

test('parseLinksImport rejects unknown wrapper versions', () => {
  assert.deepEqual(parseLinksImport({ version: 2, links: [VALID] }), {
    ok: false,
    error: 'version',
  });
  assert.deepEqual(parseLinksImport({ version: 0, links: [VALID] }), {
    ok: false,
    error: 'version',
  });
  assert.deepEqual(parseLinksImport({ version: '1', links: [VALID] }), {
    ok: false,
    error: 'version',
  });
});

test('link colors are optional, normalized and validated', () => {
  assert.equal(isValidLinkColor('#abc'), true);
  assert.equal(isValidLinkColor('#6DABD6'), true);
  assert.equal(isValidLinkColor('red'), false);

  const result = validateLinks([
    { id: 'colored', name: 'Colored', url: 'https://colored.dev', color: ' #6DABD6 ' },
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.links[0]?.color, '#6dabd6');

  const bad = validateLinks([
    { id: 'bad', name: 'Bad', url: 'https://bad.dev', color: 'red' },
  ]);
  assert.equal(bad.ok, false);
  assert.equal(bad.errors[0]?.code, 'color-invalid');
});
