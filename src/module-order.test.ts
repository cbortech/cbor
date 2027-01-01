import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { build, parseAst, transformWithOxc, type Rolldown } from 'vite';
import { describe, expect, test } from 'vitest';

/**
 * Imports that close a cycle. Writing a text string looks whether it contains
 * CDN, `JSON.stringify()` of a map writes its keys as CDN, and embedded CBOR is
 * decoded, so these need what they are a part of. All of them are only used
 * when a function is called, never while the modules are loaded.
 */
const CYCLIC_IMPORTS = [
  'ast/CborTextString.ts -> cdn/parser.ts',
  'extensions/cbordata.ts -> cbor/decoder.ts',
  'mapEntries.ts -> js/fromJS.ts',
];

const ROOT = import.meta.dirname;
const modules = readdirSync(ROOT, { recursive: true, encoding: 'utf8' })
  .map((file) => file.replaceAll('\\', '/'))
  .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
  .sort();

/** What `file` imports or re-exports when it is run, so without the types. */
async function importsOf(file: string): Promise<string[]> {
  const path = join(ROOT, file);
  const { code } = await transformWithOxc(readFileSync(path, 'utf8'), path);
  const found: string[] = [];
  for (const statement of parseAst(code).body) {
    if (!('source' in statement) || !statement.source) continue;
    const source = String(statement.source.value);
    if (!source.startsWith('.')) continue;
    const target = join(dirname(path), `${source}.ts`);
    found.push(relative(ROOT, target).replaceAll('\\', '/'));
  }
  return found;
}

describe('imports between the modules', async () => {
  const graph = new Map(
    await Promise.all(
      modules.map(async (file) => [file, await importsOf(file)] as const)
    )
  );

  test('are all found', () => {
    expect(modules.length).toBeGreaterThan(80);
    for (const imports of graph.values())
      for (const file of imports) expect(modules).toContain(file);
  });

  test('have no cycles other than the known ones', () => {
    // Take away modules that import nothing that is left
    const left = new Map(
      [...graph].map(([file, imports]) => [
        file,
        imports.filter((to) => !CYCLIC_IMPORTS.includes(`${file} -> ${to}`)),
      ])
    );
    for (let size = -1; size !== left.size;) {
      size = left.size;
      for (const [file, imports] of left)
        if (!imports.some((to) => left.has(to))) left.delete(file);
    }
    expect([...left.keys()]).toEqual([]);

    for (const known of CYCLIC_IMPORTS) {
      const [from, to] = known.split(' -> ');
      expect(graph.get(from)).toContain(to);
    }
  });
});

describe('a module can be the first one that is loaded', () => {
  // Vitest's own loader does not do: there, what isn't initialized yet is
  // `undefined`, and not an error like it is in ES modules.
  test.concurrent.each(modules)('%s', async (file) => {
    const result = await build({
      configFile: false,
      logLevel: 'silent',
      build: {
        write: false,
        target: 'esnext',
        lib: { entry: join(ROOT, file), formats: ['iife'], name: 'loaded' },
        rolldownOptions: {
          treeshake: false,
          // With `var` there would be no error either, and without
          // `minify: false` here, unused constants would be left out
          output: { topLevelVar: false, minify: false },
        },
      },
    });
    const [{ output }] = result as Rolldown.RolldownOutput[];
    new Function(output[0].code)();
  });
});
