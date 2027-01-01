import { CborArray } from '../../ast/CborArray';
import { CborByteString } from '../../ast/CborByteString';
import { CborEmbeddedCBOR } from '../../ast/CborEmbeddedCBOR';
import { CborFloat, type FloatPrecision } from '../../ast/CborFloat';
import { CborIndefiniteString } from '../../ast/CborIndefiniteString';
import type { CborItem } from '../../ast/CborItem';
import { CborMap } from '../../ast/CborMap';
import { CborNint } from '../../ast/CborNint';
import { CborTag } from '../../ast/CborTag';
import { CborUnresolvedAppExt } from '../../ast/CborUnresolvedAppExt';
import { CborTextString } from '../../ast/CborTextString';
import { CborUint } from '../../ast/CborUint';
import {
  maxDepthOf,
  maxNotationDepthOf,
  tooDeepMessage,
} from '../../ast/nesting';
import { maxForEncodingWidth, type EncodingWidth } from '../../cbor/encode';
import { isLongerThan, type KnownLengths } from '../../cbor/length';
import {
  isDefaultExtension,
  resolveBuiltinExtensions,
} from '../../extensions/builtins';
import type { CborExtension, FromCDNOptions, ParseWarning } from '../../types';
import {
  float16BitsToFloat64,
  float64ToFloat16Bits,
} from '../../utils/float16';
import { textEncoder } from '../../utils/utf8';
import { CdnSyntaxError } from '../errors';
import { pushAll } from '../../utils/arrays';
import type { Token, TokenType, Tokenizer } from '../tokenizer';
import { MISSING_EXTENSION_HINTS } from './hints';
import type { LiteralFeatures } from './notation';
import { syntaxErrorAt, tokenPosition } from './positions';

/** Tokens that no item starts with. */
export const NOT_AN_ITEM: ReadonlySet<TokenType> = new Set<TokenType>([
  'RBRACKET',
  'RBRACE',
  'RPAREN',
  'GT_GT',
  'COMMA',
  'COLON',
  'PLUS',
  'UNDERSCORE',
  'ENCODING_INDICATOR',
  'EOF',
]);

type ExtensionOptions = Pick<
  FromCDNOptions,
  'extensions' | 'builtinExtensions'
>;

/**
 * What all of the parser needs: the tokens, reporting what is wrong with them,
 * the limits for nesting, and encoding indicators.
 */
export class ParserState {
  /**
   * The options for what else reads items, as in `24(h'...')`. They are copies,
   * so that these are the extensions that `hasOnlyDefaultExtensions` is about,
   * whatever happens to the arrays, or to the options.
   */
  readonly extensionOptions: ExtensionOptions;

  /** Lookup from app-prefix → extension (user extensions override built-ins). */
  readonly extByPrefix: Map<string, CborExtension>;

  /** Lookup from tag number → extension. */
  readonly extByTag: Map<bigint, CborExtension>;

  readonly unresolvedExtension: 'cpa999' | 'error';

  /** How many containers the current value is in for certain. */
  depth = 0;

  /**
   * How much notation it is in, with at least as many levels as there are in
   * the encoding, and the most there was.
   */
  notationDepth = 0;
  deepest = 0;

  /** Whether it is within the arguments of an extension, `t1<<…>>`. */
  isInArguments = false;

  /** What is known of items, for as long as nobody could have changed one. */
  knownLengths: KnownLengths | undefined;
  literalFeatures: LiteralFeatures | undefined;

  /** Whether no other extension than the default ones can make an item. */
  readonly hasOnlyDefaultExtensions: boolean;

  /** Warnings accumulated during the current parseValue() call. */
  pendingWarnings: ParseWarning[] = [];

  /** What `onWarning()` threw, in an object as it can be anything. */
  private _thrownByCaller: { readonly error: unknown } | undefined;

  /**
   * Where the last thing is that must not be written again: an indicator that
   * was reported and isn't in the result, or a `... + 1`.
   */
  staleSourceOffset = -1;

  /** Prefixes for which a missing-extension hint has already been emitted. */
  readonly hintedPrefixes = new Set<string>();

