import assert from 'node:assert/strict';
import test from 'node:test';
import { extract } from '../programs/eerimoq_moblin/extract.ts';
import { freshReceipts, loadProgram, localProfile, oneLine } from '../programs/native.ts';
import { hostNetwork, verifyNetworkIsolation } from '../src/netns.ts';
import { checkIdentity } from '../src/profile.ts';
import { netstatUdpPorts, programEnv } from '../src/program.ts';
import type { Role } from '../src/wire.ts';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', 'programs');
// The recipes that name a Windows or macOS runner.
const programs = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, 'program.json')))
  .map((entry) => entry.name)
  .filter((name) => 'runner' in JSON.parse(readFileSync(join(root, name, 'program.json'), 'utf8')));

test('netstat on macOS lists the local UDP ports', () => {
  const table = [
    'Active Internet connections (including servers)',
    'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)',
    'udp4       0      0  *.50123                *.*',
    'udp4       0      0  127.0.0.1.50124        127.0.0.1.61000',
    'udp6       0      0  *.5353                 *.*',
    'udp46      0      0  *.50125                *.*',
    'tcp4       0      0  127.0.0.1.50126        *.*                    LISTEN',
  ].join('\n');
  assert.deepEqual([...netstatUdpPorts(table)].sort(), [50123, 50124, 50125, 5353]);
});

test('netstat on Windows lists the local UDP ports', () => {
  const table = [
    '',
    'Active Connections',
    '',
    '  Proto  Local Address          Foreign Address        State',
    '  UDP    0.0.0.0:50123          *:*',
    '  UDP    127.0.0.1:50124        *:*',
    '  UDP    [::]:50125             *:*',
    '  TCP    0.0.0.0:50126          0.0.0.0:0              LISTENING',
  ].join('\r\n');
  assert.deepEqual([...netstatUdpPorts(table)].sort(), [50123, 50124, 50125]);
});

test('the host network is an explicit choice', () => {
  const before = process.env.CONFORMANCE_NETWORK;
  try {
    delete process.env.CONFORMANCE_NETWORK;
    assert.equal(hostNetwork(), false);
    process.env.CONFORMANCE_NETWORK = 'host';
    assert.equal(hostNetwork(), true);
    assert.doesNotThrow(verifyNetworkIsolation);
  } finally {
    if (before === undefined) delete process.env.CONFORMANCE_NETWORK;
    else process.env.CONFORMANCE_NETWORK = before;
  }
});

test('a program starts with a fresh environment on every platform', () => {
  const env = programEnv('/scratch');
  assert.ok(env.PATH);
  assert.ok(Object.values(env).includes('/scratch'));
  assert.ok(Object.keys(env).length <= 5);
});

test('native recipes name registered programs and their own files', () => {
  assert.ok(programs.length > 0);
  for (const id of programs) {
    const program = loadProgram(id);
    assert.deepEqual(Object.keys(program.profiles).sort(), [...program.role].sort());
    assert.ok(program.runner.startsWith('windows-') || program.runner.startsWith('macos-'));
    assert.ok(Array.isArray(program.toolchain_version) && program.toolchain_version.length > 0);
    for (const [role, entry] of Object.entries(program.profiles)) {
      checkIdentity(id, role as Role, program.commit);
      const start = JSON.parse(readFileSync(join(root, id, entry.profile), 'utf8'));
      assert.equal(start.argv[0], `{artifact_dir}/${entry.artifact}`);
    }
    for (const { file } of program.patches) readFileSync(join(root, id, file));
  }
});

test('only a recipe with a Windows or macOS runner builds on the runner itself', () => {
  assert.throws(() => loadProgram('BELABOX_srtla'), /names no Windows or macOS runner/);
  assert.throws(() => loadProgram('../programs'), /Invalid program ID/);
});

test('the build receipt keeps one printable line of what a tool printed', () => {
  assert.equal(oneLine('\r\ngcc.exe (MinGW-Builds) 15.2.0\r\nCopyright (C) 2025\n'), 'gcc.exe (MinGW-Builds) 15.2.0');
  assert.equal(oneLine('Swift\u001b[31m 6\tversion\n'), 'Swift?[31m 6?version');
  assert.equal(oneLine(' \n'), '');
  assert.equal(oneLine('x'.repeat(500)).length, 200);
});

