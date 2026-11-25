import Decimal from 'decimal.js-light';
import type { ContentBlock, ModelPrice, TurnRequest } from './types';

/**
 * Input tokens counted for one image (5.8). Uploads are re-encoded to at most 2048 px a side, and
 * a vision model reads such an image as at most about width * height / 750 tokens
 * (2048 * 2048 / 750 = 5 593): rounded up, so an image never costs more than its estimate.
 */
export const IMAGE_INPUT_TOKENS = 6_000;
/**
 * Bytes of prompt text counted as one input token (5.8): one, a true upper bound (no token is
 * shorter than a byte), so the estimate never falls below what a provider can bill.
 */
const BYTES_PER_TOKEN = 1;
/**
 * A margin for the role markers a provider wraps each message in (5.8), counted on top of its
 * bytes so the estimate stays an upper bound.
 */
export const MESSAGE_FRAME_TOKENS = 16;
/**
 * A margin for the wrapper a provider puts around each block (5.8): every system block, message
 * content block and tool spec, counted on top of its bytes so the estimate stays an upper bound.
 */
export const BLOCK_FRAME_TOKENS = 8;
/**
 * A margin for the tool-use instructions a provider adds on its own when a request sends tools
 * (5.8): counted once on top of the tool specs, so the bound holds for such requests too.
 */
export const TOOLS_PROMPT_TOKENS = 1_000;
const MILLION = new Decimal(1_000_000);

function blockText(block: ContentBlock): string {
  switch (block.type) {
    case 'text':
      return block.text;
    case 'tool_use':
      return `${block.name}${JSON.stringify(block.input)}`;
    case 'tool_result':
      return block.content;
    case 'thinking':
      return block.thinking;
    case 'redacted_thinking':
      return block.data;
    case 'image':
      return '';
  }
}

/**
 * The most input tokens a request can be billed (5.8): every UTF-8 byte of its system prompt,
 * messages and tool specs counted as a token (an upper bound for any tokenizer), plus
 * `IMAGE_INPUT_TOKENS` for each image, `MESSAGE_FRAME_TOKENS` for each message,
 * `BLOCK_FRAME_TOKENS` for each block and tool spec, and `TOOLS_PROMPT_TOKENS` once when it sends
 * tools (the provider's hidden tool-use prompt): an upper bound for requests with tools too.
 */
export function maxInputTokens(
  request: Pick<TurnRequest, 'system' | 'messages' | 'tools'>,
): number {
  const encoder = new TextEncoder();
  const texts = [
    ...request.system.map((block) => block.text),
    ...request.messages.flatMap((message) => message.content.map((block) => blockText(block))),
    ...request.tools.map(
      (tool) => `${tool.name}${tool.description}${JSON.stringify(tool.inputSchema)}`,
    ),
  ];
  const bytes = texts.reduce((total, text) => total + encoder.encode(text).length, 0);
  const contentBlocks = request.messages.flatMap((message) => message.content);
  const images = contentBlocks.filter((block) => block.type === 'image').length;
  const blocks = request.system.length + contentBlocks.length + request.tools.length;
  const toolsPrompt = request.tools.length > 0 ? TOOLS_PROMPT_TOKENS : 0;
  return (
    Math.ceil(bytes / BYTES_PER_TOKEN) +
    images * IMAGE_INPUT_TOKENS +
    request.messages.length * MESSAGE_FRAME_TOKENS +
    blocks * BLOCK_FRAME_TOKENS +
    toolsPrompt
  );
}

/**
 * What one call can cost at most, in USD, exact (5.8): its most input tokens at the dearest of the
 * input, cached-input and cache-write prices, plus its `maxTokens` at the output price. A job
 * reserves this per call, not its whole cap.
 */
export function estimateTurnCost(
  request: Pick<TurnRequest, 'system' | 'messages' | 'tools' | 'maxTokens'>,
  price: ModelPrice,
): Decimal {
  const inputPrice = [price.cachedInput, price.cacheWrite]
    .map((value) => new Decimal(value))
    .reduce(
      (dearest, candidate) => (candidate.greaterThan(dearest) ? candidate : dearest),
      new Decimal(price.input),
    );
  return new Decimal(maxInputTokens(request))
    .times(inputPrice)
    .plus(new Decimal(request.maxTokens).times(price.output))
    .div(MILLION);
}
