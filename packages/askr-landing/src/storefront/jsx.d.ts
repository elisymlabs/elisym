import type { DetailedHTMLProps, HTMLAttributes } from 'react';

declare module 'react' {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      'askr-chat': DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & {
        store: string;
        mode?: 'page';
        src?: string;
      };
    }
  }
}
