// Two CLIs need a starting direction, not saved presets. Keep preset-* for three or more AIs.
import { STARTS, DEFAULT_START } from './cli-adapters.mjs';
export function startOrder(first = DEFAULT_START) {
  if (!Object.hasOwn(STARTS,first)) throw new Error('시작 AI 는 claude 또는 codex 로 줘.');
  return Object.freeze({ id: 'sup-' + first, name: STARTS[first].name, chain:Object.freeze([...STARTS[first].chain]) });
}
