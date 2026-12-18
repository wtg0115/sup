#include "relay.h"
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

typedef struct {
    FileStamp files[5],hook;
    uint64_t hook_version,epoch,policy_until,policy_deadline;const char *lock_id;char hash[65];
    bool initialized,good,locked,blocked,valid,online,away,approval_allow;
} TransactionBoundary;
typedef struct {
    Snapshot request;Schema schema;
    uint64_t deadline,enter_at,write_deadline;const char *lock_id;
    bool text_written,locked,pc_blocked;
    TransactionBoundary boundary;
} Command;
typedef struct { int directory;char *name; } External;
typedef struct {
    RelayState state;TerminalSaved terminal;Capture capture;InputLexer input;
    Queue output,keys;uint64_t kinds[K_COUNT],lock_dropped[K_COUNT],pc_dropped[K_COUNT];
    uint64_t discarded[5],last_key,last_enter,last_input_mono,disarm_at,locked_at;
    int disarm_kind;char disarm_shape[32];const char *lock_end;
    Json *lock_ids,*clear_ids,*command_ids[2],*confirm_ids;Command command;Queue held;
    Snapshot confirm_request;uint64_t confirm_deadline;
    Ipc ipc;PcLease lease;External remote_file,remote_away,deny_away,hook_file;
    const Json *remote_config;Snapshot remote_snapshot,away_snapshot,deny_request;
    Snapshot interrupt_request;Json *interrupt_ids;uint64_t interrupt_deadline;
    Json *deny_ids;uint64_t deny_deadline,remote_until,remote_deadline,online_until,online_deadline;
    Snapshot approval_request;Json *approval_ids,*approved_windows,*wire_ids[2],*wire_request;
    uint64_t approval_deadline,wire_deadline;char *paste_token;
    uint64_t transaction_until,transaction_mono;
    pid_t manager;bool remote_disabled,reply_pending,plan_active;
    int directory,master;pid_t child;bool startup,reported_fault,capture_failed;
} Relay;
static void held_feed(Relay *r);
static bool status_save(Relay *r,bool alive,int code);
static void remote_note(Relay *r,bool submit,const Json *text,bool disarm);
static const char *const kind_names[]={"keyboard","key_up_or_modifier","mouse_move","mouse_click","mouse_wheel","focus","terminal_reply","unknown","remote"};
static uint64_t clock_ms(clockid_t id) {
    struct timespec time;if(clock_gettime(id,&time)<0 || time.tv_sec<0) return 0;
    return (uint64_t)time.tv_sec*1000+(unsigned long)time.tv_nsec/1000000;
}
static uint64_t wall_clock(void *context) { (void)context;return clock_ms(CLOCK_REALTIME); }
static uint64_t mono_clock(void *context) { (void)context;return clock_ms(CLOCK_MONOTONIC); }
static bool transaction_live(Relay *r) {
    if(!r->plan_active) return true;
    uint64_t now=platform_monotonic_ms();
    return !r->state.fault && now && now<r->transaction_until && r->state.mono>=r->transaction_mono && r->state.mono-r->transaction_mono<1000;
}
static void fault(Relay *r) {
    r->state.fault=true;
    if(r->reply_pending) ipc_stop(&r->ipc);else ipc_close(&r->ipc);
    if(!r->reported_fault) { const char message[]="[PTY] PT_CONTROL_FAULT\n";ssize_t ignored=write(2,message,sizeof message-1);(void)ignored;r->reported_fault=true; }
}
static bool output_flush(Relay *r) {
    size_t head=r->output.head,before=r->output.length;
    bool ok=queue_flush(&r->output,1);
    size_t written=before-r->output.length;
    /* Track only the prefix that reached stdout. A queued/unwritten kitty
     * push must never authorize popping an entry that predates this run. */
    if(written) mode_track(&r->capture.modes,r->output.bytes+head,written);
    if(r->capture.modes.fault) fault(r);
    return ok && transaction_live(r);
}
static bool increment(Relay *r,uint64_t *value) {
    if(*value==SAFE_INTEGER) { fault(r);return false; }(*value)++;return true;
}
static void input_note(void *context,InputKind kind,const char *shape,const unsigned char *bytes,size_t length,bool dropped,bool enter) {
    Relay *r=context;
    if(r->startup) {
        unsigned index=kind==K_FOCUS?3:(kind==K_MOUSE_MOVE || kind==K_MOUSE_CLICK || kind==K_MOUSE_WHEEL)?2:kind==K_KEYBOARD?0:4;
        if(index==0 && length && bytes[0]!=27) {
            for(size_t i=0;i<length;i++) if((bytes[i]&192)!=128) increment(r,&r->discarded[index]);
        } else increment(r,&r->discarded[index]);
        return;
    }
    if(dropped) { increment(r,r->state.pc_blocked?&r->pc_dropped[kind]:&r->lock_dropped[kind]);return; }
    increment(r,&r->kinds[kind]);r->last_input_mono=r->state.mono;
    if(kind==K_KEYBOARD || kind==K_UNKNOWN) {
        if(!r->state.epoch && r->disarm_kind<0) { r->disarm_kind=(int)kind;r->disarm_at=r->state.now;snprintf(r->disarm_shape,sizeof r->disarm_shape,"%s",shape); }
        increment(r,&r->state.epoch);r->last_key=r->state.now;
        if(enter) { r->last_enter=r->state.now;r->state.plain_enter_epoch=r->state.epoch; }
    }
    if(r->state.alive && !queue_add(&r->keys,bytes,length)) fault(r);
}
static Json *node(JsonKind kind) { Json *j=calloc(1,sizeof *j);if(j) j->kind=kind;return j; }
static bool put(Json *object,const char *key,Json *value) {
    if(!object || !value) { json_free(value);return false; }
    value->key=strdup(key);if(!value->key) { json_free(value);return false; }
    Json **tail=&object->child;while(*tail) tail=&(*tail)->next;
    *tail=value;object->length++;return true;
}
static bool number(Json *object,const char *key,uint64_t value) {
    Json *j=node(J_NUMBER);if(j) j->number=value;return put(object,key,j);
}
static bool boolean(Json *object,const char *key,bool value) {
    Json *j=node(J_BOOL);if(j) j->boolean=value;return put(object,key,j);
}
static bool string(Json *object,const char *key,const char *value) {
    Json *j=node(value?J_STRING:J_NULL);
    if(j && value) { j->length=strlen(value);j->string=strdup(value);if(!j->string) { free(j);j=NULL; } }
    return put(object,key,j);
}
static void external_close(External *file) {
    if(file->directory>=0) close(file->directory);
    file->directory=-1;free(file->name);file->name=NULL;
}
static bool external_open(External *file,const char *path) {
    const char *slash=path?strrchr(path,'/'):NULL;
    if(!slash || !slash[1] || !strcmp(slash+1,".") || !strcmp(slash+1,"..")) return false;
    char *parent=slash==path?strdup("/"):strndup(path,(size_t)(slash-path));
    if(!parent) return false;
    file->directory=control_directory(parent,false);free(parent);
    file->name=strdup(slash+1);return file->directory>=0 && file->name;
}
static SnapshotResult external_read(const External *file,Schema schema,Snapshot *snapshot) {
    memset(snapshot,0,sizeof *snapshot);
    return file->directory>=0?read_snapshot(file->directory,file->name,schema,snapshot):SNAP_INVALID;
}
static bool external_same(const External *file,SnapshotResult result,const Snapshot *snapshot) {
    if(file->directory<0) return true;
    if(result==SNAP_OK) return snapshot_unchanged(file->directory,file->name,snapshot);
    if(result==SNAP_ABSENT) { struct stat st;return fstatat(file->directory,file->name,&st,AT_SYMLINK_NOFOLLOW)<0 && errno==ENOENT; }
    return false;
}
static OwnerLife remote_owner(Relay *r) {
    if(!r->remote_config || r->remote_disabled) return OWNER_DEAD;
    if(getppid()!=r->manager) { r->remote_disabled=true;ipc_close(&r->ipc);return OWNER_DEAD; }
    OwnerLife life=owner_alive(r->manager);
    if(life==OWNER_DEAD) { r->remote_disabled=true;ipc_close(&r->ipc); }
    return life;
}
static void remote_refresh(Relay *r) {
    snapshot_free(&r->remote_snapshot);snapshot_free(&r->away_snapshot);
    r->state.remote_valid=r->state.remote_online=false;r->state.session_hash=NULL;r->state.away=false;
    if(!r->remote_config) return;
    OwnerLife owner=remote_owner(r);
    if(!r->state.fault) {
        external_read(&r->remote_file,S_REMOTE_STATE,&r->remote_snapshot);
        if(!transaction_live(r)) return;
        external_read(&r->remote_away,S_AWAY,&r->away_snapshot);
        if(!transaction_live(r)) return;
    }
    const Json *remote=r->remote_snapshot.value,*away=r->away_snapshot.value;
    r->lease=ownership_next(r->lease,owner,away,remote,r->state.now,r->state.mono);
    bool blocked=r->lease.blocked;
    if(blocked!=r->state.pc_blocked) {
        if(blocked) r->state.pc_blocked=true;
        r->keys.length=0;r->held.length=0;
        input_boundary(&r->input,r->state.locked || blocked);
        r->state.pc_blocked=blocked;
    }
    r->state.away=away && json_get(away,"on")->boolean;
    if(owner!=OWNER_ALIVE || !remote || !json_get(remote,"valid")->boolean) return;
    uint64_t until=json_get(remote,"expires")->number;
    if(until!=r->remote_until) { r->remote_until=until;r->remote_deadline=r->state.mono+(until>r->state.now?until-r->state.now:0); }
    r->state.remote_valid=r->state.now<until && r->state.mono<r->remote_deadline;
    r->state.session_hash=json_get(remote,"hash")->string;
    if(!json_get(remote,"online")->boolean) return;
    until=json_get(remote,"online_until")->number;
    if(until!=r->online_until) { r->online_until=until;r->online_deadline=r->state.mono+(until>r->state.now?until-r->state.now:0); }
    r->state.remote_online=r->state.remote_valid && r->state.now<until && r->state.mono<r->online_deadline;
}
static bool lock_seen(const Relay *r,const char *id) {
    for(const Json *entry=r->lock_ids->child;entry;entry=entry->next) if(!strcmp(entry->string,id)) return true;
    return false;
}
static const char *lock_remember(Relay *r,const char *id) {
    if(r->lock_ids->length>=65536) { fault(r);return NULL; }
    Json *entry=node(J_STRING);
    if(!entry || !(entry->string=strdup(id))) { json_free(entry);fault(r);return NULL; }
    entry->length=strlen(id);entry->next=r->lock_ids->child;r->lock_ids->child=entry;r->lock_ids->length++;
    return entry->string;
}
static void lock_boundary(Relay *r) {
    /* A replacement lock is a boundary even when the blocked bool stays true.
     * Queued manual bytes and tails of old partial tokens never cross it. */
    r->keys.length=0;input_boundary(&r->input,r->state.locked || r->state.pc_blocked);
    if(!r->plan_active && (r->state.locked || r->state.pc_blocked)) held_feed(r);
}
static void lock_refresh(Relay *r) {
    if(!r->state.alive || r->state.fault) return;
    Snapshot request={0};
    if(read_snapshot(r->directory,"lock.json",S_LOCK,&request)!=SNAP_OK || !transaction_live(r)) { snapshot_free(&request);return; }
    const Json *value=request.value,*release=json_get(value,"release");
    const char *id=json_get(value,"id")->string;
    bool releasing=release && release->boolean;
    r->state.processed_ids=r->lock_ids;
    bool accepted=validate_lock(value,&r->state);
    if(!snapshot_unchanged(r->directory,"lock.json",&request) || !transaction_live(r)) { snapshot_free(&request);return; }
    const char *stored=NULL;
    if(!releasing && !lock_seen(r,id)) stored=lock_remember(r,id);
    if(accepted && !r->state.fault && snapshot_unchanged(r->directory,"lock.json",&request) && transaction_live(r)) {
        if(releasing) { r->state.locked=false;r->lock_end="released"; }
        else if(stored) {
            r->state.locked=true;r->state.lock_id=stored;r->locked_at=r->state.now;r->lock_end=NULL;
            r->state.lock_until=json_get(value,"until")->number;
            r->state.lock_deadline=r->state.mono+r->state.lock_until-r->state.now;
            memset(r->lock_dropped,0,sizeof r->lock_dropped);
        }
        lock_boundary(r);
    }
    if(r->lock_ids->length>=65536) fault(r);
    snapshot_free(&request);
}
static bool counts(Json *object,const char *key,const uint64_t *values,const char *const *names,size_t count,bool zero) {
    Json *j=node(J_OBJECT);if(!j) return false;
    for(size_t i=0;i<count;i++) if((zero || values[i]) && !number(j,names[i],values[i])) { json_free(j);return false; }
    return put(object,key,j);
}
static const char *request_id(const Json *request) {
    const Json *id=json_get(request,"id");
    if(!id || id->kind!=J_STRING || !id->length || id->length>128) return NULL;
    for(size_t i=0;i<id->length;i++) if((unsigned char)id->string[i]<32 || (unsigned char)id->string[i]==127) return NULL;
    return id->string;
}
static bool clear_seen(const Relay *r,const char *id) {
    for(const Json *entry=r->clear_ids->child;entry;entry=entry->next) if(!strcmp(entry->string,id)) return true;
    return false;
}
static bool clear_remember(Relay *r,const char *id) {
    if(r->clear_ids->length>=65536) { fault(r);return false; }
    Json *entry=node(J_STRING);
    if(!entry || !(entry->string=strdup(id))) { json_free(entry);fault(r);return false; }
    entry->length=strlen(id);entry->next=r->clear_ids->child;r->clear_ids->child=entry;r->clear_ids->length++;
    return true;
}
static bool clear_receipt(Relay *r,const char *id,bool accepted,const char *reason) {
    char at[32],seconds[24];time_t sec=(time_t)(r->state.now/1000);struct tm utc;
    if(!gmtime_r(&sec,&utc) || !strftime(seconds,sizeof seconds,"%Y-%m-%dT%H:%M:%S",&utc)) return false;
    snprintf(at,sizeof at,"%s.%03uZ",seconds,(unsigned)(r->state.now%1000));
    Json *receipt=node(J_OBJECT);
    bool ok=receipt && string(receipt,"id",id) && boolean(receipt,"accepted",accepted) &&
        string(receipt,"reason",reason) && string(receipt,"at",at) &&
        number(receipt,"echo_until",accepted?r->state.now+1000:0) && save_atomic(r->directory,"clear-receipt.json",receipt);
    json_free(receipt);return ok;
}
static bool control_quiet(Relay *r,int signals_fd,bool stdin_open) {
    if(r->output.length || r->keys.length) return false;
    struct pollfd fds[]={ {.fd=signals_fd,.events=POLLIN}, {.fd=r->master,.events=POLLIN}, {.fd=stdin_open?0:-1,.events=POLLIN} };
    int ready=poll(fds,3,0);
    if(ready<0 && errno!=EINTR) fault(r);
    return ready==0;
}
static void boundary_free(TransactionBoundary *boundary) {
    memset(boundary,0,sizeof *boundary);
}
static const char *transaction_request(Schema schema) {
    return schema==S_CLEAR?"clear-request.json":schema==S_EXIT?"exit-request.json":schema==S_PS?"ps-request.json":
        schema==S_CONFIRM?"confirm-request.json":schema==S_DENY?"deny-request.json":schema==S_APPROVE?"approve-request.json":
        schema==S_INTERRUPT?"interrupt-request.json":NULL;
}
static void boundary_begin(Relay *r,TransactionBoundary *b,Schema schema,const Snapshot *const verified[5],const SnapshotResult results[5]) {
    if(b->initialized) return;
    b->initialized=true;b->good=true;b->locked=r->state.locked;b->blocked=r->state.pc_blocked;b->valid=r->state.remote_valid;
    b->online=r->state.remote_online;b->away=r->state.away;b->lock_id=r->state.lock_id;b->epoch=r->state.epoch;
    if(r->state.session_hash) snprintf(b->hash,sizeof b->hash,"%s",r->state.session_hash);
    if(schema==S_APPROVE && verified[4]) {
        const Json *choice=json_get(verified[4]->value,"choice"),*until=json_get(r->state.policy,"expires_at");
        b->approval_allow=choice && choice->kind==J_STRING && (!strcmp(choice->string,"once") || !strcmp(choice->string,"session"));
        if(b->approval_allow && until && until->kind==J_NUMBER) {
            b->policy_until=until->number;
            b->policy_deadline=r->state.mono+(until->number>r->state.now?until->number-r->state.now:0);
        }
    }
    const char *names[]={"lock.json","approval-state.json","phone-decision.json","confirm-state.json",transaction_request(schema)};
    for(size_t i=0;i<5;i++) {
        if(!names[i]) continue;
        Snapshot temporary={0};const Snapshot *s=verified[i];
        SnapshotResult result=s?results[i]:read_json_snapshot(r->directory,names[i],&temporary);
        if(!s) s=&temporary;
        if(result==SNAP_OK) b->files[i]=(FileStamp){.present=true,.device=s->device,.inode=s->inode,.size=s->size,.modified=s->modified};
        else if(result==SNAP_INVALID) b->good=false;
        snapshot_free(&temporary);
    }
    if(r->hook_file.directory>=0 && !hook_generation(r->hook_file.directory,r->hook_file.name,&b->hook,&b->hook_version)) b->good=false;
}
static bool command_boundary_same(Relay *r) {
    TransactionBoundary *b=&r->command.boundary;
    if(!b->initialized || !b->good || r->state.locked!=b->locked || r->state.pc_blocked!=b->blocked ||
        r->state.lock_id!=b->lock_id || r->state.epoch!=b->epoch || r->state.remote_valid!=b->valid ||
        r->state.remote_online!=b->online || r->state.away!=b->away ||
        (b->valid && (!r->state.session_hash || strcmp(r->state.session_hash,b->hash)))) return false;
    const char *names[]={"lock.json","approval-state.json","phone-decision.json","confirm-state.json",r->command.schema==S_EXIT?"exit-request.json":"ps-request.json"};
    for(size_t i=0;i<5;i++) if(!file_unchanged(r->directory,names[i],&b->files[i])) return false;
    if(r->hook_file.directory>=0 && !file_unchanged(r->hook_file.directory,r->hook_file.name,&b->hook)) {
        FileStamp next;uint64_t version;
        if(!hook_generation(r->hook_file.directory,r->hook_file.name,&next,&version) || version!=b->hook_version) return false;
        b->hook=next;
    }
    return true;
}
static bool transaction_guard(Relay *r,Schema schema,const Json *request,int signals_fd,const char *launch_name,const Snapshot *launch,
    bool *reaped,int *child_code,uint64_t request_deadline,TransactionBoundary *b,uint64_t epoch,bool first) {
    if(r->state.fault || !clock_tick(&r->state,wall_clock,mono_clock,NULL) || !transaction_live(r)) return false;
    int life=reap_child(r->child,child_code);
    if(life!=0) { *reaped=true;r->state.alive=false;r->keys.length=0;if(life<0) *child_code=125;return false; }
    if(!transaction_live(r)) return false;
    remote_refresh(r);if(!transaction_live(r)) return false;
    lock_refresh(r);if(!transaction_live(r)) return false;
    if(r->state.locked && !lock_active(&r->state)) { r->state.locked=false;r->lock_end="expired";lock_boundary(r); }
    if(!r->state.alive || r->state.fault || r->state.epoch!=epoch || r->state.locked!=b->locked || r->state.lock_id!=b->lock_id ||
        r->state.pc_blocked!=b->blocked || r->state.remote_valid!=b->valid || r->state.remote_online!=b->online ||
        (b->valid && (!r->state.session_hash || strcmp(b->hash,r->state.session_hash)))) return false;
    if(schema==S_DENY) {
        Snapshot away={0};FileStamp hook;
        bool on=external_read(&r->deny_away,S_AWAY,&away)==SNAP_OK && json_get(away.value,"on")->boolean;
        snapshot_free(&away);
        if(!transaction_live(r) || !on || r->hook_file.directory<0) return false;
        if(!permission_hook_clear(r->hook_file.directory,r->hook_file.name,&hook) || !transaction_live(r)) return false;
    } else if(r->state.away!=b->away) return false;
    if(!snapshot_unchanged(r->directory,launch_name,launch) || !transaction_live(r)) return false;
    if(!capture_current(&r->capture) || !transaction_live(r)) return false;
    const char *names[]={"lock.json","approval-state.json","phone-decision.json","confirm-state.json",transaction_request(schema)};
    for(size_t i=0;i<5;i++) if(names[i] && (!file_unchanged(r->directory,names[i],&b->files[i]) || !transaction_live(r))) return false;
    if(r->remote_config) {
        if(!external_same(&r->remote_file,r->remote_snapshot.value?SNAP_OK:SNAP_ABSENT,&r->remote_snapshot) || !transaction_live(r)) return false;
        if(!external_same(&r->remote_away,r->away_snapshot.value?SNAP_OK:SNAP_ABSENT,&r->away_snapshot) || !transaction_live(r)) return false;
    }
    if(r->hook_file.directory>=0) {
        bool same=file_unchanged(r->hook_file.directory,r->hook_file.name,&b->hook);if(!transaction_live(r)) return false;
        if(!same) {
            FileStamp next;uint64_t version;
            if(!hook_generation(r->hook_file.directory,r->hook_file.name,&next,&version) || !transaction_live(r) || version!=b->hook_version) return false;
            b->hook=next;
        }
    }
    /* The files above are synchronous I/O. Refresh temporal and pending checks
     * after them, then observe child/signal state immediately before write. */
    if(!clock_tick(&r->state,wall_clock,mono_clock,NULL) || !transaction_live(r)) return false;
    const Json *expires=json_get(request,"expires_at");
    if(r->state.fault || (expires && expires->kind==J_NUMBER && expires->number<r->state.now) ||
        (request_deadline && r->state.mono>request_deadline) || (b->locked && !lock_active(&r->state)) ||
        (b->blocked && (r->state.now>=r->lease.until || r->state.mono>=r->lease.deadline)) ||
        (b->valid && (r->state.now>=r->remote_until || r->state.mono>=r->remote_deadline)) ||
        (b->online && (r->state.now>=r->online_until || r->state.mono>=r->online_deadline)) ||
        (b->approval_allow && (r->state.now>=b->policy_until || r->state.mono>=b->policy_deadline))) return false;
    r->state.pending=r->input.length>0;
    if(r->state.pending || (first && !r->command.text_written && r->held.length)) return false;
    life=reap_child(r->child,child_code);
    if(life!=0) { *reaped=true;r->state.alive=false;r->keys.length=0;if(life<0) *child_code=125;return false; }
    struct pollfd signal={.fd=signals_fd,.events=POLLIN};
    return poll(&signal,1,0)==0 && transaction_live(r);
}
/* One accepted byte plan owns the master until full completion or a terminal
 * fault. Positive short writes advance the cursor; they never replay a prefix. */
