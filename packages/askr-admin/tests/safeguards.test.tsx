import {
  type CatalogItemInput,
  type StoreConfig,
  type SyncDiff,
  buildCatalogAuth,
  buildConfigEvent,
  buildPolicyEvent,
  parseConfig,
} from '@elisym/askr';
import { buildStoreAuthEvent } from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CatalogKeys } from '../src/components/CatalogKeys';
import { CsvImport } from '../src/components/CsvImport';
import { DiffSummary } from '../src/components/DiffSummary';
import { PoliciesSection } from '../src/components/PoliciesSection';
import { ProductList } from '../src/components/ProductList';
import { Session } from '../src/components/Session';
import { SettingsSection } from '../src/components/SettingsSection';
import type { Outcome } from '../src/lib/catalog-writer';
import type { RelayReader } from '../src/lib/relay';
import { npubOf, secretKeySigner } from '../src/lib/signer';
import { readConfig } from '../src/lib/store-data';
import { formOfConfig, signStoreEvents } from '../src/lib/store-form';
import {
  ASSISTANT,
  NOW,
  OWNER,
  OWNER_KEY,
  SERVER_KEY,
  SERVER_KEY_SECRET,
  adminConfig,
  fakeApi,
  fakeReader,
  sessionDeps,
  storeView,
} from './fakes';
import { type Mounted, buttonNamed, click, mount, settle } from './mount';

let mounted: Mounted | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
});

const EMPTY_DIFF: SyncDiff = { created: [], updated: [], hidden: [], unchanged: [] };
const PRIVATE_PART = { voice: 'calm', instructions: 'Be brief.', notes: '' };

function signedConfig(name: string, createdAt: number): NostrEvent {
  return finalizeEvent(
    {
      ...buildConfigEvent(
        {
          assistant: ASSISTANT,
          origins: ['https://tea.example'],
          name,
          language: 'en',
          currency: 'USD',
          source: { kind: 'admin' },
          catalogKey: SERVER_KEY,
          private: PRIVATE_PART,
        },
        OWNER_KEY,
      ),
      created_at: createdAt,
    },
    OWNER_KEY,
  );
}

/** A config signed by O that no reader accepts (no name). */
function unparseableConfig(createdAt: number): NostrEvent {
  const good = signedConfig('Broken', createdAt);
  return finalizeEvent(
    {
      kind: good.kind,
      created_at: createdAt,
      tags: good.tags.filter((tag) => tag[0] !== 'name'),
      content: good.content,
    },
    OWNER_KEY,
  );
}

function configOf(event: NostrEvent): StoreConfig {
  const config = parseConfig(event);
  if (config === undefined) {
    throw new Error('config does not parse');
  }
  return config;
}

function tagOf(event: NostrEvent | undefined, name: string): string | undefined {
  return event?.tags.find((tag) => tag[0] === name)?.[1];
}

