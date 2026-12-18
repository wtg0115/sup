#include "relay.h"
#include <string.h>

static uint64_t n(const Json *j,const char *key) { const Json *v=json_get(j,key);return v && v->kind==J_NUMBER?v->number:0; }
static bool b(const Json *j,const char *key) { const Json *v=json_get(j,key);return v && v->kind==J_BOOL && v->boolean; }
static const char *str(const Json *j,const char *key) { const Json *v=json_get(j,key);return v && v->kind==J_STRING?v->string:NULL; }
static bool eq(const char *a,const char *c) { return a && c && !strcmp(a,c); }
static bool seen(const Json *set,const char *id) {
    if(!set) return false;
    if(set->kind!=J_ARRAY || set->length>=65536 || !id) return true;
    for(const Json *v=set->child;v;v=v->next) if(v->kind!=J_STRING || eq(v->string,id)) return true;
    return false;
}
static bool same(const Json *a,const char *x,const Json *c,const char *y) { return json_equal(json_get(a,x),json_get(c,y)); }
bool lock_active(const RelayState *s) { return s->locked && s->now<s->lock_until && s->mono<s->lock_deadline; }
bool clock_tick(RelayState *s,ClockRead wall_read,ClockRead mono_read,void *context) {
    if(!s) return false;
    if(!wall_read || !mono_read) { s->fault=true;return false; }
    uint64_t wall=wall_read(context),mono=mono_read(context);
    bool valid=wall && mono && wall<=SAFE_INTEGER && wall>=s->now && mono>=s->mono;
    s->now=wall;s->mono=mono;
    if(!valid) s->fault=true;
    return valid;
}
bool validate_lock(const Json *r,const RelayState *s) {
    if(!s->alive || s->fault || !json_schema(r,S_LOCK) || !eq(str(r,"nonce"),s->nonce)) return false;
    if(b(r,"release")) return lock_active(s) && eq(str(r,"id"),s->lock_id);
    uint64_t until=n(r,"until");
    return !eq(str(r,"id"),s->lock_id) && !seen(s->processed_ids,str(r,"id")) && until>s->now && until-s->now<=60000;
}
static bool expiry(const Json *r,const RelayState *s) { uint64_t end=n(r,"expires_at");return end>=s->now && end-s->now<=1500; }
static bool base(const Json *r,const RelayState *s) {
    return eq(str(r,"nonce"),s->nonce) && n(r,"pid")== (uint64_t)s->pid && n(r,"expect_input_epoch")==s->epoch && expiry(r,s);
}
static bool boundary(const Json *r,const RelayState *s) {
    return !s->resized && s->output_bytes>0 && n(r,"expect_output_at")==s->output_at && n(r,"expect_output_bytes")==s->output_bytes && s->capture_bytes==s->output_bytes;
}
static bool profile(const Json *p) {
    const char *name=str(p,"profile");uint64_t count=n(p,"count"),selected=n(p,"selected");
    bool numbered=eq(name,"numbered-confirm");
    if(!(numbered?(count>=2 && count<=4):(eq(name,"command-confirm") && count==2)) || selected<1 || selected>count) return false;
    const Json *choices=json_get(p,"choices");bool once=false,deny=false,session=false;
    for(const Json *c=choices->child;c;c=c->next) {
        const char *id=str(c,"id");uint64_t index=n(c,"index");
        for(const Json *d=choices->child;d!=c;d=d->next) if(eq(id,str(d,"id")) || index==n(d,"index")) return false;
        if(eq(id,"once") && index==1 && b(c,"allow")) once=true;
        else if(eq(id,"deny") && index==count && !b(c,"allow")) deny=true;
        else if(eq(id,"session") && numbered && count==3 && index==2 && b(c,"allow")) session=true;
        else return false;
    }
    return once && deny && (count!=3 || session);
}
static bool metadata(const Json *r,const Json *proof,const Json *policy) {
    const char *names[]={"profile","selected","count","step_up","step_up_grace","generation","pid","expect_input_epoch","expect_output_at","expect_output_bytes","window_expires_at","screen_hash","session_hash","choice","decision_id","phone_decision","step_up_done","classification","length","sha256","reason"};
    for(size_t i=0;i<sizeof names/sizeof *names;i++) {
        const char *key=names[i];const Json *a=json_get(r,key),*c=json_get(proof,key);
        if(a && c && !json_equal(a,c)) return false;
        const char *mapped=eq(key,"expect_input_epoch")?"input_epoch":eq(key,"expect_output_at")?"last_output_at":eq(key,"expect_output_bytes")?"outputBytes":eq(key,"window_expires_at")?"expires_at":key;
        const Json *p=json_get(policy,mapped);
        /* Policy step_up_done is not a proof; only policy's actual keys match. */
        if(p && ((a && !json_equal(a,p)) || (c && !json_equal(c,p)))) return false;
    }
    return true;
}
static bool approval(const Json *r,const RelayState *s,BytePlan *plan) {
    const Json *p=s->policy,*v=s->proof;
    if(!s->approval_verified || seen(s->approved_windows,str(r,"window_id")) || !json_schema(p,S_POLICY) || p->kind==J_NULL || !json_schema(v,S_PROOF) || !profile(p)) return false;
    if(!eq(s->approval_profile,str(r,"profile")) || !same(p,"profile",r,"profile") || !metadata(r,v,p)) return false;
    if(!same(p,"id",r,"window_id") || !same(v,"window_id",r,"window_id") || !same(v,"decision_id",r,"decision_id") || !same(v,"choice",r,"choice")) return false;
    const char *fields[]={"screen_hash","session_hash","generation"};
    for(size_t i=0;i<3;i++) if(!same(p,fields[i],r,fields[i])) return false;
    if(!same(v,"screen_hash",r,"screen_hash") || !same(v,"session_hash",r,"session_hash") || n(p,"pid")!=(uint64_t)s->pid) return false;
    if(n(p,"input_epoch")!=s->epoch || n(p,"last_output_at")!=s->output_at || n(p,"outputBytes")!=s->output_bytes || !same(p,"expires_at",r,"window_expires_at")) return false;
    if(!s->away || s->locked || s->exit_requested || !boundary(r,s)) return false;
    const char *choice=str(r,"choice");bool deny=eq(choice,"deny"),allow=eq(choice,"once") || eq(choice,"session");
    if(!deny && !allow) return false;
    bool found=false;
    for(const Json *c=json_get(p,"choices")->child;c;c=c->next) if(eq(choice,str(c,"id"))) found=true;
    if(!found) return false;
    bool active=s->remote_valid && s->remote_online && eq(s->session_hash,str(r,"session_hash"));
    if(b(v,"phone_decision")) {
        if(!active) return false;
        if(allow && (n(p,"expires_at")<=s->now || (b(p,"step_up") && !b(v,"step_up_done")))) return false;
    } else {
        if(!deny) return false;
        bool timeout=eq(str(r,"reason"),"timeout") && s->now>=n(p,"expires_at");
        bool revoked=eq(str(r,"reason"),"revoked") && (!s->remote_valid || !eq(s->session_hash,str(r,"session_hash")));
        if(!timeout && !revoked) return false;
    }
    if(deny) { plan->bytes[0]=27;plan->length=1; }
    else if(eq(str(r,"profile"),"command-confirm")) { plan->bytes[0]='y';plan->length=1; }
    else {
        uint64_t selected=n(p,"selected"),target=eq(choice,"once")?1:2;
        while(selected!=target) {
            memcpy(plan->bytes+plan->length,selected<target?"\033[B":"\033[A",3);plan->length+=3;
            if(selected<target) selected++;else selected--;
        }
        plan->bytes[plan->length++]=13;
    }
    return true;
}
bool validate_request(Schema schema,const Json *r,const RelayState *s,BytePlan *plan) {
    memset(plan,0,sizeof *plan);
    if(!s->alive || s->fault || s->pending || !json_schema(r,schema) || seen(s->processed_ids,str(r,"id"))) return false;
    if(schema==S_CLEAR) {
        uint64_t count=n(r,"backspaces");
        if(!lock_active(s) || !eq(str(r,"nonce"),s->nonce) || !eq(str(r,"lock_id"),s->lock_id) || count<1 || count>4096 || !json_schema(s->control,S_CONTROL)) return false;
        plan->bytes[0]=(unsigned char)n(s->control,"clear_home");
        memset(plan->bytes+1,(int)n(s->control,"clear_erase"),(size_t)count);plan->length=(size_t)count+1;return true;
    }
    if(!base(r,s)) return false;
    switch(schema) {
    case S_EXIT:case S_PS: {
        if(s->exit_requested || !json_schema(s->control,S_CONTROL)) return false;
        if(schema==S_EXIT) {
            if(!eq(str(r,"type"),"normal-exit") || !(s->epoch==0 || s->plain_enter_epoch==s->epoch || (lock_active(s) && b(r,"line_seen_empty")))) return false;
        } else if(!lock_active(s) || !eq(str(r,"lock_id"),s->lock_id) || !b(r,"line_seen_empty")) return false;
        const Json *text=json_get(s->control,schema==S_EXIT?"exit_text":"ps_text");
        memcpy(plan->bytes,text->string,text->length);plan->length=text->length;plan->delayed=true;return true;
    }
    case S_CONFIRM:
        if(!json_schema(s->confirm,S_CONFIRM) || !json_equal(r,s->confirm) || !eq(str(r,"type"),"background-exit") || !lock_active(s) || !s->exit_requested || s->confirmed || !eq(str(r,"lock_id"),s->lock_id) || !eq(s->exit_lock_id,s->lock_id) || !boundary(r,s)) return false;
        plan->bytes[0]=13;plan->length=1;return true;
    case S_DENY:
        if(!s->deny_configured || !eq(str(r,"type"),"deny-approval") || s->locked || s->exit_requested || !boundary(r,s) || s->denied_output==s->output_bytes || s->remote_valid || !s->away || !s->hook_clear) return false;
        plan->bytes[0]=27;plan->length=1;return true;
    case S_INTERRUPT:
        /* 12-18 (KB B105, the Windows relay's interrupt-after-deny): one fixed ESC right after this relay's own denial —
         * within 3 s, no key since, fresh output past the denial boundary — so a Codex code-mode turn stops. */
        if(!eq(str(r,"type"),"interrupt-after-deny") || !s->deny_at || s->now<s->deny_at || s->now-s->deny_at>3000 || s->deny_epoch!=s->epoch ||
            s->output_bytes<=s->deny_output || n(r,"expect_output_bytes")!=s->output_bytes || s->capture_bytes!=s->output_bytes || s->locked || s->exit_requested) return false;
        plan->bytes[0]=27;plan->length=1;return true;
    case S_APPROVE:
        if(!eq(str(r,"type"),"remote-approval")) return false;
        return approval(r,s,plan);
    case S_INPUT:case S_SUBMIT:
        if(!eq(str(r,"type"),schema==S_INPUT?"remote-input":"remote-submit") || !s->pc_blocked || !s->remote_valid || !s->remote_online || !s->away || !eq(s->session_hash,str(r,"session_hash")) || !b(r,"normal_input") || s->locked || s->exit_requested || !boundary(r,s)) return false;
        if(schema==S_SUBMIT) {
            if(!eq(s->paste_id,str(r,"paste_id")) || s->paste_epoch!=s->epoch) return false;
            plan->bytes[0]=13;plan->length=1;
        } else {
            const Json *text=json_get(r,"text");memcpy(plan->bytes,"\033[200~",6);
            memcpy(plan->bytes+6,text->string,text->length);memcpy(plan->bytes+6+text->length,"\033[201~",6);plan->length=text->length+12;
        }
        return true;
    default:return false;
    }
}
PcLease ownership_next(PcLease old,OwnerLife owner,const Json *away,const Json *remote,uint64_t wall,uint64_t mono) {
    if(owner==OWNER_DEAD) return (PcLease){0};
    if(owner==OWNER_UNKNOWN) {
        if(wall>=old.until || mono>=old.deadline) old.blocked=false;
        return old;
    }
    bool away_ok=json_schema(away,S_AWAY),remote_ok=json_schema(remote,S_REMOTE_STATE);
    if((away_ok && !b(away,"on")) || (away_ok && b(away,"on") && remote_ok && !b(remote,"valid"))) return (PcLease){0};
    if(away_ok && b(away,"on") && remote_ok && b(remote,"valid")) {
        uint64_t until=n(remote,"expires");
        if(until!=old.until) { old.until=until;old.deadline=mono+(until>wall?until-wall:0); }
        old.blocked=wall<old.until && mono<old.deadline;
    } else if(wall>=old.until || mono>=old.deadline) old.blocked=false;
    return old;
}