static ssize_t write_transaction(Relay *r,Schema schema,const Json *request,const unsigned char *bytes,size_t length,
    int signals_fd,bool stdin_open,const char *launch_name,const Snapshot *launch,bool *reaped,int *child_code,uint64_t request_deadline,TransactionBoundary *boundary) {
    size_t offset=0;uint64_t start=platform_monotonic_ms(),mono=r->state.mono,last_status=start;
    uint64_t hard_deadline=start+1000;
    if(schema==S_EXIT || schema==S_PS) {
        if(!r->command.write_deadline) {
            uint64_t delay=json_get(r->state.control,"enter_delay_ms")->number,budget=delay+500;
            if(budget<1000) budget=1000;
            r->command.write_deadline=start+budget;
        }
        if(r->command.write_deadline<hard_deadline) hard_deadline=r->command.write_deadline;
    }
    r->transaction_until=hard_deadline;r->transaction_mono=mono;r->plan_active=true;
    bool locked=boundary->locked,blocked=boundary->blocked,guard_ok=boundary->initialized && boundary->good;
    uint64_t epoch=boundary->epoch;bool failed=false;
    while(guard_ok && offset<length) {
        uint64_t current=platform_monotonic_ms();
        if(!start || !current || current>=hard_deadline || !clock_tick(&r->state,wall_clock,mono_clock,NULL) || r->state.mono-mono>=1000 || r->state.fault) break;
        if(!transaction_guard(r,schema,request,signals_fd,launch_name,launch,reaped,child_code,request_deadline,boundary,epoch,!offset)) break;
        /* Drain bounded output and retain raw PC bytes; neither path writes the
         * master. Echo alone is not a new turn. Signal processing stays in loop. */
        size_t drained=0;
        while(r->output.capacity-r->output.length>=8192 && drained<65536) {
            unsigned char chunk[8192];ssize_t count=read(r->master,chunk,sizeof chunk);
            if(count>0) {
                drained+=(size_t)count;
                if(!capture_chunk(&r->capture,chunk,(size_t)count,r->state.epoch,r->terminal.size.ws_row,r->terminal.size.ws_col,r->state.now,r->state.mono,r->last_input_mono) ||
                    !queue_add(&r->output,chunk,(size_t)count)) { guard_ok=false;break; }
                r->state.resized=false;
                if(!transaction_live(r)) { guard_ok=false;break; }
            } else if(count<0 && errno==EINTR) continue;
            else if(count<0 && (errno==EAGAIN || errno==EWOULDBLOCK)) break;
            else { guard_ok=false;break; }
        }
        if(!guard_ok || !output_flush(r)) break;
        if(stdin_open) {
            unsigned char chunk[4096];size_t room=r->held.capacity-r->held.length;
            if(room>sizeof chunk) room=sizeof chunk;
            ssize_t count=room?read(0,chunk,room):-1;
            if(count>0) {
                if(locked || blocked || r->state.locked || r->state.pc_blocked) input_feed(&r->input,chunk,(size_t)count,r->state.mono);
                else if(!queue_add(&r->held,chunk,(size_t)count)) break;
            } else if(count==0) stdin_open=false;
            else if(room && errno!=EAGAIN && errno!=EWOULDBLOCK && errno!=EINTR) break;
        }
        if(!transaction_live(r)) break;
        if(!offset && schema!=S_CLEAR && schema!=S_EXIT && schema!=S_PS) {
            const Json *boundary=json_get(request,"expect_output_bytes");if(boundary && boundary->number!=r->capture.end) break;
        }
        if(current-last_status>=100) { if(!status_save(r,true,0) || !transaction_live(r)) break;last_status=current; }
        if(platform_monotonic_ms()>=hard_deadline) break;
        if(!transaction_guard(r,schema,request,signals_fd,launch_name,launch,reaped,child_code,request_deadline,boundary,epoch,!offset)) break;
        ssize_t count=write(r->master,bytes+offset,length-offset);
        if(count>0 && (size_t)count<=length-offset) {
            if(!offset && (schema==S_INPUT || schema==S_SUBMIT)) { remote_note(r,schema==S_SUBMIT,schema==S_INPUT?json_get(request,"text"):NULL,true);epoch=r->state.epoch; }
            offset+=(size_t)count;
            if(!transaction_live(r)) { failed=true;break; }
            continue;
        }
        if(count<0 && errno==EINTR) continue;
        if(count<0 && (errno==EAGAIN || errno==EWOULDBLOCK)) {
            uint64_t current_wait=platform_monotonic_ms();if(current_wait>=hard_deadline) break;
            struct pollfd wait[]={ {.fd=r->master,.events=POLLOUT|POLLIN}, {.fd=signals_fd,.events=POLLIN},
                {.fd=stdin_open && r->held.length<r->held.capacity?0:-1,.events=POLLIN}, {.fd=r->output.length?1:-1,.events=POLLOUT} };
            int timeout=(int)(hard_deadline-current_wait);if(timeout>100) timeout=100;
            if(poll(wait,4,timeout)<0 && errno!=EINTR) break;
            continue;
        }
        break;
    }
    r->plan_active=false;
    if(offset!=length || failed) { fault(r);errno=EIO;return offset && offset<length?(ssize_t)offset:-1; }
    return (ssize_t)offset;
}
static void clear_service(Relay *r,int signals_fd,bool stdin_open,const char *launch_name,const Snapshot *launch,bool *reaped,int *child_code) {
    if(r->state.fault || !r->state.alive) return;
    Snapshot request={0},ownership={0};TransactionBoundary boundary={0};
    if(read_json_snapshot(r->directory,"clear-request.json",&request)!=SNAP_OK) return;
    const char *id=request_id(request.value);
    if(!id || clear_seen(r,id)) goto done;
    if(!clock_tick(&r->state,wall_clock,mono_clock,NULL)) { fault(r);goto done; }
    SnapshotResult have_lock=read_snapshot(r->directory,"lock.json",S_LOCK,&ownership);
    lock_refresh(r);
    if(r->state.locked && !lock_active(&r->state)) { r->state.locked=false;r->lock_end="expired";lock_boundary(r); }
    r->state.pending=r->input.length>0;
    r->state.output_at=r->capture.last_output_at;r->state.output_bytes=r->capture.end;r->state.capture_bytes=r->capture.end;
    r->state.processed_ids=r->clear_ids;
    BytePlan plan;bool schema_ok=json_schema(request.value,S_CLEAR);
    const Snapshot *verified[5]={&ownership,NULL,NULL,NULL,&request};SnapshotResult results[5]={have_lock,SNAP_ABSENT,SNAP_ABSENT,SNAP_ABSENT,SNAP_OK};
    boundary_begin(r,&boundary,S_CLEAR,verified,results);
    bool accepted=validate_request(S_CLEAR,request.value,&r->state,&plan);
    const char *reason=schema_ok?"refused":"invalid";
    if(!snapshot_unchanged(r->directory,"clear-request.json",&request)) goto done;
    if(accepted) {
        if(!capture_current(&r->capture)) { fault(r);goto done; }
        if(!snapshot_unchanged(r->directory,launch_name,launch)) { fault(r);goto done; }
        if(have_lock==SNAP_OK && !snapshot_unchanged(r->directory,"lock.json",&ownership)) goto done;
        int life=reap_child(r->child,child_code);
        if(life!=0) { *reaped=true;r->state.alive=false;r->keys.length=0;if(life<0) { *child_code=125;fault(r); }goto done; }
        if(!control_quiet(r,signals_fd,stdin_open)) goto done;
        /* No callback, sleep or another request between final validation and syscall. */
        if(!clock_tick(&r->state,wall_clock,mono_clock,NULL)) { fault(r);goto done; }
        if(!validate_request(S_CLEAR,request.value,&r->state,&plan)) accepted=false;
        else {
            r->last_input_mono=r->state.mono;
            ssize_t count=write_transaction(r,S_CLEAR,request.value,plan.bytes,plan.length,signals_fd,stdin_open,launch_name,launch,reaped,child_code,0,&boundary);
            if(count<0 && (errno==EINTR || errno==EAGAIN || errno==EWOULDBLOCK)) goto done;
            accepted=count>=0 && (size_t)count==plan.length;
            reason=accepted?"written":"write-failed";
            if(!accepted) fault(r);
        }
    }
    if(!clear_remember(r,id)) goto done;
    if(!clear_receipt(r,id,accepted,reason)) fault(r);
    if(r->clear_ids->length>=65536) fault(r);
done:
    snapshot_free(&ownership);snapshot_free(&request);if(!r->command.request.value) held_feed(r);
}
static void held_feed(Relay *r) {
    while(r->held.length) {
        size_t count=r->held.capacity-r->held.head;
        if(count>r->held.length) count=r->held.length;
        if(count>4096) count=4096;
        const unsigned char *bytes=r->held.bytes+r->held.head;
        r->held.head=(r->held.head+count)%r->held.capacity;r->held.length-=count;
        input_feed(&r->input,bytes,count,r->state.mono);
    }
}
static bool command_seen(const Relay *r,Schema schema,const char *id) {
    for(const Json *entry=r->command_ids[schema==S_PS]->child;entry;entry=entry->next) if(!strcmp(entry->string,id)) return true;
    return false;
}
static bool command_remember(Relay *r,Schema schema,const char *id) {
    Json *set=r->command_ids[schema==S_PS];
    if(set->length>=65536) { fault(r);return false; }
    Json *entry=node(J_STRING);
    if(!entry || !(entry->string=strdup(id))) { json_free(entry);fault(r);return false; }
    entry->length=strlen(id);entry->next=set->child;set->child=entry;set->length++;return true;
}
static bool command_receipt(Relay *r,Schema schema,const char *id,bool accepted,const char *reason) {
    char at[32],seconds[24];time_t sec=(time_t)(r->state.now/1000);struct tm utc;
    if(!gmtime_r(&sec,&utc) || !strftime(seconds,sizeof seconds,"%Y-%m-%dT%H:%M:%S",&utc)) return false;
    snprintf(at,sizeof at,"%s.%03uZ",seconds,(unsigned)(r->state.now%1000));
    Json *receipt=node(J_OBJECT);
    bool ok=receipt && string(receipt,"id",id) && boolean(receipt,"accepted",accepted) && string(receipt,"at",at);
    if(schema==S_EXIT) ok=ok && string(receipt,"reason",reason) && number(receipt,"pid",(uint64_t)r->child);
    ok=ok && save_atomic(r->directory,schema==S_EXIT?"exit-receipt.json":"ps-receipt.json",receipt);
    json_free(receipt);return ok;
}
static void command_finish(Relay *r,bool accepted,const char *reason) {
    Command *command=&r->command;
    const char *id=request_id(command->request.value);
    if(id && command_remember(r,command->schema,id) && !command_receipt(r,command->schema,id,accepted,reason)) fault(r);
    if(r->command_ids[command->schema==S_PS]->length>=65536) fault(r);
    snapshot_free(&command->request);boundary_free(&command->boundary);memset(command,0,sizeof *command);
    held_feed(r);
}
static bool command_quiet(Relay *r,int signals_fd,bool stdin_open) {
    if(r->output.length || (!r->command.text_written && r->keys.length)) return false;
    struct pollfd fds[]={ {.fd=signals_fd,.events=POLLIN}, {.fd=r->master,.events=POLLIN}, {.fd=stdin_open?0:-1,.events=POLLIN} };
    int ready=poll(fds,3,0);
    if(ready<0 && errno!=EINTR) fault(r);
    return ready==0;
}
static void command_service(Relay *r,int signals_fd,bool stdin_open,const char *launch_name,const Snapshot *launch,bool *reaped,int *child_code,bool drained_all) {
    Command *command=&r->command;
    if(!command->request.value) {
        if(r->state.fault || !r->state.alive || !drained_all) return;
        const Schema schemas[]={S_EXIT,S_PS};const char *names[]={"exit-request.json","ps-request.json"};
        for(size_t i=0;i<2;i++) {
            Snapshot candidate={0};
            if(read_json_snapshot(r->directory,names[i],&candidate)!=SNAP_OK) continue;
            const char *id=request_id(candidate.value);
            if(!id || command_seen(r,schemas[i],id)) { snapshot_free(&candidate);continue; }
            command->schema=schemas[i];command->request=candidate;
            const Json *expires=json_get(candidate.value,"expires_at");
            uint64_t end=expires && expires->kind==J_NUMBER?expires->number:0;
            command->deadline=r->state.mono+(end>r->state.now?end-r->state.now:0);break;
        }
    }
    if(!command->request.value) return;
    if(command->write_deadline && platform_monotonic_ms()>=command->write_deadline) { fault(r);command_finish(r,false,"write-failed");return; }
    if(!r->state.alive || r->state.fault) { command_finish(r,false,"write-failed");return; }
    if(!clock_tick(&r->state,wall_clock,mono_clock,NULL)) { fault(r);command_finish(r,false,"write-failed");return; }
    Snapshot ownership={0};SnapshotResult have_lock=read_snapshot(r->directory,"lock.json",S_LOCK,&ownership);
    lock_refresh(r);
    if(r->state.locked && !lock_active(&r->state)) { r->state.locked=false;r->lock_end="expired";lock_boundary(r); }
    const char *name=command->schema==S_EXIT?"exit-request.json":"ps-request.json";
    const Json *request=command->request.value,*expires=json_get(request,"expires_at");
    bool schema_ok=json_schema(request,command->schema),valid=false;BytePlan plan;
    const char *reason=command->schema==S_EXIT?(schema_ok?"invalid-or-user-input":"invalid-request"):"refused";
    if(command->text_written) {
        valid=schema_ok && expires->number>=r->state.now && r->state.mono<=command->deadline &&
            (!command->locked || (lock_active(&r->state) && r->state.lock_id==command->lock_id)) &&
            (!command->pc_blocked || r->state.pc_blocked) && command_boundary_same(r);
    } else {
        r->state.pending=r->input.length>0;r->state.processed_ids=r->command_ids[command->schema==S_PS];
        const Snapshot *verified[5]={&ownership,NULL,NULL,NULL,&command->request};SnapshotResult results[5]={have_lock,SNAP_ABSENT,SNAP_ABSENT,SNAP_ABSENT,SNAP_OK};
        boundary_begin(r,&command->boundary,command->schema,verified,results);
        valid=validate_request(command->schema,request,&r->state,&plan) && r->state.mono<=command->deadline;
    }
    bool snapshots=snapshot_unchanged(r->directory,name,&command->request) && snapshot_unchanged(r->directory,launch_name,launch) &&
        (have_lock!=SNAP_OK || snapshot_unchanged(r->directory,"lock.json",&ownership));
    snapshot_free(&ownership);
    if(!valid || !snapshots || r->state.fault) {
        if(command->text_written) { fault(r);reason="write-failed"; }
        command_finish(r,false,reason);return;
    }
    if(!drained_all || (command->text_written && r->state.mono<command->enter_at)) return;
    if(!capture_current(&r->capture)) { fault(r);command_finish(r,false,"write-failed");return; }
    int life=reap_child(r->child,child_code);
    if(life!=0) { *reaped=true;r->state.alive=false;r->keys.length=0;if(life<0) { *child_code=125;fault(r); }command_finish(r,false,"write-failed");return; }
    if(!command_quiet(r,signals_fd,stdin_open)) return;
    if(!clock_tick(&r->state,wall_clock,mono_clock,NULL)) { fault(r);command_finish(r,false,"write-failed");return; }
    if(expires->number<r->state.now || r->state.mono>command->deadline ||
        (command->text_written?command->locked && !lock_active(&r->state):!validate_request(command->schema,request,&r->state,&plan))) {
        if(command->text_written) { fault(r);reason="write-failed"; }
        command_finish(r,false,reason);return;
    }
    unsigned char enter=(unsigned char)json_get(r->state.control,"enter_key")->number;
    const unsigned char *bytes=command->text_written?&enter:plan.bytes;
    size_t length=command->text_written?1:plan.length;
    ssize_t count=write_transaction(r,command->schema,request,bytes,length,signals_fd,stdin_open,launch_name,launch,reaped,child_code,command->deadline,&command->boundary);
    if(count<0 && (errno==EINTR || errno==EAGAIN || errno==EWOULDBLOCK)) return;
    if(count<0 || (size_t)count!=length) { fault(r);command_finish(r,false,"write-failed");return; }
    if(!command->text_written) {
        command->text_written=true;command->locked=r->state.locked;command->pc_blocked=r->state.pc_blocked;command->lock_id=r->state.lock_id;
        if(!clock_tick(&r->state,wall_clock,mono_clock,NULL)) { fault(r);command_finish(r,false,"write-failed");return; }
        command->enter_at=r->state.mono+json_get(r->state.control,"enter_delay_ms")->number;
    } else {
        if(command->schema==S_EXIT) { r->state.exit_requested=true;r->state.exit_lock_id=command->locked?command->lock_id:NULL; }
        command_finish(r,true,"normal-exit-written");
    }
}
static bool request_seen(const Json *set,const char *id) {
    for(const Json *entry=set->child;entry;entry=entry->next) if(!strcmp(entry->string,id)) return true;
    return false;
}
static bool request_remember(Relay *r,Json *set,const char *id) {
    if(set->length>=65536) { fault(r);return false; }
    Json *entry=node(J_STRING);
    if(!entry || !(entry->string=strdup(id))) { json_free(entry);fault(r);return false; }
    entry->length=strlen(id);entry->next=set->child;set->child=entry;set->length++;return true;
}
static bool simple_receipt(Relay *r,const char *name,const char *id,bool accepted,const char *reason) {
    char at[32],seconds[24];time_t sec=(time_t)(r->state.now/1000);struct tm utc;
    if(!gmtime_r(&sec,&utc) || !strftime(seconds,sizeof seconds,"%Y-%m-%dT%H:%M:%S",&utc)) return false;
    snprintf(at,sizeof at,"%s.%03uZ",seconds,(unsigned)(r->state.now%1000));
    Json *receipt=node(J_OBJECT);
    bool ok=receipt && string(receipt,"id",id) && boolean(receipt,"accepted",accepted) && string(receipt,"reason",reason) &&
        string(receipt,"at",at) && save_atomic(r->directory,name,receipt);
    json_free(receipt);return ok;
}
static void confirm_service(Relay *r,int signals_fd,bool stdin_open,const char *launch_name,const Snapshot *launch,bool *reaped,int *child_code) {
    if(r->state.fault || !r->state.alive) return;
    if(!r->confirm_request.value) {
        if(read_json_snapshot(r->directory,"confirm-request.json",&r->confirm_request)!=SNAP_OK) return;
        const char *candidate=request_id(r->confirm_request.value);
        if(!candidate || request_seen(r->confirm_ids,candidate)) { snapshot_free(&r->confirm_request);return; }
        const Json *end=json_get(r->confirm_request.value,"expires_at");
        r->confirm_deadline=r->state.mono+(end && end->kind==J_NUMBER && end->number>r->state.now?end->number-r->state.now:0);
    }
    Snapshot state={0},ownership={0};const Json *request=r->confirm_request.value;
    const char *id=request_id(request);const char *reason="invalid";bool accepted=false;
    SnapshotResult have_state=read_json_snapshot(r->directory,"confirm-state.json",&state);
    SnapshotResult have_lock=read_snapshot(r->directory,"lock.json",S_LOCK,&ownership);
    if(!clock_tick(&r->state,wall_clock,mono_clock,NULL)) { fault(r);goto done; }
    lock_refresh(r);
    if(r->state.locked && !lock_active(&r->state)) { r->state.locked=false;r->lock_end="expired";lock_boundary(r); }
    r->state.pending=r->input.length>0;r->state.confirm=state.value;r->state.processed_ids=r->confirm_ids;
    r->state.output_at=r->capture.last_output_at;r->state.output_bytes=r->capture.end;r->state.capture_bytes=r->capture.end;
    if(!json_schema(request,S_CONFIRM) || have_state!=SNAP_OK || !json_schema(state.value,S_CONFIRM)) goto done;
    reason="refused";BytePlan plan;TransactionBoundary boundary={0};
    const Snapshot *verified[5]={&ownership,NULL,NULL,&state,&r->confirm_request};SnapshotResult results[5]={have_lock,SNAP_ABSENT,SNAP_ABSENT,have_state,SNAP_OK};
    boundary_begin(r,&boundary,S_CONFIRM,verified,results);
    if(r->state.mono>r->confirm_deadline || !validate_request(S_CONFIRM,request,&r->state,&plan)) goto done;
    if(!snapshot_unchanged(r->directory,"confirm-request.json",&r->confirm_request) ||
        !snapshot_unchanged(r->directory,"confirm-state.json",&state) ||
        (have_lock==SNAP_OK && !snapshot_unchanged(r->directory,"lock.json",&ownership))) goto done;
    if(!snapshot_unchanged(r->directory,launch_name,launch) || !capture_current(&r->capture)) { fault(r);goto done; }
    int life=reap_child(r->child,child_code);
    if(life!=0) { *reaped=true;r->state.alive=false;r->keys.length=0;if(life<0) { *child_code=125;fault(r); }goto done; }
    if(!control_quiet(r,signals_fd,stdin_open)) goto defer;
    if(!clock_tick(&r->state,wall_clock,mono_clock,NULL)) { fault(r);goto done; }
    if(r->state.mono>r->confirm_deadline || !validate_request(S_CONFIRM,request,&r->state,&plan)) goto done;
    ssize_t count=write_transaction(r,S_CONFIRM,request,plan.bytes,plan.length,signals_fd,stdin_open,launch_name,launch,reaped,child_code,r->confirm_deadline,&boundary);
    if(count<0 && (errno==EINTR || errno==EAGAIN || errno==EWOULDBLOCK)) goto defer;
    accepted=count==(ssize_t)plan.length;reason=accepted?"written":"write-failed";
    if(accepted) r->state.confirmed=true;else fault(r);
done:
    if(request_remember(r,r->confirm_ids,id) && !simple_receipt(r,"confirm-receipt.json",id,accepted,reason)) fault(r);
    if(r->confirm_ids->length>=65536) fault(r);
    snapshot_free(&r->confirm_request);
defer:
    r->state.confirm=NULL;snapshot_free(&ownership);snapshot_free(&state);if(!r->command.request.value) held_feed(r);
}
static void deny_service(Relay *r,int signals_fd,bool stdin_open,const char *launch_name,const Snapshot *launch,bool *reaped,int *child_code) {
    if(r->state.fault || !r->state.alive) return;
    if(!r->deny_request.value) {
        if(read_json_snapshot(r->directory,"deny-request.json",&r->deny_request)!=SNAP_OK) return;
        const char *candidate=request_id(r->deny_request.value);
        if(!candidate || request_seen(r->deny_ids,candidate)) { snapshot_free(&r->deny_request);return; }
        const Json *end=json_get(r->deny_request.value,"expires_at");
        r->deny_deadline=r->state.mono+(end && end->kind==J_NUMBER && end->number>r->state.now?end->number-r->state.now:0);
    }
    const Json *request=r->deny_request.value;const char *id=request_id(request),*reason="invalid";bool accepted=false;
    Snapshot away={0},ownership={0};FileStamp hook={0};SnapshotResult have_away=external_read(&r->deny_away,S_AWAY,&away);
    SnapshotResult have_lock=read_snapshot(r->directory,"lock.json",S_LOCK,&ownership);
    if(!clock_tick(&r->state,wall_clock,mono_clock,NULL)) { fault(r);goto done; }
    remote_refresh(r);lock_refresh(r);
    r->state.pending=r->input.length>0;r->state.processed_ids=r->deny_ids;
    r->state.output_at=r->capture.last_output_at;r->state.output_bytes=r->capture.end;r->state.capture_bytes=r->capture.end;
    r->state.away=have_away==SNAP_OK && json_get(away.value,"on")->boolean;
    r->state.hook_clear=r->hook_file.directory>=0 && permission_hook_clear(r->hook_file.directory,r->hook_file.name,&hook);
    if(!json_schema(request,S_DENY)) goto done;
    reason="refused";BytePlan plan;TransactionBoundary boundary={0};
    const Snapshot *verified[5]={&ownership,NULL,NULL,NULL,&r->deny_request};SnapshotResult results[5]={have_lock,SNAP_ABSENT,SNAP_ABSENT,SNAP_ABSENT,SNAP_OK};
    boundary_begin(r,&boundary,S_DENY,verified,results);
    if(r->state.mono>r->deny_deadline || !validate_request(S_DENY,request,&r->state,&plan)) goto done;
    if(!snapshot_unchanged(r->directory,"deny-request.json",&r->deny_request) || !external_same(&r->deny_away,have_away,&away) ||
        !file_unchanged(r->hook_file.directory,r->hook_file.name,&hook)) goto done;
    if(have_lock==SNAP_OK && !snapshot_unchanged(r->directory,"lock.json",&ownership)) goto done;
    if(have_lock==SNAP_ABSENT) {
        struct stat current;if(fstatat(r->directory,"lock.json",&current,AT_SYMLINK_NOFOLLOW)==0 || errno!=ENOENT) goto done;
    }
    if(r->remote_config && (!external_same(&r->remote_file,r->remote_snapshot.value?SNAP_OK:SNAP_ABSENT,&r->remote_snapshot) ||
        !external_same(&r->remote_away,r->away_snapshot.value?SNAP_OK:SNAP_ABSENT,&r->away_snapshot))) goto done;
    if(!snapshot_unchanged(r->directory,launch_name,launch) || !capture_current(&r->capture)) { fault(r);goto done; }
    int life=reap_child(r->child,child_code);
    if(life!=0) { *reaped=true;r->state.alive=false;r->keys.length=0;if(life<0) { *child_code=125;fault(r); }goto done; }
    if(control_quiet(r,signals_fd,stdin_open)==false) goto defer;
    if(!clock_tick(&r->state,wall_clock,mono_clock,NULL)) { fault(r);goto done; }
    if(r->remote_config && remote_owner(r)!=OWNER_ALIVE) r->state.remote_valid=false;
    if(r->state.mono>r->deny_deadline || !validate_request(S_DENY,request,&r->state,&plan)) goto done;
    ssize_t count=write_transaction(r,S_DENY,request,plan.bytes,plan.length,signals_fd,stdin_open,launch_name,launch,reaped,child_code,r->deny_deadline,&boundary);
    if(count<0 && (errno==EINTR || errno==EAGAIN || errno==EWOULDBLOCK)) goto defer;
    accepted=count==(ssize_t)plan.length;reason=accepted?"esc-written":"write-failed";
    if(accepted) { r->state.denied_output=r->capture.end;r->state.deny_at=r->state.now;r->state.deny_epoch=r->state.epoch;r->state.deny_output=r->capture.end; }else fault(r);
done:
    if(request_remember(r,r->deny_ids,id) && !simple_receipt(r,"deny-receipt.json",id,accepted,reason)) fault(r);
    if(r->deny_ids->length>=65536) fault(r);
    snapshot_free(&r->deny_request);
defer:
    snapshot_free(&away);snapshot_free(&ownership);if(!r->command.request.value) held_feed(r);
}
static void request_state(Relay *r,Json *ids) {
    r->state.pending=r->input.length>0;r->state.processed_ids=ids;
    r->state.output_at=r->capture.last_output_at;r->state.output_bytes=r->capture.end;r->state.capture_bytes=r->capture.end;
}
static bool remote_files_same(Relay *r) {
    return r->remote_config && external_same(&r->remote_file,r->remote_snapshot.value?SNAP_OK:SNAP_ABSENT,&r->remote_snapshot) &&
        external_same(&r->remote_away,r->away_snapshot.value?SNAP_OK:SNAP_ABSENT,&r->away_snapshot);
}
static bool lock_file_same(Relay *r,SnapshotResult result,const Snapshot *snapshot) {
    if(result==SNAP_OK) return snapshot_unchanged(r->directory,"lock.json",snapshot);
    if(result==SNAP_INVALID) return false;
    struct stat current;return fstatat(r->directory,"lock.json",&current,AT_SYMLINK_NOFOLLOW)<0 && errno==ENOENT;
}
static bool remote_count_available(Relay *r) {
    if(r->state.epoch>=SAFE_INTEGER || r->kinds[K_REMOTE]>=SAFE_INTEGER) { fault(r);return false; }
    return true;
}
static void remote_note(Relay *r,bool submit,const Json *text,bool disarm) {
    increment(r,&r->state.epoch);increment(r,&r->kinds[K_REMOTE]);r->last_key=r->state.now;r->last_input_mono=r->state.mono;
    if(submit) { r->last_enter=r->state.now;r->state.plain_enter_epoch=r->state.epoch; }
    if(disarm && r->disarm_kind<0) {
        r->disarm_kind=K_REMOTE;r->disarm_at=r->state.now;
        size_t characters=0;
        if(text) for(size_t i=0;i<text->length;i++) if(((unsigned char)text->string[i]&192)!=128) characters+=((unsigned char)text->string[i]&248)==240?2:1;
        if(text) snprintf(r->disarm_shape,sizeof r->disarm_shape,"text:%zu",characters);else snprintf(r->disarm_shape,sizeof r->disarm_shape,"enter");
    }
}
static void approval_service(Relay *r,int signals_fd,bool stdin_open,const char *launch_name,const Snapshot *launch,bool *reaped,int *child_code) {
    if(r->state.fault || !r->state.alive) return;
    if(!r->approval_request.value) {
        if(read_json_snapshot(r->directory,"approve-request.json",&r->approval_request)!=SNAP_OK) return;
        const char *id=request_id(r->approval_request.value);
        if(!id || request_seen(r->approval_ids,id)) { snapshot_free(&r->approval_request);return; }
        const Json *end=json_get(r->approval_request.value,"expires_at");
        r->approval_deadline=r->state.mono+(end && end->kind==J_NUMBER && end->number>r->state.now?end->number-r->state.now:0);
    }
    const Json *request=r->approval_request.value;const char *id=request_id(request),*reason="invalid";bool accepted=false;
    Snapshot policy={0},proof={0},ownership={0};
    SnapshotResult have_policy=read_snapshot(r->directory,"approval-state.json",S_POLICY,&policy),have_proof=read_snapshot(r->directory,"phone-decision.json",S_PROOF,&proof);
    SnapshotResult have_lock=read_snapshot(r->directory,"lock.json",S_LOCK,&ownership);
    if(!clock_tick(&r->state,wall_clock,mono_clock,NULL)) { fault(r);goto done; }
    remote_refresh(r);lock_refresh(r);request_state(r,r->approval_ids);
    r->state.policy=policy.value;r->state.proof=proof.value;r->state.approved_windows=r->approved_windows;
    if(!json_schema(request,S_APPROVE) || have_policy!=SNAP_OK || have_proof!=SNAP_OK) goto done;
    reason="refused";BytePlan plan;TransactionBoundary boundary={0};
    const Snapshot *verified[5]={&ownership,&policy,&proof,NULL,&r->approval_request};SnapshotResult results[5]={have_lock,have_policy,have_proof,SNAP_ABSENT,SNAP_OK};
    boundary_begin(r,&boundary,S_APPROVE,verified,results);
    if(r->state.mono>r->approval_deadline || !validate_request(S_APPROVE,request,&r->state,&plan)) goto done;
    if(!snapshot_unchanged(r->directory,"approve-request.json",&r->approval_request) || !snapshot_unchanged(r->directory,"approval-state.json",&policy) ||
        !snapshot_unchanged(r->directory,"phone-decision.json",&proof) || !lock_file_same(r,have_lock,&ownership) || !remote_files_same(r)) goto done;
    if(!snapshot_unchanged(r->directory,launch_name,launch) || !capture_current(&r->capture)) { fault(r);goto done; }
    int life=reap_child(r->child,child_code);
    if(life!=0) { *reaped=true;r->state.alive=false;r->keys.length=0;if(life<0) { *child_code=125;fault(r); }goto done; }
    if(control_quiet(r,signals_fd,stdin_open)==false) goto defer;
    if(!clock_tick(&r->state,wall_clock,mono_clock,NULL)) { fault(r);goto done; }
    remote_refresh(r);lock_refresh(r);request_state(r,r->approval_ids);
    if(r->state.mono>r->approval_deadline || !validate_request(S_APPROVE,request,&r->state,&plan) || !remote_count_available(r)) goto done;
    ssize_t count=write_transaction(r,S_APPROVE,request,plan.bytes,plan.length,signals_fd,stdin_open,launch_name,launch,reaped,child_code,r->approval_deadline,&boundary);memset(plan.bytes,0,plan.length);
    if(count<0 && (errno==EINTR || errno==EAGAIN || errno==EWOULDBLOCK)) goto defer;
    accepted=count==(ssize_t)plan.length;reason=accepted?(!strcmp(json_get(request,"choice")->string,"deny")?"remote-denied":"remote-approved"):"write-uncertain";
    if(!request_remember(r,r->approved_windows,json_get(request,"window_id")->string)) accepted=false;
    if(accepted) {
        r->state.denied_output=r->capture.end;remote_note(r,false,NULL,false);
        if(!strcmp(json_get(request,"choice")->string,"deny")) { r->state.deny_at=r->state.now;r->state.deny_epoch=r->state.epoch;r->state.deny_output=r->capture.end; }
    }else fault(r);
done:
    if(request_remember(r,r->approval_ids,id) && !simple_receipt(r,"approve-receipt.json",id,accepted,reason)) fault(r);
    if(r->approval_ids->length>=65536 || r->approved_windows->length>=65536) fault(r);
    snapshot_free(&r->approval_request);
defer:
    r->state.policy=r->state.proof=NULL;snapshot_free(&policy);snapshot_free(&proof);snapshot_free(&ownership);if(!r->command.request.value) held_feed(r);
}
static void interrupt_service(Relay *r,int signals_fd,bool stdin_open,const char *launch_name,const Snapshot *launch,bool *reaped,int *child_code) {
    if(r->state.fault || !r->state.alive) return;
    if(!r->interrupt_request.value) {
        if(read_json_snapshot(r->directory,"interrupt-request.json",&r->interrupt_request)!=SNAP_OK) return;
        const char *id=request_id(r->interrupt_request.value);
        if(!id || request_seen(r->interrupt_ids,id)) { snapshot_free(&r->interrupt_request);return; }
        const Json *end=json_get(r->interrupt_request.value,"expires_at");
        r->interrupt_deadline=r->state.mono+(end && end->kind==J_NUMBER && end->number>r->state.now?end->number-r->state.now:0);
    }
    const Json *request=r->interrupt_request.value;const char *id=request_id(request),*reason="invalid";bool accepted=false;
    Snapshot ownership={0};SnapshotResult have_lock=read_snapshot(r->directory,"lock.json",S_LOCK,&ownership);
    if(!clock_tick(&r->state,wall_clock,mono_clock,NULL)) { fault(r);goto done; }
    remote_refresh(r);lock_refresh(r);request_state(r,r->interrupt_ids);
    if(!json_schema(request,S_INTERRUPT)) goto done;
    reason="refused";BytePlan plan;TransactionBoundary boundary={0};
    const Snapshot *verified[5]={&ownership,NULL,NULL,NULL,&r->interrupt_request};SnapshotResult results[5]={have_lock,SNAP_ABSENT,SNAP_ABSENT,SNAP_ABSENT,SNAP_OK};
    boundary_begin(r,&boundary,S_INTERRUPT,verified,results);
    if(r->state.mono>r->interrupt_deadline || !validate_request(S_INTERRUPT,request,&r->state,&plan)) goto done;
    if(!snapshot_unchanged(r->directory,"interrupt-request.json",&r->interrupt_request) || !lock_file_same(r,have_lock,&ownership) ||
        (r->remote_config && !remote_files_same(r))) goto done;
    if(!snapshot_unchanged(r->directory,launch_name,launch) || !capture_current(&r->capture)) { fault(r);goto done; }
    int life=reap_child(r->child,child_code);
    if(life!=0) { *reaped=true;r->state.alive=false;r->keys.length=0;if(life<0) { *child_code=125;fault(r); }goto done; }
    if(control_quiet(r,signals_fd,stdin_open)==false) goto defer;
    if(!clock_tick(&r->state,wall_clock,mono_clock,NULL)) { fault(r);goto done; }
    remote_refresh(r);lock_refresh(r);request_state(r,r->interrupt_ids);
    if(r->state.mono>r->interrupt_deadline || !validate_request(S_INTERRUPT,request,&r->state,&plan)) goto done;
    if(r->state.epoch>=SAFE_INTEGER) { fault(r);goto done; }
    ssize_t count=write_transaction(r,S_INTERRUPT,request,plan.bytes,plan.length,signals_fd,stdin_open,launch_name,launch,reaped,child_code,r->interrupt_deadline,&boundary);
    if(count<0 && (errno==EINTR || errno==EAGAIN || errno==EWOULDBLOCK)) goto defer;
    accepted=count==(ssize_t)plan.length;reason=accepted?"interrupt-written":"write-failed";
    /* One interrupt per denial; the key epoch moves like the Windows relay's, so a second request is stale. */
    if(accepted) { r->state.deny_at=0;increment(r,&r->state.epoch); }else fault(r);
done:
    if(request_remember(r,r->interrupt_ids,id) && !simple_receipt(r,"interrupt-receipt.json",id,accepted,reason)) fault(r);
    if(r->interrupt_ids->length>=65536) fault(r);
    snapshot_free(&r->interrupt_request);
defer:
    snapshot_free(&ownership);if(!r->command.request.value) held_feed(r);
}
static void wire_service(Relay *r,int signals_fd,bool stdin_open,const char *launch_name,const Snapshot *launch,bool *reaped,int *child_code) {
    if(!r->wire_request) return;
    r->reply_pending=true;BytePlan plan={0};TransactionBoundary boundary={0};
    const Json *request=r->wire_request,*type=json_get(request,"type");bool submit=type && type->kind==J_STRING && !strcmp(type->string,"remote-submit");
    Schema schema=submit?S_SUBMIT:S_INPUT;Json *ids=r->wire_ids[submit?1:0];const char *id=request_id(request);bool accepted=false;
    Snapshot ownership={0};SnapshotResult have_lock=read_snapshot(r->directory,"lock.json",S_LOCK,&ownership);
    if(!id || !json_schema(request,schema) || request_seen(ids,id)) goto done;
    if(!clock_tick(&r->state,wall_clock,mono_clock,NULL)) { fault(r);goto done; }
    remote_refresh(r);lock_refresh(r);request_state(r,ids);
    const Snapshot *verified[5]={&ownership,NULL,NULL,NULL,NULL};SnapshotResult results[5]={have_lock,SNAP_ABSENT,SNAP_ABSENT,SNAP_ABSENT,SNAP_ABSENT};
    boundary_begin(r,&boundary,schema,verified,results);
    if(r->state.mono>r->wire_deadline || !validate_request(schema,request,&r->state,&plan)) goto done;
    if(!remote_files_same(r) || !lock_file_same(r,have_lock,&ownership)) goto done;
    if(!snapshot_unchanged(r->directory,launch_name,launch) || !capture_current(&r->capture)) { fault(r);goto done; }
    int life=reap_child(r->child,child_code);
    if(life!=0) { *reaped=true;r->state.alive=false;r->keys.length=0;if(life<0) { *child_code=125;fault(r); }goto done; }
    if(control_quiet(r,signals_fd,stdin_open)==false) goto defer;
    if(!clock_tick(&r->state,wall_clock,mono_clock,NULL)) { fault(r);goto done; }
    remote_refresh(r);lock_refresh(r);request_state(r,ids);
    if(r->state.mono>r->wire_deadline || !validate_request(schema,request,&r->state,&plan) || !remote_count_available(r)) goto done;
    char *next=submit?NULL:strdup(id);if(!submit && !next) { fault(r);goto done; }
    char *previous=r->paste_token;r->paste_token=NULL;r->state.paste_id=NULL;
    ssize_t count=write_transaction(r,schema,request,plan.bytes,plan.length,signals_fd,stdin_open,launch_name,launch,reaped,child_code,r->wire_deadline,&boundary);memset(plan.bytes,0,plan.length);
    if(count<0 && (errno==EINTR || errno==EAGAIN || errno==EWOULDBLOCK)) { r->paste_token=previous;r->state.paste_id=previous;free(next);goto defer; }
    free(previous);accepted=count==(ssize_t)plan.length;
    if(accepted && !submit) { r->paste_token=next;r->state.paste_id=next;r->state.paste_epoch=r->state.epoch; }else free(next);
    if(!accepted) fault(r);
done:
    if(id && !request_seen(ids,id)) request_remember(r,ids,id);
    if(r->ipc.client>=0) ipc_reply(&r->ipc,accepted,r->state.epoch,r->state.paste_id,request,r->state.fault);
    if(ids->length>=65536) fault(r);
    Json *text=(Json *)json_get(r->wire_request,"text");if(text && text->kind==J_STRING) memset(text->string,0,text->length);
    json_free(r->wire_request);r->wire_request=NULL;
defer:
    r->reply_pending=false;memset(&plan,0,sizeof plan);snapshot_free(&ownership);if(!r->command.request.value) held_feed(r);
}
static bool status_save(Relay *r,bool alive,int code) {
    char heartbeat[32],seconds[24];time_t sec=(time_t)(r->state.now/1000);struct tm utc;
    if(!gmtime_r(&sec,&utc) || !strftime(seconds,sizeof seconds,"%Y-%m-%dT%H:%M:%S",&utc)) return false;
    snprintf(heartbeat,sizeof heartbeat,"%s.%03uZ",seconds,(unsigned)(r->state.now%1000));
    Json *j=node(J_OBJECT);if(!j) return false;
    const char *const start_names[]={"key_down","key_up","mouse","focus","other"};
    bool ok=boolean(j,"alive",alive) && number(j,"pid",(uint64_t)r->child) && string(j,"heartbeat_at",heartbeat) &&
        number(j,"input_epoch",r->state.epoch) && counts(j,"input_kinds",r->kinds,kind_names,K_COUNT,true) &&
        boolean(j,"pc_input_blocked",r->state.pc_blocked) && counts(j,"pc_input_dropped",r->pc_dropped,kind_names,K_COUNT,false) &&
        string(j,"disarm_kind",r->disarm_kind<0?NULL:kind_names[r->disarm_kind]) && number(j,"disarm_at",r->disarm_at) &&
        string(j,"disarm_shape",r->disarm_kind<0?NULL:r->disarm_shape) && counts(j,"discarded_at_start",r->discarded,start_names,5,true) &&
        number(j,"last_key_at",r->last_key) && number(j,"last_enter_at",r->last_enter) && boolean(j,"exit_requested",r->state.exit_requested) &&
        boolean(j,"locked",r->state.locked) && string(j,"lock_id",r->state.lock_id) && number(j,"locked_at",r->locked_at) &&
        string(j,"lock_end",r->lock_end) && counts(j,"lock_dropped",r->lock_dropped,kind_names,K_COUNT,false);
    if(alive) ok=ok && number(j,"cols",r->terminal.size.ws_col) && number(j,"rows",r->terminal.size.ws_row) &&
        boolean(j,"protocol_pending",r->input.length>0) && number(j,"last_output_at",r->capture.last_output_at) &&
        number(j,"last_big_output_at",r->capture.last_big_output_at) && number(j,"lock_until",r->state.lock_until);
    else ok=ok && number(j,"exit_code",(uint64_t)code);
    ok=ok && save_atomic(r->directory,"status.json",j);json_free(j);return ok;
}
static void terminal_restore(Relay *r) {
    if(r->terminal.restored) return;
    unsigned char reset[1024];size_t length=0;
    bool ready=mode_cleanup(&r->capture.modes,reset,sizeof reset,&length);
    if(!restore_terminal(&r->terminal,reset,ready?length:0)) {
        const char message[]="[PTY] PT_RESTORE_FAILED\n";ssize_t ignored=write(2,message,sizeof message-1);(void)ignored;
    }
    /* A stop/resume can run this path before final exit. Never pop the same
     * run-owned entry twice, including after an uncertain cleanup write. */
    if(r->terminal.output_tty) memset(&r->capture.modes,0,sizeof r->capture.modes);
}
static void discard_start(Relay *r) {
    if(!r->terminal.input_tty) return;
    r->startup=true;unsigned char bytes[4096];
    for(;;) {
        ssize_t count=read(0,bytes,sizeof bytes);
        if(count>0) input_feed(&r->input,bytes,(size_t)count,r->state.mono);
        else if(count<0 && errno==EINTR) continue;else break;
    }
    input_flush(&r->input,r->state.mono+150);tcflush(0,TCIFLUSH);r->startup=false;
}
static int timeout_until(int timeout,uint64_t now,uint64_t until) {
    if(until<=now) return 0;
    return until-now<(uint64_t)timeout?(int)(until-now):timeout;
}
static int relay_loop(Relay *r,int signals_fd,const char *launch_name,Snapshot *launch) {
    bool stdin_open=true,reaped=false,output_eof=false;int child_code=125,ending_signal=0;
    uint64_t deadline=0,last_status=0;
    while(true) {
        if(!clock_tick(&r->state,wall_clock,mono_clock,NULL)) fault(r);
        if(!reaped) {
            int result=reap_child(r->child,&child_code);
            if(result<0) { fault(r);child_code=125;reaped=true; }
            else if(result>0) reaped=true;
            if(reaped) { r->state.alive=false;r->keys.length=0;if(!deadline) deadline=r->state.mono+2000; }
        }
        const int endings[]={SIGTERM,SIGHUP,SIGINT};
        for(size_t i=0;i<3;i++) if(take_signal(endings[i]) && !ending_signal) {
            ending_signal=endings[i];r->state.fault=true;r->keys.length=0;
            if(!reaped) kill(-r->child,ending_signal);
            deadline=r->state.mono+2000;
        }
        if(take_signal(SIGTSTP) && !ending_signal && !reaped) {
            kill(-r->child,SIGSTOP);terminal_restore(r);raise(SIGSTOP);
            if(r->terminal.input_tty && tcgetpgrp(0)!=getpgrp()) return 125;
            if(!terminal_save(&r->terminal) || !terminal_raw(&r->terminal)) return 125;
            if(!resize_pty(r->master,&r->terminal.size)) fault(r);
            r->state.resized=true;
            kill(-r->child,SIGCONT);
        }
        (void)take_signal(SIGCONT);(void)take_signal(SIGCHLD);
        if(take_signal(SIGWINCH)) {
            struct winsize size;bool valid=terminal_size(&size);r->terminal.size=size;r->last_input_mono=r->state.mono;r->state.resized=true;
            if(!valid || !resize_pty(r->master,&size)) fault(r);
        }
        if(r->state.locked && !lock_active(&r->state)) { r->state.locked=false;r->lock_end="expired";lock_boundary(r); }
        if(!snapshot_unchanged(r->directory,launch_name,launch)) fault(r);
        remote_refresh(r);
        lock_refresh(r);
        if(r->command.request.value && (r->state.fault || !r->state.alive)) command_finish(r,false,"write-failed");
        if(!output_flush(r)) { fault(r);r->output.length=0; }
        if(!reaped && !ending_signal && !r->command.text_written && !queue_flush(&r->keys,r->master)) fault(r);
        size_t drained=0;
        while(!output_eof && r->output.capacity-r->output.length>=8192 && drained<65536) {
            unsigned char bytes[8192];ssize_t count=read(r->master,bytes,sizeof bytes);
            if(count>0) {
                drained+=(size_t)count;
                if(!r->capture_failed) {
                    if(!capture_chunk(&r->capture,bytes,(size_t)count,r->state.epoch,r->terminal.size.ws_row,r->terminal.size.ws_col,r->state.now,r->state.mono,r->last_input_mono)) { r->capture_failed=true;fault(r); }
                    else r->state.resized=false;
                }
                if(!queue_add(&r->output,bytes,(size_t)count)) fault(r);
            } else if(count==0 || (count<0 && errno==EIO)) { output_eof=true;break; }
            else if(errno==EINTR) continue;
            else if(errno==EAGAIN || errno==EWOULDBLOCK) break;
            else { fault(r);output_eof=true;break; }
        }
        bool drain_limit=drained>=65536;
        drained=0;
        bool holding=r->command.text_written && !r->command.locked && !r->command.pc_blocked && !r->state.locked && !r->state.pc_blocked;
        while(stdin_open && !reaped && !ending_signal && (holding?r->held.length<r->held.capacity:r->keys.capacity-r->keys.length>=4352) && drained<65536) {
            unsigned char bytes[4096];size_t limit=sizeof bytes;
            if(holding && limit>r->held.capacity-r->held.length) limit=r->held.capacity-r->held.length;
            ssize_t count=read(0,bytes,limit);
            if(count>0) {
                drained+=(size_t)count;
                /* A short idle poll can race expiry between the loop's lease
                 * refresh and this read. Classify the newly received bytes
                 * against ownership observed after the read completed. */
                if(!clock_tick(&r->state,wall_clock,mono_clock,NULL)) fault(r);
                if(r->state.locked && !lock_active(&r->state)) { r->state.locked=false;r->lock_end="expired";lock_boundary(r); }
                remote_refresh(r);lock_refresh(r);
                holding=r->command.text_written && !r->command.locked && !r->command.pc_blocked && !r->state.locked && !r->state.pc_blocked;
                if(holding) { if(!queue_add(&r->held,bytes,(size_t)count)) fault(r); }
                else input_feed(&r->input,bytes,(size_t)count,r->state.mono);
            }
            else if(count==0) { stdin_open=false;break; }
            else if(errno==EINTR) continue;
            else if(errno==EAGAIN || errno==EWOULDBLOCK) break;
            else { stdin_open=false;fault(r);break; }
        }
        if(!r->state.fault && !reaped && !ending_signal) {
            Json *request=r->wire_request?NULL:ipc_read(&r->ipc,r->state.mono,peer_same_uid);
            if(request) {
                r->wire_request=request;const Json *end=json_get(request,"expires_at");
                r->wire_deadline=r->state.mono+(end && end->kind==J_NUMBER && end->number>r->state.now?end->number-r->state.now:0);
            }
            if(r->ipc.failed) fault(r);
        }
        input_flush(&r->input,r->state.mono);
        drain_limit=drain_limit || drained>=65536;
        if(!output_flush(r)) { fault(r);r->output.length=0; }
        command_service(r,signals_fd,stdin_open,launch_name,launch,&reaped,&child_code,!drain_limit);
        if(!r->command.request.value) {
            if(!drain_limit) wire_service(r,signals_fd,stdin_open,launch_name,launch,&reaped,&child_code);
            if(!drain_limit) deny_service(r,signals_fd,stdin_open,launch_name,launch,&reaped,&child_code);
            if(!drain_limit) approval_service(r,signals_fd,stdin_open,launch_name,launch,&reaped,&child_code);
            if(!drain_limit) interrupt_service(r,signals_fd,stdin_open,launch_name,launch,&reaped,&child_code);
            if(!drain_limit) clear_service(r,signals_fd,stdin_open,launch_name,launch,&reaped,&child_code);
            if(!drain_limit) confirm_service(r,signals_fd,stdin_open,launch_name,launch,&reaped,&child_code);
        }
        if(reaped && !deadline) deadline=r->state.mono+2000;
        if(!r->state.fault && (r->state.mono-last_status>=100 || reaped)) {
            if(!status_save(r,true,0)) fault(r);
            last_status=r->state.mono;
        }
        if(!output_flush(r)) { fault(r);r->output.length=0; }
        if((reaped && output_eof && !r->output.length) || (deadline && r->state.mono>=deadline)) break;
        struct pollfd fds[5]={
            {.fd=signals_fd,.events=POLLIN},
            {.fd=output_eof || r->output.capacity-r->output.length<8192?-1:r->master,.events=POLLIN|(!reaped && !r->command.text_written && r->keys.length?POLLOUT:0)},
            {.fd=stdin_open && !reaped && !ending_signal && (holding?r->held.length<r->held.capacity:r->keys.capacity-r->keys.length>=4352)?0:-1,.events=POLLIN},
            {.fd=r->output.length?1:-1,.events=POLLOUT},
            {.fd=r->ipc.client>=0?r->ipc.client:r->ipc.listener,.events=POLLIN}
        };
        int timeout=100;
        if(r->input.length) timeout=timeout_until(timeout,r->state.mono,r->input.started+150);
        if(r->command.text_written && r->command.enter_at>r->state.mono) timeout=timeout_until(timeout,r->state.mono,r->command.enter_at);
        if(r->state.locked) {
            timeout=timeout_until(timeout,r->state.mono,r->state.lock_deadline);timeout=timeout_until(timeout,r->state.now,r->state.lock_until);
        }
        if(r->state.pc_blocked) {
            timeout=timeout_until(timeout,r->state.mono,r->lease.deadline);timeout=timeout_until(timeout,r->state.now,r->lease.until);
        }
        if(r->state.remote_valid) {
            timeout=timeout_until(timeout,r->state.mono,r->remote_deadline);timeout=timeout_until(timeout,r->state.now,r->remote_until);
        }
        if(r->state.remote_online) {
            timeout=timeout_until(timeout,r->state.mono,r->online_deadline);timeout=timeout_until(timeout,r->state.now,r->online_until);
        }
        if(r->ipc.client>=0 && !r->wire_request) timeout=timeout_until(timeout,r->state.mono,r->ipc.deadline);
        if(deadline) timeout=timeout_until(timeout,r->state.mono,deadline);
        if(poll(fds,5,timeout)<0 && errno!=EINTR) fault(r);
        unsigned char ignored[256];while(read(signals_fd,ignored,sizeof ignored)>0) {}
    }
    r->state.now=clock_ms(CLOCK_REALTIME);
    int code=ending_signal?128+ending_signal:child_code;
    if(!r->reported_fault && !status_save(r,false,code)) fault(r);
    return code;
}
int main(int argc,char **argv) {
    if(argc!=2 || argv[1][0]!='/' || strlen(argv[1])>4096) return 125;
    char *directory=strdup(argv[1]);if(!directory) return 125;
    char *slash=strrchr(directory,'/');const char *name=strrchr(argv[1],'/')+1;
    if(slash==directory) slash[1]=0;else *slash=0;
    Relay *r=calloc(1,sizeof *r);if(!r) { free(directory);return 125; }
    ipc_init(&r->ipc);r->remote_file.directory=r->remote_away.directory=r->deny_away.directory=r->hook_file.directory=-1;
    r->directory=control_directory(directory,false);r->master=-1;r->capture.ansi=r->capture.order=r->capture.directory=-1;r->disarm_kind=-1;
    free(directory);Snapshot launch={0};int code=125,signals_fd=-1;
    if(r->directory<0 || read_snapshot(r->directory,name,S_LAUNCH,&launch)!=SNAP_OK) goto cleanup;
    const Json *config=launch.value,*remote=json_get(config,"remote_control");
    r->remote_config=remote;
    if(remote) {
        r->manager=(pid_t)json_get(remote,"manager_pid")->number;
        if(getppid()!=r->manager || owner_alive(r->manager)!=OWNER_ALIVE ||
            !external_open(&r->remote_file,json_get(remote,"state_file")->string) || !external_open(&r->remote_away,json_get(remote,"away_file")->string) ||
            !ipc_open(&r->ipc,getenv("SUP_PTY_SOCKET"))) goto cleanup;
        r->state.approval_verified=json_get(remote,"approval_verified")->boolean;
        const Json *profile=json_get(remote,"approval_profile");r->state.approval_profile=profile->kind==J_STRING?profile->string:NULL;
    }
    const Json *deny=json_get(config,"away_deny");
    if(deny) {
        if(!external_open(&r->deny_away,json_get(deny,"away_file")->string) || !external_open(&r->hook_file,json_get(deny,"hook_calls_file")->string)) goto cleanup;
        r->state.deny_configured=true;
    }
    r->state.now=clock_ms(CLOCK_REALTIME);r->state.mono=clock_ms(CLOCK_MONOTONIC);
    r->last_input_mono=r->state.mono;r->state.nonce=json_get(config,"nonce")->string;r->state.control=json_get(config,"control");
    r->lock_ids=node(J_ARRAY);r->clear_ids=node(J_ARRAY);r->command_ids[0]=node(J_ARRAY);r->command_ids[1]=node(J_ARRAY);r->confirm_ids=node(J_ARRAY);
    r->deny_ids=node(J_ARRAY);r->interrupt_ids=node(J_ARRAY);
    r->approval_ids=node(J_ARRAY);r->approved_windows=node(J_ARRAY);r->wire_ids[0]=node(J_ARRAY);r->wire_ids[1]=node(J_ARRAY);
    if(!r->lock_ids || !r->clear_ids || !r->command_ids[0] || !r->command_ids[1] || !r->confirm_ids || !r->deny_ids || !r->interrupt_ids || !r->approval_ids || !r->approved_windows || !r->wire_ids[0] || !r->wire_ids[1]) goto cleanup;
    const Json *lock=json_get(config,"lock_id");
    if(lock) {
        uint64_t until=json_get(config,"lock_until")->number;
        if(until<=r->state.now || until-r->state.now>60000) goto cleanup;
        r->state.locked=true;r->state.lock_id=lock->string;r->state.lock_until=until;r->state.lock_deadline=r->state.mono+until-r->state.now;r->locked_at=r->state.now;
        if(!lock_remember(r,lock->string)) goto cleanup;
    }
    r->output.capacity=1048576;r->keys.capacity=65536;r->held.capacity=65536;
    r->output.bytes=malloc(r->output.capacity);r->keys.bytes=malloc(r->keys.capacity);r->held.bytes=malloc(r->held.capacity);
    if(!r->output.bytes || !r->keys.bytes || !r->held.bytes || !capture_open(&r->capture,r->directory) || !terminal_save(&r->terminal)) goto cleanup;
    if(r->terminal.size.ws_row>1000 || r->terminal.size.ws_col>1000) fault(r);
    signals_fd=install_signals();if(signals_fd<0 || !terminal_raw(&r->terminal)) goto cleanup;
    input_init(&r->input,input_note,r);discard_start(r);remote_refresh(r);input_ownership(&r->input,r->state.locked || r->state.pc_blocked);
    const Json *args=json_get(config,"args");char *child_args[258];size_t index=0;
    child_args[index++]=json_get(config,"executable")->string;
    for(const Json *arg=args->child;arg;arg=arg->next) child_args[index++]=arg->string;
    child_args[index]=NULL;
    r->child=spawn_pty(child_args[0],child_args,json_get(config,"cwd")->string,r->terminal.input_tty?&r->terminal.input:NULL,&r->terminal.size,&r->master);
    if(r->child<0) goto cleanup;
    r->state.pid=r->child;r->state.alive=true;
    if(!status_save(r,true,0)) fault(r);
    code=relay_loop(r,signals_fd,name,&launch);
cleanup:
    snapshot_free(&r->approval_request);json_free(r->approval_ids);json_free(r->approved_windows);json_free(r->wire_ids[0]);json_free(r->wire_ids[1]);json_free(r->wire_request);free(r->paste_token);
    ipc_close(&r->ipc);external_close(&r->remote_file);external_close(&r->remote_away);external_close(&r->deny_away);external_close(&r->hook_file);
    snapshot_free(&r->remote_snapshot);snapshot_free(&r->away_snapshot);snapshot_free(&r->deny_request);json_free(r->deny_ids);snapshot_free(&r->interrupt_request);json_free(r->interrupt_ids);
    terminal_restore(r);close_signals();
    if(r->master>=0) close(r->master);
    capture_close(&r->capture);snapshot_free(&launch);
    if(r->directory>=0) close(r->directory);
    snapshot_free(&r->command.request);boundary_free(&r->command.boundary);json_free(r->command_ids[0]);json_free(r->command_ids[1]);
    snapshot_free(&r->confirm_request);json_free(r->confirm_ids);
    json_free(r->lock_ids);json_free(r->clear_ids);free(r->output.bytes);free(r->keys.bytes);free(r->held.bytes);free(r);return code;
}
