import { describe, expect, it } from 'vitest';
import { type LlmProvider, type TurnRequest, LlmError } from '../src/llm/types';
import { maskNumbers, translateStrings, unmaskNumbers } from '../src/translate';

const PRICE = { input: '1', cachedInput: '0.1', cacheWrite: '1', output: '2' };

function stub(text: string, stopReason = 'end_turn'): LlmProvider & { requests: TurnRequest[] } {
  const requests: TurnRequest[] = [];
  return {
    model: 'stub',
    requests,
    async turn(request) {
      requests.push(request);
      return {
        text,
        toolCalls: [],
        usage: { inputTokens: 1_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 500 },
        stopReason,
      };
    },
  };
}

describe('translateStrings (7)', () => {
  it('keeps answers for the ids asked, drops strangers and implausibly long ones', async () => {
    const provider = stub(
      JSON.stringify({
        translations: { a: ' Suppe ', b: 'x'.repeat(500), z: 'Fremd', c: '' },
      }),
    );
    const result = await translateStrings({
      provider,
      price: PRICE,
      sources: [
        { id: 'a', text: 'Soup' },
        { id: 'b', text: 'Tea' },
        { id: 'c', text: 'Bread' },
      ],
      from: 'en',
      to: 'de',
    });
    expect([...result.texts]).toEqual([['a', 'Suppe']]);
    expect(result.cost.toString()).toBe('0.002');
    const asked = JSON.stringify(provider.requests[0]?.messages);
    expect(asked).toContain('From en to de');
    expect(provider.requests[0]?.system[0]?.text).toContain('Never change prices');
  });

  it('sends each number as a placeholder and puts it back verbatim', async () => {
    const provider = stub(
      JSON.stringify({
        translations: {
          sugar: '⟦1⟧ g Zucker',
          tea: '⟦1⟧ Tees, ⟦2⟧ l',
          bake: 'Bei ⟦2⟧ °C ⟦1⟧ Min. backen',
          none: 'Suppe',
        },
      }),
    );
    const result = await translateStrings({
      provider,
      price: PRICE,
      sources: [
        { id: 'sugar', text: '5 g sugar' },
        { id: 'tea', text: '2 teas, 0.5 l' },
        { id: 'bake', text: 'Bake 20 min at 180 °C' },
        { id: 'none', text: 'Soup' },
      ],
      from: 'en',
      to: 'de',
    });
    const asked = provider.requests[0]?.messages[0]?.content[0];
    const prompt = asked?.type === 'text' ? asked.text : '';
    expect(JSON.parse(prompt.slice(prompt.indexOf('{')))).toEqual({
      sugar: '⟦1⟧ g sugar',
      tea: '⟦1⟧ teas, ⟦2⟧ l',
      bake: 'Bake ⟦1⟧ min at ⟦2⟧ °C',
      none: 'Soup',
    });
    expect(provider.requests[0]?.system[0]?.text).toContain(
      'Copy each placeholder exactly as written, each exactly once',
    );
    // The numbers come back as the source wrote them ("0.5", not "0,5"), in the order the
    // translation put them.
    expect([...result.texts]).toEqual([
      ['sugar', '5 g Zucker'],
      ['tea', '2 Tees, 0.5 l'],
      ['bake', 'Bei 180 °C 20 Min. backen'],
      ['none', 'Suppe'],
    ]);
    expect([...result.keptSource]).toEqual([]);
  });

  it('refuses a missing, repeated, invented or broken placeholder, and a stray bracket', async () => {
    /** The translation of "Bake 20 min at 180 °C", and whether it is kept. */
    const cases: [string, boolean][] = [
      ['Bei ⟦2⟧ °C ⟦1⟧ Min. backen', true],
      ['⟦1⟧ Min. backen', false],
      ['Bei 180 °C 20 Min. backen', false],
      ['Bei ⟦2⟧ °C ⟦1⟧ Min. backen, ⟦1⟧ Min.', false],
      ['Bei ⟦2⟧ °C ⟦1⟧ Min. backen ⟦3⟧', false],
      ['Bei ⟦2⟧ °C ⟦01⟧ Min. backen', false],
      ['Bei ⟦2⟧ °C ⟦ 1 ⟧ Min. backen', false],
      ['Bei ⟦2⟧ °C ⟦1⟧ Min. backen ⟦', false],
      ['Bei ⟦2⟧ °C ⟦١⟧ Min. backen', false],
    ];
    for (const [index, [translated, kept]] of cases.entries()) {
      const result = await translateStrings({
        provider: stub(JSON.stringify({ translations: { t: translated } })),
        price: PRICE,
        sources: [{ id: 't', text: 'Bake 20 min at 180 °C' }],
        from: 'en',
        to: 'de',
      });
      expect(result.texts.has('t'), `${index}: ${translated}`).toBe(kept);
      expect(result.keptSource.has('t'), `${index}: ${translated}`).toBe(!kept);
    }
    // A string with no number: any placeholder in its answer is invented.
    const plain = await translateStrings({
      provider: stub(JSON.stringify({ translations: { t: 'Suppe ⟦1⟧' } })),
      price: PRICE,
      sources: [{ id: 't', text: 'Soup' }],
      from: 'en',
      to: 'de',
    });
    expect([...plain.keptSource]).toEqual(['t']);
  });

  it('never sends a source holding a placeholder bracket: it keeps its source text', async () => {
    const provider = stub(JSON.stringify({ translations: { b: 'Suppe' } }));
    const result = await translateStrings({
      provider,
      price: PRICE,
      sources: [
        { id: 'a', text: 'Tea ⟦1⟧' },
        { id: 'b', text: 'Soup' },
      ],
      from: 'en',
      to: 'de',
    });
    expect(JSON.stringify(provider.requests[0]?.messages)).not.toContain('Tea');
    expect([...result.texts]).toEqual([['b', 'Suppe']]);
    expect([...result.keptSource]).toEqual(['a']);
    // With nothing left to send, no call is made and nothing is paid.
    const none = stub('unused');
    const alone = await translateStrings({
      provider: none,
      price: PRICE,
      sources: [{ id: 'a', text: '⟧' }],
      from: 'en',
      to: 'de',
    });
    expect(none.requests).toHaveLength(0);
    expect([...alone.keptSource]).toEqual(['a']);
    expect(alone.cost.toString()).toBe('0');
  });

  it('checks the length of an answer against its source as sent', async () => {
    // "1 2 3" is sent as "⟦1⟧ ⟦2⟧ ⟦3⟧": a translation as long as that is not too long.
    const source = Array.from({ length: 30 }, (_unused, index) => String(index % 10)).join(' ');
    const masked = maskNumbers(source).text;
    const result = await translateStrings({
      provider: stub(JSON.stringify({ translations: { t: `${masked}${'x'.repeat(100)}` } })),
      price: PRICE,
      sources: [{ id: 't', text: source }],
      from: 'en',
      to: 'de',
    });
    expect(result.texts.get('t')).toBe(`${source}${'x'.repeat(100)}`);
  });
});