  constructor(
    readonly t: Tokenizer,
    /** Without the extensions, which are only read once. */
    readonly options: Omit<FromCDNOptions, keyof ExtensionOptions>
  ) {
    this.extByPrefix = new Map();
    this.extByTag = new Map();
    maxDepthOf(options);
    this.unresolvedExtension = options.unresolvedExtension ?? 'cpa999';
    const { builtinExtensions: builtin, extensions: own } =
      options as ExtensionOptions;
    this.extensionOptions = {
      builtinExtensions: builtin && [...builtin],
      extensions: own && [...own],
    };
    const extensions = [
      ...resolveBuiltinExtensions(this.extensionOptions.builtinExtensions),
      ...(this.extensionOptions.extensions ?? []),
    ];
    for (const ext of extensions) {
      for (const prefix of ext.appStringPrefixes ?? [])
        this.extByPrefix.set(prefix, ext);
      for (const tag of ext.tagNumbers ?? []) this.extByTag.set(tag, ext);
    }
    this.hasOnlyDefaultExtensions = extensions.every(isDefaultExtension);
    this.t.onEscapeWarning = (msg, offset, line, col, endOffset) => {
      const w: ParseWarning = {
        message: msg,
        offset,
        line,
        column: col,
        endOffset,
      };
      this.pendingWarnings.push(w);
      if (!this._callOnWarning(w) && !this.options.silent)
        console.warn(
          `CDN strict violation at line ${line}, column ${col}: ${msg}`
        );
      if (this.options.strict !== false)
        throw new CdnSyntaxError(msg, { offset, line, column: col, endOffset });
    };
  }

  /**
   * To be called whenever the caller's code is about to run, or that of an
   * extension: it can have any item that an extension has returned, or got.
   */
  forgetItems(): void {
    if (this.hasOnlyDefaultExtensions) return;
    this.knownLengths = undefined;
    this.literalFeatures = undefined;
  }

  /**
   * Whether there is something in the notation from `tok` on that must not be
   * written again. Its source must not be kept then, as `toCDN()` would do that.
   */
  hasStaleSourceSince(tok: Token): boolean {
    return this.staleSourceOffset >= tok.offset;
  }

  /** `warnOrFail()` for an indicator at `tok` that isn't used. */
  ignoreIndicator(msg: string, tok: Token): void {
    this.staleSourceOffset = tok.offset;
    this.warnOrFail(msg, tok);
  }

  /** Returns whether there is an `onWarning()`. */
  private _callOnWarning(warning: ParseWarning): boolean {
    if (!this.options.onWarning) return false;
    this.forgetItems();
    this.callCaller(() => this.options.onWarning!(warning));
    return true;
  }

  /** Calls `callback`, which is the caller's code, for `isThrownByCaller()`. */
  callCaller(callback: () => void): void {
    try {
      callback();
    } catch (error) {
      this._thrownByCaller = { error };
      throw error;
    }
  }

  /**
   * Whether `error` is on its way from `onWarning()` to the caller. It must not
   * be taken for one of the input, or of an extension.
   */
  isThrownByCaller(error: unknown): boolean {
    return (
      this._thrownByCaller !== undefined &&
      Object.is(this._thrownByCaller.error, error)
    );
  }

  /**
   * To be called when an extension has returned, or has thrown an error of its
   * own: if `onWarning()` threw one before, the extension has caught that.
   */
  forgetThrownByCaller(): void {
    this._thrownByCaller = undefined;
  }

  moveWarningsTo(node: CborItem): void {
    if (this.pendingWarnings.length === 0) return;
    node.warnings ??= [];
    pushAll(node.warnings, this.pendingWarnings);
    this.pendingWarnings = [];
  }

  /** A `_` after a value is an error, but doesn't matter if not strict. */
  skipBareUnderscore(): void {
    if (this.t.peek().type !== 'UNDERSCORE') return;
    const tok = this.t.consume();
    this.ignoreIndicator(
      'bare _ is not a valid encoding indicator; use _0, _1, _2, _3, or _i',
      tok
    );
  }

