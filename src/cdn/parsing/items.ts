import { CborAppSeqResult } from '../../ast/CborAppSeqResult';
import { CborArray } from '../../ast/CborArray';
import { CborBigNint, CborBigUint } from '../../ast/CborBignum';
import { CborByteString } from '../../ast/CborByteString';
import { CborEllipsis } from '../../ast/CborEllipsis';
import { CborEmbeddedCBOR } from '../../ast/CborEmbeddedCBOR';
import { CborFloat } from '../../ast/CborFloat';
import { CborIndefiniteByteString } from '../../ast/CborIndefiniteByteString';
import { CborIndefiniteTextString } from '../../ast/CborIndefiniteTextString';
import type { AppSeqSourceFeatures, CborItem } from '../../ast/CborItem';
import { CborMap } from '../../ast/CborMap';
import { CborNint } from '../../ast/CborNint';
import { CborSimple } from '../../ast/CborSimple';
import { CborTag } from '../../ast/CborTag';
import { CborTextString } from '../../ast/CborTextString';
import { CborUint } from '../../ast/CborUint';
import { CborUnresolvedAppExt } from '../../ast/CborUnresolvedAppExt';
import {
  findTooDeep,
  isTooDeep,
  maxDepthOf,
  maxNotationDepthOf,
  mayBeTooDeep,
  tooDeepMessage,
} from '../../ast/nesting';
import {
  extensionResultsFor,
  type ExtensionResults,
} from '../../ast/float-literals';
import { rememberEncodings } from '../../ast/source-check';
import { nodeBehind } from '../../ast/without-float';
import { isDecodeError } from '../../cbor/decoder';
import { maxForEncodingWidth, type EncodingWidth } from '../../cbor/encode';
import { isLongerThan } from '../../cbor/length';
import { b32, h32 } from '../../extensions/b32';
import {
  isDefaultExtension,
  readsFloatLiterals,
} from '../../extensions/builtins';
import cbordata, { parseTagAt } from '../../extensions/cbordata';
import { float } from '../../extensions/float';
import type {
  CborExtension,
  DecodeWarning,
  FromCBOROptions,
  ParseWarning,
} from '../../types';
import {
  float16BitsToFloat64,
  float64ToFloat16Bits,
} from '../../utils/float16';
import { LineIndex } from '../../utils/lines';
import { CdnSyntaxError } from '../errors';
import { pushAll } from '../../utils/arrays';
import { canonicalEncodingWidth } from '../serializing/indicators';
import type { Token, Tokenizer } from '../tokenizer';
import {
  collectContentEncodingEdits,
  LiteralFeatures,
  SourceComments,
  setSourceSpan,
} from './notation';
import { parseBigInt, parseFloatToken, parseIntegerRaw } from './numbers';
import { errorAt, positioned } from './positions';
import { ParserState } from './state';
import {
  decodeBytesToken,
  isBytesToken,
  parseBytesConcat,
  parseHexElidedConcat,
  parseString,
} from './strings';

/**
 * A blank line is a line containing only whitespace between two other lines
 * — i.e. two newlines with nothing but horizontal whitespace between them.
 * Applied to the raw gap between one container entry and the next
 * (comments and all), so a blank line is detected regardless of whether it
 * sits before, after, or inside a leading comment block.
 */
const BLANK_LINE_RE = /\r?\n[ \t]*\r?\n/;

function hasFloatSource(item: CborItem): item is CborFloat {
  return item instanceof CborFloat && item.ednSource !== undefined;
}

function hasBlankLineBetween(
  text: string,
  start: number,
  end: number
): boolean {
  return BLANK_LINE_RE.test(text.slice(start, end));
}

export class CDNParser {
  /**
   * What extensions other than the default ones have made, and content that was
   * decoded from bytes. The items in there have no positions in the text.
   */
  private _customItems: CborItem[] = [];

  /** Nodes that keep source text of all that they contain. */
  private _nodesWithSource: CborItem[] = [];

  /** For what custom extensions return, if `float'...'` can't be read. */
  private _results: ExtensionResults | undefined;

  /** Those of the current top-level item. */
  private _comments!: SourceComments;

  private readonly t: Tokenizer;

  constructor(private readonly state: ParserState) {
    this.t = state.t;
  }

  parse(): CborItem {
    const value = this._parseItem();
    if (this.state.options.allowTrailing) return value;
    const next = this.t.peek();
    if (next.type !== 'EOF') {
      this.state.warnOrFail(
        `unexpected token after value: ${JSON.stringify(next.value)}`,
        next
      );
      // Reached only in non-strict mode (warnOrFail throws in strict mode).
      // Scan the rest of the input so that hard lexer errors in the trailing
      // content (e.g. unterminated strings) still throw regardless of the
      // strict setting.
      while (this.t.peek().type !== 'EOF') this.t.consume();
      // Drain the pending warnings into the returned value's AST node so they
      // are visible to callers that inspect node.warnings directly.
      this.state.moveWarningsTo(value);
    }
    return value;
  }

  parseValue(): CborItem {
    const start = this.t.peek().offset;
    const depth = this.state.depth;
    const notationDepth = this.state.notationDepth;
    const isInArguments = this.state.isInArguments;
    const node = this._parseValueNode();
    this._results?.addRead(node);
    this.state.depth = depth;
    this.state.notationDepth = notationDepth;
    this.state.isInArguments = isInArguments;
    this.state.skipBareUnderscore();
    this.state.moveWarningsTo(node);
    node.start = start;
    node.end = this.t.lastEndOffset;
    return node;
  }