describe('maskNumbers (7)', () => {
  it('replaces each number token by a placeholder, in order, keeping its text', () => {
    /** Source, its masked text, and its number tokens. */
    const cases: [string, string, string[]][] = [
      ['(.5 oz)', '(⟦1⟧ oz)', ['.5']],
      ['$.99', '$⟦1⟧', ['.99']],
      ['Only ,5 l', 'Only ⟦1⟧ l', [',5']],
      ['No.5', 'No.⟦1⟧', ['5']],
      ['1,000.50 €', '⟦1⟧ €', ['1,000.50']],
      ["1'000 and 1’000", '⟦1⟧ and ⟦2⟧', ["1'000", '1’000']],
      ['١٢٫٥ كغ', '⟦1⟧ كغ', ['١٢٫٥']],
      ['١٬٢٣٤٫٥', '⟦1⟧', ['١٬٢٣٤٫٥']],
      ['24 330 ml', '⟦1⟧ ⟦2⟧ ml', ['24', '330']],
      ['1 050 g', '⟦1⟧ ⟦2⟧ g', ['1', '050']],
      ['25.11.2026', '⟦1⟧', ['25.11.2026']],
      ['2 x 3', '⟦1⟧ x ⟦2⟧', ['2', '3']],
      ['१२ items', '⟦1⟧ items', ['१२']],
      ['１２ Artikel', '⟦1⟧ Artikel', ['１２']],
      // A separator not followed by a digit ends the token.
      ['2, 4 or 6.', '⟦1⟧, ⟦2⟧ or ⟦3⟧.', ['2', '4', '6']],
      // A second separator starts a leading-point token: restored verbatim all the same.
      ['1..5', '⟦1⟧.⟦2⟧', ['1', '.5']],
      // Superscript digits and vulgar fractions are not decimal digits: they stay text.
      ['20 m²', '⟦1⟧ m²', ['20']],
      ['½ l', '½ l', []],
      // Digits right after a cased letter are part of a word, a code.
      ['B12, 5G, m2, XL42', 'B12, ⟦1⟧G, m2, XL42', ['5']],
      ['Vitamin B12', 'Vitamin B12', []],
      // Digits before a letter or after an uncased letter are a number.
      ['20g, 500ml', '⟦1⟧g, ⟦2⟧ml', ['20', '500']],
      ['約5個', '約⟦1⟧個', ['5']],
      ['-18 °C', '-⟦1⟧ °C', ['18']],
      ['Soup', 'Soup', []],
    ];
    for (const [source, text, numbers] of cases) {
      expect(maskNumbers(source), source).toEqual({ text, numbers });
    }
  });

  it('puts the numbers back in any order, only when each placeholder appears once', () => {
    const { text, numbers } = maskNumbers('Bake 20 min at 180 °C');
    expect(text).toBe('Bake ⟦1⟧ min at ⟦2⟧ °C');
    expect(unmaskNumbers('Bei ⟦2⟧ °C ⟦1⟧ Min. backen', numbers)).toBe('Bei 180 °C 20 Min. backen');
    expect(unmaskNumbers('⟦1⟧ Min.', numbers)).toBeUndefined();
    expect(unmaskNumbers('⟦1⟧ ⟦1⟧ ⟦2⟧', numbers)).toBeUndefined();
    expect(unmaskNumbers('⟦1⟧ ⟦2⟧ ⟦3⟧', numbers)).toBeUndefined();
    expect(unmaskNumbers('⟦1⟧ ⟦2⟧ ⟧', numbers)).toBeUndefined();
    // A leading point stays as the source wrote it: never "5 oz" for ".5 oz".
    const point = maskNumbers('(.5 oz)');
    expect(unmaskNumbers('(⟦1⟧ Unzen)', point.numbers)).toBe('(.5 Unzen)');
  });
});

