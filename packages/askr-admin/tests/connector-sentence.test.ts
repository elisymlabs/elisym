import { describe, expect, it } from 'vitest';
import { connectorResultSentence } from '../src/lib/connector';

describe('connectorResultSentence', () => {
  it('names a bot check and the ways out when the home page refuses the reader', () => {
    expect(
      connectorResultSentence({
        status: 'verification_failed',
        failures: [{ origin: 'https://shop.example', reason: 'blocked' }],
      }),
    ).toBe(
      'Your site could not be verified, so nothing was synced: https://shop.example refuses automated readers (often a bot check such as Cloudflare, or a password or maintenance page): let the AskrConnector user agent through where your host allows it, or import a CSV file or a product feed instead.',
    );
  });

  it('adds the bot check hint to a closed source only for a refusing status', () => {
    for (const httpStatus of [401, 403, 429, 503]) {
      expect(
        connectorResultSentence({
          status: 'source_closed',
          url: 'https://shop.example/products.json',
          reason: `HTTP ${httpStatus}`,
          httpStatus,
        }),
      ).toContain('often a bot check such as Cloudflare');
    }
    expect(
      connectorResultSentence({
        status: 'source_closed',
        url: 'https://shop.example/products.json',
        reason: 'HTTP 404',
        httpStatus: 404,
      }),
    ).toBe(
      'The source is closed: https://shop.example/products.json answered HTTP 404. Check that your products are public.',
    );
  });

  it('says what a shop that keeps answering 429 means, and the ways to import now', () => {
    expect(
      connectorResultSentence({
        status: 'error',
        reason: 'rate_limited',
        message: 'shop.example answered "too many requests" (HTTP 429)',
      }),
    ).toBe(
      'The shop answered "too many requests" (HTTP 429), so nothing was imported. Some shops, Shopify among them, limit automated readers on servers this way: try again later (a store that is already syncing tries again on its schedule), or use a CSV file or a product feed to import now.',
    );
    expect(connectorResultSentence({ status: 'error', message: 'boom' })).toBe(
      'The sync failed: boom.',
    );
    expect(
      connectorResultSentence({ status: 'error', reason: 'too_many_products', message: 'big' }),
    ).toBe('The sync failed: big. Move to a larger plan: open Billing.');
  });
});
