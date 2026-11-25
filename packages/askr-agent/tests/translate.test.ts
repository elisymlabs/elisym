import { describe, expect, it } from 'vitest';
import { type LlmProvider, type TurnRequest, LlmError } from '../src/llm/types';
import { translateStrings } from '../src/translate';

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
    expect(provider.requests[0]?.system[0]?.text).toContain('Never change numbers, prices');
  });

  it('drops a translation whose numbers differ from the source: they stay as written', async () => {
    const provider = stub(
      JSON.stringify({
        translations: {
          sugar: '50 g Zucker',
          tea: '2 Tees, 0,5 l',
          swap: '3 x 2',
          kept: '5 g Zucker',
          none: 'Suppe',
          lost: 'Zwei Tees',
        },
      }),
    );
    const result = await translateStrings({
      provider,
      price: PRICE,
      sources: [
        { id: 'sugar', text: '5 g sugar' },
        { id: 'tea', text: '2 teas, 0.5 l' },
        { id: 'swap', text: '2 x 3' },
        { id: 'kept', text: '5 g sugar' },
        { id: 'none', text: 'Soup' },
        { id: 'lost', text: '2 teas' },
      ],
      from: 'en',
      to: 'de',
    });
    // Order is free: "2 x 3" may become "3 x 2".
    expect([...result.texts]).toEqual([
      ['tea', '2 Tees, 0,5 l'],
      ['swap', '3 x 2'],
      ['kept', '5 g Zucker'],
      ['none', 'Suppe'],
    ]);
  });

  it('compares numbers as a multiset of values in any script, units unchecked', async () => {
    /** Source, translation, whether it is kept, and the target language (de unless named). */
    const cases: [string, string, boolean, string?][] = [
      ['5 g sugar', '５ g Zucker', true],
      ['5 g sugar', '٥ g سكر', true],
      ['250 ml', '۲۵۰ ml', true],
      ['250 ml', '٢٥١ ml', false],
      ['5', '6', false],
      ['5', '5 5', false],
      ['5 5', '5', false],
      ['20 g', '20 g, 20 g', false],
      // Whole numbers are compared, never their digits.
      ['12', '21', false],
      ['12 items', '1 2 Artikel', false],
      ['१२ items', '12 Artikel', true],
      ['05 x', '5 x', true],
      ['Serves 2 to 4', 'Para 2 a 4', true],
      ['2 for $5', '2 por $5', true],
      ['7 días', '7 days', true],
      // Units are written as the target language writes them (round 6 B).
      ['50% off', '%50 indirim', true, 'tr'],
      ['50% off', '%50 deskontua', true, 'eu'],
      ['250 ml bottle', '250-ml-Flasche', true],
      ['2 lbs', '2 lb', true],
      ['20°C', '20° C', true],
      ['20 cm x 30 cm', '20 x 30 cm', true],
      ['250 g flour', '250 г муки', true, 'ru'],
      ['5 oz', '5 オンス', true, 'ja'],
      // Numbers may move (round 6 B).
      ['Bake 20 min at 180 °C', 'Bei 180 °C 20 Min. backen', true],
      ['Bake 20 min at 180 °C', '180 °Cで20分焼きます', true, 'ja'],
      ['Bake 20 min at 180 °C', 'Bei 180 °C 25 Min. backen', false],
      // Thousands groups are one number.
      ['1,000 pieces', '1000 Stück', true],
      ['1,000 pieces', '1.000 Stück', true],
      ['1,000', '1.000', true],
      ['1,000', '1000', true],
      ['1,000 pieces', '1 000 Stück', true],
      ['1,000,000', '1.000.000', true],
      ["1'000", '1000', true],
      ['1,000 pieces', '1,001 Stück', false],
      ['1’000', "1'000", true],
      ['1,250 items', '١٬٢٥٠ عنصر', true, 'ar'],
      // A decimal number is one token: integer part and fraction (round 7 F1, F2).
      ['2.5 kg', '2,5 kg', true],
      ['2.50', '2.5', true],
      ['2.5 kg', '2,6 kg', false],
      ['$1.05', '$1.5', false],
      ['0.05%', '0.5%', false],
      ['2.05 m', '2.5 m', false],
      ['0.125 kg', '125 kg', false],
      // A thousands group follows at most three digits: "1234.567" is a decimal number.
      ['1234.567 g', '1234567 g', false],
      ['1234.567 g', '1234,567 g', true],
      ['1.5 kg', '5.1 kg', false],
      ['0.5 l', '5.0 l', false],
      ['1.5 kg for 3 €', '3.5 kg for 1 €', false],
      ['1.5 kg for 3 €', 'für 3 € 1,5 kg', true],
      ['11/25/2026', '25.11.2026', true],
      ['11/25/2026', '25.11.2027', false],
      // NFKC: a vulgar fraction is its ASCII digits.
      ['½ l', '1/2 l', true],
      // A superscript digit right after a letter is a unit's power, not a number (round 8 F6).
      ['20 m²', '20 кв. м', true, 'ru'],
      ['500 cm³', '500 куб. см', true, 'ru'],
      ['20 m²', '21 кв. м', false, 'ru'],
      // A known limit: "m2" written in ASCII reads as the number 2.
      ['20 m²', '20 m2', false],
      // A superscript digit after a space or a digit is still a number.
      ['x ²', 'x 2', true],
      // A known limit: a number written another way is refused, and the string stays as written.
      ['½ l', '0,5 l', false],
      // NFKC: a mathematical digit is its ASCII value.
      ['\u{1D7D3} oz', '5 oz', true],
      // Pao and Eastern Pwo Karen digits run on with no gap: each still counts 0 to 9.
      ['\u{116D1} kg', '1 kg', true],
      ['\u{116DB} kg', '1 kg', true],
      ['\u{116DB} kg', '11 kg', false],
      // The Arabic decimal separator (round 8 F3).
      ['12.5 kg', '١٢٫٥ كغ', true, 'ar'],
      ['12.5 kg', '۱۲٫۵ کیلوگرم', true, 'fa'],
      ['12.5 kg', '١٢٫٦ كغ', false, 'ar'],
      ['12.5 kg', '١٢٥ كغ', false, 'ar'],
      ['1,234.5', '١٬٢٣٤٫٥', true, 'ar'],
      ['3.5%', '٪٣٫٥', true, 'ar'],
      // A space in the source parts two numbers; the translation may group by a space or
      // not, but never merges two of the source's numbers into one (round 8 F4).
      ['Pack of 24 330 ml cans', '24 Dosen à 330 ml', true],
      ['Box of 12 250 ml bottles', 'Karton mit 12 Flaschen à 250 ml', true],
      ['6 100 g bars', '6 Riegel à 100 g', true],
      ['6 330 ml', '6 330 ml', true],
      ['6 330 ml', '6330 ml', false],
      ['6 330 ml', '6,330 ml', false],
      ['6330 ml', '6 330 ml', true, 'fr'],
      ['6,330 ml', '6 330 ml', true, 'fr'],
      ['6 330 ml', '6 331 ml', false],
      // A known limit: a source grouping thousands by a space, a no-break one too, keeps only a translation
      // that does so too.
      ['1 000 pièces', '1 000 Stück', true],
      ['1 000 pièces', '1000 Stück', false],
      ['1\u202f000 pièces', '1000 Stück', false],
      // A leading decimal separator after the start, a space or a currency sign (round 8 F5).
      ['$.99', '$99', false],
      ['.5 oz', '5 oz', false],
      ['$.99', '0,99 $', true],
      ['.75 l', '0,75 l', true],
      ['Only ,5 l', 'Nur 0,5 l', true],
      ['No.5', 'Nr. 5', true],
      ['No.5', 'Nr. 0,5', false],
      // A thousands group is exactly three digits, no fourth (round 8 T4).
      ['1,0005', '1.0005', true],
      ['1.2345 kg', '1234 5 kg', false],
      // Dotted parts are whole numbers, leading zeros dropped (round 8 T11).
      ['01.12.2026', '12/1/2026', true],
      // Native digits with a fraction or more parts (round 8 T19, T20).
      ['12.5 kg', '१२.५ किग्रा', true, 'hi'],
      ['12.5 kg', '๑๒.๕ กก.', true, 'th'],
      ['12.5 kg', '๑๒.๖ กก.', false, 'th'],
      ['25.11.2026', '२५.११.२०२६', true, 'hi'],
      ['25.11.2026', '๒๕.๑๑.๒๕๖๙', false, 'th'],
      // NFKC: full-width digits are their ASCII values (F9).
      ['12 items', '１２ Artikel', true],
      ['12 items', '１３ Artikel', false],
    ];
    for (const [index, [source, translated, kept, to = 'de']] of cases.entries()) {
      const result = await translateStrings({
        provider: stub(JSON.stringify({ translations: { [`t${index}`]: translated } })),
        price: PRICE,
        sources: [{ id: `t${index}`, text: source }],
        from: 'en',
        to,
      });
      expect(result.texts.has(`t${index}`), `${source} -> ${translated} (${to})`).toBe(kept);
    }
  });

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