  /** Parse the next item of a sequence. */
  parseNext(): CborItem {
    this.state.hintedPrefixes.clear();
    return this._parseItem();
  }

  /** Parse a top-level item. */
  private _parseItem(): CborItem {
    this._nodesWithSource = [];
    this.state.depth = 0;
    this.state.notationDepth = 0;
    this.state.deepest = 0;
    this.state.isInArguments = false;
    this._customItems = [];
    this._results = extensionResultsFor(this.state.extensionOptions);
    this._comments = new SourceComments(this.t.comments);
    const node = this.parseValue();
    this._comments.keep();
    if (
      mayBeTooDeep(
        this.state.deepest,
        this._customItems.length > 0,
        this.state.options
      )
    )
      this._checkDepth(node);
    rememberEncodings(this._nodesWithSource);
    return this._results?.finish(node) ?? node;
  }

  /** To be called for a node that has got `source`, from the input. */
  private _keepsSource(node: CborItem, source: string): void {
    node = nodeBehind(node);
    this._nodesWithSource.push(node);
    this._results?.keepSource(node, source);
  }

  /** For a float that `ext` has returned. */
  private _setFloatSource(
    result: CborFloat,
    source: string,
    ext: CborExtension
  ): void {
    result.ednSource = source;
    result._sourceWasSet();
    // What `float` returns can tell by itself whether it was changed
    if (ext !== float) this._keepsSource(result, source);
  }

  /**
   * Apply the indicator after an app-string or app-sequence to its `result`.
   * Returns whether that is a float with a source that it still agrees with,
   * such as the inner one in `same<<float'3c00'>>`, but not with a `_2` after it.
   */
  private _applyIndicator(
    result: CborItem,
    width: EncodingWidth,
    tok: Token
  ): boolean {
    const before = result instanceof CborFloat ? result.precision : undefined;
    this.state.applyEiToResult(result, width, tok);
    return hasFloatSource(result) && result.precision === before;
  }

  /**
   * To be called before `ext` is, which gets `content` if it is for a tag. Any
   * but the default ones can change all items that it has got so far.
   */
  private _expectChanges(ext: CborExtension, content?: CborItem): void {
    const isCustom = !isDefaultExtension(ext);
    if (isCustom) this._results?.expectChanges();
    // Others can be called for what is in `24(h'...')`
    if (isCustom || (ext === cbordata && content instanceof CborByteString))
      this.state.forgetItems();
  }

  private _featuresOf(item: CborItem): AppSeqSourceFeatures | undefined {
    return (this.state.literalFeatures ??= new LiteralFeatures()).of(item);
  }

  /** To be called for the `result` that `ext` has returned. */
  private _addResult(result: CborItem, ext: CborExtension): CborItem {
    if (!isDefaultExtension(ext)) {
      this._results?.add(result);
      this._customItems.push(result);
      // It may be an item that was in the arguments, and has got a source now
      this.state.forgetItems();
    }
    return result;
  }

  /** Check the levels of the encoding that `enter()` doesn't know of. */
  private _checkDepth(node: CborItem): void {
    const maxDepth = maxDepthOf(this.state.options);
    if (!isTooDeep(node, maxDepth)) return;
    const { source } = this.t;
    const offset =
      findTooDeep(node, maxDepth, this._customItems) ?? node.start!;
    const line = new LineIndex(source).lineAt(offset);
    const column = offset - source.lastIndexOf('\n', offset - 1);
    throw new CdnSyntaxError(tooDeepMessage(maxDepth), {
      offset,
      line,
      column: offset === 0 ? 1 : column,
    });
  }

