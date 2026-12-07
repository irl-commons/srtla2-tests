#!/usr/bin/env node
// Prints named members of one kind of extension in a Swift file. Moblin keeps its byte
// accessors and a few other helpers in app-wide files that need the whole app to compile,
// so the build takes only the members the SRTLA code calls, as they are at the pinned commit.
// A name is a function or property name, or an initializer with its first label: init(label:
import { readFileSync } from 'node:fs';

export function extract(source: string, wrapper: string, names: readonly string[]): string {
  const lines = source.split('\n');
  // Every top-level block that opens with the wrapper line, for example each `extension Data {`.
  const ranges: [number, number][] = [];
  lines.forEach((line, start) => {
    if (line !== `${wrapper} {`) return;
    const end = lines.indexOf('}', start);
    if (end < 0) throw new Error(`Unclosed ${wrapper}`);
    ranges.push([start + 1, end]);
  });
  const blocks = names.map((name) => {
    const declaration = name.startsWith('init(')
      ? name.replace(/[()]/g, '\\$&')
      : `(?:func ${name}\\(|var ${name}:)`;
    const pattern = new RegExp(`^\\s*(?:(?:mutating|static|private|fileprivate) )*${declaration}`);
    const starts = ranges.flatMap(([first, last]) =>
      lines.slice(first, last).flatMap((line, offset) => (pattern.test(line) ? [first + offset] : [])));
    if (starts.length !== 1) throw new Error(`Expected one declaration of ${name}, found ${starts.length}`);
    let depth = 0;
    for (let index = starts[0]; index < lines.length; index++) {
      depth += lines[index].split('{').length - lines[index].split('}').length;
      if (depth === 0 && lines[index].includes('}')) return lines.slice(starts[0], index + 1).join('\n');
    }
    throw new Error(`Unbalanced braces in ${name}`);
  });
  return `import Foundation\nimport Network\n\n${wrapper} {\n${blocks.join('\n\n')}\n}\n`;
}

if (import.meta.main) {
  const [file, wrapper, ...names] = process.argv.slice(2);
  if (!file || !wrapper || !names.length) throw new Error('Usage: extract.ts FILE WRAPPER NAME...');
  process.stdout.write(extract(readFileSync(file, 'utf8'), wrapper, names));
}
