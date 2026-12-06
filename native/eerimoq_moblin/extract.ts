#!/usr/bin/env node
// Prints the named functions of a Swift file inside one extension. Moblin keeps its byte
// accessors in app-wide files that need the whole app to compile, so the build takes only
// the functions the SRTLA code calls, as they are at the pinned commit.
import { readFileSync } from 'node:fs';

export function extract(source: string, wrapper: string, names: readonly string[]): string {
  const lines = source.split('\n');
  const blocks = names.map((name) => {
    const pattern = new RegExp(`^\\s*(?:(?:mutating|static|private|fileprivate) )*(?:func ${name}\\(|var ${name}:)`);
    const starts = lines.flatMap((line, index) => (pattern.test(line) ? [index] : []));
    if (starts.length !== 1) throw new Error(`Expected one declaration of ${name}, found ${starts.length}`);
    let depth = 0;
    for (let index = starts[0]; index < lines.length; index++) {
      depth += lines[index].split('{').length - lines[index].split('}').length;
      if (depth === 0 && lines[index].includes('}')) return lines.slice(starts[0], index + 1).join('\n');
    }
    throw new Error(`Unbalanced braces in ${name}`);
  });
  return `import Foundation\n\n${wrapper} {\n${blocks.join('\n\n')}\n}\n`;
}

if (import.meta.main) {
  const [file, wrapper, ...names] = process.argv.slice(2);
  if (!file || !wrapper || !names.length) throw new Error('Usage: extract.ts FILE WRAPPER NAME...');
  process.stdout.write(extract(readFileSync(file, 'utf8'), wrapper, names));
}
