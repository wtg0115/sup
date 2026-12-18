import { profileFor } from './cli-adapters.mjs';
import { procedure, readCheckpoint } from './checkpoint.mjs';
// One existing procedure text, selected only by adapter data. No user/project configuration is written.
export function startupPlan(adapter, project, guide=null) {
  const spec=profileFor(adapter)?.startup;
  if(spec?.method!=='developer-config')return {args:[],meta:null};
  const resume=readCheckpoint(project).plan!==null;
  const text=procedure({resume,warning:spec.usage_warning===true&&!!guide?.warn,excluded:guide?.sup_excluded===true});
  return {args:[spec.flag,spec.key+'='+JSON.stringify(text)],meta:{method:spec.method,resume,chars:text.length,configured:true}};
}
