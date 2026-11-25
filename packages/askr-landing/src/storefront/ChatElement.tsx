import { useEffect, useRef } from 'react';

interface Props {
  owner: string;
  /** The QR code the visitor came by (3). */
  src: string | undefined;
  /** The page's language: the chat speaks it too, and keeps the page's texts in it (2.2, 7). */
  lang: string;
  /** Set when the visitor asks for the chat: opens it. */
  openRequest: number;
}

interface ChatHost extends HTMLElement {
  openChat?: () => void;
}

/** The store's assistant in page mode (2.2): no floating launcher; the page's button opens it. */
export function ChatElement({ owner, src, lang, openRequest }: Props) {
  const host = useRef<ChatHost>(null);
  useEffect(() => {
    if (openRequest > 0) {
      host.current?.openChat?.();
    }
  }, [openRequest]);
  return (
    <askr-chat
      ref={host}
      store={owner}
      mode="page"
      lang={lang}
      {...(src === undefined ? {} : { src })}
    />
  );
}
