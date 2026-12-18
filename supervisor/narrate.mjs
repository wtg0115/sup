// narrate.mjs — 로그 레코드를 사람이 읽는 한 줄로 바꾼다. 순수하다(입출력 없음).
//
// 터미널에는 이 줄만 나간다. JSON 은 로그 파일에만 있다(보고 싶으면 run --raw).
// 첫 실물 체험에서 터미널엔 로그 JSON 만 흘렀고, 사람 눈엔 돌아가는지조차 안 보였다(09-26).
//
// 한 줄에 하나: 시각, 누가, 무엇을.
//   17:37:20  a-cli  notes/hello.md 만듦
//   17:37:25  사용량 84% — 지금 일이 끝나면 b-cli 로 넘긴다
//
// 상태 이름(draining, turn_done …)은 화면에 안 쓴다. 사용자가 궁금한 건 지금 누가 뭘 하나,
// 한도는 얼마나 남았나, 내가 뭘 해야 하나 — 이 셋이다(KB C1). 설계 용어는 답이 아니다.
//
// 로그만 보고 말한다. 로그에 없는 것은 하나 — "다음은 누구인가"다. 그건 부르는 쪽이
// peekNext 로 준다. 레코드 순서대로 먹이면 되고, 같은 레코드 열에는 늘 같은 줄이 나온다.

/** 이만큼 활동이 없으면 "조용하다" 한 줄. 같은 간격으로 되풀이한다. */
export const QUIET_MS = 60_000;

// 상태 이름을 화면에 써야 할 때(명령을 못 받는 이유 등) 대신 쓰는 말
const STATE_WORDS = {
  idle: '맡은 일이 없다',
  running: '일하는 중이다',
  draining: '하던 일을 마무리하는 중이다',
  switching: '다음으로 넘기는 중이다',
  cooldown: '한도가 풀리길 기다리는 중이다',
  evaluating: '다음을 고르는 중이다',
  failed: '멈춰 있다',
};

/** 상태 이름 → 사람 말. 모르는 이름이면 그대로 — 조용히 지우면 무슨 상태인지 아예 모른다 */
export function stateWord(name) {
  return STATE_WORDS[name] ?? name;
}

const DOING = {
  write: (t) => `${t} 만듦`,
  edit: (t) => `${t} 고침`,
  delete: (t) => `${t} 지움`,
  read: (t) => `${t} 읽음`,
  run: (t) => `실행: ${t}`,
  say: (t) => `말: ${t}`,
};

// 요약에서 파일은 이름을, 명령은 서로 다른 것 앞 몇 개를 늘어놓고, 읽기·말은 몇 번인지만 센다
const FILE_WHATS = ['write', 'edit', 'delete'];
const COUNT_WORD = { read: '읽음', say: '말' };
const FILE_WORD = { write: '만듦', edit: '고침', delete: '지움' };
const MAX_FILES = 10;
const MAX_COMMANDS = 3;
const COMMAND_WIDTH = 40;