  private _parseValueNode(): CborItem {
    const tok = this.t.peek();
    switch (tok.type) {
      case 'INTEGER':
        return this.parseIntegerOrTag();
      case 'FLOAT':
        return this.parseFloat();
      case 'TSTR':
      case 'RAWSTRING':
        return parseString(this.state);
      case 'BYTES_HEX':
      case 'SQSTR':
      case 'BYTES_B64': {
        this.t.consume();
        return parseBytesConcat(
          this.state,
          decodeBytesToken(this.state, tok),
          tok.type,
          tok.raw,
          tok.offset,
          tok.endOffset
        );
      }
      case 'EMPTY_INDEF_BYTES':
        this.t.consume();
        return new CborIndefiniteByteString([]);
      case 'EMPTY_INDEF_TEXT':
        this.t.consume();
        return new CborIndefiniteTextString([]);
      case 'TRUE':
        this.t.consume();
        return new CborSimple(21);
      case 'FALSE':
        this.t.consume();
        return new CborSimple(20);
      case 'NULL':
        this.t.consume();
        return new CborSimple(22);
      case 'UNDEFINED':
        this.t.consume();
        return new CborSimple(23);
      case 'SIMPLE':
        return this.parseSimple();
      case 'LBRACKET':
        return this.parseArray();
      case 'LBRACE':
        return this.parseMap();
      case 'LPAREN':
        return this.parseIndefGroup();
      case 'LT_LT':
        return this.parseEmbeddedCBOR();
      case 'APP_STRING': {
        this.t.consume();
        // Consume optional encoding indicator (e.g. float'fe00'_2).
        let appStrEw: EncodingWidth | undefined;
        let appStrEiRaw = '';
        if (this.t.peek().type === 'ENCODING_INDICATOR') {
          const eiTok = this.state.consumeSuffixIndicator();
          appStrEw = this.state.resolveEncodingWidth(eiTok.value, eiTok);
          appStrEiRaw = eiTok.raw;
        }
        const ext = this.state.extByPrefix.get(tok.appPrefix!);
        if (!ext?.parseAppString) {
          if (!ext) this.state.hintMissingExtension(tok.appPrefix!, tok);
          if (this.state.unresolvedExtension === 'cpa999')
            return new CborUnresolvedAppExt(tok.appPrefix!, [
              new CborTextString(tok.value),
            ]);
          this.state.fail(
            `unknown app-string extension: ${JSON.stringify(tok.appPrefix)}`,
            tok
          );
        }
        {
          const warnsBefore = this.state.pendingWarnings.length;
          try {
            this._expectChanges(ext);
            const result = ext.parseAppString(
              tok.appPrefix!,
              tok.value,
              this.state.extOnError(tok),
              appStrEw !== undefined ? { encodingWidth: appStrEw } : undefined
            );
            // Generic EI post-processing: apply encoding indicator when the
            // extension didn't handle it itself (e.g. dt'...'_2).
            const hasSource =
              appStrEw === undefined
                ? hasFloatSource(result)
                : this._applyIndicator(result, appStrEw, tok);
            if (ext.preserveAppSeqSource === 'optional') {
              // Same rationale as the APP_SEQUENCE case below: tack the
              // source onto the same result node so preserveAppPrefix can
              // round-trip prefix`...` (and non-canonical prefix'...')
              // spellings without changing the node's class/identity.
              result.appSeqSource = tok.raw + appStrEiRaw;
              setSourceSpan(result, tok.offset, tok.endOffset);
              this._keepsSource(result, result.appSeqSource);
              return this._addResult(result, ext);
            }
            // Its source is one that the extension has chosen
            if (result instanceof CborAppSeqResult)
              this._nodesWithSource.push(nodeBehind(result));
            // Propagate ednSource so preserveByteString / appPrefix round-trips correctly.
            // instanceof narrows the type; getPrototypeOf excludes subclasses like CborIpExt.
            if (
              result instanceof CborByteString &&
              Object.getPrototypeOf(result) === CborByteString.prototype &&
              result.ednSource === undefined
            )
              return new CborByteString(result.value, {
                ednEncoding: result.ednEncoding,
                encodingWidth: result.encodingWidth,
                ednSource: tok.raw + appStrEiRaw,
                // A prefix name alone can't say which comment syntax (if
                // any) this content actually uses: a user extension may be
                // registered under the same prefix as a built-in (`ext`
                // here is whichever one actually resolved — see the
                // registration order in the constructor). Only strip
                // comments from preserveByteString's spelling when `ext` is
                // provably the specific built-in b32/h32 object.
                ednCommentSyntax:
                  ext === b32 || ext === h32 ? 'in-string' : undefined,
              });
            if (result instanceof CborFloat && !hasSource) {
              setSourceSpan(result, tok.offset, tok.endOffset);
              this._setFloatSource(result, tok.raw + appStrEiRaw, ext);
            }
            return this._addResult(result, ext);
          } catch (e) {
            if (this.state.options.strict !== false) throw errorAt(e, tok);
            if (this.state.pendingWarnings.length === warnsBefore)
              this.state.warn(e instanceof Error ? e.message : String(e), tok);
            return new CborUnresolvedAppExt(tok.appPrefix!, [
              new CborTextString(tok.value),
            ]);
          }
        }
      }
      case 'APP_SEQUENCE': {
        const commentStartIndex = this.t.comments.length;
        // Without an extension for it, or if that fails with `strict: false`,
        // it becomes `999([prefix, [...]])`
        if (this.state.extByPrefix.has(tok.appPrefix!)) {
          this.state.enterNotation(tok, 3);
          this.state.isInArguments = true;
        } else this.state.enter(tok, 3);
        this.t.consume();
        const items: CborItem[] = [];
        while (this.t.peek().type !== 'GT_GT') {
          if (this.t.peek().type === 'EOF') {
            this.t.throwHeldError();
            this.state.fail(`unterminated ${tok.appPrefix!}<<...>>`, tok);
          }
          if (items.length > 0) {
            if (this.t.peek().type === 'COMMA') {
              this.t.consume();
              if (this.t.peek().type === 'GT_GT') break; // trailing comma
            } else if (this.t.peek().offset === this.t.lastEndOffset) {
              this.state.warnOrFail(
                '<<...>> items must be separated by "," or whitespace',
                this.t.peek()
              );
            }
          }
          items.push(this.parseValue());
        }
        this.state.expect('GT_GT');
        const bracketsEnd = this.t.lastEndOffset;
        let seqEw: EncodingWidth | undefined;
        let seqEiTok: Token | undefined;
        if (this.t.peek().type === 'ENCODING_INDICATOR') {
          seqEiTok = this.state.consumeSuffixIndicator();
          seqEw = this.state.resolveEncodingWidth(seqEiTok.value, seqEiTok);
        }
        const seqExt = this.state.extByPrefix.get(tok.appPrefix!);
        if (!seqExt) {
          this.state.hintMissingExtension(tok.appPrefix!, tok);
          if (this.state.unresolvedExtension === 'cpa999')
            return new CborUnresolvedAppExt(tok.appPrefix!, items);
          this.state.fail(
            `unknown app-string extension: ${JSON.stringify(tok.appPrefix)}`,
            tok
          );
        }
        if (!seqExt.parseAppSequence)
          this.state.fail(
            `app-string extension ${JSON.stringify(tok.appPrefix)} does not support <<...>> form`,
            tok
          );
        {
          const warnsBefore = this.state.pendingWarnings.length;
          try {
            this._expectChanges(seqExt);
            const result = seqExt.parseAppSequence(
              tok.appPrefix!,
              items,
              this.state.extOnError(tok)
            );
            const hasSource =
              seqEw === undefined
                ? hasFloatSource(result)
                : this._applyIndicator(result, seqEw, seqEiTok ?? tok);
            // Comments before the indicator are not part of the notation
            const rawSource =
              this.t.source.slice(tok.offset, bracketsEnd) +
              (seqEiTok?.raw ?? '');
            if (seqExt.preserveAppSeqSource === 'optional') {
              // Tack the source onto the same result node (preserving its
              // class/identity) rather than wrapping it; the node's own
              // _toCDN() decides whether to use it (see preserveAppPrefix).
              result.appSeqSource = rawSource;
              setSourceSpan(result, tok.offset, bracketsEnd);
              this._keepsSource(result, rawSource);
              this._comments.setOn(
                result,
                commentStartIndex,
                tok.offset,
                bracketsEnd
              );
              // Exact split point for adjustAppSeqIndicator to strip the
              // sole inner item's own indicator by position rather than by
              // pattern-matching text near '>>' (which whitespace, a
              // trailing comma, or a comment between the item and '>>'
              // would defeat).
              if (items.length === 1) {
                if (items[0].end !== undefined)
                  result.appSeqInnerEnd = items[0].end - tok.offset;
                result.appSeqSourceFeatures = this._featuresOf(items[0]);
              }
            } else if (result instanceof CborFloat) {
              if (!hasSource) {
                setSourceSpan(result, tok.offset, bracketsEnd);
                this._setFloatSource(result, rawSource, seqExt);
              }
            } else if (seqExt.preserveAppSeqSource) {
              const wrapped = new CborAppSeqResult(
                this._addResult(result, seqExt),
                rawSource
              );
              setSourceSpan(wrapped, tok.offset, bracketsEnd);
              this._keepsSource(wrapped, rawSource);
              return wrapped;
            }
            return this._addResult(result, seqExt);
          } catch (e) {
            if (this.state.options.strict !== false) throw errorAt(e, tok);
            if (this.state.pendingWarnings.length === warnsBefore)
              this.state.warn(e instanceof Error ? e.message : String(e), tok);
            return new CborUnresolvedAppExt(tok.appPrefix!, items);
          }
        }
      }
      case 'ELLIPSIS': {
        this.t.consume();
        if (this.t.peek().type !== 'PLUS') return new CborEllipsis();
        return this._parseChainAfterEllipsis(tok);
      }
      case 'BYTES_HEX_ELIDED': {
        this.t.consume();
        return parseHexElidedConcat(this.state, tok);
      }
      default:
        this.state.fail(`unexpected token: ${JSON.stringify(tok.value)}`, tok);
    }
  }