  /**
   * Go into the container that starts at `tok`, until `parseValue()` is done
   * with it. `levels` is how many there are in the encoding.
   */
  enter(tok: Token, levels = 1): void {
    this.enterNotation(tok, levels);
    // An extension may take only a part of its arguments, or none
    if (this.isInArguments) return;
    this.depth += levels;
    const maxDepth = maxDepthOf(this.options);
    if (this.depth > maxDepth) this.fail(tooDeepMessage(maxDepth), tok);
  }

  /** The same for one that isn't a level of the encoding, or may not be. */
  enterNotation(tok: Token, levels: number): void {
    this.notationDepth += levels;
    const max = maxNotationDepthOf(this.options);
    if (this.notationDepth > max)
      this.fail(`notation is nested more than ${max} levels deep`, tok);
    if (this.notationDepth > this.deepest) this.deepest = this.notationDepth;
  }

  /**
   * Consume an ENCODING_INDICATOR token if present.
   * Validates the indicator type (reserved/indefinite), and when
   * `getStoredValue` is supplied also checks that the value fits in the
   * requested encoding width.  The stored value is computed lazily — only
   * when an indicator is actually present — so callers can pass e.g. a
   * UTF-8 byte-length computation without paying for it on every string.
   */
  consumeEncodingIndicator(
    getStoredValue?: () => bigint,
    onToken?: (token: Token) => void
  ): EncodingWidth | undefined {
    if (this.t.peek().type === 'ENCODING_INDICATOR') {
      const tok = this.consumeSuffixIndicator();
      onToken?.(tok);
      let ew = this.resolveEncodingWidth(tok.value, tok);
      if (ew !== undefined && getStoredValue !== undefined) {
        ew = this.validateEncodingFit(getStoredValue(), ew, tok);
      }
      return ew;
    }
    return undefined;
  }

  /** Consumes the encoding indicator after a number or a string. */
  consumeSuffixIndicator(): Token {
    this.checkNoSpaceBefore(this.t.peek());
    return this.t.consume();
  }

  /**
   * Report blank space or comments before `tok`, the next token, where the
   * grammar (draft-ietf-cbor-edn-literals-27 §6.1) allows none.
   */
  checkNoSpaceBefore(tok: Token): void {
    if (tok.offset === this.t.lastEndOffset) return;
    this.warnOrFail(
      `whitespace and comments are not allowed before ${JSON.stringify(tok.raw)}`,
      tok
    );
  }

  /**
   * Report an item right after `indicator`, the consumed one that follows an
   * opening bracket. Whatever can't start an item is either the closing bracket
   * or an error of its own, which blank space wouldn't solve.
   */
  checkSpaceAfterIndicator(indicator: Token): void {
    const next = this.t.peek();
    if (next.offset !== this.t.lastEndOffset || NOT_AN_ITEM.has(next.type))
      return;
    this.warnOrFail(
      `${JSON.stringify(indicator.raw)} must be followed by whitespace or a comment`,
      next
    );
  }

  expect(type: TokenType): Token {
    const tok = this.t.consume();
    if (tok.type !== type)
      this.fail(
        `expected ${type}, got ${tok.type} (${JSON.stringify(tok.value)})`,
        tok
      );
    return tok;
  }

