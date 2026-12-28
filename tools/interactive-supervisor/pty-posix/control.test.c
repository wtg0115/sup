#include "relay.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
static Json *parse(const char *s) { Json *j=json_parse((const unsigned char *)s,strlen(s)); assert(j);return j; }
static bool check(Schema schema,const char *wire,RelayState *s,BytePlan *p) {
    Json *r=parse(wire); bool ok=validate_request(schema,r,s,p);json_free(r);return ok;
}
static uint64_t number(const Json *j,const char *key,uint64_t fallback) { const Json *v=json_get(j,key);return v?v->number:fallback; }
static bool boolean(const Json *j,const char *key,bool fallback) { const Json *v=json_get(j,key);return v?v->boolean:fallback; }
static const char *string(const Json *j,const char *key,const char *fallback) { const Json *v=json_get(j,key);return v && v->kind==J_STRING?v->string:fallback; }
typedef struct { uint64_t wall,mono; } TestClock;
static uint64_t test_wall(void *context) { return ((TestClock *)context)->wall; }
static uint64_t test_mono(void *context) { return ((TestClock *)context)->mono; }
static int batch(void) {
    char *line=malloc(JSON_LIMIT+2);if(!line) return 2;
    while(fgets(line,JSON_LIMIT+2,stdin)) {
        Json *job=json_parse((const unsigned char *)line,strlen(line));
        if(!job) { puts("0 0 ");continue; }
        const Json *state=json_get(job,"state");
        RelayState s={0};BytePlan plan;
#define NUM(field,def) s.field=number(state,#field,def)
#define BOOL(field,def) s.field=boolean(state,#field,def)
#define STR(field,def) s.field=string(state,#field,def)
        NUM(now,10000);NUM(mono,20000);NUM(epoch,7);NUM(plain_enter_epoch,7);NUM(output_at,9500);
        NUM(output_bytes,1024);NUM(capture_bytes,1024);NUM(lock_until,30000);NUM(lock_deadline,40000);
        NUM(denied_output,0);NUM(paste_epoch,7);s.pid=(int)number(state,"pid",123);
        STR(nonce,"N");STR(lock_id,"L");STR(exit_lock_id,"L");STR(paste_id,"paste");
        STR(session_hash,"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");STR(approval_profile,"command-confirm");
        BOOL(alive,true);BOOL(fault,false);BOOL(pending,false);BOOL(locked,false);BOOL(pc_blocked,true);
        BOOL(exit_requested,false);BOOL(confirmed,false);BOOL(resized,false);BOOL(away,true);BOOL(deny_configured,true);
        BOOL(hook_clear,true);BOOL(remote_valid,true);BOOL(remote_online,true);BOOL(approval_verified,true);
#undef NUM
#undef BOOL
#undef STR
        s.control=json_get(job,"control");s.policy=json_get(job,"policy");s.proof=json_get(job,"proof");s.confirm=json_get(job,"confirm");
        s.processed_ids=json_get(state,"processed_ids");s.approved_windows=json_get(state,"approved_windows");
        bool ok=validate_request((Schema)number(job,"schema",99),json_get(job,"request"),&s,&plan);
        printf("%d %d ",ok,plan.delayed);
        for(size_t i=0;i<plan.length;i++) printf("%02x",plan.bytes[i]);
        putchar('\n');json_free(job);
    }
    free(line);return ferror(stdin)?2:0;
}
int main(int argc,char **argv) {
    if(argc==2 && !strcmp(argv[1],"--batch")) return batch();
    RelayState s={.now=10000,.mono=20000,.epoch=7,.plain_enter_epoch=7,.output_at=9500,
        .output_bytes=1024,.capture_bytes=1024,.pid=123,.nonce="N",.alive=true,
        .locked=true,.lock_id="L",.lock_until=30000,.lock_deadline=40000};
    BytePlan p;
    Json *lock=parse("{\"id\":\"M\",\"nonce\":\"N\",\"until\":30000}");
    assert(validate_lock(lock,&s));
    Json *until=(Json *)json_get(lock,"until");until->number=s.now;assert(!validate_lock(lock,&s));
    until->number=s.now+60001;assert(!validate_lock(lock,&s));
    until->number=s.now+1;assert(validate_lock(lock,&s));
    until->number=s.now+60000;assert(validate_lock(lock,&s));
    Json *release=parse("{\"id\":\"L\",\"nonce\":\"N\",\"release\":true}");
    assert(validate_lock(release,&s));s.locked=false;assert(!validate_lock(release,&s));s.locked=true;
    json_free(lock);json_free(release);puts("T017/T018/T021 lock request probes passed");
    const char *clear="{\"id\":\"c\",\"nonce\":\"N\",\"lock_id\":\"L\",\"backspaces\":4}";
    Json *control=parse("{\"exit_text\":\"/exit\",\"ps_text\":\"/ps\",\"enter_delay_ms\":300,\"enter_key\":13,\"clear_home\":5,\"clear_erase\":127}");s.control=control;
    assert(check(S_CLEAR,clear,&s,&p) && p.length==5 && p.bytes[0]==5 && p.bytes[4]==127);
    s.now=30000;assert(!check(S_CLEAR,clear,&s,&p) && !p.length);
    s.now=10000;s.mono=40000;assert(!check(S_CLEAR,clear,&s,&p));s.mono=20000;
    puts("T023/T033 lock expiry boundary probes passed");
    const char *confirm="{\"id\":\"f\",\"nonce\":\"N\",\"pid\":123,\"lock_id\":\"L\",\"type\":\"background-exit\",\"screen_hash\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"expect_input_epoch\":7,\"expect_output_at\":9500,\"expect_output_bytes\":1024,\"expires_at\":11000}";
    Json *f=parse(confirm);s.confirm=f;s.exit_requested=true;s.exit_lock_id="L";
    assert(check(S_CONFIRM,confirm,&s,&p) && p.length==1 && p.bytes[0]==13);
    s.capture_bytes=1025;assert(!check(S_CONFIRM,confirm,&s,&p) && !p.length);s.capture_bytes=1024;
    s.exit_lock_id="M";assert(!check(S_CONFIRM,confirm,&s,&p));s.exit_lock_id="L";
    s.confirmed=true;assert(!check(S_CONFIRM,confirm,&s,&p));s.confirmed=false;
    puts("T055/T060/T063/T064 confirm probes passed");
    const char *hash="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const char *policy="{\"id\":\"W\",\"profile\":\"command-confirm\",\"screen_hash\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"session_hash\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"generation\":1,\"pid\":123,\"input_epoch\":7,\"last_output_at\":9500,\"outputBytes\":1024,\"expires_at\":300000,\"selected\":1,\"count\":2,\"step_up\":true,\"choices\":[{\"id\":\"once\",\"index\":1,\"allow\":true},{\"id\":\"deny\",\"index\":2,\"allow\":false}]}";
    const char *proof="{\"window_id\":\"W\",\"decision_id\":\"V\",\"phone_decision\":true,\"choice\":\"once\",\"screen_hash\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"session_hash\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"step_up_done\":true}";
    const char *approve="{\"id\":\"a\",\"nonce\":\"N\",\"pid\":123,\"type\":\"remote-approval\",\"window_id\":\"W\",\"decision_id\":\"V\",\"profile\":\"command-confirm\",\"screen_hash\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"session_hash\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"generation\":1,\"choice\":\"once\",\"expect_input_epoch\":7,\"expect_output_at\":9500,\"expect_output_bytes\":1024,\"window_expires_at\":300000,\"expires_at\":11000}";
    Json *a=parse(policy),*v=parse(proof);s.policy=a;s.proof=v;s.locked=false;s.exit_requested=false;
    s.approval_verified=true;s.approval_profile="command-confirm";s.remote_valid=true;s.remote_online=true;s.session_hash=hash;s.away=true;
    assert(check(S_APPROVE,approve,&s,&p) && p.length==1 && p.bytes[0]=='y');
    Json *uv=(Json *)json_get(v,"step_up_done");uv->boolean=false;
    assert(!check(S_APPROVE,approve,&s,&p) && !p.length);uv->boolean=true;
    puts("T076/T084 approval step_up probes passed");
    Json *away=parse("{\"on\":true}"),*remote=parse("{\"valid\":true,\"online\":false,\"hash\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"expires\":11000,\"online_until\":null}");
    PcLease lease=ownership_next((PcLease){0},true,away,remote,10000,20000);
    assert(lease.blocked && lease.until==11000 && lease.deadline==21000);
    lease=ownership_next(lease,true,NULL,NULL,10999,20999);assert(lease.blocked);
    lease=ownership_next(lease,true,NULL,NULL,11000,21000);assert(!lease.blocked);
    lease=ownership_next((PcLease){0},false,away,remote,10000,20000);assert(!lease.blocked);
    lease=(PcLease){.blocked=true,.until=10500,.deadline=20500};
    lease=ownership_next(lease,OWNER_UNKNOWN,away,remote,10499,20499);
    assert(lease.blocked && lease.until==10500 && lease.deadline==20500);
    lease=ownership_next(lease,OWNER_UNKNOWN,away,remote,10500,20500);assert(!lease.blocked);
    puts("T111/T114/T116 PC lease probes passed");
    TestClock clock={.wall=9999,.mono=20001};s.now=10000;s.mono=20000;s.fault=false;
    assert(!clock_tick(&s,test_wall,test_mono,&clock) && s.fault);
    assert(s.lock_until==30000 && s.lock_deadline==40000);
    assert(!check(S_APPROVE,approve,&s,&p) && !p.length);
    s.locked=true;clock.mono=40000;
    assert(clock_tick(&s,test_wall,test_mono,&clock) && s.fault && !lock_active(&s));
    puts("T155 wall rollback and fixed monotonic deadline probes passed");
    json_free(remote);json_free(away);json_free(a);json_free(v);json_free(f);json_free(control);
    return 0;
}