test('every run of the trials in one build folder gets its own receipts folder', () => {
  const out = mkdtempSync(join(tmpdir(), 'srtla-native-receipts-'));
  try {
    const expected = ['receipts-sender', 'receipts-sender-2', 'receipts-sender-3'].map((name) => join(out, name));
    for (const path of expected) {
      assert.equal(freshReceipts(out, 'sender'), path);
      // The suite creates the folder it is given. It fails if the folder exists.
      mkdirSync(path);
    }
    assert.equal(freshReceipts(out, 'receiver'), join(out, 'receipts-receiver'));
  } finally {
    rmSync(out, { force: true, recursive: true });
  }
});

test('a start profile becomes the local profile of its built artifact', () => {
  const program = {
    ...loadProgram(programs[0]),
    profiles: { sender: { profile: 'start.sender.json', artifact: 'bin/tool' } },
  };
  const start = {
    argv: ['{artifact_dir}/bin/tool', '{input_port}', '{links_file}'],
    env: { LIBRARY_PATH: '{artifact_dir}/lib' },
    files: { 'links.txt': '{link_lines}\n' },
    udp_bind: ['{input_port}'],
  };
  const local = localProfile(program, 'sender', start, join('/builds', 'artifacts'));
  const { binary } = local;
  const profile: Record<string, unknown> = local.profile;
  assert.equal(binary, join('/builds', 'artifacts', 'bin/tool'));
  assert.deepEqual(profile.argv, [binary, '{input_port}', '{links_file}']);
  assert.deepEqual(profile.env, { LIBRARY_PATH: `${join('/builds', 'artifacts')}/lib` });
  assert.deepEqual(profile.files, start.files);
  assert.equal('udp_bind' in profile, false);
  assert.equal(profile.commit, program.commit);
  assert.throws(() => localProfile(program, 'sender', { argv: ['/bin/sh'] }, '/builds'), /declared artifact/);
  assert.throws(() => localProfile(program, 'receiver', start, '/builds'), /no receiver profile/);
});

test('extraction takes whole members of the named extension and refuses a missing or repeated name', () => {
  const source = [
    'extension Data {',
    '    func first(offset: Int = 0) -> UInt16 {',
    '        withUnsafeBytes { data in',
    '            data.load(fromByteOffset: offset, as: UInt16.self)',
    '        }.bigEndian',
    '    }',
    '',
    '    static func second(length: Int) -> Data {',
    '        Data((0 ..< length).map { _ in 0 })',
    '    }',
    '',
    '    func twice() {}',
    '    func twice(value: Int) {}',
    '}',
    '',
    'extension Comparable {',
    '    func clamped(to limits: ClosedRange<Self>) -> Self {',
    '        min(max(self, limits.lowerBound), limits.upperBound)',
    '    }',
    '}',
    '',
    'extension FloatingPoint {',
    '    func clamped(to limits: ClosedRange<Self>) -> Self {',
    '        self',
    '    }',
    '}',
    '',
    'extension Data {',
    '    init(text: String) {',
    '        self.init(text.utf8)',
    '    }',
    '',
    '    var size: Int {',
    '        count',
    '    }',
    '}',
  ].join('\n');
  const text = extract(source, 'extension Data', ['second', 'first']);
  assert.ok(text.startsWith('import Foundation\nimport Network\n\nextension Data {\n    static func second'));
  assert.ok(text.includes('}.bigEndian\n    }\n}\n'));
  assert.ok(extract(source, 'extension Comparable', ['clamped']).includes('min(max(self'));
  const later = extract(source, 'extension Data', ['init(text:', 'size']);
  assert.ok(later.includes('    init(text: String) {\n        self.init(text.utf8)\n    }\n\n    var size: Int {'));
  assert.throws(() => extract(source, 'extension Data', ['third']), /found 0/);
  assert.throws(() => extract(source, 'extension Data', ['twice']), /found 2/);
  assert.throws(() => extract(source, 'extension Data', ['clamped']), /found 0/);
  assert.throws(() => extract(source, 'extension Substring', ['first']), /found 0/);
});