  /**
   * Whether the next token is the `(` of a tag, after its number was consumed.
   * In `[1 (_ 'a')]` it starts the next item instead. `1 (2)` is an error, but
   * has no other meaning and is read as a tag with `strict: false`.
   */
  private _peekTagParen(): boolean {
    const tok = this.t.peek();
    return (
      tok.type === 'LPAREN' &&
      (tok.offset === this.t.lastEndOffset || !this.t.parenStartsChunks())
    );
  }

  private parseIntegerOrTag(): CborItem {
    const commentStartIndex = this.t.comments.length;
    const tok = this.t.consume(); // INTEGER
    const { numStr, rawSuffix } = parseIntegerRaw(tok.value);
    let tagIndicatorStart =
      rawSuffix !== undefined ? tok.endOffset - 2 : tok.endOffset;
    let tagIndicatorEnd = tok.endOffset;
    // Hex/octal/binary literals return before the suffix check in the tokenizer,
    // so their encoding indicator arrives as a separate ENCODING_INDICATOR token.
    let encodingWidth =
      rawSuffix !== undefined
        ? this.state.resolveEncodingWidth(rawSuffix, tok)
        : this.state.consumeEncodingIndicator(undefined, (eiTok) => {
            tagIndicatorStart = eiTok.offset;
            tagIndicatorEnd = eiTok.endOffset;
          });
    const n = parseBigInt(numStr);
    // tok.raw keeps a leading '+' that tok.value drops (e.g. "+42" → value
    // "42", raw "+42"); mirror the same suffix stripping applied to numStr
    // so the preserved spelling matches what the user actually wrote.
    const ednSource = rawSuffix !== undefined ? tok.raw.slice(0, -2) : tok.raw;

    // Out-of-range integers become bignum tags per RFC 8949 §3.4.3.
    // Tag numbers must fit in uint64, so a value > UINT64_MAX before '(' is an error.
    if (n > 0xffff_ffff_ffff_ffffn) {
      if (this._peekTagParen())
        this.state.fail('tag number exceeds maximum uint64', tok);
      // No indicator is wide enough
      if (encodingWidth !== undefined)
        this.state.validateEncodingFit(n, encodingWidth, tok);
      return new CborBigUint(n);
    }
    if (n < -(0xffff_ffff_ffff_ffffn + 1n)) {
      if (encodingWidth !== undefined)
        this.state.validateEncodingFit(-(n + 1n), encodingWidth, tok);
      return new CborBigNint(n);
    }

    // Validate that the value fits in the requested encoding width.
    // For nint, the CBOR argument is abs(n)−1 (e.g. -1 → 0, -24 → 23).
    if (encodingWidth !== undefined) {
      const storedValue = n >= 0n ? n : -(n + 1n);
      encodingWidth = this.state.validateEncodingFit(
        storedValue,
        encodingWidth,
        tok
      );
    }

    const intNode =
      n >= 0n
        ? new CborUint(n, { encodingWidth, ednSource })
        : new CborNint(n, { encodingWidth, ednSource });

    // integer followed by '(' → tagged data item
    if (this._peekTagParen()) {
      if (!(intNode instanceof CborUint))
        this.state.fail('tag number must be non-negative', tok);
      this.state.checkNoSpaceBefore(this.t.peek());
      this.state.enter(tok);
      this.t.consume(); // (
      // Rescue setup warnings before content's parseValue() drains them into the content node.
      const setupWarnings = this.state.pendingWarnings.splice(0);
      const content = this.parseValue();
      this.state.expect('RPAREN');
      const tagNum = intNode.value;
      const ext = this.state.extByTag.get(tagNum);
      if (ext?.parseTag) {
        // Reported outside of the hook, so that what `onWarning` throws isn't
        // taken for an error of the hook. The offsets are of bytes that the
        // content denotes, not of the text.
        const violations: DecodeWarning[] = [];
        const reportViolations = () => {
          for (const { message } of violations) this.state.warn(message, tok);
        };
        let result: CborItem | undefined;
        try {
          const options: FromCBOROptions = {
            ...this.state.extensionOptions,
            strict: this.state.options.strict,
            silent: this.state.options.silent,
            // Whether the extension that it is an argument of takes it, and
            // so how deep it ends up, is only known in the end
            maxDepth: this.state.isInArguments
              ? maxNotationDepthOf(this.state.options)
              : this.state.options.maxDepth,
            onWarning: (w) => violations.push(w),
          };
          const depth = this.state.isInArguments
            ? this.state.notationDepth
            : this.state.depth;
          this._expectChanges(ext, content);
          result = parseTagAt(
            ext,
            tagNum,
            content,
            options,
            depth,
            this._results
          );
          if (result && ext === cbordata && content instanceof CborByteString)
            this._customItems.push(result);
        } catch (e) {
          reportViolations();
          // Invalid bytes in `24(h'...')`
          if (ext === cbordata && isDecodeError(e)) throw positioned(e, tok);
          throw errorAt(e, tok);
        }
        reportViolations();
        // Kept as bytes. The tag made below has the warnings with their
        // positions in the text.
        if (
          ext === cbordata &&
          result instanceof CborTag &&
          result.content === content
        )
          result = undefined;
        if (result !== undefined) {
          if (result instanceof CborTag) {
            if (
              encodingWidth !== undefined &&
              result.encodingWidth === undefined
            )
              result.encodingWidth = encodingWidth;
            if (result.ednSource === undefined) result.ednSource = ednSource;
            if (
              ext.preserveAppSeqSource === 'optional' &&
              result.appSeqSource === undefined
            ) {
              // Raw tag notation (e.g. 1(1749772800)) is itself a spelling
              // that preserveAppPrefix should be able to keep instead of
              // upgrading it to regenerated DT'...' notation.
              result.appSeqSource = this.t.source.slice(
                tok.offset,
                this.t.lastEndOffset
              );
              this._keepsSource(result, result.appSeqSource);
              setSourceSpan(result, tok.offset, this.t.lastEndOffset);
              this._comments.setOn(
                result,
                commentStartIndex,
                tok.offset,
                this.t.lastEndOffset
              );
              const tagWidth =
                result.encodingWidth ?? canonicalEncodingWidth(result.tag);
              const contentEdits = collectContentEncodingEdits(
                this.t.source,
                tok.offset,
                // As parsed; `cri` makes a new array from it
                content
              );
              result.appSeqEncodingEdits = [
                {
                  start: tagIndicatorStart - tok.offset,
                  end: tagIndicatorEnd - tok.offset,
                  always: `_${tagWidth}`,
                  never: '',
                },
                ...(contentEdits ?? []),
              ];
              if (contentEdits === undefined)
                result.appSeqEncodingEditsComplete = false;
              result.appSeqSourceFeatures = this._featuresOf(content);
            }
          }
          if (setupWarnings.length > 0) {
            result.warnings ??= [];
            result.warnings.push(...setupWarnings);
          }
          return this._addResult(result, ext);
        }
      }
      const tagResult = new CborTag(tagNum, content, {
        encodingWidth,
        ednSource,
      });
      if (setupWarnings.length > 0) {
        tagResult.warnings ??= [];
        tagResult.warnings.push(...setupWarnings);
      }
      return tagResult;
    }
    return intNode;
  }

