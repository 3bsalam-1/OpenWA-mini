import { TYPING_DEFAULTS, resolveTypingOptions } from './typing-options';

describe('resolveTypingOptions', () => {
  it('falls back to built-in defaults when every layer is empty', () => {
    expect(resolveTypingOptions(undefined, undefined, undefined)).toEqual(TYPING_DEFAULTS);
  });

  it('defaults to disabled so existing deployments see no behaviour change', () => {
    expect(TYPING_DEFAULTS.enabled).toBe(false);
  });

  it('defaults markSeen to off — it mutates read state on a real account', () => {
    expect(TYPING_DEFAULTS.markSeen).toBe(false);
  });

  it('applies env config over the built-in defaults', () => {
    const resolved = resolveTypingOptions({ enabled: true, wpm: 60 }, undefined, undefined);
    expect(resolved.enabled).toBe(true);
    expect(resolved.wpm).toBe(60);
    expect(resolved.minMs).toBe(TYPING_DEFAULTS.minMs);
  });

  it('applies session config over env', () => {
    const resolved = resolveTypingOptions({ enabled: true, wpm: 60 }, { wpm: 30 }, undefined);
    expect(resolved.wpm).toBe(30);
    expect(resolved.enabled).toBe(true);
  });

  it('applies request overrides over session and env', () => {
    const resolved = resolveTypingOptions({ enabled: true, wpm: 60 }, { wpm: 30 }, { wpm: 90 });
    expect(resolved.wpm).toBe(90);
  });

  it('lets a request disable typing that env enabled', () => {
    const resolved = resolveTypingOptions({ enabled: true }, undefined, { enabled: false });
    expect(resolved.enabled).toBe(false);
  });

  it('ignores undefined fields rather than letting them erase a lower layer', () => {
    const resolved = resolveTypingOptions({ wpm: 60 }, { wpm: undefined }, { wpm: undefined });
    expect(resolved.wpm).toBe(60);
  });

  it('reads a session typing block off the session config column', () => {
    const sessionConfig = { typing: { wpm: 25 } } as Record<string, unknown>;
    const resolved = resolveTypingOptions(undefined, sessionConfig.typing as { wpm?: number }, undefined);
    expect(resolved.wpm).toBe(25);
  });

  it('does not mutate the shared defaults object', () => {
    resolveTypingOptions({ wpm: 60 }, { wpm: 30 }, { wpm: 90 });
    expect(TYPING_DEFAULTS.wpm).toBe(45);
  });

  it('ignores keys that are not part of the options contract', () => {
    const resolved = resolveTypingOptions(undefined, undefined, { nonsense: true } as never);
    expect(resolved).toEqual(TYPING_DEFAULTS);
  });

  // Session config and env vars are unvalidated free-form input; the request
  // DTO's bounds do not cover them, so resolveTypingOptions must.
  it('clamps an out-of-bounds maxMs coming from session config', () => {
    const resolved = resolveTypingOptions(undefined, { maxMs: 3_600_000 }, undefined);
    expect(resolved.maxMs).toBe(30000);
  });

  it('clamps an out-of-bounds preDelayMs coming from env', () => {
    const resolved = resolveTypingOptions({ preDelayMs: 600_000 }, undefined, undefined);
    expect(resolved.preDelayMs).toBe(10000);
  });

  it('never yields a negative wait from a negative override', () => {
    const resolved = resolveTypingOptions(undefined, { maxMs: -5, preDelayMs: -100, minMs: -1 }, undefined);
    expect(resolved.maxMs).toBe(0);
    expect(resolved.preDelayMs).toBe(0);
    expect(resolved.minMs).toBe(0);
  });

  it('clamps wpm to a sane typing range', () => {
    expect(resolveTypingOptions(undefined, { wpm: 100000 }, undefined).wpm).toBe(200);
    expect(resolveTypingOptions(undefined, { wpm: 1 }, undefined).wpm).toBe(10);
  });

  it('coerces numeric strings that survived a JSON round-trip', () => {
    const resolved = resolveTypingOptions(undefined, { maxMs: '9999' } as never, undefined);
    expect(resolved.maxMs).toBe(9999);
    expect(typeof resolved.maxMs).toBe('number');
  });

  it('falls back to the default when a value is not a finite number', () => {
    const resolved = resolveTypingOptions(undefined, { wpm: 'fast' } as never, undefined);
    expect(resolved.wpm).toBe(TYPING_DEFAULTS.wpm);
  });

  it('coerces a truthy non-boolean enabled into a real boolean', () => {
    const resolved = resolveTypingOptions(undefined, { enabled: 'true' } as never, undefined);
    expect(resolved.enabled).toBe(true);
  });

  it('clamps chunkMaxChars away from zero so the splitter cannot spin', () => {
    expect(resolveTypingOptions(undefined, { chunkMaxChars: 0 }, undefined).chunkMaxChars).toBe(1);
  });
});
