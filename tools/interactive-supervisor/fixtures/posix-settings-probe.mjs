import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {prepareProvider} from '../providers.mjs';
const root=process.cwd(),project=join(root,'project');mkdirSync(project,{mode:0o700});let rpcEnv;
const codex=await prepareProvider({adapter:'codex-signals',executable:process.execPath},{project,childDir:join(root,'codex-run'),openRpc:(exe,options)=>{rpcEnv=options.env;return {initialize:async()=>{},read:async()=>({}),close:async()=>{}};}});
const claude=await prepareProvider({adapter:'claude-signals',executable:process.execPath},{project,childDir:join(root,'claude-run')});
process.chdir(project);const selected=env=>({CODEX_HOME:env?.CODEX_HOME,CLAUDE_CONFIG_DIR:env?.CLAUDE_CONFIG_DIR});
process.stdout.write(JSON.stringify({codex:selected(codex.env),claude:selected(claude.env),rpc:selected(rpcEnv)}));await codex.close();await claude.close();