  private parseFloat(): CborItem {
    const tok = this.t.consume(); // FLOAT
    let indicatorTok = tok;
    let text = tok.value;
    let literalSource = tok.raw;
    // Usually a part of the token, unless blank space (an error) is before it.
    // Looking further may throw, so what is wrong with the token goes first.
    if (
      !/_[0-7i]$/.test(tok.value) &&
      this.t.peek().type === 'ENCODING_INDICATOR'
    ) {
      indicatorTok = this.state.consumeSuffixIndicator();
      text += indicatorTok.raw;
      literalSource += indicatorTok.raw;
    }
    // Only an indicator that no float can have is reported by this
    const { value, precision } = parseFloatToken(text, (msg) =>
      this.state.warnOrFail(msg, indicatorTok)
    );
    if (precision === 'half' || precision === 'single') {
      const roundTripped =
        precision === 'half'
          ? float16BitsToFloat64(float64ToFloat16Bits(value))
          : Math.fround(value);
      const lossless =
        Object.is(value, roundTripped) || (isNaN(value) && isNaN(roundTripped));
      if (!lossless)
        this.state.warnOrFail(
          `${value} cannot be exactly represented as ${precision === 'half' ? 'f16 (_1)' : 'f32 (_2)'}; use _3 or remove the indicator`,
          tok
        );
    }
    // tok.raw keeps a leading '+' that tok.value drops (e.g. "+1.5" → value
    // "1.5", raw "+1.5"; likewise "+Infinity" → value "Infinity").
    const node = new CborFloat(value, { precision, literalSource });
    if (Number.isNaN(value) && !readsFloatLiterals(this.state.extensionOptions))
      node._avoidLiteral();
    return node;
  }