describe('a newest config that does not parse', () => {
  it('is told apart from no config, with the newest readable one to start from', async () => {
    expect(await readConfig(fakeReader([]), OWNER, NOW)).toEqual({ state: 'none' });
    const older = signedConfig('Tea Shop', NOW - 100);
    const read = await readConfig(fakeReader([older, unparseableConfig(NOW - 10)]), OWNER, NOW);
    expect(read).toMatchObject({ state: 'unreadable', newestAt: NOW - 10 });
    expect(read.state === 'unreadable' ? read.fallback?.name : undefined).toBe('Tea Shop');
    expect(read.state === 'unreadable' ? read.fallbackId : undefined).toBe(older.id);
    const alone = await readConfig(fakeReader([unparseableConfig(NOW - 10)]), OWNER, NOW);
    expect(alone).toMatchObject({
      state: 'unreadable',
      fallback: undefined,
      fallbackId: undefined,
    });
    const ok = await readConfig(fakeReader([older]), OWNER, NOW);
    expect(ok.state === 'ok' ? ok.id : undefined).toBe(older.id);
  });

  it('a pending store whose stored newest config does not parse names the stored one it falls back to', async () => {
    const stored = signedConfig('Stored Tea', NOW - 50);
    const api = fakeApi({
      store: vi.fn(async () => storeView({ status: 'pending', tier: null })),
      storedEvents: vi.fn(async () => ({
        events: [stored, unparseableConfig(NOW - 10)],
        truncated: false,
      })),
    });
    const reader = fakeReader([signedConfig('Relay Tea', NOW - 100)]);
    mounted = await mount(
      <Session
        deps={sessionDeps(api, reader)}
        onSignOut={() => undefined}
        onReplaceKey={() => undefined}
      />,
    );
    const { container } = mounted;
    await settle(
      () => container.querySelector('#sidebar-store-name')?.textContent === 'Stored Tea',
    );
    expect(container.textContent).toContain('shown as you signed them');
  });

  it('keeps the owner out of onboarding and says the settings must be saved again', async () => {
    const api = fakeApi();
    const reader = fakeReader([signedConfig('Tea Shop', NOW - 100), unparseableConfig(NOW - 10)]);
    mounted = await mount(
      <Session
        deps={sessionDeps(api, reader)}
        onSignOut={() => undefined}
        onReplaceKey={() => undefined}
      />,
    );
    const { container } = mounted;
    await settle(() => (container.textContent ?? '').includes('Overview'));
    expect(container.textContent).not.toContain('Set up your assistant');
    expect(container.textContent).toContain('Your newest published settings could not be read');
  });

  it('starts Settings from the readable version and dates the save after the unreadable one', async () => {
    const older = signedConfig('Tea Shop', NOW - 100);
    const api = fakeApi();
    const deps = sessionDeps(api, fakeReader([older]));
    mounted = await mount(
      <SettingsSection
        deps={deps}
        view={storeView()}
        config={configOf(older)}
        configError=""
        configUnreadableAt={NOW + 50}
        onRetry={async () => undefined}
        onSaved={async () => undefined}
      />,
    );
    const { container } = mounted;
    await settle(() => container.querySelector('#store-name') !== null);
    expect(container.textContent).toContain('starts from the newest version that can be read');
    await click(buttonNamed(container, 'Sign and save'));
    await settle(() => vi.mocked(api.storeEvents).mock.calls.length === 1);
    const [saved] = vi.mocked(api.storeEvents).mock.calls[0]?.[0] ?? [];
    expect(saved?.created_at).toBe(NOW + 51);
    expect(saved === undefined ? undefined : parseConfig(saved)?.name).toBe('Tea Shop');
  });
});

describe('a later refresh that fails', () => {
  it('keeps the dashboard with a warning; only the first load may fail the page', async () => {
    let fail = false;
    const api = fakeApi({
      store: vi.fn(async () => {
        if (fail) {
          throw new Error('Bad gateway');
        }
        return storeView();
      }),
    });
    mounted = await mount(
      <Session
        deps={sessionDeps(api, fakeReader([signedConfig('Tea Shop', NOW - 10)]))}
        onSignOut={() => undefined}
        onReplaceKey={() => undefined}
      />,
    );
    const { container } = mounted;
    await settle(() => (container.textContent ?? '').includes('Overview'));
    fail = true;
    await click(buttonNamed(container, 'Refresh'));
    await settle(() => (container.textContent ?? '').includes('could not be refreshed'));
    expect(container.textContent).toContain('Overview');
    expect(container.textContent).toContain('Tea Shop');
  });

  it('fails the page when the very first load fails', async () => {
    const api = fakeApi({
      store: vi.fn(async () => {
        throw new Error('Bad gateway');
      }),
    });
    mounted = await mount(
      <Session
        deps={sessionDeps(api, fakeReader([]))}
        onSignOut={() => undefined}
        onReplaceKey={() => undefined}
      />,
    );
    await settle(() => (mounted?.container.textContent ?? '').includes('Bad gateway'));
    expect(mounted.container.textContent).not.toContain('Overview');
  });
});

