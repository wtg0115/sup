// Pure installation data: both adapters and the early platform resolver can import it.
export const POSIX_NATIVE_PACKAGES=Object.freeze({
  claude:Object.freeze({name:'@anthropic-ai/claude-code',relative:Object.freeze(['bin','claude'])}),
  codex:Object.freeze({name:'@openai/codex',hostVendor:true}),
});
