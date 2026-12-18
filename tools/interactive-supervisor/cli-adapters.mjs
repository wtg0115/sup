import {platform as defaultPlatform} from './platform.mjs';
import {POSIX_NATIVE_PACKAGES} from './native-layouts.mjs';
// cli-adapters.mjs — what differs between the CLIs sup drives, kept as data in one place (10-27 rule): how the input box
// looks on screen and which of its own windows it draws. The screen code reads these entries and never asks which CLI it
// is; another CLI, or a CLI on Mac/Linux that draws differently, is another entry here, not another branch.
//
// input.layout — the shape of the input box (screen-model.mjs):
//   ruled   a rule line, the prompt row starting with `mark`, continuation rows, a rule line
//   footed  the last row starting with `mark`, continuation rows up to a blank row, then at most `footer` rows (a status
//           line) and nothing else to the bottom of the screen; plainMark: a mark drawn dim or grey is not the box's
// A row starting with `mark` and a number ("› 1. …") is a selection window, never the input box.
// dialogs — a window the CLI draws where sup must act or say so. title: a row containing it; options: rows that are exactly
// one option, with or without the selection mark — or one option, a gap of two or more spaces and its description (11-11).
// Both must be there — words quoted in a conversation are not a dialog.
// hold (11-11): a window sup never answers and that stops a switch and a quit while it is up. Its kind is the reason in the
// decision and the log; attention is what the overlay asks of the person.
// background — 'stop-hook' reads the Stop count; 'ps-check' requires a new /ps zero result under an input lock before exit.
// null is unread and never sends an automatic switch. A manual switch remains the person's choice.
// versions (10-27) — pattern: what `--version` prints, the version in its first group; verified: the versions whose signals,
// screens and exit were checked on a real run. Other versions need a matching saved fingerprint before starting.
// Static inspection never promotes a version into this list; only a person's real run does.

export const DEFAULT_CONTROL=Object.freeze({exit_text:'/exit',enter_delay_ms:300,enter_key:13,clear_home:5,clear_erase:127,ps_text:'/ps'});
export const DEFAULT_START='claude';
export const STARTS=Object.freeze({claude:{name:'Claude 먼저',chain:['claude-code','codex']},codex:{name:'Codex 먼저',chain:['codex','claude-code']}});
export const SIGNAL_CHANNELS=Object.freeze({hooks:{adapter:'claude-signals',source:'claude'},rollout:{adapter:'codex-signals',rpc:'codex-account-rpc',observer:'codex-observer',pool:'codex',excerpt:'codex'}});
const COMMAND_CONFIRM=Object.freeze({title:'Would you like to run the following command?',options:Object.freeze(['1. Yes, proceed (y)','2. No, and tell Codex what to do differently (esc)']),hint:'Press enter to confirm or esc to cancel'});
export const CLIS = Object.freeze({
  claude: Object.freeze({
    nativePackage: POSIX_NATIVE_PACKAGES.claude,
    label: 'Claude', adapter: 'claude-signals', background: 'stop-hook',
    control: DEFAULT_CONTROL, transcript:'hook-dialogue', signals:{mode:'hooks',source:SIGNAL_CHANNELS.hooks.source},
    trust:{reader:'json-projects',preflight:false},
    startup:{method:'session-hook',usage_warning:true},
    remote_approval:Object.freeze({kind:'numbered-confirm',title:'Do you want to proceed?',hint:'Esc to cancel · Tab to amend'}),
    versions: Object.freeze({ pattern: '^(\\d+\\.\\d+\\.\\d+)\\b', verified: Object.freeze(['2.1.281']) }),
    // Claude Code 2.1.281 (10-21 captures).
    input: Object.freeze({ layout: 'ruled', mark: '❯' }),
    dialogs: Object.freeze([
      // On an untrusted folder (221023 …): "Accessing workspace" … "❯ No, exit" / "Yes, I trust this folder".
      { kind: 'trust', title: 'Is this a project you created or one you trust?', options: ['No, exit', 'Yes, I trust this folder'] },
      // After /exit with background tasks still running (221703).
      { kind: 'background-exit', title: 'Background work is running', options: ['1. Exit and stop tasks', '2. Move to background and exit', '3. Stay'],stop:'1. Exit and stop tasks' },
    ]),
  }),
  codex: Object.freeze({
    nativePackage: POSIX_NATIVE_PACKAGES.codex,
    // Neither a missing badge nor /ps empty proves idle. Read the process tree (B41); /ps stays disabled.
    return_mode:'available', label: 'Codex', adapter: 'codex-signals', background: 'process-tree',
    process_helper_prefix:'codex-',
    process_tool_parts:Object.freeze(['node_repl']),
    control: DEFAULT_CONTROL, transcript:'rollout-dialogue', return_candidate:true, signals:{mode:'rollout',needsTurnKey:true},
    trust:{reader:'toml-projects',preflight:true},
    guidance:{mode:'environment'},
    remote_approval:Object.freeze({kind:'command-confirm',...COMMAND_CONFIRM}),
    // 12-01 225529: Esc on a code-mode approval does not end the turn; a denial also interrupts it (12-14 decision).
    deny_interrupt:true,
    approval:{keys:Object.freeze(['approvals_reviewer','apps._default.approvals_reviewer'])},
    away_approval:COMMAND_CONFIRM,
    startup:{method:'developer-config',flag:'-c',key:'developer_instructions',usage_warning:false},
    ps_event:'codex-ps-check',
    ps: Object.freeze({ title: 'Background terminals', empty: 'No background terminals running.' }),
    versions: Object.freeze({ pattern: '^codex-cli (\\d+\\.\\d+\\.\\d+)$', verified: Object.freeze(['0.163.0', '0.164.0', '0.167.0']) }),
    // 0.164.0: real runs — work8 twice and trial check 13/13 (11-03, KB B31.7).
    // 0.167.0: work11 20261112-115514-9bac8f5e — trust unlock 1163 ms, switch/quit exit 0, trial check 13/13.
    // Codex 0.163.0 (221451, 011331 child-2): "› " and the text (a dim placeholder "Ask Codex to do anything" when empty), a
    // blank row, the status line (model · folder · title) at the bottom. The work line ("Working (57s • esc to interrupt)")
    // is above the box. A sent prompt stays in the history as "› …" with its mark dim (the box's is bold only): plainMark.
    input: Object.freeze({ layout: 'footed', mark: '›', footer: 1, plainMark: true }),
    dialogs: Object.freeze([
      // 0.167.0 real runs 154524 / 155543: review alone does not trust a hook.
      {kind:'hook-review',title:'Hooks need review',options:['1. Review hooks','2. Trust all and continue',"3. Continue without trusting (hooks won't run)"],
        needles:{'1. Review hooks':null},
        hold:true,release_start_lock:true,attention:'Codex 훅 검토를 CLI 화면에서 골라 줘'},
      // On an untrusted folder (221302, 221451): "Folder access" … "› 1. Trust and continue" / "2. Quit".
      { kind: 'trust', title: 'Trust this folder? Codex can', options: ['1. Trust and continue', '2. Quit'] },
      // 0.167.0 (11-11 010527, 011450): the same title, the second option "2. Back to Agent Command Center", the hint line
      // "enter continue · esc back". Both shapes are read.
      { kind: 'trust', title: 'Trust this folder? Codex can', options: ['1. Trust and continue', '2. Back to Agent Command Center'] },
      // 0.167.0 at a turn end near a usage limit (11-11 010527, 011255, 011450): "Approaching rate limits" / "Switch to <model>
      // for lower credit usage?" — 1. Switch to <model> (marked, the default), 2. Keep current model, 3. Keep current model
      // (never show again), each with a description column. The model name changes, so 1 is not matched (selected is null
      // while the mark is on it). Never answered, like the trust screen (B30.8): the person picks.
      { kind: 'model-switch-prompt', title: 'Approaching rate limits', options: ['2. Keep current model', '3. Keep current model (never show again)'],
        hold: true, attention: 'Codex 가 모델을 바꿀지 묻는 중 — CLI 화면에서 직접 골라 줘' },
    ]),
  }),
});
export const profileFor = adapter => Object.values(CLIS).find(c=>c.adapter===adapter)??null;
export const relayControl = adapter => profileFor(adapter)?.control??DEFAULT_CONTROL;
export const trustWarningText = profile => profile.label+' 가 이 폴더를 아직 신뢰하지 않음 — 전환하면 신뢰 창에서 멈춤';
export const stopOption = dialog => CLIS[dialog?.cli]?.dialogs.find(d=>d.kind===dialog.kind&&d.stop)?.stop??null;

