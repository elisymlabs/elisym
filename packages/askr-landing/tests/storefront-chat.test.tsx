import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { ChatElement } from '../src/storefront/ChatElement';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

// A file of its own: it defines `askr-chat` as a stand-in that counts what the page asks of it.
const opened: string[] = [];
class FakeChat extends HTMLElement {
  openChat(): void {
    opened.push(this.getAttribute('store') ?? '');
  }
}
customElements.define('askr-chat', FakeChat);

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  opened.splice(0);
});

let box: HTMLElement | undefined;

/** Render the element, or render it again with new props into the same root. */
async function show(props: Parameters<typeof ChatElement>[0]): Promise<HTMLElement> {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  if (root === undefined || box === undefined) {
    box = document.createElement('div');
    document.body.append(box);
    root = createRoot(box);
  }
  const target = root;
  await act(async () => target.render(<ChatElement {...props} />));
  return box;
}

describe('the chat element on the storefront (2.2)', () => {
  it('is in page mode with the store, QR code and language, and stays shut until asked', async () => {
    const owner = 'a'.repeat(64);
    const box = await show({ owner, src: 'abcdefgh', lang: 'de', openRequest: 0 });
    const chat = box.querySelector('askr-chat');
    expect(chat?.getAttribute('store')).toBe(owner);
    expect(chat?.getAttribute('mode')).toBe('page');
    expect(chat?.getAttribute('src')).toBe('abcdefgh');
    expect(chat?.getAttribute('lang')).toBe('de');
    expect(opened).toEqual([]);
    await show({ owner, src: 'abcdefgh', lang: 'fr', openRequest: 1 });
    expect(opened).toEqual([owner]);
    expect(chat?.getAttribute('lang')).toBe('fr');
    await show({ owner, src: 'abcdefgh', lang: 'fr', openRequest: 2 });
    expect(opened).toEqual([owner, owner]);
  });

  it('carries no src without a QR code', async () => {
    const box = await show({ owner: 'a'.repeat(64), src: undefined, lang: 'en', openRequest: 0 });
    expect(box.querySelector('askr-chat')?.hasAttribute('src')).toBe(false);
  });
});
