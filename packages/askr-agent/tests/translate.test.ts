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
    expect([...result.texts]).toEqual([
      ['tea', '2 Tees, 0,5 l'],
      ['kept', '5 g Zucker'],
      ['none', 'Suppe'],
    ]);
  });

  it('compares numbers by value in any script, by count, and keeps a short unit', async () => {
    /** Source, translation, whether it is kept, and the target language (de unless named). */
    const cases: [string, string, boolean, string?][] = [
      ['5 g sugar', '５ g Zucker', true],
      ['5 g sugar', '٥ g سكر', true],
      ['250 ml', '۲۵۰ ml', true],
      ['250 ml', '٢٥١ ml', false],
      ['5', '5 5', false],
      ['5 5', '5', false],
      ['5 oz', '5 g', false],
      ['5oz tea', '5oz Tee', true],
      ['5 OZ', '5 oz', true],
      ['2 cups', '2 Tassen', true],
      ['१२ items', '12 Artikel', true],
      ['05 x', '5 x', false],
      // Words after a number that are not units are translated freely (round 3 F1).
      ['Serves 2 to 4', 'Para 2 a 4', true],
      ['2 for $5', '2 por $5', true],
      ['Size 10 or 12', 'Talla 10 o 12', true],
      ['1 in stock', '1 auf Lager', true],
      ['3 pcs', '3 Stk', true],
      ['7 días', '7 days', true],
      // A Latin target keeps an ASCII unit token as written; a target in another script is not
      // checked for units at all (round 5 F1).
      ['250 g flour', '250 г муки', true, 'ru'],
      ['250 g flour', '250 г муки', false],
      ['250 g', '250 кг', true, 'ru'],
      ['5 oz', '5 кг', true, 'ru'],
      ['5 oz', '5 унц', true, 'ru'],
      ['5 oz', '5 унций', true, 'ru'],
      ['5 oz', '5 унций', false, 'not a tag!'],
      // A language with no known script reads as Latin too.
      ['5 oz', '5 унций', false, 'qaa'],
      ['5 oz', '5 gé', false, 'fr'],
      ['5 oz', '5 オンス', true, 'ja'],
      // A source word that is not an ASCII unit token is never checked, nor is a unit the
      // translation adds.
      ['Сахар 250 г', 'Sugar 250 g', true, 'en'],
      ['Сок 500 мл', 'Juice 500 ml', true, 'en'],
      ['Сахар 250 г', 'Sugar 250 kg', true, 'en'],
      ['Цукор 250 г', 'Цукор 250 г', true, 'uk'],
      ['Since 1998', 'С 1998 г.', true, 'ru'],
      ['Since 1998', 'Seit 1998 g', true],
      ['250 Gramm', '250 g', true, 'en'],
      ['50 percent', '50 %', true, 'en'],
      ['5 apples', '5 kg', true],
      ['5 apples', '5 яблок', true, 'ru'],
      ['250 Gramm', '251 g', false, 'en'],
      ['Сахар 250 г', 'Sugar 205 g', false, 'en'],
      ['250 g flour', '250 Gramm Mehl', false],
      ['250 g flour', '250 Mehl', false],
      ['1 kg', '1 kg', true],
      ['50% off', '50 % Rabatt', true],
      ['50% off', '50 Rabatt', false],
      ['5 µg', '5 µg', true],
      // µ is not ASCII: the micro unit is not checked.
      ['5 µg', '5 mg', true],
      ['5 OZ', '5 g', false],
      ['5 oz', '5 OZ', true],
      ['50\u202f%', '50 %', true],
      ['50%', '50\u202f%', true],
      ['20°C', '20°F', false],
      ['20 °C', '20 °C', true],
      // NFKC: a mathematical digit is its ASCII value, ℃ is °C.
      ['\u{1D7D3} oz', '5 oz', true],
      ['20℃', '20 °C', true],
      ['20℃', '20 °F', false],
      // Pao and Eastern Pwo Karen digits run on with no gap: each still counts 0 to 9.
      ['\u{116D1} kg', '1 kg', true],
      ['\u{116DB} kg', '1 kg', true],
      ['\u{116DB} kg', '11 kg', false],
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
      JSON.stringify({ translations: { a: '5 g Tee', b: 'Suppe', c: 'x'.repeat(500) } }),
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
