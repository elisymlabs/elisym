import { renderText } from '@elisym/askr-widget';
import { useEffect, useRef } from 'react';

interface Props {
  text: string;
}

/** A product description through the widget's DOM-built renderer, never as HTML (2.2). */
export function Description({ text }: Props) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = box.current;
    if (node !== null) {
      node.replaceChildren(renderText(document, text));
    }
  }, [text]);
  return <div ref={box} className="text-14 flex flex-col gap-8" />;
}