  /** Apply an encoding indicator to a parsed app-string / app-sequence result. */
  applyEiToResult(result: CborItem, ew: EncodingWidth, tok: Token): void {
    if (result instanceof CborUnresolvedAppExt) {
      // It is a tag, but the indicator isn't meant for the number of that.
      // Valid notation, so no violation: indicators have to be accepted, with a
      // warning if ignored (draft-ietf-cbor-edn-literals-27 §4).
      this.staleSourceOffset = tok.offset;
      this._hint(
        `encoding indicator _${ew} of an unresolved app-extension literal is ignored`,
        tok
      );
    } else if (result instanceof CborFloat) {
      const targetPrec: FloatPrecision | undefined =
        ew === 1
          ? 'half'
          : ew === 2
            ? 'single'
            : ew === 3
              ? 'double'
              : undefined;
      if (targetPrec === undefined) {
        this.ignoreIndicator(
          `encoding indicator _${ew} is not valid for a float; use _1, _2, or _3`,
          tok
        );
      } else if (result.precision !== targetPrec) {
        if (targetPrec !== 'double') {
          const rt =
            targetPrec === 'half'
              ? float16BitsToFloat64(float64ToFloat16Bits(result.value))
              : Math.fround(result.value);
          if (!Object.is(rt, result.value) && !isNaN(result.value))
            this.warnOrFail(
              `${result.value} cannot be exactly represented as ${targetPrec === 'half' ? 'float16 (_1)' : 'float32 (_2)'}`,
              tok
            );
        }
        result._applyWidth(targetPrec);
      }
    } else if (result instanceof CborUint) {
      if (result.encodingWidth === undefined) {
        const ewv = this.validateEncodingFit(result.value, ew, tok);
        if (ewv !== undefined) result.encodingWidth = ewv;
      }
    } else if (result instanceof CborNint) {
      if (result.encodingWidth === undefined) {
        const ewv = this.validateEncodingFit(result.argument, ew, tok);
        if (ewv !== undefined) result.encodingWidth = ewv;
      }
    } else if (result instanceof CborByteString) {
      if (result.encodingWidth === undefined) {
        const ewv = this.validateEncodingFit(
          BigInt(result.value.length),
          ew,
          tok
        );
        if (ewv !== undefined) result.encodingWidth = ewv;
      }
    } else if (result instanceof CborTextString) {
      if (result.encodingWidth === undefined) {
        const ewv = this.validateEncodingFit(
          BigInt(textEncoder.encode(result.value).length),
          ew,
          tok
        );
        if (ewv !== undefined) result.encodingWidth = ewv;
      }
    } else if (result instanceof CborArray) {
      if (result.encodingWidth === undefined) {
        const ewv = this.validateEncodingFit(
          BigInt(result.items.length),
          ew,
          tok
        );
        if (ewv !== undefined) result.encodingWidth = ewv;
      }
    } else if (result instanceof CborMap) {
      if (result.encodingWidth === undefined) {
        const ewv = this.validateEncodingFit(
          BigInt(result.entries.length),
          ew,
          tok
        );
        if (ewv !== undefined) result.encodingWidth = ewv;
      }
    } else if (result instanceof CborTag) {
      // Per draft-ietf-cbor-edn-literals-27 §4.1, the EI applies to
      // the tag number, not to the content (e.g. 1_1(4711) → 2-byte tag).
      if (result.encodingWidth === undefined) {
        const ewv = this.validateEncodingFit(result.tag, ew, tok);
        if (ewv !== undefined) result.encodingWidth = ewv;
      }
    } else if (result instanceof CborEmbeddedCBOR) {
      if (
        result.encodingWidth === undefined &&
        this.fitsEmbedded(result.items, ew, tok)
      )
        result.encodingWidth = ew;
    } else if (result instanceof CborIndefiniteString) {
      // It has no length that could be encoded with that width. As in
      // `same<<[_ 1]>>_1`, that it is indefinite takes precedence; draft-27
      // §3.6 calls an indicator after `ilbs<<...>>` pointless, not invalid.
    } else {
      this.ignoreIndicator(
        `encoding indicator _${ew} is not applicable to this app-string result type`,
        tok
      );
    }
  }

  /**
   * Validate that `storedValue` fits in the given encoding width.
   * Returns `ew` if valid; warns and returns `undefined` if not (throws in strict mode).
   * `storedValue` is the CBOR argument: the integer itself for uint/tag, `abs(n)−1` for nint,
   * the byte-length for strings, or the item count for arrays/maps.
   */
  validateEncodingFit(
    storedValue: bigint,
    ew: EncodingWidth,
    tok: Token
  ): EncodingWidth | undefined {
    const max = maxForEncodingWidth(ew);
    if (storedValue <= max) return ew;
    const label = ew === 'i' ? '_i (max 23)' : `_${ew} (max ${max})`;
    const msg = `value ${storedValue} does not fit in encoding indicator ${label}`;
    this.ignoreIndicator(msg, tok);
    return undefined;
  }