  /**
   * Parse what follows a leading `...` up to the end of the `+` chain. A string
   * literal takes the rest of the chain with it, by the rules for its kind, and
   * its fragments become those of this elision: `... + "a" + ...` has three.
   * Besides that, any value is accepted, e.g. `... + [1]`.
   */
  private _parseChainAfterEllipsis(first: Token): CborEllipsis {
    const items: CborItem[] = [];
    // Everything comes after an explicit `+`, except within `h'xx...yy'`
    const realBoundary: boolean[] = [];
    // Those of nodes that this one takes the place of
    const warnings: ParseWarning[] = [];
    const pushEllipsis = (tok: Token) => {
      const node = new CborEllipsis();
      node.start = tok.offset;
      node.end = tok.endOffset;
      items.push(node);
      realBoundary.push(true);
      return node;
    };
    pushEllipsis(first);
    this.state.enter(first, 2); // 888([...])
    while (this.t.peek().type === 'PLUS') {
      this.t.consume(); // +
      const next = this.t.peek();
      if (next.type === 'ELLIPSIS') {
        const ellipsis = pushEllipsis(this.t.consume());
        this.state.skipBareUnderscore();
        this.state.moveWarningsTo(ellipsis);
        continue;
      }
      const isLiteral =
        next.type === 'TSTR' ||
        next.type === 'RAWSTRING' ||
        next.type === 'BYTES_HEX_ELIDED' ||
        isBytesToken(next.type);
      const node = this.parseValue();
      if (
        isLiteral &&
        node instanceof CborEllipsis &&
        node.content instanceof CborArray
      ) {
        node.content.items.forEach((item, i) => {
          items.push(item);
          realBoundary.push(i === 0 || (node.realBoundary?.[i] ?? true));
        });
        if (node.warnings) pushAll(warnings, node.warnings);
      } else {
        items.push(node);
        realBoundary.push(true);
      }
    }
    pushAll(this.state.pendingWarnings, warnings);
    return new CborEllipsis(items, realBoundary);
  }

  private parseSimple(): CborSimple {
    this.t.consume(); // 'simple'
    const open = this.t.peek();
    if (open.type === 'LPAREN') this.state.checkNoSpaceBefore(open);
    this.state.expect('LPAREN');
    const numTok = this.t.peek();
    if (numTok.type !== 'INTEGER')
      this.state.fail(
        `expected integer inside simple(), got ${JSON.stringify(numTok.value)}`,
        numTok
      );
    this.t.consume();
    const { numStr } = parseIntegerRaw(numTok.value);
    const n = Number(parseBigInt(numStr));
    if (n < 0 || n > 255)
      this.state.fail(`simple value ${numStr} is out of range (0–255)`, numTok);
    if (n >= 24 && n <= 31)
      this.state.warnOrFail(
        `simple value ${numStr} is reserved (24–31) and has no valid encoding`,
        numTok
      );
    this.state.expect('RPAREN');
    return new CborSimple(n, { ednSource: numTok.raw })._setArgumentStart(
      numTok.offset
    );
  }

