import { describe, expect, it } from 'vitest';
import { type LlmProvider, type TurnRequest, LlmError } from '../src/llm/types';
import {
  TranslationCutError,
  TranslationUnusableError,
  buildTranslationCall,
  maskNumbers,
  neverSent,
  tooNumberHeavy,
  translateStrings,
  unmaskNumbers,
} from '../src/translate';

const PRICE = { input: '1', cachedInput: '0.1', cacheWrite: '1', output: '2' };

function stub(
  text: string,
  stopReason = 'end_turn',
  outputTokens = 500,
): LlmProvider & { requests: TurnRequest[] } {
  const requests: TurnRequest[] = [];
  return {
    model: 'stub',
    requests,
    async turn(request) {
      requests.push(request);
      return {
        text,
        toolCalls: [],
        usage: { inputTokens: 1_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens },
        stopReason,
      };
    },
  };
}

/** One translation call as the run makes it: built once, then sent. */
function translate(
  input: Parameters<typeof buildTranslationCall>[0] & { provider: LlmProvider },
): ReturnType<typeof translateStrings> {
  return translateStrings({ call: buildTranslationCall(input), provider: input.provider });
}

describe('translateStrings (7)', () => {
  it('keeps answers for the ids asked, drops strangers and implausibly long ones', async () => {
    const provider = stub(
      JSON.stringify({
        translations: { a: ' Suppe ', b: 'x'.repeat(500), z: 'Fremd', c: '' },
      }),
    );
    const result = await translate({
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
          sugar: '⟦1:5⟧ g Zucker',
          tea: '⟦2:2⟧ Tees, ⟦3:0.5⟧ l',
          bake: 'Bei ⟦5:180⟧ °C ⟦4:20⟧ Min. backen',
          none: 'Suppe',
        },
      }),
    );
    const result = await translate({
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
      sugar: '⟦1:5⟧ g sugar',
      tea: '⟦2:2⟧ teas, ⟦3:0.5⟧ l',
      bake: 'Bake ⟦4:20⟧ min at ⟦5:180⟧ °C',
      none: 'Soup',
    });
    expect(provider.requests[0]?.system[0]?.text).toContain(
      'Copy each placeholder exactly as written, id and number unchanged, each exactly once',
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
      ['Bei ⟦2:180⟧ °C ⟦1:20⟧ Min. backen', true],
      ['⟦1:20⟧ Min. backen', false],
      ['Bei 180 °C 20 Min. backen', false],
      ['Bei ⟦2:180⟧ °C ⟦1:20⟧ Min. backen, ⟦1:20⟧ Min.', false],
      ['Bei ⟦2:180⟧ °C ⟦1:20⟧ Min. backen ⟦3:5⟧', false],
      ['Bei ⟦2:180⟧ °C ⟦01:20⟧ Min. backen', false],
      ['Bei ⟦2:180⟧ °C ⟦ 1:20 ⟧ Min. backen', false],
      ['Bei ⟦2:180⟧ °C ⟦1:20⟧ Min. backen ⟦', false],
      ['Bei ⟦2:180⟧ °C ⟦١:20⟧ Min. backen', false],
      // The old placeholder form, without its number, is refused.
      ['Bei ⟦2⟧ °C ⟦1⟧ Min. backen', false],
      // An edited number inside a placeholder is refused (F2).
      ['Bei ⟦2:200⟧ °C ⟦1:20⟧ Min. backen', false],
      ['Bei ⟦2:180⟧ °C ⟦1:20 ⟧ Min. backen', false],
      // A digit outside the placeholders is refused (F1).
      ['Bei ⟦2:180⟧ °C ⟦1:20⟧ Min. backen, 2 Bleche', false],
    ];
    for (const [index, [translated, kept]] of cases.entries()) {
      const result = await translate({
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
    const plain = await translate({
      provider: stub(JSON.stringify({ translations: { t: 'Suppe ⟦1:1⟧' } })),
      price: PRICE,
      sources: [{ id: 't', text: 'Soup' }],
      from: 'en',
      to: 'de',
    });
    expect([...plain.keptSource]).toEqual(['t']);
  });

  it('never sends a source holding a placeholder bracket: it keeps its source text', async () => {
    const provider = stub(JSON.stringify({ translations: { b: 'Suppe' } }));
    const result = await translate({
      provider,
      price: PRICE,
      sources: [
        { id: 'a', text: 'Tea ⟦1:1⟧' },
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
    const alone = await translate({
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
    // "item 0, item 1" is sent as "item ⟦1:0⟧, item ⟦2:1⟧": a translation as long as that is not
    // too long.
    const source = Array.from({ length: 30 }, (_unused, index) => `item ${index % 10}`).join(', ');
    const masked = maskNumbers(source).text;
    const result = await translate({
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
      ['(.5 oz)', '(⟦1:.5⟧ oz)', ['.5']],
      ['$.99', '$⟦1:.99⟧', ['.99']],
      ['Only ,5 l', 'Only ⟦1:,5⟧ l', [',5']],
      ['No.5', 'No.⟦1:5⟧', ['5']],
      ['1,000.50 €', '⟦1:1,000.50⟧ €', ['1,000.50']],
      ["1'000 and 1’000", "⟦1:1'000⟧ and ⟦2:1’000⟧", ["1'000", '1’000']],
      ['١٢٫٥ كغ', '⟦1:١٢٫٥⟧ كغ', ['١٢٫٥']],
      ['١٬٢٣٤٫٥', '⟦1:١٬٢٣٤٫٥⟧', ['١٬٢٣٤٫٥']],
      ['24 330 ml', '⟦1:24⟧ ⟦2:330⟧ ml', ['24', '330']],
      ['1 050 g', '⟦1:1⟧ ⟦2:050⟧ g', ['1', '050']],
      ['25.11.2026', '⟦1:25.11.2026⟧', ['25.11.2026']],
      ['2 x 3', '⟦1:2⟧ x ⟦2:3⟧', ['2', '3']],
      ['१२ items', '⟦1:१२⟧ items', ['१२']],
      ['１２ Artikel', '⟦1:１２⟧ Artikel', ['１２']],
      // A separator not followed by a digit ends the token.
      ['2, 4 or 6.', '⟦1:2⟧, ⟦2:4⟧ or ⟦3:6⟧.', ['2', '4', '6']],
      // A second separator starts a leading-point token: restored verbatim all the same.
      ['1..5', '⟦1:1⟧.⟦2:.5⟧', ['1', '.5']],
      // Superscript digits and vulgar fractions are not decimal digits: they stay text.
      ['20 m²', '⟦1:20⟧ m²', ['20']],
      ['½ l', '½ l', []],
      // Digits right after a cased letter are part of a word, a code.
      ['B12, 5G, m2, XL42', 'B12, ⟦1:5⟧G, m2, XL42', ['5']],
      ['Vitamin B12', 'Vitamin B12', []],
      // Digits before a letter or after an uncased letter are a number.
      ['20g, 500ml', '⟦1:20⟧g, ⟦2:500⟧ml', ['20', '500']],
      ['約5個', '約⟦1:5⟧個', ['5']],
      ['-18 °C', '-⟦1:18⟧ °C', ['18']],
      // Digits glued to a cased letter stay text; a separator and digits after them start a
      // number, shown with its value and checked on the way back (F5).
      ['A1,5', 'A1,⟦1:5⟧', ['5']],
      ['RM12.90', 'RM12.⟦1:90⟧', ['90']],
      ['CHF12.50', 'CHF12.⟦1:50⟧', ['50']],
      ['v2.0.1', 'v2.⟦1:0.1⟧', ['0.1']],
      ['Ø20cm', 'Ø20cm', []],
      // A number after an x between numbers is a number too (F1).
      ['6x330ml', '⟦1:6⟧x⟦2:330⟧ml', ['6', '330']],
      ['6х330 мл', '⟦1:6⟧х⟦2:330⟧ мл', ['6', '330']],
      ['6Х330', '⟦1:6⟧Х⟦2:330⟧', ['6', '330']],
      ['2X4', '⟦1:2⟧X⟦2:4⟧', ['2', '4']],
      ['Pizza Ø30cm, 6x330ml', 'Pizza Ø30cm, ⟦1:6⟧x⟦2:330⟧ml', ['6', '330']],
      ['Soup', 'Soup', []],
    ];
    for (const [source, text, numbers] of cases) {
      expect(maskNumbers(source), source).toEqual({ text, numbers, offset: 0 });
    }
  });

  it('numbers its placeholders after an offset (F4)', () => {
    expect(maskNumbers('5 g, 2 l', 7)).toEqual({
      text: '⟦8:5⟧ g, ⟦9:2⟧ l',
      numbers: ['5', '2'],
      offset: 7,
    });
  });

  it('puts the numbers back in any order, only when each placeholder appears once', () => {
    const masked = maskNumbers('Bake 20 min at 180 °C');
    expect(masked.text).toBe('Bake ⟦1:20⟧ min at ⟦2:180⟧ °C');
    expect(unmaskNumbers('Bei ⟦2:180⟧ °C ⟦1:20⟧ Min. backen', masked)).toBe(
      'Bei 180 °C 20 Min. backen',
    );
    expect(unmaskNumbers('⟦1:20⟧ Min.', masked)).toBeUndefined();
    expect(unmaskNumbers('⟦1:20⟧ ⟦1:20⟧ ⟦2:180⟧', masked)).toBeUndefined();
    expect(unmaskNumbers('⟦1:20⟧ ⟦2:180⟧ ⟦3:180⟧', masked)).toBeUndefined();
    expect(unmaskNumbers('⟦1:20⟧ ⟦2:180⟧ ⟧', masked)).toBeUndefined();
    // A leading point stays as the source wrote it: never "5 oz" for ".5 oz".
    const point = maskNumbers('(.5 oz)');
    expect(unmaskNumbers('(⟦1:.5⟧ Unzen)', point)).toBe('(.5 Unzen)');
  });

  it('refuses a placeholder past the numbers, even with a gap (F5)', () => {
    const masked = { text: '⟦1:a⟧ ⟦2:b⟧', numbers: ['a', 'b'], offset: 0 };
    expect(unmaskNumbers('⟦1:a⟧ ⟦3:b⟧', masked)).toBeUndefined();
    expect(unmaskNumbers('⟦2:b⟧ ⟦1:a⟧', masked)).toBe('b a');
  });

  it('copied with its number, a placeholder restores; an edited number is refused (F2)', () => {
    const masked = maskNumbers('2 teas');
    expect(masked.text).toBe('⟦1:2⟧ teas');
    expect(unmaskNumbers('⟦1:2⟧ чая', masked)).toBe('2 чая');
    expect(unmaskNumbers('⟦1:3⟧ чая', masked)).toBeUndefined();
    expect(unmaskNumbers('⟦1:2.0⟧ чая', masked)).toBeUndefined();
    expect(unmaskNumbers('⟦1:⟧ чая', masked)).toBeUndefined();
  });

  it('refuses a changed, dropped or invented digit outside the placeholders (F1)', () => {
    /** Source, a translation of its masked text, and whether it is kept. */
    const cases: [string, string, boolean][] = [
      ['Salmon fillet 200 g', 'Lachsfilet ⟦1:200⟧ g', true],
      ['Salmon fillet 200 g', 'Lachsfilet ⟦1:200⟧ g, 2 Portionen', false],
      ['Pizza Ø30cm, 6x330ml', 'Pizza Ø30cm, ⟦1:6⟧x⟦2:330⟧ml', true],
      ['Pizza Ø30cm, 6x330ml', 'Pizza Ø32cm, ⟦1:6⟧x⟦2:330⟧ml', false],
      ['Pizza Ø30cm, 6x330ml', 'Pizza Ø30cm, ⟦1:6⟧x500ml', false],
      ['6х330 мл', '⟦1:6⟧ x ⟦2:330⟧ ml', true],
      ['6х330 мл', '⟦1:6⟧ x 500 ml', false],
      ['RM12.90', 'RM12.⟦1:90⟧', true],
      ['RM12.90', 'RM 12.⟦1:90⟧', true],
      ['RM12.90', 'RM12.⟦1:99⟧', false],
      ['RM12.90', 'RM13.⟦1:90⟧', false],
      ['RM12.90', 'RM12.90', false],
      ['CHF12.50', 'CHF12.⟦1:50⟧', true],
      ['CHF12.50', 'CHF13.⟦1:50⟧', false],
      ['CHF12.50', 'CHF.⟦1:50⟧', false],
      ['Ø20cm', 'Ø20 cm', true],
      ['Ø20cm', 'Ø25 cm', false],
      // Digits are compared as written: another script is another digit.
      ['Ø20cm', 'Ø٢٠cm', false],
      // A placeholder's own digits never count as loose ones on either side.
      ['Box 5', 'Kiste ⟦1:5⟧', true],
      ['Box 5', 'Kiste ⟦1:5⟧ 5', false],
    ];
    for (const [source, translated, kept] of cases) {
      expect(unmaskNumbers(translated, maskNumbers(source)) !== undefined, translated).toBe(kept);
    }
  });
});

describe('translateStrings, kept source (7)', () => {
  it('lists answers rejected for their numbers as kept in the source language', async () => {
    const provider = stub(
      JSON.stringify({ translations: { a: '6 oz Tee', b: 'Suppe', c: 'x'.repeat(500) } }),
    );
    const result = await translate({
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
      translate({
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
      translate({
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

describe('translateStrings, round 10', () => {
  it('shows each number inside its placeholder and says to keep it unchanged (F2)', async () => {
    const provider = stub(JSON.stringify({ translations: { a: '⟦1:2⟧ чая' } }));
    const result = await translate({
      provider,
      price: PRICE,
      sources: [{ id: 'a', text: '2 teas' }],
      from: 'en',
      to: 'ru',
    });
    expect(JSON.stringify(provider.requests[0]?.messages)).toContain('⟦1:2⟧ teas');
    expect(provider.requests[0]?.system[0]?.text).toContain('id and number unchanged');
    expect([...result.texts]).toEqual([['a', '2 чая']]);
  });

  it('refuses an edited number inside a placeholder and an invented digit outside one (F1, F2)', async () => {
    const provider = stub(
      JSON.stringify({
        translations: {
          salmon: 'Lachsfilet ⟦1:200⟧ g, 2 Portionen',
          pizza: 'Pizza Ø32cm, ⟦2:6⟧x⟦3:330⟧ml',
          edited: '⟦4:3⟧ чая',
          fine: 'Kiste ⟦5:5⟧',
        },
      }),
    );
    const result = await translate({
      provider,
      price: PRICE,
      sources: [
        { id: 'salmon', text: 'Salmon fillet 200 g' },
        { id: 'pizza', text: 'Pizza Ø30cm, 6x330ml' },
        { id: 'edited', text: '2 teas' },
        { id: 'fine', text: 'Box 5' },
      ],
      from: 'en',
      to: 'de',
    });
    expect([...result.texts]).toEqual([['fine', 'Kiste 5']]);
    expect([...result.keptSource].sort()).toEqual(['edited', 'pizza', 'salmon']);
  });

  it('numbers placeholders across the batch: an answer using another string’s id is refused (F4)', async () => {
    const provider = stub(
      JSON.stringify({
        translations: { a: '⟦1:5⟧ g Zucker', b: '⟦1:5⟧ g Salz', c: '⟦3:5⟧ g Pfeffer' },
      }),
    );
    const result = await translate({
      provider,
      price: PRICE,
      sources: [
        { id: 'a', text: '5 g sugar' },
        { id: 'b', text: '5 g salt' },
        { id: 'c', text: '5 g pepper' },
      ],
      from: 'en',
      to: 'de',
    });
    const asked = JSON.stringify(provider.requests[0]?.messages);
    expect(asked).toContain('⟦1:5⟧ g sugar');
    expect(asked).toContain('⟦2:5⟧ g salt');
    expect(asked).toContain('⟦3:5⟧ g pepper');
    expect([...result.texts]).toEqual([
      ['a', '5 g Zucker'],
      ['c', '5 g Pfeffer'],
    ]);
    expect([...result.keptSource]).toEqual(['b']);
  });

  it('never sends a number-heavy source: it keeps its source text at no cost (F3)', async () => {
    // 2 048 ones, 4 095 characters: masked, more than 13 000.
    const ones = Array.from({ length: 2_048 }, () => '1').join(' ');
    // 150 short numbers: masked, more than twice as long.
    const dense = Array.from({ length: 150 }, (_unused, index) => `${index % 10}`).join('; ');
    // 201 numbers in a long text: fewer than twice as long, but too many placeholders.
    const many = Array.from({ length: 201 }, () => 'about 1234567 items').join(', ');
    expect(maskNumbers(many).text.length).toBeLessThan(many.length * 2);
    const none = stub('unused');
    const alone = await translate({
      provider: none,
      price: PRICE,
      sources: [
        { id: 'ones', text: ones },
        { id: 'dense', text: dense },
        { id: 'many', text: many },
      ],
      from: 'en',
      to: 'de',
    });
    expect(none.requests).toHaveLength(0);
    expect([...alone.keptSource]).toEqual(['ones', 'dense', 'many']);
    expect(alone.cost.toString()).toBe('0');
    // Next to a sendable string, only that one is sent; numbers short of the limits still go.
    const fits = Array.from({ length: 200 }, () => 'about 1234567 items').join(', ');
    const provider = stub(JSON.stringify({ translations: { soup: 'Suppe' } }));
    const mixed = await translate({
      provider,
      price: PRICE,
      sources: [
        { id: 'ones', text: ones },
        { id: 'soup', text: 'Soup' },
        { id: 'fits', text: fits },
        { id: 'short', text: '5 g' },
      ],
      from: 'en',
      to: 'de',
    });
    const asked = JSON.stringify(provider.requests[0]?.messages);
    expect(asked).not.toContain('1 1 1');
    expect(asked).toContain('⟦200:1234567⟧');
    expect(asked).toContain('⟦201:5⟧ g');
    expect([...mixed.keptSource]).toEqual(['ones']);
  });
});

describe('translateStrings, round 11', () => {
  it('refuses a digit or a placeholder glued to a placeholder: the numbers would merge (F1)', () => {
    /** Source, a translation of its masked text, and whether it is kept. */
    const cases: [string, string, boolean][] = [
      ['RM12.90', 'RM12⟦1:90⟧', false],
      ['CHF12.50', 'CHF12⟦1:50⟧', false],
      ['A1,5', 'A1⟦1:5⟧', false],
      ['A1,5', 'A1,⟦1:5⟧', true],
      ['v2.0.1', 'v2⟦1:0.1⟧', false],
      ['v2.0.1', 'v2.⟦1:0.1⟧', true],
      ['Vitamin B12, 5 g', 'Vitamin B, 12⟦1:5⟧ g', false],
      ['Vitamin B12, 5 g', 'Vitamin B12, ⟦1:5⟧ g', true],
      ['5 g, 0 sugar', '⟦1:5⟧⟦2:0⟧ g', false],
      ['5 g, 0 sugar', '⟦1:5⟧ g, ⟦2:0⟧ Zucker', true],
      ['5 g', '⟦1:5⟧0 g', false],
      // The same loose digits, moved to glue onto a placeholder.
      ['B0 5 g', 'B ⟦1:5⟧0 g', false],
      ['B0 5 g', 'B0 ⟦1:5⟧ g', true],
      // A loose digit on both sides of a placeholder (M9): glued, refused; apart, kept.
      ['A1 5 B2', 'A1⟦1:5⟧B2', false],
      ['A1 5 B2', 'A1 ⟦1:5⟧ B2', true],
      ['A1 5 B2', 'B2 ⟦1:5⟧ A1', true],
    ];
    for (const [source, translated, kept] of cases) {
      expect(unmaskNumbers(translated, maskNumbers(source)) !== undefined, translated).toBe(kept);
    }
  });

  it('refuses a glue hidden behind invisible format characters (round 12 I1)', () => {
    const cases: [string, string, boolean][] = [
      ['5 g, 0 sugar', '⟦1:5⟧\u200b⟦2:0⟧ g', false],
      ['5 g, 0 sugar', '⟦1:5⟧\u00ad\u200d⟦2:0⟧ g', false],
      ['5 g', '⟦1:5⟧\u200b0 g', false],
      ['RM12.90', 'RM12\u2060⟦1:90⟧', false],
      ['5 g, 0 sugar', '⟦1:5⟧ g,\u200b ⟦2:0⟧ Zucker', true],
    ];
    for (const [source, translated, kept] of cases) {
      expect(unmaskNumbers(translated, maskNumbers(source)) !== undefined, translated).toBe(kept);
    }
  });

  it('masking never glues a digit or another placeholder to a placeholder (F1)', () => {
    const glued = /\p{Nd}\u27e6|\u27e7\p{Nd}|\u27e7\u27e6/u;
    const sources = [
      'RM12.90',
      'CHF12.50',
      'A1,5',
      'v2.0.1',
      'Vitamin B12, 5 g',
      '5 g, 0 sugar',
      '1..5',
      '1,.5',
      '1.,5',
      '6x330ml',
      '6X330',
      '6х330',
      '1x2x3',
      '12ab34',
      '約5個6',
      '١٢٫٥١٢',
      '१२३४',
      '$.99.5',
      'B12.5,6',
      '0.5.5,5',
      "1'2'3",
    ];
    for (const source of sources) {
      const masked = maskNumbers(source);
      expect(masked.numbers.length, source).toBeGreaterThan(0);
      expect(glued.test(masked.text), masked.text).toBe(false);
      // Its own copy always restores.
      expect(unmaskNumbers(masked.text, masked), source).toBe(source);
    }
  });

  it('accepts loose digit runs in another order (M7)', () => {
    const masked = maskNumbers('B12 or C34');
    expect(masked.numbers).toEqual([]);
    expect(unmaskNumbers('C34 oder B12', masked)).toBe('C34 oder B12');
    expect(unmaskNumbers('C34 oder B21', masked)).toBeUndefined();
  });

  it('a source masked to exactly twice its length plus 20 is still sent; one more is not (M11)', () => {
    const tens = (letters: number) =>
      `${Array.from({ length: 10 }, () => '1').join(' ')} ${'x'.repeat(letters)}`;
    expect(maskNumbers(tens(1)).text.length).toBe(tens(1).length * 2 + 20);
    expect(tooNumberHeavy(tens(1))).toBe(false);
    expect(maskNumbers(tens(0)).text.length).toBe(tens(0).length * 2 + 21);
    expect(tooNumberHeavy(tens(0))).toBe(true);
  });

  it('says to keep a placeholder where the number would be a word, and the other number rules (F3)', async () => {
    const provider = stub(JSON.stringify({ translations: { a: 'Für ⟦1:1⟧ Person' } }));
    const result = await translate({
      provider,
      price: PRICE,
      sources: [{ id: 'a', text: 'For 1 person' }],
      from: 'en',
      to: 'de',
    });
    const rules = provider.requests[0]?.system[0]?.text ?? '';
    expect(rules).toContain(
      'Even where the target language would write the number as a word (one, ein, una, eine), keep the placeholder: "for ⟦1:1⟧ person" is "für ⟦1:1⟧ Person", never "für eine Person".',
    );
    expect(rules).toContain(
      'Use the number to get the words around it right (plural forms, agreement, ordinals). You may move a placeholder to where the target language puts that number.',
    );
    expect(rules).toContain(
      '- Never write a digit of your own outside a placeholder; keep digits that are part of a word or a code exactly as written.',
    );
    expect(rules).toContain(
      '- Keep every placeholder apart from digits and from other placeholders, as the source does: never glue a digit or another placeholder to it.',
    );
    expect([...result.texts]).toEqual([['a', 'Für 1 Person']]);
  });

  it('throws a TranslationCutError for an answer cut at its token cap, a plain LlmError otherwise (F2)', async () => {
    const run = (stop: string) =>
      translate({
        provider: stub('{"translations": {', stop),
        price: PRICE,
        sources: [{ id: 'a', text: 'Soup' }],
        from: 'en',
        to: 'de',
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
    for (const stop of ['max_tokens', 'length']) {
      const error = await run(stop);
      expect(error, stop).toBeInstanceOf(TranslationCutError);
      expect(error instanceof LlmError ? error.cost?.toString() : undefined).toBe('0.002');
    }
    const declined = await run('refusal');
    expect(declined).toBeInstanceOf(LlmError);
    expect(declined).not.toBeInstanceOf(TranslationCutError);
  });
});

describe('translateStrings, round 13', () => {
  it('never sends a source whose numbers mask glued across an invisible character (F1)', async () => {
    const sources = [
      { id: 'art', text: 'Art. 12\u200b34' },
      { id: 'size', text: 'Size 38\u00ad40' },
      { id: 'code', text: 'B12\u200b5kg' },
      { id: 'rlm', text: '\u200f5\u200f10' },
      { id: 'cgj', text: 'Box 5\u034f0' },
    ];
    expect(maskNumbers('Art. 12\u200b34').text).toBe('Art. ⟦1:12⟧\u200b⟦2:34⟧');
    for (const source of sources) {
      expect(neverSent(source.text), source.id).toBe(true);
      // Its faithful answer, its own masked text, would be refused after a paid call.
      expect(
        unmaskNumbers(maskNumbers(source.text).text, maskNumbers(source.text)),
      ).toBeUndefined();
    }
    const provider = stub('unused');
    const result = await translate({
      provider,
      price: PRICE,
      sources,
      from: 'en',
      to: 'de',
    });
    expect(provider.requests).toHaveLength(0);
    expect([...result.keptSource]).toEqual(['art', 'size', 'code', 'rlm', 'cgj']);
    expect(result.texts.size).toBe(0);
    expect(result.cost.toString()).toBe('0');
    // Invisible characters away from a glue still go.
    expect(neverSent('5 g,\u200b 0 sugar')).toBe(false);
    expect(neverSent('B12 \u200b5kg')).toBe(false);
  });

  it('refuses a glue hidden behind any default-ignorable character (F2)', () => {
    const cases: [string, string, boolean][] = [
      // The combining grapheme joiner (Mn).
      ['5 g, 0 sugar', '⟦1:5⟧\u034f⟦2:0⟧ g', false],
      // Variation selectors (Mn).
      ['5 g, 0 sugar', '⟦1:5⟧\ufe0f⟦2:0⟧ g', false],
      ['5 g', '⟦1:5⟧\u{e0100}0 g', false],
      // The Hangul filler (Lo).
      ['5 g, 0 sugar', '⟦1:5⟧\u3164⟦2:0⟧ g', false],
      // A format character that is not default-ignorable (an annotation anchor) still hides nothing.
      ['5 g, 0 sugar', '⟦1:5⟧\ufff9⟦2:0⟧ g', false],
      ['RM12.90', 'RM12\u3164⟦1:90⟧', false],
      ['5 g, 0 sugar', '⟦1:5⟧ g,\u034f ⟦2:0⟧ Zucker', true],
    ];
    for (const [source, translated, kept] of cases) {
      expect(unmaskNumbers(translated, maskNumbers(source)) !== undefined, translated).toBe(kept);
    }
    // The same set keeps such a source from being sent.
    for (const text of ['5\ufe0f0', '5\u31640', 'B12\u{e0100}5', '5\ufff90']) {
      expect(neverSent(text), text).toBe(true);
    }
  });

  it('keeps the invisible characters of an answer it restores (F6)', () => {
    const source = maskNumbers('5 g, 0 sugar');
    expect(unmaskNumbers('⟦1:5⟧ g,\u200b ⟦2:0⟧ Zucker', source)).toBe('5 g,\u200b 0 Zucker');
  });
});

describe('translateStrings, unusable answers (F1)', () => {
  const run = (text: string, stop: string, outputTokens: number) =>
    translate({
      provider: stub(text, stop, outputTokens),
      price: PRICE,
      sources: [{ id: 'a', text: 'Soup' }],
      from: 'en',
      to: 'de',
    }).then(
      () => 'answered',
      (error: unknown) => error,
    );

  it('throws a TranslationUnusableError for an answer not in the JSON asked for or a refusal, whatever its output tokens', async () => {
    const cases: [string, string, number][] = [
      ['no json', 'end_turn', 1],
      ['no json', 'end_turn', 0],
      ['', 'end_turn', 0],
      ['no json', 'stop', 500],
      ['', 'refusal', 1],
      ['', 'refusal', 0],
      ['{"translations": {"a": "Suppe"}}', 'refusal', 500],
      ['I cannot help', 'content_filter', 500],
      ['', 'content_filter', 0],
    ];
    for (const [text, stop, outputTokens] of cases) {
      const error = await run(text, stop, outputTokens);
      expect(error, `${stop} ${outputTokens}`).toBeInstanceOf(TranslationUnusableError);
      expect(error instanceof LlmError ? error.status : 'other').toBeUndefined();
      expect(error instanceof LlmError ? error.cost?.toString() : undefined).toBeDefined();
    }
  });

  it('throws a plain LlmError for a provider glitch: a stop reason neither an answer, a cut nor a refusal', async () => {
    const cases: [string, string, number][] = [
      ['', 'unknown', 0],
      ['{"translations": {"a": "Suppe"}}', 'unknown', 0],
      ['no json', 'unknown', 500],
      ['', 'error', 500],
      ['{"translations": {"a": "Suppe"}}', 'pause_turn', 500],
    ];
    for (const [text, stop, outputTokens] of cases) {
      const error = await run(text, stop, outputTokens);
      expect(error, `${stop} ${outputTokens}`).toBeInstanceOf(LlmError);
      expect(error, `${stop} ${outputTokens}`).not.toBeInstanceOf(TranslationUnusableError);
      expect(error, `${stop} ${outputTokens}`).not.toBeInstanceOf(TranslationCutError);
    }
  });

  it('a cut answer stays a TranslationCutError, and the JSON asked for is an answer', async () => {
    expect(await run('{"translations": {', 'max_tokens', 500)).toBeInstanceOf(TranslationCutError);
    expect(await run('{"translations": {"a": "Suppe"}}', 'end_turn', 1)).toBe('answered');
  });
});