  /** `validateEncodingFit()` for the length of `<<...>>` with `items`. */
  fitsEmbedded(
    items: readonly CborItem[],
    width: EncodingWidth,
    eiTok: Token
  ): boolean {
    // No text is long enough for 4 GiB, but what an extension returns can be.
    // More than `_3` allows can't be encoded at all.
    if (width === 3 || (width === 2 && this.hasOnlyDefaultExtensions))
      return true;
    const max = Number(maxForEncodingWidth(width));
    const known = (this.knownLengths ??= new WeakMap());
    if (!isLongerThan(items, max, known)) return true;
    this.ignoreIndicator(
      `content of more than ${max} bytes does not fit in encoding indicator _${width}`,
      eiTok
    );
    return false;
  }

  resolveEncodingWidth(raw: string, tok: Token): EncodingWidth | undefined {
    if (raw === '4' || raw === '5' || raw === '6') {
      const ai = Number(raw) + 24; // 28, 29, or 30 — reserved in RFC 8949
      const msg = `encoding indicator _${raw} (AI ${ai}) is reserved and not valid`;
      this.ignoreIndicator(msg, tok);
      return undefined;
    }
    if (raw === '7') {
      const msg =
        'indefinite-length encoding (_7) is not valid here; use [_ ...] or {_ ...} for indefinite collections';
      this.ignoreIndicator(msg, tok);
      return undefined;
    }
    if (raw === 'i') return 'i';
    return Number(raw) as EncodingWidth; // '0'–'3' → 0–3
  }

  /** Builds the onError callback passed to extension parseAppString/parseAppSequence. */
  extOnError(tok: Token): (msg: string) => void {
    return (msg: string) => this.warnOrFail(msg, tok);
  }

  /**
   * Record a strict violation: always emits a ParseWarning, and in strict
   * mode (the default) also throws a SyntaxError at the token's location.
   */
  warnOrFail(msg: string, tok?: Token): void {
    if (tok?.type === 'EOF') this.t.throwHeldError();
    this.warn(msg, tok);
    // Not `fail()`: what was reported is what has to be thrown
    if (this.options.strict !== false) throw syntaxErrorAt(msg, tok);
  }

  /**
   * Emit a one-time, non-fatal hint when a known opt-in extension prefix
   * (b32, h32, float, same, hash, uuid) is used without the corresponding
   * extension registered. Never throws and does not attach node warnings;
   * parsing continues with the usual unresolved-extension handling.
   */
  hintMissingExtension(prefix: string, tok: Token): void {
    const hint = MISSING_EXTENSION_HINTS.get(prefix);
    if (hint === undefined || this.hintedPrefixes.has(prefix)) return;
    this.hintedPrefixes.add(prefix);
    this._hint(
      `app-string prefix '${prefix}' requires an extension that is not enabled; ${hint}`,
      tok
    );
  }

  /** Report something that isn't a violation. */
  private _hint(message: string, tok: Token): void {
    const warning = { message, ...tokenPosition(tok), hint: true };
    if (!this._callOnWarning(warning) && !this.options.silent) {
      console.warn(`CDN: ${message}`);
    }
  }

  warn(msg: string, tok?: Token): void {
    const warning: ParseWarning = { message: msg };
    if (tok !== undefined) Object.assign(warning, tokenPosition(tok));
    this.pendingWarnings.push(warning);
    if (!this._callOnWarning(warning) && !this.options.silent) {
      const loc = tok ? ` at line ${tok.line}, column ${tok.col}` : '';
      console.warn(`CDN strict violation${loc}: ${msg}`);
    }
  }

  fail(msg: string, tok?: Token): never {
    // Whatever is missing, the reason is what can't be read
    if (tok?.type === 'EOF') this.t.throwHeldError();
    // It is not going to be consumed
    if (tok) this.t.reportHeldWarnings(tok);
    throw syntaxErrorAt(msg, tok);
  }
}