describe('translateStrings, kept source (7)', () => {
  it('lists answers rejected for their numbers as kept in the source language', async () => {
    const provider = stub(
      JSON.stringify({ translations: { a: '6 oz Tee', b: 'Suppe', c: 'x'.repeat(500) } }),
    );
    const result = await translateStrings({
      provider,
      price: PRICE,
      sources: [
        { id: 'a', text: '5 oz tea' },
        { id: 'b', text: 'Soup' },
        { id: 'c', text: 'Tea' },
        { id: 'd', text: 'Bread' },
      ],
      from: 'en',
      to: 'de',
    });
    expect([...result.texts]).toEqual([['b', 'Suppe']]);
    expect([...result.keptSource]).toEqual(['a']);
  });

  it('fails on a cut or malformed answer', async () => {
    const run = (text: string, stop?: string) =>
      translateStrings({
        provider: stub(text, stop),
        price: PRICE,
        sources: [{ id: 'a', text: 'Soup' }],
        from: 'en',
        to: 'de',
      });
    await expect(run('{"translations": {', 'max_tokens')).rejects.toThrow(/stopped/);
    await expect(run('no json')).rejects.toThrow(/not the JSON/);
  });

  it('carries the paid cost on a cut or malformed answer, so the caller charges it', async () => {
    const run = (text: string, stop?: string) =>
      translateStrings({
        provider: stub(text, stop),
        price: PRICE,
        sources: [{ id: 'a', text: 'Soup' }],
        from: 'en',
        to: 'de',
      }).then(
        () => undefined,
        (error: unknown) => (error instanceof LlmError ? error.cost?.toString() : 'other'),
      );
    expect(await run('{"translations": {', 'max_tokens')).toBe('0.002');
    expect(await run('no json')).toBe('0.002');
  });
});
