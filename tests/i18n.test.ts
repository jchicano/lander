import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import {
  createTranslator,
  formatTemplate,
  MESSAGE_KEYS,
  STRINGS,
  t,
} from '../src/settings/i18n.ts';

test('Spanish and English expose exactly the same keys', () => {
  const es = Object.keys(STRINGS.es).sort();
  const en = Object.keys(STRINGS.en).sort();

  assert.deepEqual(es, en);
  assert.deepEqual(es, [...MESSAGE_KEYS].sort());

  for (const key of MESSAGE_KEYS) {
    assert.ok(STRINGS.es[key].length > 0, `empty ES value for ${key}`);
    assert.ok(STRINGS.en[key].length > 0, `empty EN value for ${key}`);
  }
});

test('t resolves both languages and interpolates values', () => {
  assert.equal(t('es', 'settings.tab.clock'), 'Reloj');
  assert.equal(t('en', 'settings.tab.clock'), 'Clock');
  assert.equal(t('es', 'appearance.dim.minutes', { minutes: 5 }), '5 min');
  assert.equal(t('en', 'appearance.dim.minutes', { minutes: 30 }), '30 min');
  assert.equal(t('es', 'palette.search', { query: 'react', engine: 'Google' }), 'Buscar «react» en Google');
});

test('createTranslator binds the language', () => {
  const en = createTranslator('en');
  assert.equal(en('bookmarks.save'), 'Save');
  assert.equal(formatTemplate('{a} {b}', { a: 'x' }), 'x {b}');
});

test('UI components contain no hard-coded Spanish strings', () => {
  const dir = fileURLToPath(new URL('../src/ui', import.meta.url));
  const files = readdirSync(dir).filter((file) => file.endsWith('.ts'));

  const spanishWords = [
    'ajustes',
    'guardar',
    'cancelar',
    'marcador',
    'marcadores',
    'eliminar',
    'restablecer',
    'restaurar',
    'idioma',
    'sonido',
    'apariencia',
    'cerrar',
    'nombre',
    'tecla',
    'categoría',
    'búsqueda',
    'volumen',
    'escala',
    'segundos',
    'fecha',
    'bisagras',
    'cascada',
    'nunca',
    'importar',
    'exportar',
    'datos',
    'reloj',
    'añadir',
    'subir',
    'bajar',
    'editar',
  ];

  for (const file of files) {
    const source = readFileSync(join(dir, file), 'utf8');
    const lower = source.toLowerCase();
    for (const word of spanishWords) {
      const pattern = new RegExp(`\\b${word}\\b`, 'i');
      assert.equal(
        pattern.test(lower),
        false,
        `${file} contains the hard-coded Spanish word "${word}"`,
      );
    }
    assert.equal(
      /[¿¡]/.test(source),
      false,
      `${file} contains Spanish punctuation outside i18n`,
    );
  }
});