/** The entry for a provider's adapter (providers.mjs), or null (the mock CLI): then every entry's shapes are tried. */
export const cliFor = adapter => Object.entries(CLIS).find(([, c]) => c.adapter === adapter)?.[0] ?? null;
/** The input box shapes to try: one CLI's, or all of them in table order. */
export const inputShapes = cli => (CLIS[cli] ? [CLIS[cli].input] : Object.values(CLIS).map(c => c.input));
/** The version in what a CLI's `--version` printed, or null when it does not read as that CLI's. */
export function parseVersion(cli, text) {
  const m = CLIS[cli] && typeof text === 'string' ? new RegExp(CLIS[cli].versions.pattern).exec(text.trim()) : null;
  return m ? m[1] : null;
}
/** { cli, label, version, verified } — a CLI without an entry (the mock) is never held back; an unread version is not verified. */
export function versionInfo(cli, version, {platform=defaultPlatform,screenProfile='unverified'}={}) {
  if (!CLIS[cli]) return { cli, label: cli, version: version ?? null, verified: true };
  const evidence=platform.cliEvidence({cli,version:version??null,screenProfile,verified:!!version&&CLIS[cli].versions.verified.includes(version)});
  return { cli, label: CLIS[cli].label, version: version ?? null, verified:evidence.verified,...(evidence.evidence?{evidence:evidence.evidence,controlsVerified:evidence.controlsVerified}:{}) };
}
/** Every dialog, each with the name of the CLI that draws it. */
export const DIALOGS = Object.freeze(Object.entries(CLIS).flatMap(([cli, c]) => c.dialogs.map(d => Object.freeze({ ...d, cli }))));
/** What the overlay asks of the person for each holding window, by its kind (the reason a decision gives while it is up). */
export const HOLD_TEXT = Object.freeze(Object.fromEntries(DIALOGS.filter(d => d.hold).map(d => [d.kind, d.attention])));