  private parseEmbeddedCBOR(): CborEmbeddedCBOR {
    this.state.enter(this.t.peek());
    this.t.consume(); // <<
    const items: CborItem[] = [];
    while (this.t.peek().type !== 'GT_GT') {
      if (items.length > 0) {
        if (this.t.peek().type === 'COMMA') {
          this.t.consume();
          if (this.t.peek().type === 'GT_GT') break; // trailing comma
        } else if (this.t.peek().offset === this.t.lastEndOffset) {
          this.state.warnOrFail(
            '<<...>> items must be separated by "," or whitespace',
            this.t.peek()
          );
        }
      }
      items.push(this.parseValue());
    }
    this.state.expect('GT_GT');
    let encodingWidth: EncodingWidth | undefined;
    if (this.t.peek().type === 'ENCODING_INDICATOR') {
      const eiTok = this.state.consumeSuffixIndicator();
      encodingWidth = this.state.resolveEncodingWidth(eiTok.value, eiTok);
      if (
        encodingWidth !== undefined &&
        !this._fitsEmbedded(items, encodingWidth, eiTok)
      )
        encodingWidth = undefined;
    }
    return new CborEmbeddedCBOR(items, { encodingWidth });
  }

  /** `validateEncodingFit()` for the length of `<<...>>` with `items`. */
  private _fitsEmbedded(
    items: readonly CborItem[],
    width: EncodingWidth,
    eiTok: Token
  ): boolean {
    // No text is long enough for 4 GiB, but what an extension returns can be.
    // More than `_3` allows can't be encoded at all.
    if (width === 3 || (width === 2 && this.state.hasOnlyDefaultExtensions))
      return true;
    const max = Number(maxForEncodingWidth(width));
    const known = (this.state.knownLengths ??= new WeakMap());
    if (!isLongerThan(items, max, known)) return true;
    this.state.warnOrFail(
      `content of more than ${max} bytes does not fit in encoding indicator _${width}`,
      eiTok
    );
    return false;
  }

  /** Parses what may follow the `[` or `{` that was consumed: `_`, `_1`, ... */
  private _parseContainerIndicator(): {
    indefiniteLength: boolean;
    encodingWidth?: EncodingWidth;
    eiTok?: Token;
  } {
    const tok = this.t.peek();
    if (tok.type !== 'UNDERSCORE' && tok.type !== 'ENCODING_INDICATOR')
      return { indefiniteLength: false };
    this.state.checkNoSpaceBefore(tok);
    this.t.consume();
    let encodingWidth: EncodingWidth | undefined;
    const indefiniteLength = tok.type === 'UNDERSCORE' || tok.value === '7';
    if (!indefiniteLength)
      encodingWidth = this.state.resolveEncodingWidth(tok.value, tok);
    else if (tok.type === 'ENCODING_INDICATOR')
      this.state.warnOrFail(
        'encoding indicator _7 is non-standard; use _ to indicate indefinite length',
        tok
      );
    this.state.checkSpaceAfterIndicator(tok);
    return {
      indefiniteLength,
      encodingWidth,
      eiTok: indefiniteLength ? undefined : tok,
    };
  }

  private parseArray(): CborArray {
    this.state.enter(this.t.peek());
    this.t.consume(); // [
    const { indefiniteLength, eiTok, ...indicator } =
      this._parseContainerIndicator();
    let { encodingWidth } = indicator;
    // Rescue setup warnings before inner parseValue() calls drain them into child nodes.
    const setupWarnings = this.state.pendingWarnings.splice(0);
    const items: CborItem[] = [];
    let blankLineBoundary = this.t.lastEndOffset;
    while (this.t.peek().type !== 'RBRACKET') {
      if (items.length > 0) {
        if (this.t.peek().type === 'COMMA') {
          this.t.consume();
          if (this.t.peek().type === 'RBRACKET') break; // trailing comma
        } else if (this.t.peek().offset === this.t.lastEndOffset) {
          this.state.warnOrFail(
            'array items must be separated by "," or whitespace',
            this.t.peek()
          );
        }
      }
      const item = this.parseValue();
      if (hasBlankLineBetween(this.t.source, blankLineBoundary, item.start!))
        item.blankLineBefore = true;
      blankLineBoundary = item.end!;
      items.push(item);
    }
    this.state.expect('RBRACKET');
    if (encodingWidth !== undefined && eiTok !== undefined) {
      encodingWidth = this.state.validateEncodingFit(
        BigInt(items.length),
        encodingWidth,
        eiTok
      );
      // validateEncodingFit may add to pendingWarnings; outer parseValue() flushes those.
    }
    const arrayResult = new CborArray(items, {
      indefiniteLength,
      encodingWidth,
    });
    if (setupWarnings.length > 0) {
      arrayResult.warnings ??= [];
      arrayResult.warnings.push(...setupWarnings);
    }
    return arrayResult;
  }

