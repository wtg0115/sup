// 보관: AI 가 셋 이상이 되면 되살릴 자리. 현재 시작·실행은 이 파일을 읽지 않는다.
export const CATALOG = Object.freeze([
  { id: 'claude-code', label: 'Claude', connected: true },
  { id: 'codex', label: 'Codex', connected: true },
  { id: 'glm', label: 'GLM', connected: false },
  { id: 'kimi', label: 'Kimi', connected: false },
  { id: 'qwen', label: 'Qwen', connected: false },
  { id: 'deepseek', label: 'DeepSeek', connected: false },
]);
export const INITIAL = [
  { id: 'long-work', name: '긴 작업', chain: ['claude-code', 'codex'] },
  { id: 'quick', name: '빠른 확인', chain: ['codex', 'claude-code'] },
  { id: 'claude-only', name: 'Claude만', chain: ['claude-code'] },
  null, null,
];
const copy = value => JSON.parse(JSON.stringify(value));

export function validatePreset(value, catalog = CATALOG) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('프리셋을 확인해 줘.');
  if (typeof value.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(value.id)) throw new Error('프리셋 ID가 올바르지 않아.');
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.trim().length > 30) throw new Error('이름은 1~30자로 적어 줘.');
  if (!Array.isArray(value.chain) || value.chain.length === 0 || value.chain.length > catalog.length) throw new Error('AI를 한 개 이상 골라 줘.');
  if (new Set(value.chain).size !== value.chain.length) throw new Error('같은 AI는 순서에 한 번만 넣을 수 있어.');
  if (value.chain.some(id => !catalog.some(item => item.id === id))) throw new Error('목록에 없는 AI야.');
  return { id: value.id, name: value.name.trim(), chain: [...value.chain] };
}

export function saveSlot(slots, index, draft) {
  if (!Array.isArray(slots) || slots.length !== 5 || !Number.isInteger(index) || index < 0 || index > 4) throw new Error('프리셋은 다섯 칸이야.');
  const preset = validatePreset(draft);
  if (slots.some((item, at) => at !== index && item?.id === preset.id)) throw new Error('프리셋 ID가 겹쳐.');
  const result = copy(slots);
  result[index] = preset;
  return result;
}

export function moveEntry(chain, from, direction) {
  const result = [...chain];
  const to = from + direction;
  if (!Number.isInteger(from) || ![-1, 1].includes(direction) || from < 0 || from >= result.length || to < 0 || to >= result.length) return result;
  [result[from], result[to]] = [result[to], result[from]];
  return result;
}

export function missingConnections(preset, catalog = CATALOG) {
  return validatePreset(preset, catalog).chain.filter(id => !catalog.find(item => item.id === id).connected);
}

export function exportPresets(slots, defaultId, catalog = CATALOG) {
  const presets = slots.filter(Boolean).map(item => validatePreset(item, catalog));
  if (presets.length < 1 || presets.length > 5 || new Set(presets.map(item => item.id)).size !== presets.length) throw new Error('프리셋 목록을 확인해 줘.');
  if (!presets.some(item => item.id === defaultId)) throw new Error('기본 프리셋이 없어.');
  const missing = [...new Set(presets.flatMap(item => missingConnections(item, catalog)))];
  if (missing.length) throw new Error('먼저 연결해야 하는 AI: ' + missing.join(', '));
  return { schema_version: '0.1', default: defaultId, presets };
}

// Independent screen simulation. No process spawning or terminal input.
export function beginPreview(preset, catalog = CATALOG) {
  const clean = validatePreset(preset, catalog);
  const missing = missingConnections(clean, catalog);
  if (missing.length) throw new Error('연결 준비가 필요해: ' + missing.map(id => catalog.find(item => item.id === id).label).join(', '));
  return { chain: clean.chain, index: 0, phase: 'active' };
}

export function advancePreview(state, event) {
  if (!state || !Array.isArray(state.chain)) throw new Error('실행 상태가 없어.');
  if (event === 'request' && state.phase === 'active') {
    if (state.index + 1 >= state.chain.length) throw new Error('이 프리셋에는 다음 AI가 없어.');
    return { ...state, phase: 'waiting-turn' };
  }
  if (event === 'turn-ended' && state.phase === 'waiting-turn') return { ...state, phase: 'waiting-exit' };
  if (event === 'process-exited' && state.phase === 'waiting-exit') return { ...state, index: state.index + 1, phase: 'active' };
  if (event === 'cancel' && ['waiting-turn', 'waiting-exit'].includes(state.phase)) return { ...state, phase: 'active' };
  return { ...state };
}

export function usageLabel(value, freshness = 'fresh') {
  if (freshness !== 'fresh' || typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) return '모름';
  return Math.round(value) + '%';
}
