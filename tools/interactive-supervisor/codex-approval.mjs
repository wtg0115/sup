import {CLIS} from './cli-adapters.mjs';

// Session flags only. Do not read or persist the person's approval configuration.
export function codexApprovalPlan(autoReview=false) {
  const reviewer=autoReview?'auto_review':'user';
  return {args:CLIS.codex.approval.keys.flatMap(key=>['-c',key+'='+JSON.stringify(reviewer)]),
    meta:{reviewer,source:autoReview?'-AutoReview':'supervisor-default',
      ...(autoReview?{notice:'Codex 자동 검토 켜짐'}:{})}};
}
export function hookStatusText(state,reviewSeen=false) {
  if(!state)return null;
  const called=state.PostToolUse||state.PermissionRequest;
  if(reviewSeen&&!called)return 'Codex 훅 미신뢰 · /hooks에서 신뢰 필요';
  return (called?'훅 동작 확인됨':'훅 아직 모름')
    +' (경고 '+(state.PostToolUse?'확인':'모름')+' · 승인 '+(state.PermissionRequest?'확인':'모름')+')';
}

export function claudeApprovalPlan(autoReview=false){const reviewer=autoReview?'auto':'manual';return {args:['--permission-mode',reviewer],meta:{reviewer,source:autoReview?'-AutoReview':'supervisor-default',...(autoReview?{notice:'Claude 자동 검토 켜짐'}:{})}};}
