import assert from 'node:assert/strict';
import { getParser, isLanguageSupported } from '../../src/chunking/ParserPool.js';
import { BuiltinRuntimeTs25 } from '../../src/chunking/runtime/BuiltinRuntimeTs25.js';

const runtime = new BuiltinRuntimeTs25();
assert.equal(runtime.canParse('go'), true);

assert.equal(isLanguageSupported('go'), true);
const parser = await getParser('go');
assert.ok(parser);

assert.equal(isLanguageSupported('toString'), false);
const unknownParser = await getParser('toString');
assert.equal(unknownParser, null);

let dartParser: Awaited<ReturnType<typeof getParser>> = null;
await assert.doesNotReject(async () => {
  dartParser = await getParser('dart');
});

assert.ok(dartParser === null || typeof dartParser === 'object');

// 校验全部 10 门默认可选插件语言的加载与基础 AST 解析能力
const pluginLanguageSamples: ReadonlyArray<[language: string, code: string]> = [
  ['typescript', 'export function add(a: number, b: number): number { return a + b; }'],
  ['kotlin', 'fun add(a: Int, b: Int): Int { return a + b }'],
  ['java', 'class Sample { int add(int a, int b) { return a + b; } }'],
  ['rust', 'fn add(a: i32, b: i32) -> i32 { a + b }'],
  ['c', 'int add(int a, int b) { return a + b; }'],
  ['cpp', 'class Sample { public: int add(int a, int b) { return a + b; } };'],
  ['c_sharp', 'class Sample { int Add(int a, int b) { return a + b; } }'],
  ['php', '<?php function add($a, $b) { return $a + $b; }'],
  ['ruby', 'def add(a, b); a + b; end'],
  ['swift', 'func add(a: Int, b: Int) -> Int { return a + b }'],
];

for (const [language, code] of pluginLanguageSamples) {
  const langParser = await getParser(language);
  assert.ok(langParser, `语言 ${language} 应能从插件加载有效 Parser`);
  assert.equal(isLanguageSupported(language), true, `语言 ${language} 应已注册到 ParserPool`);

  const tree = langParser.parse(code);
  assert.equal(tree.rootNode.hasError, false, `语言 ${language} 解析基础代码片段不应报错`);
}