describe('policies that could not be read', () => {
  it('offer no Add, only a retry', async () => {
    const policy = finalizeEvent(
      {
        ...buildPolicyEvent({ slug: 'returns', title: 'Returns', body: '30 days' }),
        created_at: NOW - 5,
      },
      SERVER_KEY_SECRET,
    );
    let broken = true;
    const reader: RelayReader = {
      query: async (filter) => {
        if (broken) {
          throw new Error('relay down');
        }
        return fakeReader([policy]).query(filter);
      },
    };
    mounted = await mount(
      <PoliciesSection
        deps={sessionDeps(fakeApi(), reader)}
        view={storeView()}
        config={adminConfig()}
      />,
    );
    const { container } = mounted;
    await settle(() => (container.textContent ?? '').includes('could not be read'));
    expect(container.textContent).not.toContain('Add a policy');
    broken = false;
    await click(buttonNamed(container, 'Retry'));
    await settle(() => (container.textContent ?? '').includes('Add a policy'));
  });
});

describe('settings while the authorizations are unread', () => {
  it('cannot be saved until a retry reads them', async () => {
    const event = signedConfig('Tea Shop', NOW - 100);
    let broken = true;
    const reader: RelayReader = {
      query: async (filter) => {
        if (broken && filter.kinds?.includes(30497) === true) {
          throw new Error('relay down');
        }
        return fakeReader([event]).query(filter);
      },
    };
    const api = fakeApi();
    mounted = await mount(
      <SettingsSection
        deps={sessionDeps(api, reader)}
        view={storeView()}
        config={configOf(event)}
        configError=""
        onRetry={async () => undefined}
        onSaved={async () => undefined}
      />,
    );
    const { container } = mounted;
    await settle(() => (container.textContent ?? '').includes('authorizations could not be read'));
    expect(buttonNamed(container, 'Sign and save').disabled).toBe(true);
    await click(buttonNamed(container, 'Sign and save'));
    expect(api.storeEvents).not.toHaveBeenCalled();
    broken = false;
    await click(buttonNamed(container, 'Retry'));
    await settle(() => !buttonNamed(container, 'Sign and save').disabled);
  });

  it('a key the owner authorized only with a 30490 is not authorized: saving signs a 30497 for it', async () => {
    const merchantKey = getPublicKey(generateSecretKey());
    const config = configOf(
      finalizeEvent(
        {
          ...buildConfigEvent(
            {
              assistant: ASSISTANT,
              origins: ['https://tea.example'],
              name: 'Tea Shop',
              language: 'en',
              currency: 'USD',
              source: { kind: 'catalog' },
              catalogKey: merchantKey,
              private: PRIVATE_PART,
            },
            OWNER_KEY,
          ),
          created_at: NOW - 100,
        },
        OWNER_KEY,
      ),
    );
    const storeAuth = finalizeEvent(
      {
        ...buildStoreAuthEvent({ storePubkey: merchantKey, mode: 'self-host' }),
        created_at: NOW - 50,
      },
      OWNER_KEY,
    );
    const api = fakeApi();
    mounted = await mount(
      <SettingsSection
        deps={sessionDeps(api, fakeReader([storeAuth]))}
        view={storeView()}
        config={config}
        configError=""
        onRetry={async () => undefined}
        onSaved={async () => undefined}
      />,
    );
    const { container } = mounted;
    await settle(() => !buttonNamed(container, 'Sign and save').disabled);
    await click(buttonNamed(container, 'Sign and save'));
    await settle(() => vi.mocked(api.storeEvents).mock.calls.length === 1);
    const [, authorization] = vi.mocked(api.storeEvents).mock.calls[0]?.[0] ?? [];
    expect(tagOf(authorization, 'd')).toBe(merchantKey);
    expect(tagOf(authorization, 'mode')).toBe('self-host');
  });

  it('asks for the replace consent again for another config', async () => {
    const real = secretKeySigner(OWNER_KEY);
    const signer = {
      ...real,
      decrypt: async () => {
        throw new Error('declined');
      },
    };
    const deps = sessionDeps(fakeApi(), fakeReader([]), signer);
    const render = (config: StoreConfig) => (
      <SettingsSection
        deps={deps}
        view={storeView()}
        config={config}
        configError=""
        onRetry={async () => undefined}
        onSaved={async () => undefined}
      />
    );
    mounted = await mount(render(configOf(signedConfig('Tea Shop', NOW - 100))));
    const { container } = mounted;
    await settle(() => (container.textContent ?? '').includes('could not be read, so the fields'));
    await settle(() => container.querySelector('input[type="checkbox"]') !== null);
    const consent = () => {
      const box = container.querySelector('input[type="checkbox"]');
      if (!(box instanceof HTMLInputElement)) {
        throw new Error('no consent box');
      }
      return box;
    };
    await click(consent());
    await settle(() => !buttonNamed(container, 'Sign and save').disabled);
    await mounted.rerender(render(configOf(signedConfig('Tea Shop 2', NOW - 50))));
    await settle(() => !consent().checked);
    expect(buttonNamed(container, 'Sign and save').disabled).toBe(true);
  });
});

