import { useEffect, useRef, useState } from 'react';
import { TxLink } from '../../components/TxLink';
import { txExplorer } from '../lib/amounts';
import { coinLabel } from '../lib/coins';
import { errorMessage } from '../lib/errors';
import { handInput } from '../lib/hand-answer';
import { utcText } from '../lib/orders';
import { type FinishTexts, type Finished, finishCommit, requestOutcome } from '../lib/owner-flow';
import type { StoreSession } from '../lib/store-session';
import type { HandInput, RefundableView, StoreView } from '../lib/types';
import { BUTTON_SECONDARY, BUTTON_TEXT, INPUT } from '../styles';
import { FinishedNotice } from './FinishedNotice';
import { Notice } from './Notice';

interface Props {
  session: StoreSession;
  view: StoreView;
  item: RefundableView;
  onAnswered: () => void;
}

export const REFUNDED_TEXTS: FinishTexts = {
  done: 'Recorded: the refund closed this order and the buyer was told.',
  onActivation: 'Recorded. It goes out when PayCore activates your store.',
  still: 'Your store is still applying it: press Refresh in a moment.',
};
export const DISMISSED_TEXTS: FinishTexts = {
  done: 'Dismissed: this payment is no longer listed.',
  onActivation: 'Dismissed. It applies when PayCore activates your store.',
  still: 'Your store is still applying it: press Refresh in a moment.',
};
export const DISMISS_EXPLAINED =
  'Dismiss only once you refunded this payment some other way: the buyer is told nothing, and it is no longer listed here.';

type Stage =
  | { kind: 'idle'; refusal?: string }
  | { kind: 'busy' }
  | { kind: 'finished'; finished: Finished; texts: FinishTexts };

/**
 * One payment to the owner that matched no terms (D11): the order it names,
 * its reference and each payment's transaction. Record the refund sent from
 * the wallet (a hand `refunded` answer, which closes the order), or dismiss it
 * once refunded some other way.
 */
export function RefundableItem({ session, view, item, onAnswered }: Props) {
  const [stage, setStage] = useState<Stage>({ kind: 'idle' });
  const [tx, setTx] = useState('');
  const [amount, setAmount] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const running = useRef(false);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const caip19 = item.payments[0]?.caip19 ?? '';
  const id = `refundable-${item.key.replace(/[^A-Za-z0-9_-]/g, '_')}`;

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  const send = async (input: HandInput, texts: FinishTexts) => {
    if (running.current) {
      return;
    }
    running.current = true;
    setProblem(undefined);
    setStage({ kind: 'busy' });
    let taken;
    try {
      taken = await session.api.handAnswer(item.key, input);
    } catch (error) {
      running.current = false;
      setStage({ kind: 'idle', refusal: errorMessage(error) });
      return;
    }
    const signal = lifetime.current?.signal;
    const finished = await finishCommit(
      session.api,
      requestOutcome(taken.request, view.status === 'pending'),
      {
        ...(signal === undefined ? {} : { signal }),
        ...(session.sleep === undefined ? {} : { sleep: session.sleep }),
      },
      texts,
    );
    if (signal?.aborted === true) {
      return;
    }
    setStage({ kind: 'finished', finished, texts });
    onAnswered();
  };

  const refund = () => {
    const built = handInput({ kind: 'refunded', tx, amount, caip19 });
    if (!built.ok) {
      setProblem(built.message);
      return;
    }
    void send(built.input, REFUNDED_TEXTS);
  };

  let actions;
  if (stage.kind === 'finished') {
    actions = (
      <FinishedNotice
        finished={stage.finished}
        api={session.api}
        texts={stage.texts}
        onRefreshed={(finished) => {
          setStage({ kind: 'finished', finished, texts: stage.texts });
          onAnswered();
        }}
      />
    );
  } else {
    const busy = stage.kind === 'busy';
    actions = (
      <div className="flex flex-col gap-8">
        <label className="text-14 flex flex-col gap-4">
          Refund transaction you sent
          <input
            id={`${id}-tx`}
            className={INPUT}
            value={tx}
            onChange={(event) => setTx(event.target.value)}
          />
        </label>
        <label className="text-14 flex flex-col gap-4">
          Amount refunded, in {coinLabel(caip19) ?? 'the coin'}
          <input
            id={`${id}-amount`}
            className={INPUT}
            inputMode="decimal"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
          />
        </label>
        <div className="flex flex-wrap items-center gap-12">
          <button type="button" className={BUTTON_SECONDARY} disabled={busy} onClick={refund}>
            Record the refund
          </button>
          <button
            type="button"
            className={BUTTON_TEXT}
            disabled={busy || confirming}
            onClick={() => setConfirming(true)}
          >
            Dismiss
          </button>
        </div>
        {confirming ? (
          <div className="flex flex-col gap-8">
            <Notice tone="warn">{DISMISS_EXPLAINED}</Notice>
            <div className="flex items-center gap-12">
              <button
                type="button"
                className={BUTTON_SECONDARY}
                disabled={busy}
                onClick={() => void send({ kind: 'dismiss' }, DISMISSED_TEXTS)}
              >
                Confirm dismiss
              </button>
              <button
                type="button"
                className={BUTTON_TEXT}
                disabled={busy}
                onClick={() => setConfirming(false)}
              >
                Keep it
              </button>
            </div>
          </div>
        ) : null}
        {busy ? (
          <p className="text-13 text-text-2" role="status">
            Sending...
          </p>
        ) : null}
      </div>
    );
  }
  const refusal = problem ?? (stage.kind === 'idle' ? stage.refusal : undefined);

  return (
    <li className="border-line flex flex-col gap-8 border-b py-12" data-refundable={item.key}>
      <div className="text-14 flex flex-col gap-4">
        <span className="font-mono break-all">{item.orderId}</span>
        <span className="text-13 text-text-2 break-all">
          {item.product} - reference <span className="font-mono">{item.reference}</span> -{' '}
          {utcText(item.createdAt).slice(0, 16)}
        </span>
        {item.payments.map((payment) => {
          const explorer = txExplorer(payment.caip19, payment.tx);
          return (
            <span key={payment.tx} className="text-13 flex flex-wrap items-center gap-8">
              {coinLabel(payment.caip19) ?? payment.caip19}
              <TxLink tx={payment.tx} {...(explorer === undefined ? {} : { explorer })} />
            </span>
          );
        })}
      </div>
      {actions}
      {refusal === undefined ? null : <Notice tone="error">{refusal}</Notice>}
    </li>
  );
}
