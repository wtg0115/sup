/* Fixed clock and fault injection are confined to this native fixture. */
#include "relay.h"
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <assert.h>
#include <signal.h>
#include <sys/wait.h>
static bool injected;
static bool plan_injected;
static const char *probe_kind,*probe_directory;
static int probe_clock(clockid_t id,struct timespec *time) {
    char path[4096];snprintf(path,sizeof path,"%s/native-clock.txt",probe_directory);
    unsigned long long wall=10000,mono=10000;FILE *file=fopen(path,"r");
    if(file) { if(fscanf(file,"%llu %llu",&wall,&mono)!=2) wall=mono=10000;fclose(file); }
    uint64_t value=id==CLOCK_REALTIME?wall:mono;
    time->tv_sec=(time_t)(value/1000);time->tv_nsec=(long)(value%1000)*1000000;return 0;
}
static bool probe_peer(int fd) {
    char path[4096];snprintf(path,sizeof path,"%s/native-peer-accepted",probe_directory);
    FILE *file=fopen(path,"w");if(file) { fputs("1",file);fclose(file); }
    return strcmp(probe_kind,"peer-fail") && peer_same_uid(fd);
}
static pid_t probe_parent(void) {
    char path[4096];snprintf(path,sizeof path,"%s/native-owner-dead",probe_directory);
    return access(path,F_OK)==0?getppid()+1:getppid();
}
static PcLease probe_ownership(PcLease previous,OwnerLife owner,const Json *away,const Json *remote,uint64_t wall,uint64_t mono) {
    if(!strcmp(probe_kind,"no-pc-block")) return (PcLease){0};
    return ownership_next(previous,owner,away,remote,wall,mono);
}
static ssize_t probe_plan_write(int fd,const void *bytes,size_t length) {
    if(fd>2 && isatty(fd)) {
        bool paste=length>=6 && !memcmp(bytes,"\033[200~",6),clear=length>=2 && *(const unsigned char *)bytes==5;
        if(!plan_injected && ((paste && (!strcmp(probe_kind,"wire-continue") || !strcmp(probe_kind,"wire-hook") || !strcmp(probe_kind,"wire-turn") || !strcmp(probe_kind,"wire-timeout") || !strcmp(probe_kind,"wire-gate") || !strcmp(probe_kind,"wire-lease") || !strcmp(probe_kind,"wire-lock") || !strcmp(probe_kind,"wire-other-hook") || !strcmp(probe_kind,"wire-child-exit"))) ||
            (clear && (!strcmp(probe_kind,"clear-continue") || !strcmp(probe_kind,"clear-request"))))) {
            plan_injected=true;ssize_t count=write(fd,bytes,paste?5:2);
            if(!strcmp(probe_kind,"wire-child-exit")) {
                char path[4096];snprintf(path,sizeof path,"%s/native-child-pid.txt",probe_directory);FILE *file=fopen(path,"r");int pid=0;
                assert(file && fscanf(file,"%d",&pid)==1 && pid>1);fclose(file);assert(kill(pid,SIGTERM)==0);
                siginfo_t info;int result;do result=waitid(P_PID,(id_t)pid,&info,WEXITED|WNOWAIT);while(result<0 && errno==EINTR);
                assert(result==0 && info.si_pid==pid);
            }
            if(!strcmp(probe_kind,"wire-hook") || !strcmp(probe_kind,"wire-turn") || !strcmp(probe_kind,"wire-other-hook")) {
                char path[4096];snprintf(path,sizeof path,"%s/hooks.ndjson",probe_directory);FILE *file=fopen(path,"w");
                if(file) { fprintf(file,"{\"event\":\"%s\",\"at\":\"2026-11-18T00:00:00.000Z\"}\n",!strcmp(probe_kind,"wire-hook")?"PermissionRequest":!strcmp(probe_kind,"wire-turn")?"UserPromptSubmit":"PostToolUse");fclose(file); }
            }
            if(!strcmp(probe_kind,"wire-lease") || !strcmp(probe_kind,"wire-lock")) {
                char path[4096];snprintf(path,sizeof path,"%s/%s",probe_directory,!strcmp(probe_kind,"wire-lease")?"away.json":"lock.json");FILE *file=fopen(path,"w");
                if(file) { fputs(!strcmp(probe_kind,"wire-lease")?"{\"on\":false}":"{\"id\":\"new\",\"nonce\":\"N\",\"until\":30000}",file);fclose(file); }
            }
            if(!strcmp(probe_kind,"clear-request")) {
                char path[4096];snprintf(path,sizeof path,"%s/clear-request.json",probe_directory);FILE *file=fopen(path,"w");
                if(file) { fputs("{\"id\":\"replacement\",\"nonce\":\"N\",\"lock_id\":\"L\",\"backspaces\":4096}",file);fclose(file); }
            }
            return count;
        }
        if(plan_injected && (!strcmp(probe_kind,"wire-timeout") || !strcmp(probe_kind,"wire-gate"))) {
            char path[4096];snprintf(path,sizeof path,"%s/native-plan-release",probe_directory);
            if(!strcmp(probe_kind,"wire-timeout") || access(path,F_OK)!=0) { errno=EAGAIN;return -1; }
        }
        if(injected && (!strcmp(probe_kind,"wire-partial") || !strcmp(probe_kind,"approval-partial"))) { errno=EIO;return -1; }
    }
    bool candidate=!strncmp(probe_kind,"approval-",9) || (!strncmp(probe_kind,"wire-",5) && length>=6 && !memcmp(bytes,"\033[200~",6)) ||
        (!strncmp(probe_kind,"submit-",7) && length==1 && *(const unsigned char *)bytes==13);
    if(fd>2 && isatty(fd) && !injected && candidate) {
        injected=true;
        if(strstr(probe_kind,"partial")) return write(fd,bytes,length>5?5:1);
        if(!strcmp(probe_kind,"approval-continue")) return write(fd,bytes,1);
        if(strstr(probe_kind,"zero")) return 0;
        if(strstr(probe_kind,"eintr")) { errno=EINTR;return -1; }
        if(strstr(probe_kind,"eagain")) { errno=EAGAIN;return -1; }
        if(strstr(probe_kind,"error")) { errno=EIO;return -1; }
    }
    if(fd>2 && isatty(fd) && length==1 && *(const unsigned char *)bytes==27 && !injected) {
        injected=true;
        if(!strcmp(probe_kind,"deny-zero")) return 0;
        if(!strcmp(probe_kind,"deny-error")) { errno=EIO;return -1; }
        if(!strcmp(probe_kind,"deny-eagain")) { errno=EAGAIN;return -1; }
        if(!strcmp(probe_kind,"deny-eintr")) { errno=EINTR;return -1; }
        if(!strcmp(probe_kind,"deny-away")) {
            char path[4096];snprintf(path,sizeof path,"%s/away.json",probe_directory);FILE *file=fopen(path,"w");
            if(file) { fputs("{\"on\":false}",file);fclose(file); }errno=EAGAIN;return -1;
        }
    }
    return write(fd,bytes,length);
}
static ssize_t probe_write(int fd,const void *bytes,size_t length) {
    ssize_t count=probe_plan_write(fd,bytes,length);int saved=errno;
    if(fd>2 && isatty(fd)) {
        char path[4096];snprintf(path,sizeof path,"%s/native-plan-writes.ndjson",probe_directory);FILE *file=fopen(path,"a");
        if(file) { fprintf(file,"{\"requested\":%zu,\"written\":%ld}\n",length,(long)count);fclose(file); }
        if(length>=16384) {
            snprintf(path,sizeof path,"%s/native-large-write.json",probe_directory);file=fopen(path,"w");
            if(file) { fprintf(file,"{\"requested\":%zu,\"written\":%ld}",length,(long)count);fclose(file); }
        }
    }
    errno=saved;return count;
}
static bool probe_save(int directory,const char *name,const Json *value) {
    if(!strcmp(probe_kind,"deny-receipt-fail") && !strcmp(name,"deny-receipt.json")) return false;
    if(!strcmp(probe_kind,"approval-receipt-fail") && !strcmp(name,"approve-receipt.json")) return false;
    return save_atomic(directory,name,value);
}
static bool probe_snapshot(int directory,const char *name,const Snapshot *snapshot) {
    if(!strcmp(probe_kind,"deny-gate") && !strcmp(name,"deny-request.json")) {
        char path[4096];snprintf(path,sizeof path,"%s/native-gate",probe_directory);
        FILE *file=fopen(path,"w");if(file) { fputs("1",file);fclose(file); }
        snprintf(path,sizeof path,"%s/native-gate-release",probe_directory);
        for(unsigned i=0;i<4000 && access(path,F_OK);i++) { struct timespec wait={0,1000000};nanosleep(&wait,NULL); }
    }
    return snapshot_unchanged(directory,name,snapshot);
}
#define clock_gettime probe_clock
#define peer_same_uid probe_peer
#define getppid probe_parent
#define write probe_write
#define save_atomic probe_save
#define snapshot_unchanged probe_snapshot
#define ownership_next probe_ownership
#define main relay_program
#include "main.c"
#undef main
#undef clock_gettime
#undef peer_same_uid
#undef getppid
#undef write
#undef save_atomic
#undef snapshot_unchanged
#undef ownership_next
int main(int argc,char **argv) {
    if(argc!=4) return 125;
    probe_kind=argv[1];probe_directory=argv[2];(void)probe_kind;(void)probe_peer;(void)probe_parent;(void)probe_write;(void)probe_save;(void)probe_snapshot;(void)probe_ownership;
    char *args[]={argv[0],argv[3],NULL};return relay_program(2,args);
}
