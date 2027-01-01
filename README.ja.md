# @cbortech/cbor

[![npm version](https://img.shields.io/npm/v/%40cbortech%2Fcbor)](https://www.npmjs.com/package/@cbortech/cbor)
![zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
[![types](https://img.shields.io/npm/types/%40cbortech%2Fcbor)](https://www.npmjs.com/package/@cbortech/cbor)
[![license](https://img.shields.io/npm/l/%40cbortech%2Fcbor)](./LICENSE)
![platform](https://img.shields.io/badge/platform-Node.js%20%7C%20Bun%20%7C%20Browser-blue)

[CBOR](#準拠している仕様)、[CDN (CBOR-EDN)](#準拠している仕様)、JavaScript 値の相互変換に加え、[CDDL](#準拠している仕様) スキーマのパース・整形・検証に対応する TypeScript ライブラリです。

プレイグラウンドを **https://cbor.tech/cbor/** で公開しています。

![CBOR、CDN、JavaScript 値の関係図](./assets/cbor-cdn-js.png)

このパッケージは CBOR ファサードに加えて、tooling や extension 向けに CDN、CDDL、AST の各 entrypoint を公開します。
低レベルのパーサー、エンコーダー内部は、ドキュメント上の公開 API には含めていません。

## インストール

```bash
npm install @cbortech/cbor
```

Node.js 20 以降、Bun、および最新の Chromium・Firefox・WebKit でテストしています。

コマンドラインでの変換や確認には、CLI パッケージ
[@cbortech/cbor-cli](https://www.npmjs.com/package/@cbortech/cbor-cli) も利用できます。

```bash
npm install -g @cbortech/cbor-cli
```

エディターで利用する場合は、本パッケージを用いて作られた
[VS Code extension](https://marketplace.visualstudio.com/items?itemName=cbortech.vscode-cdn-extension)もお試しください。

## インポート

```ts
import { CBOR } from '@cbortech/cbor';
```

default import も利用できます。

```ts
import CBOR from '@cbortech/cbor';
```

## クイック例

### JavaScript から CBOR バイト列へ

```ts
import { CBOR } from '@cbortech/cbor';

const bytes = CBOR.encode({ hello: 'world', n: 42 });

console.log(bytes);
// Uint8Array(...)
```

### CBOR バイト列から JavaScript へ

```ts
import { CBOR } from '@cbortech/cbor';

const value = CBOR.decode(
  new Uint8Array([
    0xa2, 0x65, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x65, 0x77, 0x6f, 0x72, 0x6c,
    0x64, 0x61, 0x6e, 0x18, 0x2a,
  ])
);

console.log(value);
// { hello: 'world', n: 42 }
```

### CDDL で検証する

CDDLスキーマをコンパイルし、CBOR バイト列、CDN テキスト、`CborItem` AST を検証できます。

```ts
import { CDDL } from '@cbortech/cbor/cddl';

const schema = CDDL.compile('point = { x: int, y: int }');
const result = schema.validate('{"x": 12, "y": -3}');

console.log(result.valid);
// true
```

### CBOR Sequence から JavaScript へ

`decodeSeq` は連結された CBOR item を CBOR Sequence として読み取り、各 item を JavaScript 値として yield します。

```ts
import { CBOR } from '@cbortech/cbor';

const a = CBOR.encode({ id: 1 });
const b = CBOR.encode({ id: 2 });
const seq = new Uint8Array([...a, ...b]);

const values = [...CBOR.decodeSeq(seq)];
// [{ id: 1 }, { id: 2 }]
```

### CBOR バイト列から CDN へ

`decompile` は CBOR バイト列を CDN テキスト文字列に変換します。CBOR Sequence には自動対応しており、複数 item が連結されている場合は改行区切りの CDN 出力になります。

```ts
import { CBOR } from '@cbortech/cbor';

// 単一 item
const text = CBOR.decompile(new Uint8Array([0x83, 0x01, 0x02, 0x03]));
console.log(text);
// [1,2,3]

// CBOR Sequence — item ごとに 1 行
const seq = new Uint8Array([...CBOR.encode(1), ...CBOR.encode('two')]);
console.log(CBOR.decompile(seq));
// 1
// "two"
```

### CDN から CBOR バイト列へ

`compile` は CDN テキスト文字列を CBOR バイト列に変換します。CDN Sequence（複数 item）を入力すると、CBOR Sequence (RFC 8742) として連結されたバイト列を自動的に出力します。

```ts
import { CBOR } from '@cbortech/cbor';

// 単一 item
const bytes = CBOR.compile('[1, 2, 3]');
console.log(bytes);
// Uint8Array([0x83, 0x01, 0x02, 0x03])

// CDN Sequence — 出力は CBOR Sequence
const seq = CBOR.compile('{"id":1}\n{"id":2}');
console.log([...CBOR.decodeSeq(seq)]);
// [{ id: 1 }, { id: 2 }]
```

### CBOR バイト列から hex dump へ

`toHex` は CBOR バイト列をアノテーション付き hex dump テキストに変換します。CBOR Sequence には自動対応しており、各 item が改行区切りで出力されます。

```ts
import { CBOR } from '@cbortech/cbor';

const bytes = CBOR.encode([1, 2, 3]);
console.log(CBOR.toHex(bytes));
// 83        -- Array of length 3
//    01     -- 1
//    02     -- 2
//    03     -- 3
```

### hex dump から CBOR バイト列へ

`fromHex` はアノテーション付き hex dump を CBOR バイト列に変換します。複数 item のダンプは CBOR Sequence (RFC 8742) として連結されたバイト列を出力します。

```ts
import { CBOR } from '@cbortech/cbor';

const bytes = CBOR.fromHex(`
83        -- Array of length 3
   01     -- 1
   02     -- 2
   03     -- 3
`);
console.log([...CBOR.decodeSeq(bytes)]);
// [[1, 2, 3]]
```

### JavaScript から CDN へ

```ts
import { CBOR } from '@cbortech/cbor';

const text = CBOR.stringify({ a: 1, b: true, c: null });

console.log(text);
// {"a":1,"b":true,"c":null}
```

### 読みやすい CDN を出力する

```ts
import { CBOR } from '@cbortech/cbor';

const text = CBOR.stringify({ items: [1, 2, 3], ok: true }, { indent: 2 });

console.log(text);
// {
//   "items": [
//     1,
//     2,
//     3
//   ],
//   "ok": true
// }
```

### CDN から JavaScript へ

```ts
import { CBOR } from '@cbortech/cbor';

const value = CBOR.parse("[1, h'deadbeef', true, null]");

console.log(value);
// [1, Uint8Array(...), true, null]
```

### CDN Sequence から JavaScript へ

`parseSeq` は複数 item を含む CDN テキスト文字列（空白・カンマ・コメント区切り）をパースし、各 item を JavaScript 値として yield します。JSONL / NDJSON もそのまま扱えます。

```ts
import { CBOR } from '@cbortech/cbor';

const values = [...CBOR.parseSeq('1  "two"  [3]')];
// [1, 'two', [3]]

const jsonl = '{"id":1}\n{"id":2}\n{"id":3}';
const rows = [...CBOR.parseSeq(jsonl)];
// [{ id: 1 }, { id: 2 }, { id: 3 }]
```

### CDN を正規化する

```ts
import { CBOR } from '@cbortech/cbor';

const text = CBOR.format('{ "b" : [ 1,2 ], "a" : true }', { indent: 2 });

console.log(text);
// {
//   "b": [
//     1,
//     2
//   ],
//   "a": true
// }
```

### リーフコンテナを 1 行にまとめる

`inlineLeafContainers` は、要素に配列・マップを含まず（タグで包まれて
いる場合も含みます）、かつすべての要素が改行なしでシリアライズされる
コンテナを 1 行のまま出力します。ネストした
リーフコンテナはそれぞれ個別に 1 行へまとまるため、行列のようなデータが
読みやすくなります。`indent` 指定時に適用されます。

```ts
import { CBOR } from '@cbortech/cbor';

const text = CBOR.format('{"m": [[1,2],[3,4]], "s": (_ "a", "b")}', {
  indent: 2,
  inlineLeafContainers: true,
});

console.log(text);
// {
//   "m": [
//     [1, 2],
//     [3, 4]
//   ],
//   "s": (_ "a", "b")
// }
```

### テキスト文字列を分割して整形する

`splitNewline` を使うと、長いテキスト文字列を改行文字の位置で CDN の文字列連結として
分割できます。このオプションは `indent` を指定したときに適用されます。

```ts
import { CBOR } from '@cbortech/cbor';

const text = CBOR.format('{"text": "line1\\nline2\\nline3"}', {
  indent: 2,
  splitNewline: true,
});

console.log(text);
// {
//   "text": "line1\n" +
//     "line2\n" +
//     "line3"
// }
```

文字列の中身が CDN や JSON 風の内容なら、`splitCdn` で周囲の CDN と同じように
構造に応じた改行とインデントを入れて整形できます。両方のオプションは併用でき、
配列で指定する従来の `textStringFormat` オプションを置き換えます(非推奨)。

```ts
import { CBOR } from '@cbortech/cbor';

const text = CBOR.format('{"cdn": "[1,2,3]"}', {
  indent: 2,
  splitCdn: true,
});

console.log(text);
// {
//   "cdn": "[" +
//       "1," +
//       "2," +
//       "3" +
//     "]"
// }
```

### raw テキスト文字列を保持する

デフォルトでは、`CBOR.format()` はバッククォートによる raw 文字列リテラル
(`` `...` ``、` ``...`` ` など)をダブルクォート形式に変換します。
`preserveRawString` を指定すると、元のソース表記のまま再出力します。保持された
raw 文字列はそのまま(verbatim)出力され、再エスケープ・再インデント・
`splitCdn` / `splitNewline` による分割の対象になりません。
(`` h`...` `` のような raw バイト文字列形式は `preserveByteString` の対象です。)

```ts
import { CBOR } from '@cbortech/cbor';

CBOR.format('`\\d+`');
// '"\\\\d+"'

CBOR.format('`\\d+`', { preserveRawString: true });
// '`\\d+`'
```

### 数値リテラルの表記を保持する

デフォルトでは、`CBOR.format()` は整数・浮動小数点数リテラルを正規化します。
16進数・8進数・2進数の整数(`0xff`、`0o377`、`0b101`)は10進数に変換され、
末尾のゼロや冗長なエンコーディング指標のサフィックス(`1.50`、`1.5_1`)は
省略されます。`preserveNumberFormat` を指定すると、これらのリテラルを元の
CDN ソース表記のまま再出力します。`intFormat` / `floatFormat` より優先され
ます。CDN テキストからパースされたリテラルにのみ効果があり、`CBOR.from()`
で構築した値や CBOR バイト列からデコードした値には効果がありません(通常
どおりの整形になります)。

```ts
import { CBOR } from '@cbortech/cbor';

CBOR.format('{"a": 0xff, "b": 1.50}');
// '{"a":255,"b":1.5}'

CBOR.format('{"a": 0xff, "b": 1.50}', { preserveNumberFormat: true });
// '{"a":0xff,"b":1.50}'
```

### `+` による文字列連結を保持する

注意: `+` による文字列連結構文は draft-26 で削除されました。この節は legacy
syntax を扱う場合のためのものです。

デフォルトでは、`CBOR.format()` は `+` による文字列連結を 1 つのリテラルに
結合します。`preserveConcatenation` を指定すると、テキスト文字列・バイト文字列とも
元の連結の区切りを保持します。`preserveByteString` を併用すると、バイト文字列の
各パートの元の表記も保持されます。分割オプションと同様に `indent` で整形出力が
有効な場合のみ効果があり、1 行出力では常に 1 つのリテラルに結合されます。

分割オプションとの関係: 文字列の中身が CDN としてパースできる場合は `splitCdn` が
`preserveConcatenation` より優先されます。`splitNewline` は共存し、保持した各パートに
改行文字が含まれていればさらにそこで分割します。
`preserveComments` を併用すると、コメントのあるパートの区切りは `splitCdn` で
整形し直す場合も保持されます。

テキスト文字列を通常の `+` 連結として出力する場合 (`...` による省略や `modernConcat` を
使わない場合)、行末のコメントは行末に残ります。ただし、`+` は常にその区切りのコメントより
前に出力されるため、同じ区切りの中で行コメントの後に続くコメント
(`"a" // one` ⏎ `+ // two`) は独立した行に移ります。

```ts
import { CBOR } from '@cbortech/cbor';

CBOR.format('"a" + "b"');
// '"ab"'

CBOR.format('"a" + "b"', { indent: 2, preserveConcatenation: true });
// "a" +
//   "b"

CBOR.format("h'68' + b64'aQ'", {
  indent: 2,
  preserveConcatenation: true,
  preserveByteString: true,
});
// h'68' +
//   b64'aQ'
```

保持した連結を `+` ではなく draft-27 の `t1<<...>>` / `b1<<...>>` 記法で
出力するには、[文字列連結と不定長文字列](#文字列連結と不定長文字列) の
`modernConcat` を参照してください。

### app-string / -sequence 記法を保持する

一部の組み込み拡張(`dt`/`DT`、`ip`/`IP`)は同じ値に対して `prefix'...'`
(app-string)、`` prefix`...` ``(backtick app-string)、
`prefix<<...>>`(app-sequence)、生のタグリテラル(`N(...)`)の
いずれの記法もサポートしていますが、デフォルトでは `CBOR.format()` を呼ぶ
たびに解決済みの値から `prefix'...'` を再生成します。そのため
`` DT`1969-07-21T02:56:16Z` `` も `DT<<'1969-07-21T02:56:16Z'>>` も、生の
タグ記法 `1(1749772800)` さえも、すべて `DT'...'` 記法に正規化され、さら
に非正規な `DT'...'` の表記(例えば `Z` の代わりに `+00:00` を使った場合
など)も書き換えられます。`preserveAppPrefix` を指定すると、実際に使わ
れていた表記のまま保持します。`appPrefix: false` を同時に指定した場合は
効果がありません(どちらにせよ元の表記に関わらず生のタグ記法になるため)。
これらの記法からパースされていない値にも効果はありません。

RFC 3339 の文字列では正確に表せない `dt`/`DT` の値(`NaN`、`Infinity`、
`-0.0`、0000〜9999 年の範囲外、絶対値が 1 マイクロ秒未満の 0 以外の値)は、
通常の数値または `1(...)` として出力されます。
同様に、`IP'...'` から元に戻せないタグ 52/54 の内容(末尾のゼロやホスト
ビットが残ったプレフィックスなど)は、`52(...)`/`54(...)` のまま出力されます。
URI から元に戻せない `cri`/`CRI` の配列も、配列または `99(...)` のまま
出力されます。URI 中のパーセントエンコードされたバイトのうち UTF-8 でないものは、
配列の中でバイト文字列になります(draft-ietf-core-href の `text-or-pet`)。
たとえば `cri'/a%FF'` は `[true, [["a", h'ff']]]` です。同じ部分にある
エスケープされた区切り文字もバイト文字列になるため、`cri'/%FF%3B'`
(`[true, [[h'ff3b']]]`)は `cri'/%FF;'` と区別されます。
CRI はパスに `.` や `..` のセグメントを持てないため、URI 中のものは解決されます。
たとえば `cri'/a/../b'` は `[true, ["b"]]`、`cri'a/../../b'` は `[2, ["b"]]` です。
bignum が 10 進整数として出力されるのは最短のエンコードの場合だけで、
それ以外は `2(...)`/`3(...)` のまま出力されます。

```ts
import { CBOR } from '@cbortech/cbor';

CBOR.format('1(1749772800)');
// "DT'2025-06-13T00:00:00Z'"

CBOR.format('1(1749772800)', { preserveAppPrefix: true });
// "1(1749772800)"

CBOR.format("DT<<'1969-07-21T02:56:16Z'>>", { preserveAppPrefix: true });
// "DT<<'1969-07-21T02:56:16Z'>>"

CBOR.format('DT`1969-07-21T02:56:16Z`', { preserveAppPrefix: true });
// "DT`1969-07-21T02:56:16Z`"
```

### コメントを保持する

デフォルトでは、`CBOR.fromCDN()` はコメントを破棄し、`CBOR.format()` も
コメントを出力しません。`preserveComments: true` を指定すると、パース時に
コメントを取り込み、元々書かれていたマーカー(`#`・`//`・`/* */`・`/ /`)の
まま再出力します。

```ts
import { CBOR } from '@cbortech/cbor';

const text = '{ "a": 1 } # trailing comment';

CBOR.format(text, { indent: 2 });
// '{\n  "a": 1\n}'

CBOR.format(text, { indent: 2, preserveComments: true });
// '{\n  "a": 1\n} # trailing comment'
```

書かれていたマーカーを混在させたまま保持するのではなく、すべてのコメントの
マーカーを正規化したい場合は `comments` を使います — `'c-style'` は
`//` と `/* */`、`'cdn-style'` は `#` と `/ /` に正規化します。
`preserveComments: true` が指定されている場合は効果がありません(verbatim
が優先されます)。コメントを完全に削除するには `comments: 'strip'` を
明示的に指定するか(あるいは両方とも未指定のままにするか)します。

```ts
CBOR.format(text, { indent: 2, comments: 'c-style' });
// '{\n  "a": 1\n} // trailing comment'
```

`indent` を指定して整形出力する場合のみ効果があります。1 行出力では改行で
終端する必要がある行コメントの性質上、コメントは常に取り除かれます。

### 空行を保持する

デフォルトでは、`CBOR.format()` は配列・マップの要素間(および `(_ ...)`
のチャンク間)の空行を再シリアライズ時に取り除きます。`preserveBlankLines`
を指定すると、元のソースでその要素の前のどこかに空行があった場合、要素の
直前に空行を 1 行だけ再出力します。要素をパラグラフのようにまとめる元の
見た目を、フォーマット後も保てます。元の空行が何行連続していても、出力
されるのは常に 1 行だけです。判定は要素の位置だけに基づいており、
`preserveComments` は不要で、コメントを出力するかどうかにも影響されません。
`indent` を指定して整形出力する場合のみ効果があり、空行を保持する
コンテナは `inlineLeafContainers` が有効でも常に 1 要素 1 行で出力されます。
`preserveAll` にも含まれます。

```ts
import { CBOR } from '@cbortech/cbor';

const src = `[
  1,
  2,

  3
]`;

CBOR.format(src, { indent: 2 });
// [
//   1,
//   2,
//   3
// ]

CBOR.format(src, { indent: 2, preserveBlankLines: true });
// [
//   1,
//   2,
//
//   3
// ]
```

### 変更を最小限にとどめてフォーマットする

`preserveAll` を指定すると、すべての `preserve*` 系オプションが一括で
有効になります。たとえばエディタの保存時フォーマットのように、空白・
インデントだけを変更し、ほとんどのリテラルの元の表記には手を加えずに
CDN テキストを整形できます(bignum だけは例外です。上記の
`preserveNumberFormat` の説明を参照してください)。個別のオプションを
明示的に指定した場合(`false` も含む)は、そちらが `preserveAll` より
優先されます。

```ts
import { CBOR } from '@cbortech/cbor';

CBOR.format('{"a":0xff,"b":1.5_1,"c":b64\'aGk=\'}', {
  indent: 2,
  preserveAll: true,
});
// {
//   "a": 0xff,
//   "b": 1.5_1,
//   "c": b64'aGk='
// }
```

`CBOR.format()` は内部で `fromCDN()` と `toCDN()` の両方に同じオプション
を渡すため、このオプション一つで済みます。両者を別々に呼び出す場合は、
コメントはパース時に取り込んでおく必要があるため、`fromCDN()` 側にも
`preserveAll`(または `preserveComments`)を指定してください。

```ts
const item = CBOR.fromCDN(text, { preserveAll: true });
item.toCDN({ preserveAll: true, indent: 2 });
```

### CBOR / CDN / hex dump のバリデーション

`validate` は入力の well-formedness と validity を、例外を投げずにチェックします。
重複したマップキーなど回復可能な違反は例外にせず `warnings` に集約され、真に不正な
データのみ `error` として報告されます(CDN の構文エラーの場合は位置情報を保持した
`CdnSyntaxError`)。未登録のオプション拡張に一致する app-string prefix や、拡張が
未知のため無視されたエンコーディング指示子(`unk'a'_1`)などの情報ヒントは
`valid` に影響せず、`hints` に分けて集約されます。`type` で入力形式を指定します: `'cbor'`(デフォルト)、`'cdn'`、`'hex'`。

```ts
import { CBOR } from '@cbortech/cbor';

// CBOR バイト列 — キー "a" の重複は回復可能な違反
CBOR.validate(new Uint8Array([0xa2, 0x61, 0x61, 0x01, 0x61, 0x61, 0x02]), {
  type: 'cbor',
});
// { valid: false, count: 1, warnings: [{ message: 'duplicate map key at offset 4', offset: 4 }], hints: [] }

// CDN テキスト — well-formed な入力
CBOR.validate('{"a": 1}', { type: 'cdn' });
// { valid: true, count: 1, warnings: [], hints: [] }

// アノテーション付き hex dump テキスト — 長さ3の配列なのに要素が2つしかない
CBOR.validate('83  -- Array of length 3\n   01     -- 1\n   02     -- 2', {
  type: 'hex',
});
// { valid: false, count: 0, warnings: [], hints: [], error: Error(...) }
```

### 入れ子の深さを制限する

入れ子にできるのは 512 段までです。それより深い入力は、`strict: false` の場合も
含めてエラーになり、呼び出しスタックを使い切ることを防ぎます。配列、マップ、
タグ、埋め込み CBOR(`<<...>>`)をそれぞれ 1 段と数えます。上限は CBOR、CDN、
hex dump、JavaScript の値で共通で、自分自身を含む JavaScript の値もこの制限により
エラーになります。上限は `maxDepth` で変更できます。信頼できない入力では小さくする
こともできます。

```ts
import { CBOR } from '@cbortech/cbor';

CBOR.fromCDN('[[[1]]]', { maxDepth: 2 });
// CdnSyntaxError: ... items are nested more than 2 levels deep ...
```

上限を大きくすると、深い item に対する操作で呼び出しスタックを使い切り、JavaScript
エンジンのエラー(多くは `RangeError`)で失敗することがあります。何段まで処理できるかは
エンジンと item の内容によって異なり、1,000 段未満の場合もあります。

app-sequence は、それが表す値で数えます。たとえば `t1<<"a">>` は文字列なので、
段数に含みません。このような表記の入れ子には、別のより大きな上限があります。
既定では、app-sequence を約 190 段まで重ねられます。

CDDL スキーマで `.cbor` や `.cborseq` を指定したバイト文字列も、段数に含みません。
その内容の上限は、`maxDepth` と 512 段の大きいほうです。内容を検証する際にこの上限を
超えた場合は、ほかの選択肢を試さずに検証を中断します。

`strict: false` の `fromCDNSeq` では、CDN の解析中に深さの上限を超えると、ほかの
エラーと同様に、例外を投げずに `fatal: true` の警告を通知して終了します。

CDDL テキストの括弧の入れ子は 512 段までで、この上限は変更できません。

## AST を扱う

`CBOR.fromCBOR()`、`CBOR.fromCDN()`、`CBOR.fromJS()` は CBOR item を返します。
`CborTextString`、`CborByteString`、`CborArray`、`CborTag` などの具体的なノードクラスは、
extension 向けに `@cbortech/cbor/ast` から export されています。すべての item は次のメソッドを持ちます。

```ts
import { CBOR } from '@cbortech/cbor';
import { CborItem } from '@cbortech/cbor/ast';

const item = CBOR.fromCDN('{ "x": 1 }');
item satisfies CborItem;

const bytes = item.toCBOR();
const text = item.toCDN();
const value = item.toJS();
```

### AST としてパースしてからシリアライズする

```ts
import { CBOR } from '@cbortech/cbor';

const item = CBOR.fromCDN('[_ 1, 2, 3]');

console.log(item.toCDN());
// [_ 1,2,3]

console.log(item.toCBOR());
// Uint8Array(...)
```

### CBOR を AST としてデコードし、CDN として確認する

```ts
import { CBOR } from '@cbortech/cbor';

const item = CBOR.fromCBOR(new Uint8Array([0x83, 0x01, 0x02, 0x03]));

console.log(item.toCDN());
// [1,2,3]

console.log(item.toJS());
// [1, 2, 3]
```

## JSON に近い API

`CBOR.parse()` と `CBOR.stringify()` は、`JSON.parse()` と `JSON.stringify()` に近い感覚で使えるようにしています。

JSON と違い、CBOR では `undefined` も値として表現できます。
reviver や replacer で object entry や map entry を明示的に取り除きたい場合は、
`undefined` を返す代わりに `CBOR.OMIT` を使います。

### Reviver 関数

```ts
import { CBOR } from '@cbortech/cbor';

const value = CBOR.parse(
  '{"createdAt": "2026-05-06T00:00:00Z"}',
  (key, value) => {
    if (key === 'createdAt') return new Date(value);
    return value;
  }
);

console.log(value);
// { createdAt: 2026-05-06T00:00:00.000Z }
```

### Replacer 関数

```ts
import { CBOR } from '@cbortech/cbor';

const text = CBOR.stringify({ id: 1, password: 'secret' }, (key, value) =>
  key === 'password' ? CBOR.OMIT : value
);

console.log(text);
// {"id":1}
```

### Replacer のキー一覧

```ts
import { CBOR } from '@cbortech/cbor';

const text = CBOR.stringify(
  { id: 1, name: 'Alice', password: 'secret' },
  ['id', 'name'],
  2
);

console.log(text);
// {
//   "id": 1,
//   "name": "Alice"
// }
```

## デフォルトオプション

同じオプションを繰り返し使いたい場合は、`CBOR` インスタンスを作成します。

```ts
import { CBOR } from '@cbortech/cbor';

const cbor = new CBOR({
  extensions: [CBOR.dt_as_Date],
  indent: 2,
});

const value = cbor.parse("DT'2026-05-06T00:00:00Z'");

console.log(value);
// Date(...)

console.log(cbor.stringify({ value }));
// {
//   "value": DT'2026-05-06T00:00:00Z'
// }
```

## 日時

CDN の `dt'...'` と `DT'...'` リテラルは、デフォルトでパースできます。
JavaScript の `Date` オブジェクトとして扱いたい場合は `CBOR.dt_as_Date` を追加します。

```ts
import { CBOR } from '@cbortech/cbor';

const value = CBOR.parse("DT'2026-05-06T00:00:00Z'", {
  extensions: [CBOR.dt_as_Date],
});

console.log(value instanceof Date);
// true
```

```ts
import { CBOR } from '@cbortech/cbor';

const text = CBOR.stringify(new Date('2026-05-06T00:00:00Z'), {
  extensions: [CBOR.dt_as_Date],
});

console.log(text);
// DT'2026-05-06T00:00:00Z'
```

### 項目ごとのオプション上書き

`toJS()` の `itemOptions` は、各ノードが変換される直前にすべてのノードに対して呼ばれるため、
ドキュメントの一部だけを他と異なる方法で変換できます。そのノードとその子孫に適用する
オプションを部分的なオプションオブジェクトとして返すか、変更しない場合は `undefined` を
返します。`ctx.path` は配列インデックスとマップキーからなる列でノードを識別し、
ルートでは空になります。

同じノードに対して複数回呼ばれることがあります —— `reviver` も併用している場合、配列や
object-mode の map は各子要素を少なくとも2回変換します。1回は、先行する兄弟要素自身の
`reviver` 呼び出しから見える値を構築するため、もう1回は実際に保持される値を計算するため
です。このコールバックは `node`/`ctx` のみに依存する純粋関数として書き、呼ばれる回数には
依存しないようにしてください。

```ts
import { CBOR } from '@cbortech/cbor';

const item = CBOR.fromCDN(
  `{"date1": DT'2026-08-23T00:00:00Z', "date2": DT'2026-08-23T00:00:00Z'}`
);

const value = item.toJS({
  stripTags: true,
  itemOptions: (_node, ctx) =>
    ctx.path.length === 1 && ctx.path[0] === 'date1'
      ? { extensions: [CBOR.dt_as_Date] }
      : undefined,
});

console.log(value);
// { date1: Date(...), date2: 1787443200 }
```

`ToJSOptions` の `extensions` は `itemOptions` なしでも単体で機能し、ツリー全体を
再解釈できます —— デフォルトの `dt` extension でパースされた値も、`toJS()` に
`extensions` を渡すことで `dt_as_Date`（またはその逆）に変換し直せます。

`ctx.options` には、そのノードにおいて現在有効なオプション —— ルートのオプションに
祖先の `itemOptions` がすでに返した上書きをマージしたもの —— が渡されます。これにより、
コールバックはオプションを丸ごと置き換えるのではなく、現在の値を土台にして組み立てる
ことができます。

```ts
itemOptions: (_node, ctx) => ({
  extensions: [...(ctx.options.extensions ?? []), CBOR.dt_as_Date],
});
```

`toCDN()` にも同じ `itemOptions` オプションがあり、ドキュメントの一部だけを
他と異なる方法でフォーマットできます。

```ts
import { CBOR } from '@cbortech/cbor';

const item = CBOR.fromCDN('{"raw": 255, "count": 255}');

const text = item.toCDN({
  itemOptions: (_node, ctx) =>
    ctx.path.length === 1 && ctx.path[0] === 'raw'
      ? { intFormat: 'hex' }
      : undefined,
});

console.log(text);
// {"raw":0xff,"count":255}
```

`toCDN()` には `reviver` に相当するものがないため、それを理由に複数回呼ばれる
ことはありません —— ただし、ノードを囲むコンテナのレイアウトもそのノードの
オプションに依存するため、同じノードに対して複数回呼ばれることはあります。
こちらも純粋な関数として書いてください。

## 文字列連結と不定長文字列

draft-ietf-cbor-edn-literals-27(§3.5 / §3.6)の app-extension
`t1` / `b1` / `ilbs` / `ilts` は、デフォルトで有効です。

`t1<<...>>` と `b1<<...>>` は、(テキストまたはバイト)文字列の引数を左から
右へ結合し、1 つのテキスト文字列(`t1`)またはバイト文字列(`b1`)を
作ります。引数には省略記号(`...`)も使えます。

```ts
import { CBOR } from '@cbortech/cbor';

const text = CBOR.fromCDN('t1<<"Hello ", "world">>');
console.log(text.toCDN({ appPrefix: false }));
// "Hello world"

const bytes = CBOR.fromCDN("b1<<'Hello ', h'776f726c64'>>");
console.log(bytes.toCDN({ appPrefix: false }));
// 'Hello world'
```

`ilbs<<...>>` / `ilts<<...>>` は、引数 1 つにつき 1 チャンクの不定長
バイト列/テキスト文字列を作ります。各引数のエンコーディング指示子は
チャンクに引き継がれます。draft-26 で非推奨となった `(_ chunk, ...)`
streamstring 構文の置き換えですが、本ライブラリは従来構文の入力も
引き続き受理します。

```ts
import { CBOR } from '@cbortech/cbor';

const v = CBOR.fromCDN("ilbs<<'Hello ', 'world'>>");
console.log(v.toCDN({ appPrefix: false }));
// (_ 'Hello ','world')
```

### `t1`/`b1`/`ilbs`/`ilts` 記法を出力する

パース側はすでに `t1`/`b1`/`ilbs`/`ilts` 記法を受理しますが、`toCDN()` /
`CBOR.format()` はデフォルトではこれらを自ら出力しません。保持した連結
(`preserveConcatenation`)は従来どおり `+` で、不定長文字列は従来どおり
`(_ ...)` streamstring 形式でレンダリングされます。`modernConcat` と
`modernStreamSyntax` を `true` にすると draft-27 の記法での出力を選択でき
ます。どちらもデフォルトは `false`(従来構文)で、`appPrefix` が `false`
の場合は従来構文にフォールバックします。

```ts
import { CBOR } from '@cbortech/cbor';

CBOR.format('"a" + "b"', {
  indent: 2,
  preserveConcatenation: true,
  modernConcat: true,
});
// t1<<"a", "b">>

CBOR.format('(_ "a", "b")', { modernStreamSyntax: true });
// ilts<<"a","b">>
```

`modernConcat` は `...` による省略連結(§5.2)にも適用され、
`"a" + ... + "b"` は `t1<<"a", ..., "b">>` としてレンダリングされます。
通常の連結と異なり、これは `preserveConcatenation` の値に関わらず適用され
ます — 省略連結にはそもそも1つのリテラルに畳み込んだ状態が存在しないため
です。

> [!NOTE]
> どちらのオプションも `t1`/`b1`/`ilbs`/`ilts` のソースを従来記法に
> 変換するものではありません。`t1<<...>>`(や `ilbs<<...>>` など)
> からパースされた値は、`appPrefix` が `false` でなく、
> `encodingIndicators` が `'auto'`(どちらもデフォルト)であり、かつ
> ソースが単一行、または `indent` 指定時であれば、`modernConcat` /
> `modernStreamSyntax` の値に関わらずそのままの記法で出力されます。
> `encodingIndicators: 'always'`/`'never'` や `appPrefix: false` を指定
> した場合は、他の app-string 値と同様に正規化されます(例:
> `encodingIndicators: 'always'` では `t1<<"a", "b">>` が `"ab"_i` に
> なります)。また、複数行のソースは `indent` 未指定(1行出力)の場合、
> そのレイアウトを再現できないため正規化されます:
>
> ```ts
> CBOR.format('t1<<\n  "a",\n  "b"\n>>');
> // '"ab"' — indent未指定のため正規化される
> CBOR.format('t1<<\n  "a",\n  "b"\n>>', { indent: 2 });
> // 't1<<\n  "a",\n  "b"\n>>' — そのまま保持される
> ```
>
> 両オプションが影響するのは `+` チェーンや `(_ ...)` チャンク列から
> 再構築された値の出力のみです。

> [!NOTE]
> `t1` / `b1` という識別子は draft-27 でも暫定(provisional)と明記されて
> おり、CBOR ワーキンググループにより改名される可能性があります。

## float

16 進数のビットパターンを IEEE 754 浮動小数点値として解釈します
(draft-ietf-cbor-edn-literals-27 §3.8)。デフォルトで有効です。

```ts
import { CBOR } from '@cbortech/cbor';

const v = CBOR.fromCDN("float'7e00'");
console.log(v.toCDN({ appPrefix: false }));
// NaN

// バイト列から解釈する場合
const v2 = CBOR.fromCDN("float<<h'3f800000'>>");
console.log(v2.toCDN({ appPrefix: false }));
// 1.0_2
```

## オプション extension

このパッケージには、デフォルト有効ではないものの本体に同梱されている
extension があります。必要なものを `import` し、
`extensions` オプションに渡して使います。

### b32 / h32

[RFC 4648](https://www.rfc-editor.org/rfc/rfc4648) の Base32 エンコードによるバイト列リテラルです。
[RFC 8949](https://www.rfc-editor.org/rfc/rfc8949) §8 に記載があり、[draft-ietf-cbor-edn-literals](https://datatracker.ietf.org/doc/draft-ietf-cbor-edn-literals/27/) でも触れられています。

- `b32` — §6 Base32（`A–Z 2–7` アルファベット）
- `h32` — §7 Base32Hex（`0–9 A–V` アルファベット）

```ts
import { CBOR, b32, h32 } from '@cbortech/cbor';

const v1 = CBOR.fromCDN("b32'AEBAGBA'", { extensions: [b32] });
console.log(v1.toCDN({ appPrefix: false }));
// h'01020304'

const v2 = CBOR.fromCDN("h32'00P00'", { extensions: [h32] });
console.log(v2.toCDN({ appPrefix: false }));
// h'003200'
```

### same

`same<<expr, expr, ...>>` は、シーケンス内のすべての要素が同一の CBOR
バイト列になることを検証し、最初の要素を返す extension です。
[draft-bormann-cbor-edn-app-ext](https://datatracker.ietf.org/doc/draft-bormann-cbor-edn-app-ext/)
に記載があります。

```ts
import { CBOR, same } from '@cbortech/cbor';

const v = CBOR.fromCDN("same<<h'0102', h'0102'>>", { extensions: [same] });
console.log(v.toCDN({ appPrefix: false }));
// h'0102'

// 要素が 1 つでも有効（常にパスする）
const v2 = CBOR.fromCDN('same<<42>>', { extensions: [same] });
console.log(v2.toCDN({ appPrefix: false }));
// 42
```

---

追加の app-extension は別パッケージとして公開されています。必要なものを
インストールし、`extensions` オプションに渡して使います。

### hash

`hash` は [draft-ietf-cbor-edn-literals](https://datatracker.ietf.org/doc/draft-ietf-cbor-edn-literals/27/) §3.4 で定義された標準の app-extension です。
ハッシュアルゴリズムと値を `hash'algorithm:value'` の形式で表現します。
実装には外部の暗号ライブラリが必要なため、[@cbortech/hash-extension](https://www.npmjs.com/package/@cbortech/hash-extension) として
別パッケージで提供しています。

```bash
npm install @cbortech/hash-extension
```

```ts
import { CBOR } from '@cbortech/cbor';
import { hash } from '@cbortech/hash-extension';

const cbor = new CBOR({ extensions: [hash] });

const digest = cbor.parse(
  "hash'sha-256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='"
);
// Uint8Array(32) [227, 176, 196, 66, 152, 252, 28, 20, 154, 251, 244, 200,
//                 153, 111, 185, 36, 39, 174, 65, 228, 100, 155, 147, 76,
//                 164, 149, 153, 27, 120, 82, 184, 85]
```

### uuid

`uuid` はこのライブラリ独自の app-extension です。
[@cbortech/uuid-extension](https://www.npmjs.com/package/@cbortech/uuid-extension) として別パッケージで提供しています。

```bash
npm install @cbortech/uuid-extension
```

```ts
import { CBOR } from '@cbortech/cbor';
import { uuid } from '@cbortech/uuid-extension';

const cbor = new CBOR({ extensions: [uuid] });

const id = cbor.parse("uuid'550e8400-e29b-41d4-a716-446655440000'");
// Uint8Array(16) [85, 14, 132, 0, 226, 155, 65, 212, 167, 22, 68, 102, 85, 68, 0, 0]
```

### set / map

`SET` と `MAP` は、タグ付きの Set / Map 値を扱うための、このライブラリ独自の
app-extension です。
[@cbortech/set-map-extensions](https://www.npmjs.com/package/@cbortech/set-map-extensions)
としてまとめて別パッケージで提供しています。`SET<<[...]>>` は配列に CBOR tag
258 を付けた値、`MAP<<{...}>>` は map に CBOR tag 259 を付けた値を生成します。

```bash
npm install @cbortech/set-map-extensions
```

```ts
import { CBOR } from '@cbortech/cbor';
import { set, map } from '@cbortech/set-map-extensions';

const cbor = new CBOR({ extensions: [set, map] });

const roles = cbor.parse('SET<<["admin", "editor"]>>');
// Set { 'admin', 'editor' }

const scores = cbor.parse('MAP<<{"alice": 98, "bob": 72}>>');
// Map { 'alice' => 98, 'bob' => 72 }
```

## タグ

JavaScript 上で CBOR のタグ付き値を扱うには `CBOR.Tag` を使います。

```ts
import { CBOR } from '@cbortech/cbor';

const tagged = CBOR.Tag.set('hello', 42n);
const text = CBOR.stringify(tagged);

console.log(text);
// 42("hello")
```

```ts
import { CBOR } from '@cbortech/cbor';

const value = CBOR.parse('42("hello")');

console.log(CBOR.Tag.get(value));
// 42n

console.log(CBOR.Tag.getValue(value));
// "hello"
```

タグ情報が不要で、中身だけを通常の JavaScript 値として扱いたい場合は
`stripTags: true` を指定できます。

```ts
import { CBOR } from '@cbortech/cbor';

const value = CBOR.parse('42("hello")', { stripTags: true });

console.log(value);
// "hello"
```

## Simple 値

`false`、`true`、`null`、`undefined` 以外の CBOR simple value には `CBOR.Simple` を使います。

```ts
import { CBOR } from '@cbortech/cbor';

const text = CBOR.stringify(new CBOR.Simple(16));

console.log(text);
// simple(16)
```

```ts
import { CBOR } from '@cbortech/cbor';

const value = CBOR.parse('simple(16)');

console.log(value instanceof CBOR.Simple);
// true

console.log(value.value);
// 16
```

## マップ

デフォルトでは、テキストキーだけを持つ CBOR map は通常の JavaScript オブジェクトになります。

```ts
import { CBOR } from '@cbortech/cbor';

const value = CBOR.parse('{"a": 1, "b": 2}');

console.log(value);
// { a: 1, b: 2 }
```

文字列ではないキーや重複キーを保持したい場合は、`mapAs: 'entries'` を使います。

```ts
import { CBOR } from '@cbortech/cbor';

const entries = CBOR.parse('{1: "one", 1: "uno"}', {
  mapAs: 'entries',
});

console.log(entries instanceof CBOR.MapEntries);
// true

console.log(entries);
// [[1, "one"], [1, "uno"]]
```

`CBOR.MapEntries` は `CBOR.stringify()` や `CBOR.encode()` にそのまま渡せます。

```ts
import { CBOR } from '@cbortech/cbor';

const entries = new CBOR.MapEntries([1, 'one'], [1, 'uno']);

console.log(CBOR.stringify(entries));
// {1:"one",1:"uno"}
```

JavaScript の `Map` も CBOR の map に変換されます。キーの型は問いません。
[`map` 拡張](#set--map)を使うと、代わりにタグ付きの `MAP<<{...}>>` になります。

```ts
import { CBOR } from '@cbortech/cbor';

console.log(
  CBOR.stringify(
    new Map([
      [1, 'one'],
      [2, 'two'],
    ])
  )
);
// {1:"one",2:"two"}
```

`Set` と `Date` の変換には拡張が必要で、ない場合はエラーになります。
[`set` 拡張](#set--map)または [`CBOR.dt_as_Date`](#日時) を使ってください。

`Proxy` で包んだ `Map`・`Set`・`Date` は、元のオブジェクトを取り出してから変換してください。
`Proxy` で包むと、そのメソッドが動く場合でも、ライブラリが元の値を認識できない、または
読み取れないことがあります。その場合はエラーになるか、オブジェクト自身のプロパティだけが
変換されます。

## Hex Dump

`CBOR.toHex()` / `CBOR.fromHex()` がショートカット入口です（[クイック例](#cbor-バイト列から-hex-dump-へ) 参照）。
バイト範囲の取得や再エンコードなど AST レベルの操作が必要な場合は、`item.toHexDump()` / `CBOR.fromHexDump()` を直接使います。

```ts
import { CBOR } from '@cbortech/cbor';

const item = CBOR.fromCDN('[_ 1, [2, 3]]');
const dump = item.toHexDump();

console.log(dump);
// 9F        -- Start indefinite-length array
// ...
```

```ts
import { CBOR } from '@cbortech/cbor';

const item = CBOR.fromHexDump(`
83        -- Array of length 3
   01     -- 1
   02     -- 2
   03     -- 3
`);

console.log(item.toCDN());
// [1,2,3]
```

## トークナイズ

`@cbortech/cbor/cdn` サブパスからは、パーサが使用しているのと同じレキサーを
利用できます。シンタックスハイライターなど、パース挙動と厳密に一致する必要が
あるツール向けです。

```ts
import { tokenize, tokenizeLenient } from '@cbortech/cbor/cdn';

const { tokens, comments } = tokenize('[1, "ab"] # note');
// tokens: [{ type: 'LBRACKET', offset: 0, endOffset: 1, ... }, ...]

const lenient = tokenizeLenient('[1, "ab');
// 例外を投げません: 正常にスキャンできたトークンの後に、スキャン不能な
// 末尾全体を覆う ERROR トークンが 1 つ付き、失敗内容は lenient.error に
// 格納されます。
```

どちらも `{ sequence: true }` を渡すと、`fromCDNSeq()` と同じくテキストを
CDN Sequence として読みます。トークン間のレコードセパレータ(U+001E、RFC 7464)
は、エラーではなく空白として扱われます。

`fromCDN` / `parse` / `tokenize` が投げる構文エラーは `CdnSyntaxError`
(`SyntaxError` のサブクラスで、メインエントリからも export されています)の
インスタンスで、`offset`・`line`・`column`、判明している場合は `endOffset` を
保持します。

## CDDL

`@cbortech/cbor/cddl` サブパスには、CDDL のパーサ・コンパイラ・バリデータが
入っています。CDDL は CBOR データ構造を記述するスキーマ言語です。
コンパイル済みスキーマで、CBOR バイト列・CDN テキスト・`CborItem` AST を
検証できます。

```ts
import { CDDL } from '@cbortech/cbor/cddl';

const schema = CDDL.compile('point = { x: int, y: int }');

console.log(schema.validate('{"x": 12, "y": -3}').valid);
// true
```

検証は throw せず結果オブジェクトを返し、失敗時は入力内のパスと入力・
スキーマ双方のソース位置を報告します。既定では最初のルールを使い、`rule`
で別の非 generic 型ルールを指定できます。このほか `features`、`maxDepth`、
`maxSteps` を指定できます。`maxDepth`(既定値 256)は検証時に型をたどる深さの
上限で、[item を読み込むときの同名のオプション](#入れ子の深さを制限する)とは別の
ものです。大きな値を指定すると、呼び出しスタックを使い切ることがあります。
`maxSteps`(既定値 1,000,000)は 1 回の検証にかける処理量の上限です。`Infinity` を
指定すると無制限になりますが、スキーマによっては、小さな item でも検証に非常に長い
時間がかかることがあります。どちらも 0 以上の整数(`maxSteps` は `Infinity` も可)
以外を指定すると `RangeError` になります。

[RFC 8610](https://www.rfc-editor.org/rfc/rfc8610) の全 control operator と、
[RFC 9165](https://www.rfc-editor.org/rfc/rfc9165) の `.plus`、`.cat`、
`.feature` を実装しています。`.feature` の許可名は `features` オプションで
指定します。`.abnf` などの未対応演算子は `result.warnings` に報告され、
制約なしで判定されます。

メインの `CBOR` facade でも、`cddl` オプションにコンパイル済みスキーマ
または CDDL ソーステキストを渡して検証できます。

```ts
import { CBOR } from '@cbortech/cbor';

const value = CBOR.parse('{"x": 12, "y": -3}', {
  cddl: 'point = { x: int, y: int }',
});
// { x: 12, y: -3 }
```

`parse`・`decode`・`encode` などは不一致時に `CddlMismatchError` を throw
します。`CBOR.validate()` は代わりに `result.cddlErrors` へ収集します。
検証オプションは `cddlValidationOptions` で渡せます。`cddl` は
`new CBOR({ cddl: … })` のようにインスタンスのデフォルトにもできます。

スキーマを指定すると、スキーマ自体が要求するタグは JavaScript 側で省略
できます。`toJS()` は、prelude の `time = #6.1(number)` のような `#6.N(…)`
型に一致したタグを外し、`fromJS()` はタグのない値にそれを補います。

```ts
import { CBOR } from '@cbortech/cbor';

const cddl = 'event = { t: time }';

CBOR.parse(`{"t": DT'1969-07-21T02:56:16Z'}`, { cddl });
// { t: -14159024 }（Tag.symbol のない素の number）

CBOR.stringify({ t: -14159024 }, { cddl });
// {"t":DT'1969-07-21T02:56:16Z'}
```

タグを外すのは `fromJS()` で復元できる場合だけです。タグなしの値もその
位置で妥当な場合（`time / number`）や、スキーマがタグを要求しない場合
（`any`）はタグを残します。推論は、値がそのままではスキーマに一致しない
ときにだけ行います。すべてのタグを明示的に保持・要求するには
`implicitTags: false`（`ToJSOptions` と `FromJSOptions` のオプション）を
指定します。

`CDDL.compile()` は `CddlSyntaxError` または `CddlSemanticError` を throw
します。`{ strict: false }` を指定すると、意味上の問題を
`schema.warnings` に収集できます。コンパイル済みスキーマは
`schema.format()` で整形できます。同じサブパスから `tokenize`、
`tokenizeLenient`、`schema.ast`、`schema.rules` も利用できます。

## 公開 API

ドキュメント化している公開 export は次のとおりです。

- `CBOR`
- `CdnSyntaxError`
- `CddlMismatchError`(`cddl` オプションが throw。[CDDL](#cddl) 節を参照)

`CBOR` ファサードからは次にもアクセスできます。

- `CBOR.Tag`
- `CBOR.Simple`
- `CBOR.MapEntries`
- `CBOR.dt_as_Date`
- `CBOR.OMIT`

より低レベルの CDN トークナイズ API は `@cbortech/cbor/cdn`
(`tokenize`, `tokenizeLenient`, `TokenizeOptions`, `Token`, `TokenType`,
`EdnComment`)に、
AST ノードクラスは `@cbortech/cbor/ast` にあります。独自の表記を持つ拡張は、
`@cbortech/cbor/cdn` の `renderAppLiteral` を使うと、`preserveAppPrefix` などの
`toCDN()` のオプションに対応できます。

CDDL コンパイラは `@cbortech/cbor/cddl`
(`CDDL`, `CddlSchema`, `CddlSyntaxError`, `CddlSemanticError`,
`CddlMismatchError`, `tokenize`, `tokenizeLenient`, CDDL AST 型)に
あります。

## 準拠している仕様

- CBOR
  - [RFC 8949](https://www.rfc-editor.org/rfc/rfc8949)
- CBOR Sequences
  - [RFC 8742](https://www.rfc-editor.org/rfc/rfc8742)
- CDN (CBOR-EDN)
  - [draft-ietf-cbor-edn-literals-25](https://datatracker.ietf.org/doc/draft-ietf-cbor-edn-literals/25/)
  - [draft-ietf-cbor-edn-literals-27](https://datatracker.ietf.org/doc/draft-ietf-cbor-edn-literals/27/)
  - [draft-ietf-cbor-edn-e-ref-03](https://datatracker.ietf.org/doc/draft-ietf-cbor-edn-e-ref/03/)
- CDDL
  - [RFC 8610](https://www.rfc-editor.org/rfc/rfc8610)
  - [RFC 9682](https://www.rfc-editor.org/rfc/rfc9682)
  - [RFC 9165](https://www.rfc-editor.org/rfc/rfc9165)

補足:

- CDN は draft-27 に準拠しつつ、draft-25 の `(_ ...)` streamstring 構文と
  `+` による文字列連結構文も引き続きサポートしています。
- CDDL は RFC 8610 のすべての control operator と、RFC 9165 の `.plus`、
  `.cat`、`.feature` をサポートしています。
- RFC 9682 の更新内容である文字列リテラル文法(`\u{...}` を含む)、構文上の
  空データモデル(ルールなしのモデルはコンパイル時に意味エラー)、非リテラルの
  `#6.<type>` / `#7.<type>` head number に対応しています。コメントの `PCHAR`
  検証、単独 CR の改行、EOF で終わるコメントは、collected ABNF よりも意図的に
  寛容に受理します。
- draft-ietf-cbor-edn-e-ref の `e'...'` application extension を試験的に
  サポートしています(draft本文より狭いスコープで、整数リテラルに直接束縛された
  名前のみ対応 — 文字列定数や、他の定数への別名参照は解決できません)。

## ライセンス

Apache-2.0