function clipTo(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function listed(items, max, fmt = (x) => x, sep = ', ') {
  const shown = items.slice(0, max).map(fmt).join(sep);
  return items.length > max ? `${shown} 외 ${items.length - max}개` : shown;
}

/** 백엔드 하나의 요약 줄들. 순수. 만든 파일을 고친 건 "만듦"에만 둔다 — 같은 파일이 두 번 나오지 않게 */
function summaryRows(box) {
  const rows = [];
  for (const w of FILE_WHATS) {
    const names = [...box[w]].filter((name) => w !== 'edit' || !box.write.has(name));
    if (names.length) rows.push(`${FILE_WORD[w]}  ${listed(names, MAX_FILES)}`);
  }
  if (box.run > 0) {
    const cmds = listed([...box.commands], MAX_COMMANDS, (c) => clipTo(c, COMMAND_WIDTH), ' · ');
    rows.push(`실행  ${cmds} (${box.run}번)`);
  }
  const counts = Object.keys(COUNT_WORD)
    .filter((w) => box[w] > 0)
    .map((w) => `${COUNT_WORD[w]} ${box[w]}번`);
  if (counts.length) rows.push(`그 밖  ${counts.join(' · ')}`);
  return rows;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 로그 시각(ISO) → 이 기계 시각 HH:MM:SS */
export function localTime(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function clockOf(ms, time) {
  return time(new Date(ms).toISOString()).slice(0, 5);
}

/** 밀리초 → "3분 12초" */
export function duration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}시간 ${m}분`;
  if (m > 0) return sec > 0 ? `${m}분 ${sec}초` : `${m}분`;
  return `${sec}초`;
}

function pct(v) {
  return `${Math.round(v * 100)}%`;
}

/**
 * 작업 폴더 안의 경로는 폴더 기준으로 줄인다. 구분자와 대소문자는 가리지 않고 비교한다 —
 * 같은 폴더를 한쪽은 역슬래시, 한쪽은 슬래시로 적어 오는 일이 있다.
 */
export function shortPath(path, cwd) {
  if (!cwd || typeof path !== 'string') return path;
  const norm = (s) => s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const base = norm(cwd);
  if (base === '' || !norm(path).startsWith(base + '/')) return path;
  return path.slice(cwd.replace(/[\\/]+$/, '').length + 1);
}

/**
 * @param {object} [o]
 * @param {string|null} [o.cwd]      작업 폴더. 이 안의 경로는 줄여 보인다
 * @param {Function} [o.time]        ISO → 화면 시각. 테스트가 고정한다
 * @param {Function} [o.peekNext]    () → 다음에 넘길 백엔드 id|null
 * @param {number} [o.quietMs]
 */
export function createNarrator({ cwd = null, time = localTime, peekNext = () => null, quietMs = QUIET_MS } = {}) {
  let firstTs = null;
  let lastTs = null;
  let current = null; // 지금 일하는 백엔드
  let stateTo = 'idle';
  let lastActivityMs = null;
  let lastQuietMs = null;
  let pendingHandoff = null; // 직전 make_handoff 의 파일·기록 여부
  let lastFailure = null;
  let settings = null;
  const shownReading = new Map(); // 백엔드 → 마지막으로 보여준 "5시간 x% · 7일 y%"
  const lastReading = new Map();
  const handoffFiles = [];
  const outputDirs = [];
  let switches = 0;
  const did = new Map(); // 백엔드 → {write:Set, edit:Set, delete:Set, read:n, run:n, say:n}
  const order = []; // 요약에 나올 백엔드 순서 — 처음 등장한 순

  function seen(id) {
    if (!id || did.has(id)) return;
    did.set(id, { write: new Set(), edit: new Set(), delete: new Set(), commands: new Set(), read: 0, run: 0, say: 0 });
    order.push(id);
  }

  function row(ts, who, text) {
    return who ? `${time(ts)}  ${who}  ${text}` : `${time(ts)}  ${text}`;
  }

  // 임계값을 넘은 창을 고른다. 시작 기록에 임계값이 있으면 그걸로, 없으면 높은 쪽.
  function usageText(backend) {
    const r = lastReading.get(backend);
    if (!r) return null;
    const t = settings?.thresholds?.[backend] ?? null;
    if (t && typeof r.short === 'number' && r.short >= t.short) return `사용량 ${pct(r.short)}`;
    if (t && typeof r.long === 'number' && r.long >= t.long) return `사용량 ${pct(r.long)} (7일)`;
    const hi = Math.max(r.short ?? 0, r.long ?? 0);
    return `사용량 ${pct(hi)}`;
  }

  // 시작할 때 이 run 이 실제로 쓰는 기준. 체험(09-26)에선 화면이 90% 를 그리는데 실제 판단은 1% 였다
  function startText(s) {
    const rules = Object.entries(s.thresholds ?? {})
      .filter(([, t]) => t)
      .map(([id, t]) => `${id} 5시간 ${pct(t.short)} · 7일 ${pct(t.long)}`);
    const rule = rules.length ? `넘기는 기준 ${rules.join(' / ')}` : '사용량으로 넘기는 기준 없음';
    return `설정 ${s.config_file ?? '(경로 모름)'} — ${rule}`;
  }

  function onTransition(r) {
    const { from, to, trigger } = r;
    stateTo = to;
    if (trigger === 'user_reset' || trigger === 'spawn') {
      // spawn_next 보다 heartbeat 가 먼저 올 수 있다. 이전 자식의 시각을 새 시작에 쓰지 않는다.
      current = null;
      lastActivityMs = Date.parse(r.ts);
      lastQuietMs = null;
    }
    if (from === 'idle' && to === 'running' && r.settings) {
      lastFailure = null;
      settings = r.settings;
      return row(r.ts, null, startText(r.settings));
    }

    if (from === 'running' && to === 'draining') {
      const next = peekNext();
      const why = usageText(current) ?? '전환 요청';
      return next
        ? row(r.ts, null, `${why} — 지금 일이 끝나면 ${next} 로 넘긴다`)
        : row(r.ts, null, `${why} — 지금 일이 끝나면 넘기려는데 넘길 곳이 없다`);
    }
    if (trigger === 'drain_timeout') {
      return row(r.ts, current, '마무리가 상한 안에 안 끝나 끊었다 — 끝난 걸 확인하고 넘긴다');
    }
    if (from === 'draining' && to === 'switching') return row(r.ts, current, '하던 일을 마쳤다');
    if (trigger === 'stop_failed') return row(r.ts, current, '끊었는데 끝났는지 확인하지 못했다 — 다음을 띄우지 않고 멈춘다');
    if (trigger === 'denial_limit') return row(r.ts, current, '권한 거절이 연달아 났다 — 끊고 넘긴다');
    if (from === 'switching' && to === 'running') {
      lastActivityMs = Date.parse(r.ts);
      return row(r.ts, current, '응답 시작');
    }
    if (from === 'running' && to === 'idle') return row(r.ts, current, '일을 끝냈다');
    if (trigger === 'reset_time') return row(r.ts, null, '한도가 풀렸다');
    if (trigger === 'user_reset') return row(r.ts, null, '처음부터 다시 한다');
    return null;
  }

  function failureText(r) {
    const d = r.detail ?? {};
    const who = r.backend;
    switch (d.reason) {
      case 'first_event_timeout':
        return row(r.ts, who, `${Math.round((d.ms ?? 0) / 1000)}초 안에 첫 응답이 없어 끊었다`);
      case 'drain timeout':
      case 'drain_timeout':
        return row(r.ts, who, `마무리가 ${duration(d.drain_timeout_ms ?? 0)} 넘게 안 끝나 끊었다`);
      case 'exit_without_output':
        return row(r.ts, who, '아무 응답 없이 끝났다 — 일을 했는지 알 수 없어 실패로 본다');
      case 'no_candidate':
        return row(r.ts, null, '띄울 후보가 없다');
      case 'first_event_timeout_unconfirmed':
      case 'drain_timeout_unconfirmed':
      case 'stop_child_unconfirmed':
        return row(r.ts, who, `끊었는데 끝났는지 확인하지 못했다(${d.stopped?.killed === null ? '조회 실패' : '강제 종료 뒤에도 남음'})`);
      case 'spawn_error':
        return row(r.ts, who, `띄우지 못했다 (${d.error ?? '원인 모름'})`);
      case 'exit_code':
        return row(r.ts, who, `비정상으로 끝났다${d.code !== null && d.code !== undefined ? ` (종료 코드 ${d.code})` : ''}`);
      case 'transcript_missing':
      case 'transcript_dir_missing':
        return row(r.ts, null, '대화 기록을 못 찾았다 — 인계 문서에 이전 대화가 없다');
      case 'transcript_found_by_scan':
        return null;
      default:
        break;
    }
    if (d.retired) return retireText(r);
    if (d.error) return row(r.ts, who, `띄우지 못했다 (${d.error})`);
    return row(r.ts, who, '비정상으로 끝났다');
  }

  function retireText(r) {
    const d = r.detail ?? {};
    if (d.banned) return row(r.ts, r.backend, '이번 작업에서는 다시 안 쓴다');
    if (typeof d.until === 'number') {
      const guess = r.cooldown_source === 'guess' ? ' (추정)' : '';
      return row(r.ts, r.backend, `한도 — ${clockOf(d.until, time)} 까지 쉰다${guess}`);
    }
    return null;
  }

  function onAction(r) {
    const d = r.detail ?? {};
    switch (r.action) {
      case 'spawn_next': {
        if (!r.backend) return null;
        current = r.backend;
        seen(current);
        lastActivityMs = Date.parse(r.ts);
        lastQuietMs = null;
        if (d.output_file) {
          const dir = d.output_file.replace(/[\\/][^\\/]*$/, '');
          if (!outputDirs.includes(dir)) outputDirs.push(dir);
        }
        const mock = d.mock ? ' (모의)' : '';
        if (!d.handoff) return row(r.ts, null, `${current}${mock} 로 시작`);
        switches += 1;
        const h = pendingHandoff;
        pendingHandoff = null;
        const file = h?.file ? `인계 문서: ${h.file}` : '인계 문서는 안 남겼다';
        const lost = h && h.extractOk === false ? ' (대화 기록 없이 넘김)' : '';
        return row(r.ts, null, `${current}${mock} 로 넘김 — ${file}${lost}`);
      }
      case 'make_handoff':
        pendingHandoff = { file: d.handoff_file ?? null, extractOk: d.extract_ok };
        if (d.handoff_file) handoffFiles.push(d.handoff_file);
        return null;
      case 'retire':
        return retireText(r);
      case 'log_failure': {
        const text = failureText(r);
        if (!text) return null;
        const source = d.stderr_file ? ` — stderr: ${d.stderr_file}` : '';
        const reason = d.stderr_tail ? ` — ${d.stderr_tail}` : '';
        const line = `${text}${source}${reason}`;
        lastFailure = line.slice(time(r.ts).length).trim();
        return line;
      }
      case 'stop_child':
        return row(r.ts, r.backend, '끊는다');
      case 'notify_cooldown': {
        if (typeof d.at !== 'number') return row(r.ts, null, '넘길 곳이 전부 한도다 — 언제 풀릴지 모른다');
        const guess = r.cooldown_source === 'guess' ? ' (추정)' : '';
        // 풀려도 이어 하지 않는다(cooldown → idle). "다시 시작한다"고 했다가 한 일 없이 끝났다(09-27)
        return row(r.ts, null, `넘길 곳이 전부 한도다 — ${clockOf(d.at, time)} 에 풀리면 끝낸다${guess}`);
      }
      case 'notify_failed':
        return row(r.ts, null, `더 넘길 곳이 없어 멈췄다 — 원인을 치운 뒤 reset, 그만두려면 quit${lastFailure ? ` — 마지막 실패: ${lastFailure}` : ''}`);
      default:
        return null;
    }
  }

  function onReading(r) {
    lastReading.set(r.backend, { short: r.short, long: r.long });
    if (typeof r.short !== 'number' || typeof r.long !== 'number') return null;
    const text = `사용량 5시간 ${pct(r.short)} · 7일 ${pct(r.long)}`;
    if (shownReading.get(r.backend) === text) return null; // 같은 값을 되풀이하지 않는다
    shownReading.set(r.backend, text);
    return row(r.ts, r.backend, text);
  }

  function onActivity(r) {
    seen(r.backend);
    const box = did.get(r.backend);
    const target = FILE_WHATS.includes(r.what) || r.what === 'read' ? shortPath(r.target, cwd) : r.target;
    if (FILE_WHATS.includes(r.what)) box[r.what].add(target);
    else if (r.what in box) box[r.what] += 1;
    if (r.what === 'run' && typeof target === 'string') box.commands.add(target);
    if (r.backend === current) {
      lastActivityMs = Date.parse(r.ts);
      lastQuietMs = null;
    }
    const say = DOING[r.what];
    return say ? row(r.ts, r.backend, say(target)) : null;
  }

  // 생존 신호가 올 때마다 조용한지 본다. 로그 시각으로 재므로 같은 기록에는 같은 줄이 나온다.
  function onHeartbeat(r) {
    if (r.final || !current || lastActivityMs === null) return null;
    if (!['running', 'draining', 'switching'].includes(stateTo)) return null;
    const at = Date.parse(r.ts);
    const age = at - lastActivityMs;
    if (age < quietMs) return null;
    if (lastQuietMs !== null && at - lastQuietMs < quietMs) return null;
    lastQuietMs = at;
    return row(r.ts, current, `조용하다 — 마지막 활동 ${duration(age)} 전`);
  }

  return {
    /** 레코드 하나 → 화면 줄 하나. 보여줄 게 없으면 null */
    line(r) {
      if (!r || typeof r !== 'object') return null;
      if (r.ts) {
        firstTs ??= r.ts;
        lastTs = r.ts;
      }
      switch (r.kind) {
        case 'transition':
          return onTransition(r);
        case 'action':
          return onAction(r);
        case 'reading':
          return onReading(r);
        case 'activity':
          return onActivity(r);
        case 'heartbeat':
          return onHeartbeat(r);
        default:
          return null;
      }
    },

    /** 끝날 때 몇 줄: 걸린 시간, 누가 무엇을 했나, 넘긴 횟수, 인계 문서 위치 */
    summary() {
      const out = ['— 요약 —'];
      if (firstTs && lastTs) out.push(`걸린 시간  ${duration(Date.parse(lastTs) - Date.parse(firstTs))}`);
      // 백엔드마다 무엇을 했나. 체험 때 궁금했던 건 "이어받은 쪽이 count.md 와 summary.md 를 만들었나"였지
      // "말 2번, 실행 1번"이 아니었다(09-27). 파일은 한 번씩, 명령은 서로 다른 것 앞 몇 개를 잘라서.
      for (const id of order) {
        out.push(id);
        const rows = summaryRows(did.get(id));
        out.push(...(rows.length ? rows : ['기록된 활동 없음']).map((r) => `  ${r}`));
      }
      out.push(`넘긴 횟수  ${switches}번`);
      if (handoffFiles.length === 1) out.push(`인계 문서  ${handoffFiles[0]}`);
      else if (handoffFiles.length > 1) {
        out.push('인계 문서');
        for (const f of handoffFiles) out.push(`  ${f}`);
      }
      if (outputDirs.length > 0) out.push(`자식 출력  ${outputDirs.join(', ')}`);
      return out;
    },
  };
}