  private parseMap(): CborMap {
    this.state.enter(this.t.peek());
    this.t.consume(); // {
    const { indefiniteLength, eiTok, ...indicator } =
      this._parseContainerIndicator();
    let { encodingWidth } = indicator;
    // Rescue setup warnings before inner parseValue() calls drain them into child nodes.
    const setupWarnings = this.state.pendingWarnings.splice(0);
    const entries: [CborItem, CborItem][] = [];
    let blankLineBoundary = this.t.lastEndOffset;
    while (this.t.peek().type !== 'RBRACE') {
      if (entries.length > 0) {
        if (this.t.peek().type === 'COMMA') {
          this.t.consume();
          if (this.t.peek().type === 'RBRACE') break; // trailing comma
        } else if (this.t.peek().offset === this.t.lastEndOffset) {
          this.state.warnOrFail(
            'map entries must be separated by "," or whitespace',
            this.t.peek()
          );
        }
      }
      const key = this.parseValue();
      if (hasBlankLineBetween(this.t.source, blankLineBoundary, key.start!))
        key.blankLineBefore = true;
      this.state.expect('COLON');
      const val = this.parseValue();
      blankLineBoundary = val.end!;
      entries.push([key, val]);
    }
    this.state.expect('RBRACE');
    if (encodingWidth !== undefined && eiTok !== undefined) {
      encodingWidth = this.state.validateEncodingFit(
        BigInt(entries.length),
        encodingWidth,
        eiTok
      );
    }
    const mapResult = new CborMap(entries, { indefiniteLength, encodingWidth });
    if (setupWarnings.length > 0) {
      mapResult.warnings ??= [];
      mapResult.warnings.push(...setupWarnings);
    }
    return mapResult;
  }

  /** Parses `(_ chunk, chunk, ...)` — indefinite byte or text string. */
  private parseIndefGroup():
    CborIndefiniteByteString | CborIndefiniteTextString {
    const open = this.t.consume(); // (
    const next = this.t.peek();
    const hasIndicator =
      next.type === 'UNDERSCORE' || next.type === 'ENCODING_INDICATOR';
    if (hasIndicator) this.state.checkNoSpaceBefore(next);
    if (next.type === 'UNDERSCORE') {
      this.t.consume(); // _
    } else if (next.type === 'ENCODING_INDICATOR' && next.value === '7') {
      this.t.consume(); // _7 — alias for _, but non-standard
      const msg7 =
        'encoding indicator _7 is non-standard; use _ to indicate indefinite length';
      this.state.warnOrFail(msg7, next);
    } else if (next.type === 'ENCODING_INDICATOR') {
      // _0–_6: not meaningful here; warn and drop, then parse chunks
      const tok = this.t.consume();
      const msg = `encoding indicator _${tok.value} is not valid in an indefinite string group; use _`;
      this.state.warnOrFail(msg, tok);
    } else if (next.type !== 'RPAREN') {
      // No indicator at all — warn that _ is expected, then parse chunks
      const msg =
        'indefinite string group is missing _ after (; interpreting as (_ ...)';
      this.state.warnOrFail(msg, next);
      // Do not consume — the next token is the first chunk
    }
    if (hasIndicator) this.state.checkSpaceAfterIndicator(next);

    // Rescue any warnings emitted above from pendingWarnings before inner
    // parseValue() calls for each chunk drain them into the wrong node.
    const setupWarnings = this.state.pendingWarnings.splice(0);

    this.state.enterNotation(open, 1);
    const chunks: CborItem[] = [];
    // Where the first chunk is, and the first of another type than that one
    let firstTok = open;
    let mixedTok: Token | undefined;
    let blankLineBoundary = this.t.lastEndOffset;
    while (this.t.peek().type !== 'RPAREN') {
      if (chunks.length > 0) {
        if (this.t.peek().type === 'COMMA') {
          this.t.consume();
          if (this.t.peek().type === 'RPAREN') break; // trailing comma
        } else if (this.t.peek().offset === this.t.lastEndOffset) {
          this.state.warnOrFail(
            'indefinite string chunks must be separated by "," or whitespace',
            this.t.peek()
          );
        }
      }
      const chunkTok = this.t.peek();
      const chunk = this.parseValue();
      if (hasBlankLineBetween(this.t.source, blankLineBoundary, chunk.start!))
        chunk.blankLineBefore = true;
      blankLineBoundary = chunk.end!;
      chunks.push(chunk);
      if (chunks.length === 1) firstTok = chunkTok;
      else if (
        chunk instanceof CborByteString !==
          chunks[0] instanceof CborByteString ||
        chunk instanceof CborTextString !== chunks[0] instanceof CborTextString
      )
        mixedTok ??= chunkTok;
    }
    this.state.expect('RPAREN');

    if (chunks.length === 0)
      this.state.fail(
        'empty indefinite group (_ ) is ambiguous; use \'\'_ for bytes or ""_ for text',
        open
      );

    const first = chunks[0];
    // All chunks must be the same type — mixing byte and text strings is
    // a SyntaxError per draft §4.3.
    if (first instanceof CborByteString) {
      const byteChunks = chunks.map((c, i) => {
        if (c instanceof CborByteString) return c;
        this.state.fail(
          `indefinite byte string chunk ${i} must be a byte string, not a text string`,
          mixedTok
        );
      });
      const result = new CborIndefiniteByteString(byteChunks);
      if (setupWarnings.length > 0) result.warnings = setupWarnings;
      return result;
    }
    if (first instanceof CborTextString) {
      const textChunks = chunks.map((c, i) => {
        if (c instanceof CborTextString) return c;
        this.state.fail(
          `indefinite text string chunk ${i} must be a text string, not a byte string`,
          mixedTok
        );
      });
      const result = new CborIndefiniteTextString(textChunks);
      if (setupWarnings.length > 0) result.warnings = setupWarnings;
      return result;
    }
    this.state.fail(
      'indefinite group chunks must be byte strings or text strings',
      firstTok
    );
  }
}