describe('copy: removing deletes, hidden is a visibility', () => {
  it('names the removed group of a diff "Removed"', async () => {
    mounted = await mount(<DiffSummary diff={{ ...EMPTY_DIFF, hidden: ['mug'] }} />);
    expect(mounted.container.textContent).toContain('Removed: 1');
    expect(mounted.container.textContent).not.toContain('Hidden');
  });

  it('labels each row button with the product title', async () => {
    const items: CatalogItemInput[] = [
      { d: 'mug', title: 'Mug', price: { amount: '1', currency: 'USD' } },
    ];
    mounted = await mount(
      <ProductList items={items} onEdit={() => undefined} onRemove={() => undefined} />,
    );
    const labels = [...mounted.container.querySelectorAll('button')].map((button) =>
      button.getAttribute('aria-label'),
    );
    expect(labels).toEqual(['Edit Mug', 'Remove Mug']);
  });
});

describe('the CSV import', () => {
  function choose(container: HTMLElement, files: { text: () => Promise<string>; size: number }) {
    const input = container.querySelector('input[type="file"]');
    if (!(input instanceof HTMLInputElement)) {
      throw new Error('no file input');
    }
    Object.defineProperty(input, 'files', { value: [files], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return input;
  }

  it('ignores a slow read of an earlier file that ends after a newer one', async () => {
    mounted = await mount(
      <CsvImport
        currency="USD"
        current={[]}
        onImport={() => Promise.resolve({ kind: 'ok', diff: EMPTY_DIFF })}
      />,
    );
    const { container } = mounted;
    let finishSlow: (text: string) => void = () => undefined;
    await act(async () => {
      choose(container, {
        size: 10,
        text: () =>
          new Promise<string>((resolve) => {
            finishSlow = resolve;
          }),
      });
    });
    await act(async () => {
      choose(container, { size: 10, text: async () => 'd,title,price\nnew,New,1\n' });
    });
    await settle(() => (container.textContent ?? '').includes('1 product read'));
    await act(async () => {
      finishSlow('d,title,price\nold-a,A,1\nold-b,B,2\n');
    });
    expect(container.textContent).toContain('1 product read');
    expect(container.textContent).not.toContain('2 products read');
  });

  it('warns that an import replaces a richer product whole, and resets the file field once published', async () => {
    const current: CatalogItemInput[] = [
      {
        d: 'pot',
        title: 'Pot',
        price: { amount: '30', currency: 'USD' },
        options: [{ name: 'Size', values: ['S'] }],
        variants: [{ id: 'pot-s', price: '30', available: true, values: ['S'] }],
      },
    ];
    let publish: (outcome: Outcome) => void = () => undefined;
    const onImport = vi.fn(
      () =>
        new Promise<Outcome>((resolve) => {
          publish = resolve;
        }),
    );
    mounted = await mount(<CsvImport currency="USD" current={current} onImport={onImport} />);
    const { container } = mounted;
    let input: HTMLInputElement | undefined;
    await act(async () => {
      input = choose(container, { size: 10, text: async () => 'd,title,price\npot,Pot,30\n' });
    });
    await settle(() => (container.textContent ?? '').includes('1 product read'));
    expect(container.textContent).toContain('replaces a product');
    expect(container.textContent).toContain('pot');
    const cleared = vi.fn();
    if (input !== undefined) {
      Object.defineProperty(input, 'value', { set: cleared, configurable: true });
    }
    await click(buttonNamed(container, 'Import 1 product'));
    expect(onImport).toHaveBeenCalledTimes(1);
    // Kept while it publishes: a failure would leave the file to retry.
    expect(cleared).not.toHaveBeenCalled();
    expect(buttonNamed(container, 'Importing...').disabled).toBe(true);
    await act(async () => {
      publish({ kind: 'ok', diff: EMPTY_DIFF });
    });
    expect(cleared).toHaveBeenCalledWith('');
  });
});

describe('keys and policy keys', () => {
  it('lists no key the owner authorized only with a 30490; a catalog key can be revoked', async () => {
    const storeKey = getPublicKey(generateSecretKey());
    const storeAuth = finalizeEvent(
      {
        ...buildStoreAuthEvent({ storePubkey: storeKey, mode: 'self-host' }),
        created_at: NOW - 50,
      },
      OWNER_KEY,
    );
    const serverAuth = finalizeEvent(
      { ...buildCatalogAuth({ key: SERVER_KEY, mode: 'hosted' }), created_at: NOW - 50 },
      OWNER_KEY,
    );
    mounted = await mount(
      <CatalogKeys
        deps={sessionDeps(fakeApi(), fakeReader([storeAuth, serverAuth]))}
        view={storeView()}
        config={undefined}
      />,
    );
    const { container } = mounted;
    await settle(() => (container.textContent ?? '').includes(npubOf(SERVER_KEY)));
    // A 30490 key writes the owner catalog through PayCore: listed, explained, never revoked here.
    const rows = [...container.querySelectorAll('li')];
    expect(rows).toHaveLength(2);
    const storeRow = rows.find((row) => (row.textContent ?? '').includes(npubOf(storeKey)));
    expect(storeRow?.textContent).toContain('writes your catalog through PayCore');
    expect(storeRow?.textContent).not.toContain('catalog key,');
    expect(storeRow?.querySelector('button')).toBeNull();
    const serverRow = rows.find((row) => (row.textContent ?? '').includes(npubOf(SERVER_KEY)));
    expect(serverRow?.textContent).toContain('catalog key');
    expect(serverRow?.querySelector('button')).toBeNull();
  });

  it('drops a kept policy key when the merchant catalog key changes', async () => {
    const first = getPublicKey(generateSecretKey());
    const second = getPublicKey(generateSecretKey());
    const merchant = getPublicKey(generateSecretKey());
    const config = configOf(
      finalizeEvent(
        buildConfigEvent(
          {
            assistant: ASSISTANT,
            origins: ['https://tea.example'],
            name: 'Tea Shop',
            language: 'en',
            currency: 'USD',
            source: { kind: 'catalog' },
            catalogKey: first,
            policyKey: merchant,
          },
          OWNER_KEY,
        ),
        OWNER_KEY,
      ),
    );
    const form = formOfConfig(config, PRIVATE_PART);
    const sign = async (merchantKey: string) => {
      const [event] = await signStoreEvents({
        form: { ...form, merchantKey },
        keys: { assistant: ASSISTANT, serverKey: SERVER_KEY },
        signer: secretKeySigner(OWNER_KEY),
        now: NOW,
        authorityEvents: [],
      });
      return tagOf(event, 'policy-key');
    };
    expect(await sign(first)).toBe(merchant);
    expect(await sign(npubOf(first))).toBe(merchant);
    expect(await sign(second)).toBe(second);
  });
});
